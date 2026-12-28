import { NextResponse } from "next/server";
import { matchInviteCode } from "../../../../utils/getInviteCode.util";
import { getClientIpFromHeaders } from "../../../../utils/Request/getClientIp.util";
import { unlockAttempts } from "../../../../services/UnlockAttempt.service";

function formatRetryDuration(totalSeconds: number): string {
  const hours = Math.ceil(totalSeconds / 3600);
  if (hours >= 1) return `${hours} hour${hours === 1 ? "" : "s"}`;

  const minutes = Math.max(1, Math.ceil(totalSeconds / 60));
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

function lockedResponse(retryAfterSeconds: number): NextResponse {
  const retryAfter = Math.max(1, retryAfterSeconds);

  return NextResponse.json(
    {
      ok: false,
      error: `Too many failed attempts. Try again in ${formatRetryDuration(
        retryAfter,
      )}.`,
      retryAfterSeconds: retryAfter,
    },
    {
      status: 429,
      headers: { "Retry-After": retryAfter.toString() },
    },
  );
}

/**
 * ## `POST /api/auth/unlock`
 *
 * Validates a user-entered invite code against both sources
 * (env secret first, then DB row) using {@link matchInviteCode}.
 *
 * On success, sets an **HTTP-only** `login_code` cookie with a short TTL.
 * The NextAuth `signIn` callback later re-validates this cookie before
 * letting the user through.
 *
 * ### Flow
 *
 * ```text
 *   Login page           /api/auth/unlock             signIn callback
 *   ──────────           ─────────────────             ───────────────
 *   user types code  ──▶  matchInviteCode(code)  ──▶   reads cookie
 *                         ├─ match → set cookie        ├─ match → allow
 *                         └─ no    → 401               └─ no    → reject
 * ```
 *
 * ### Request body
 *
 * ```json
 * { "code": "inv_01HX7Z..." }
 * ```
 *
 * ### Responses
 *
 * | Status | Body                                  | Meaning                     |
 * |--------|---------------------------------------|-----------------------------|
 * | 200    | `{ ok: true }` + cookie               | Code accepted               |
 * | 400    | `{ ok: false }`                       | Malformed request body      |
 * | 401    | `{ ok: false, error, remainingAttempts }` | Code did not match anything |
 * | 429    | `{ ok: false, error, retryAfterSeconds }` | IP is cooling down          |
 *
 * ### Brute-force protection
 *
 * Five failed verifications from the same IP inside a 24-hour window put that
 * IP on a 24-hour cooldown (Redis-backed). A successful verification clears
 * the counter. While cooling down, every POST returns `429` with a
 * `Retry-After` header and the submitted code is never evaluated.
 *
 * ### Cookie
 *
 * - Name: `login_code`
 * - `httpOnly: true` — not readable by client JS
 * - `sameSite: "lax"`
 * - `secure: true` in production
 * - `maxAge: 600` (10 minutes) — plenty for the Google OAuth round-trip
 */
export async function POST(req: Request) {
  const ip = getClientIpFromHeaders(req.headers);

  try {
    // Check the cooldown before evaluating the submitted code.
    const state = await unlockAttempts.getState(ip);
    if (state.blocked) return lockedResponse(state.retryAfterSeconds);

    const body = await req.json().catch(() => null);
    const code = body?.code;

    if (typeof code !== "string" || !code || code.length > 255) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }

    const match = await matchInviteCode(code);

    if (!match) {
      const failure = await unlockAttempts.registerFailure(ip);

      if (failure.blocked) return lockedResponse(failure.retryAfterSeconds);

      return NextResponse.json(
        {
          ok: false,
          error: "Invalid code",
          remainingAttempts: failure.remainingAttempts,
        },
        { status: 401 },
      );
    }

    // Correct code: clear the per-IP failure state.
    await unlockAttempts.reset(ip);

    const res = NextResponse.json({ ok: true });

    res.cookies.set("login_code", code, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 10, // 10 minutes
    });

    return res;
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
}

/**
 * ## `GET /api/auth/unlock`
 *
 * Reports whether the caller currently holds a still-valid `login_code`
 * cookie. Used by the login page on mount so a returning user doesn't have
 * to re-enter the code within the 10-minute window.
 *
 * ### Responses
 *
 * | Status | Body                          | Meaning                          |
 * |--------|-------------------------------|----------------------------------|
 * | 200    | `{ unlocked: true }`          | Cookie present and still valid   |
 * | 200    | `{ unlocked: false }`         | No cookie, or it no longer match |
 *
 * ### Why a GET
 *
 * No side effects, no body, safe to call on every mount. Doesn't rotate
 * anything or consume the cookie — the actual consumption happens in the
 * NextAuth `signIn` callback.
 */
export async function GET() {
  const { cookies } = await import("next/headers");
  const cookieStore = await cookies();
  const loginCode = cookieStore.get("login_code")?.value;

  if (!loginCode) {
    return NextResponse.json({ unlocked: false });
  }

  const match = await matchInviteCode(loginCode);

  return NextResponse.json({ unlocked: match !== null });
}
