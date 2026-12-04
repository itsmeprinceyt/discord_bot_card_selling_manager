import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import type { RowDataPacket } from "mysql2";
import { authOptions } from "../../../auth/[...nextauth]/route";
import { getPool } from "../../../../../lib/Database/main.db";
import { generateULID } from "../../../../../utils/generateULID.util";
import { getRedis } from "../../../../../lib/Redis/redis.config";
import {
  invalidateAccountRedisKey,
  invalidateRedisKey,
  invalidateUserRedisKey,
  RedisKeyService,
} from "../../../../../services/RedisKey.service";
import {
  isValidDiscordId,
  normalizeDiscordId,
} from "../../../../../utils/Dashboard/ownUserId.util";

interface AccountRow extends RowDataPacket {
  id: string;
  name: string;
  discord_id: string | null;
  game_type: "SOFI" | "KARUTA";
  created_at: string;
}

interface IdRow extends RowDataPacket {
  id: string;
}

interface AccountStats {
  activeBuyers: number;
  totalCards: number;
  completedToday: number;
  completedLast30Days: number;
}

interface AccountOverview {
  account: {
    id: string;
    name: string;
    discord_id: string | null;
    game_type: "SOFI" | "KARUTA";
    created_at: string;
  };
  stats: AccountStats;
  isWarnIncoming: boolean;
}

/* --------------------------------- GET --------------------------------- */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  try {
    const { accountId } = await params;

    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) {
      return NextResponse.json(
        { ok: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    const { searchParams } = new URL(req.url);
    const forceRefresh = searchParams.get("refresh") === "true";

    const pool = await getPool();

    // 1. Ownership check — ALWAYS hit DB (cheap, indexed).
    //    Cache must never bypass auth.
    const [owned] = await pool.execute<IdRow[]>(
      "SELECT id FROM accounts WHERE id = ? AND user_id = ? LIMIT 1",
      [accountId, userId],
    );
    if (owned.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Account not found" },
        { status: 404 },
      );
    }

    const { redis_key: overviewKey, redis_ttl: overviewTtl } =
      RedisKeyService.accountOverview(accountId);

    const redis = await getRedis();

    // ── Cache read (skipped when force-refreshing) ──────────────────────
    if (!forceRefresh) {
      try {
        const cached = await redis.get<string>(overviewKey);
        if (cached) {
          const parsed =
            typeof cached === "string"
              ? (JSON.parse(cached) as AccountOverview)
              : (cached as AccountOverview);
          return NextResponse.json({ ok: true, ...parsed });
        }
      } catch (cacheErr) {
        console.error("GET /api/accounts/[id] cache read failed:", cacheErr);
      }
    } else {
      // Bust the key so concurrent readers don't get served a stale value
      // while our fresh DB query is in flight.
      try {
        await invalidateAccountRedisKey(accountId);
      } catch (cacheErr) {
        console.error("GET /api/accounts/[id] cache bust failed:", cacheErr);
      }
    }

    // ── Cache miss (or forced) → hit DB ─────────────────────────────────
    // 2. Fetch Account Details
    const [rows] = await pool.execute<AccountRow[]>(
      `SELECT id, name, discord_id, game_type, created_at
         FROM accounts
        WHERE id = ? AND user_id = ?
        LIMIT 1`,
      [accountId, userId],
    );
    if (rows.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Account not found" },
        { status: 404 },
      );
    }
    const account = rows[0];

    // 3. Fetch Stats
    //
    // activeBuyers → SAME logic as trade sheet: unique buyers who have at
    //                 least one WAITING order at queue_position = 1.
    const [activeBuyersRes] = await pool.execute<RowDataPacket[]>(
      `SELECT COUNT(DISTINCT b.discord_id) AS count
         FROM orders o
         JOIN buyers b ON o.buyer_id = b.id
        WHERE o.account_id = ?
          AND o.status = 'WAITING'
          AND o.queue_position = 1
          AND o.deleted = FALSE`,
      [accountId],
    );

    const [totalCardsRes] = await pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS count
         FROM cards
        WHERE account_id = ? AND status = 'PENDING'`,
      [accountId],
    );

    const [todayRes] = await pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS count
         FROM cards
        WHERE account_id = ?
          AND status = 'TRADED'
          AND DATE(traded_at) = CURDATE()`,
      [accountId],
    );

    const [last30Res] = await pool.execute<RowDataPacket[]>(
      `SELECT COUNT(*) AS count
         FROM cards
        WHERE account_id = ?
          AND status = 'TRADED'
          AND traded_at >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)`,
      [accountId],
    );

    // 4. Warn flag — any COMPLETED order not yet marked deleted?
    //    Used by the dashboard to nudge the user to review/clean up
    //    completed-but-not-deleted orders.
    const [warnRes] = await pool.execute<RowDataPacket[]>(
      `SELECT 1 AS hit
         FROM orders
        WHERE account_id = ?
          AND status = 'COMPLETED'
          AND deleted = FALSE
        LIMIT 1`,
      [accountId],
    );
    const isWarnIncoming = warnRes.length > 0;

    const payload: AccountOverview = {
      account: {
        id: account.id,
        name: account.name,
        discord_id: account.discord_id ?? null,
        game_type: account.game_type,
        created_at: account.created_at,
      },
      stats: {
        activeBuyers: Number(activeBuyersRes[0].count),
        totalCards: Number(totalCardsRes[0].count),
        completedToday: Number(todayRes[0].count),
        completedLast30Days: Number(last30Res[0].count),
      },
      isWarnIncoming,
    };

    // ── Cache write (always, including after a forced refresh) ──────────
    try {
      await redis.set(overviewKey, JSON.stringify(payload), {
        ex: overviewTtl,
      });
    } catch (cacheErr) {
      console.error("GET /api/accounts/[id] cache write failed:", cacheErr);
    }

    return NextResponse.json({ ok: true, ...payload });
  } catch (err) {
    console.error("GET /api/accounts/[id] failed:", err);
    return NextResponse.json(
      { ok: false, error: "Failed to fetch account" },
      { status: 500 },
    );
  }
}

/* --------------------------------- PUT --------------------------------- */
export async function PUT(
  req: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  try {
    const { accountId } = await params;

    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) {
      return NextResponse.json(
        { ok: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    const body = await req.json().catch(() => ({}));
    const name = String(body?.name ?? "").trim();

    // Optional per-account Discord user ID. Omitted → leave unchanged;
    // empty/null → clear to NULL; non-empty → must be numeric.
    const hasDiscordId = Object.prototype.hasOwnProperty.call(
      body ?? {},
      "discord_id",
    );
    const discordId = hasDiscordId ? normalizeDiscordId(body?.discord_id) : "";

    if (!name) {
      return NextResponse.json(
        { ok: false, error: "Account name is required" },
        { status: 400 },
      );
    }
    if (name.length > 255) {
      return NextResponse.json(
        { ok: false, error: "Account name is too long" },
        { status: 400 },
      );
    }
    if (discordId && !isValidDiscordId(discordId)) {
      return NextResponse.json(
        { ok: false, error: "User ID must contain digits only" },
        { status: 400 },
      );
    }

    const pool = await getPool();

    // Ownership check
    const [owned] = await pool.execute<IdRow[]>(
      "SELECT id FROM accounts WHERE id = ? AND user_id = ? LIMIT 1",
      [accountId, userId],
    );
    if (owned.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Account not found" },
        { status: 404 },
      );
    }

    // Name uniqueness — scoped to this user, excluding self.
    const [taken] = await pool.execute<IdRow[]>(
      "SELECT id FROM accounts WHERE name = ? AND id <> ? AND user_id = ? LIMIT 1",
      [name, accountId, userId],
    );
    if (taken.length > 0) {
      return NextResponse.json(
        { ok: false, error: "You already have another account with this name" },
        { status: 400 },
      );
    }

    if (hasDiscordId) {
      await pool.execute(
        "UPDATE accounts SET name = ?, discord_id = ? WHERE id = ?",
        [name, discordId || null, accountId],
      );
    } else {
      await pool.execute("UPDATE accounts SET name = ? WHERE id = ?", [
        name,
        accountId,
      ]);
    }

    await pool.execute(
      `INSERT INTO audit_logs (id, user_id, account_id, action, entity_type, description)
       VALUES (?, ?, ?, 'UPDATE', 'ACCOUNT', ?)`,
      [
        generateULID({ prefix: "log", separator: "_", maxLength: 40 }),
        userId,
        accountId,
        `Account "${name}" updated`,
      ],
    );

    // Bust account overview (name / user ID are cached) and the account
    // list (the row shows both) so the edit is visible immediately.
    try {
      await invalidateAccountRedisKey(accountId);
      await invalidateUserRedisKey("accountsList", userId);
    } catch (cacheErr) {
      console.error(
        "PUT /api/accounts/[id] cache invalidate failed:",
        cacheErr,
      );
    }

    return NextResponse.json({
      ok: true,
      account: {
        id: accountId,
        name,
        discord_id: hasDiscordId ? discordId || null : undefined,
      },
    });
  } catch (err) {
    console.error("PUT /api/accounts/[id] failed:", err);
    return NextResponse.json(
      { ok: false, error: "Failed to rename account" },
      { status: 500 },
    );
  }
}

/* -------------------------------- DELETE ------------------------------- */
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  try {
    const { accountId } = await params;

    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) {
      return NextResponse.json(
        { ok: false, error: "Unauthorized" },
        { status: 401 },
      );
    }

    const pool = await getPool();

    // Ownership check
    const [rows] = await pool.execute<IdRow[]>(
      "SELECT id FROM accounts WHERE id = ? AND user_id = ? LIMIT 1",
      [accountId, userId],
    );
    if (rows.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Account not found" },
        { status: 404 },
      );
    }

    // Get account name for audit log
    const [nameRows] = await pool.execute<RowDataPacket[]>(
      "SELECT name FROM accounts WHERE id = ? LIMIT 1",
      [accountId],
    );
    const accountName = String(
      (nameRows[0] as { name?: string } | undefined)?.name ?? "",
    );

    await pool.execute("DELETE FROM accounts WHERE id = ?", [accountId]);

    await pool.execute(
      `INSERT INTO audit_logs (id, user_id, account_id, action, entity_type, description)
       VALUES (?, ?, NULL, 'DELETE', 'ACCOUNT', ?)`,
      [
        generateULID({ prefix: "log", separator: "_", maxLength: 40 }),
        userId,
        `Account "${accountName}" deleted`,
      ],
    );

    // Bust caches — the overview must not be served for a deleted account,
    // and the owner's account list + global count must stop including it.
    try {
      await invalidateAccountRedisKey(accountId);
      await invalidateUserRedisKey("accountsList", userId);
      await invalidateRedisKey("totalAccounts");
    } catch (cacheErr) {
      console.error(
        "DELETE /api/accounts/[id] cache invalidate failed:",
        cacheErr,
      );
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("DELETE /api/accounts/[id] failed:", err);
    return NextResponse.json(
      { ok: false, error: "Failed to delete account" },
      { status: 500 },
    );
  }
}
