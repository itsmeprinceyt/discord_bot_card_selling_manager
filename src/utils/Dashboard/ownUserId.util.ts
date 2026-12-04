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

export interface OwnUserIdLine {
  /** 1-based line number in the pasted text. */
  lineNumber: number;
  /** The trimmed line, as parsed. */
  text: string;
}

/**
 * Mirrors the bulk-import route's line parsing (three whitespace-separated
 * columns with a numeric first column) and returns every line that uses the
 * account's own user ID, with its 1-based line number.
 */
export function findOwnBuyerIdLines(
  rawText: string,
  ownDiscordId: string | null | undefined,
): OwnUserIdLine[] {
  const target = normalizeDiscordId(ownDiscordId);
  if (!target) return [];

  const hits: OwnUserIdLine[] = [];

  rawText.split("\n").forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (!line) return;

    const parts = line.split(/\s+/);
    if (parts.length !== 3) return;

    const buyerId = normalizeDiscordId(parts[0]);
    if (!isValidDiscordId(buyerId)) return;

    if (buyerId === target) {
      hits.push({ lineNumber: index + 1, text: line });
    }
  });

  return hits;
}

export function hasOwnBuyerId(
  rawText: string,
  ownDiscordId: string | null | undefined,
): boolean {
  return findOwnBuyerIdLines(rawText, ownDiscordId).length > 0;
}

const MAX_PREVIEW_LINE_LENGTH = 80;

/**
 * Builds the line list appended to the warning dialog so the user can see
 * exactly which imported lines contain their own user ID.
 */
export function buildOwnUserIdLinesMessage(
  lines: OwnUserIdLine[],
  maxLines = 3,
): string {
  if (lines.length === 0) return "";

  const shown = lines.slice(0, maxLines).map((l) => {
    const preview =
      l.text.length > MAX_PREVIEW_LINE_LENGTH
        ? `${l.text.slice(0, MAX_PREVIEW_LINE_LENGTH)}…`
        : l.text;
    return `Line ${l.lineNumber}: ${preview}`;
  });

  if (lines.length > maxLines) {
    shown.push(`…and ${lines.length - maxLines} more`);
  }

  return shown.join("\n");
}
