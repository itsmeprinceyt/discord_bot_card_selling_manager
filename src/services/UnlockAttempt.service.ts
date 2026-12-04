import { getRedis } from "../lib/Redis/redis.config";
import { ONE_DAY } from "../utils/TTL.util";
import { RedisKeyService } from "./RedisKey.service";

/**
 * @brief Maximum failed invite-code attempts allowed per IP inside the window.
 */
export const MAX_UNLOCK_ATTEMPTS = 5;

const ATTEMPT_WINDOW_MS = ONE_DAY * 1000;
const COOLDOWN_MS = ONE_DAY * 1000;
const ATTEMPT_WINDOW_SECONDS = Math.ceil(ATTEMPT_WINDOW_MS / 1000);

export interface UnlockState {
  blocked: boolean;
  attempts: number;
  remainingAttempts: number;
  retryAfterSeconds: number;
}

/**
 * @brief Atomically increments the per-IP failure counter.
 *
 * @description
 * Once the counter reaches the maximum it is replaced by a 24-hour cooldown
 * key. Both the counter and the cooldown expire on their own; a successful
 * unlock deletes them explicitly.
 *
 * KEYS[1]: attempt counter
 * KEYS[2]: cooldown key
 * ARGV[1]: max attempts
 * ARGV[2]: attempt window (seconds)
 * ARGV[3]: cooldown (milliseconds)
 * ARGV[4]: current timestamp (milliseconds)
 */
const FAILURE_LUA_SCRIPT = `
  local attemptsKey = KEYS[1]
  local cooldownKey = KEYS[2]
  local maxAttempts = tonumber(ARGV[1])
  local windowSeconds = tonumber(ARGV[2])
  local cooldownMs = tonumber(ARGV[3])
  local now = tonumber(ARGV[4])

  -- Already cooling down (covers requests that raced the lock).
  local cooldownUntil = redis.call('GET', cooldownKey)
  if cooldownUntil then
    cooldownUntil = tonumber(cooldownUntil)
    if now < cooldownUntil then
      return {1, 0, cooldownUntil - now}
    end
    redis.call('DEL', cooldownKey)
  end

  local attempts = redis.call('INCR', attemptsKey)
  if attempts == 1 then
    redis.call('EXPIRE', attemptsKey, windowSeconds)
  else
    local ttl = redis.call('TTL', attemptsKey)
    if ttl <= 0 then
      redis.call('EXPIRE', attemptsKey, windowSeconds)
    end
  end

  if attempts >= maxAttempts then
    local untilMs = now + cooldownMs
    redis.call('SET', cooldownKey, untilMs, 'PX', cooldownMs)
    redis.call('DEL', attemptsKey)
    return {1, 0, cooldownMs}
  end

  return {0, attempts, 0}
`;

function toNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function unblocked(attempts = 0): UnlockState {
  return {
    blocked: false,
    attempts,
    remainingAttempts: Math.max(0, MAX_UNLOCK_ATTEMPTS - attempts),
    retryAfterSeconds: 0,
  };
}

/**
 * @brief Per-IP brute-force protection for invite-code verification.
 *
 * @description
 * Redis is the source of truth; no database state is involved. On Redis
 * failures every method fails open, matching the existing RateLimiter
 * posture so infrastructure problems never lock users out.
 */
export class UnlockAttemptService {
  /**
   * @brief Returns whether the IP is currently cooling down.
   */
  async getState(ip: string): Promise<UnlockState> {
    try {
      const redis = getRedis();
      const cooldownKey = RedisKeyService.unlockCooldown(ip).redis_key;
      const attemptsKey = RedisKeyService.unlockAttempts(ip).redis_key;

      const [cooldownRaw, attemptsRaw] = await Promise.all([
        redis.get<unknown>(cooldownKey),
        redis.get<unknown>(attemptsKey),
      ]);

      const attempts = toNumber(attemptsRaw);
      const cooldownUntil = toNumber(cooldownRaw);
      const retryAfterMs = cooldownUntil - Date.now();

      if (cooldownRaw !== null && retryAfterMs > 0) {
        return {
          blocked: true,
          attempts,
          remainingAttempts: 0,
          retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }

      // Remove a stale cooldown that outlived its TTL.
      if (cooldownRaw !== null) {
        await redis.del(cooldownKey).catch(() => undefined);
      }

      return unblocked(attempts);
    } catch (error: unknown) {
      console.error("[UnlockAttempt] getState failed, failing open:", error);
      return unblocked();
    }
  }

  /**
   * @brief Records one failed invite-code verification for the IP.
   *
   * @returns The updated state — `blocked` becomes true on the 5th failure.
   */
  async registerFailure(ip: string): Promise<UnlockState> {
    try {
      const redis = getRedis();
      const attemptsKey = RedisKeyService.unlockAttempts(ip).redis_key;
      const cooldownKey = RedisKeyService.unlockCooldown(ip).redis_key;

      const result = (await redis.eval(
        FAILURE_LUA_SCRIPT,
        [attemptsKey, cooldownKey],
        [
          MAX_UNLOCK_ATTEMPTS.toString(),
          ATTEMPT_WINDOW_SECONDS.toString(),
          COOLDOWN_MS.toString(),
          Date.now().toString(),
        ],
      )) as [number, number, number];

      const [blocked, attempts, retryAfterMs] = result;

      if (blocked === 1) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil(toNumber(retryAfterMs) / 1000),
        );

        console.warn(
          `[UnlockAttempt] IP ${ip} locked out for ${retryAfterSeconds}s after ${MAX_UNLOCK_ATTEMPTS} failed attempts`,
        );

        return {
          blocked: true,
          attempts: 0,
          remainingAttempts: 0,
          retryAfterSeconds,
        };
      }

      return unblocked(toNumber(attempts));
    } catch (error: unknown) {
      console.error(
        "[UnlockAttempt] registerFailure failed, failing open:",
        error,
      );
      return unblocked();
    }
  }

  /**
   * @brief Clears the failure counter/cooldown after a successful unlock.
   */
  async reset(ip: string): Promise<void> {
    try {
      const redis = getRedis();
      await redis.del(
        RedisKeyService.unlockAttempts(ip).redis_key,
        RedisKeyService.unlockCooldown(ip).redis_key,
      );
    } catch (error: unknown) {
      console.error("[UnlockAttempt] reset failed:", error);
    }
  }
}

export const unlockAttempts = new UnlockAttemptService();
