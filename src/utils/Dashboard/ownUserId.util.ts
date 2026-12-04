const MENTION_RE = /^<@!?(\d+)>$/;
const DIGITS_RE = /^\d+$/;

export const OWN_USER_ID_WARNING = {
  title: "Own user ID detected",
  message:
    "Oops! It seems like you've inserted your own user id for this order. Was it a mistake?",
  confirmText: "Yes, my bad",
  cancelText: "No, it's intentional",
} as const;

/** Trims a Discord ID and unwraps `<@123>` / `<@!123>` mention formatting. */
export function normalizeDiscordId(value: unknown): string {
  const raw = String(value ?? "").trim();
  const mention = raw.match(MENTION_RE);
  return mention ? mention[1] : raw;
}

export function isValidDiscordId(value: string): boolean {
  return DIGITS_RE.test(value);
}

/**
 * Mirrors the bulk-import route's line parsing (three whitespace-separated
 * columns with a numeric first column) and reports whether any line uses the
 * account's own user ID.
 */
export function hasOwnBuyerId(
  rawText: string,
  ownDiscordId: string | null | undefined,
): boolean {
  const target = normalizeDiscordId(ownDiscordId);
  if (!target) return false;

  return rawText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .some((line) => {
      const parts = line.split(/\s+/);
      if (parts.length !== 3) return false;

      const buyerId = normalizeDiscordId(parts[0]);
      if (!isValidDiscordId(buyerId)) return false;

      return buyerId === target;
    });
}
