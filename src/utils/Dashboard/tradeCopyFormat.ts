/* ------------------------------------------------------------------ */
/*  Trade-sheet copy layouts                                           */
/*                                                                     */
/*  A copy action picks one layout and one silver spelling once, so    */
/*  the whole clipboard message stays consistent (including Copy All). */
/* ------------------------------------------------------------------ */

export type TradeCopyLayout =
  | "original"
  | "dash"
  | "liner"
  | "liner-only"
  | "random-comma";

export interface TradeCopyStyle {
  layout: TradeCopyLayout;
  silverLabel: "silver" | "silv";
}

const LAYOUTS: readonly TradeCopyLayout[] = [
  "original",
  "dash",
  "liner",
  "liner-only",
  "random-comma",
];

const COMMA_SEPARATORS = [", ", ",", " ,", " , "] as const;

const pick = <T>(values: readonly T[]): T =>
  values[Math.floor(Math.random() * values.length)];

/** Pick the style for a single copy action (layout + silver spelling). */
export function pickTradeCopyStyle(): TradeCopyStyle {
  return {
    layout: pick(LAYOUTS),
    silverLabel: Math.random() < 0.5 ? "silver" : "silv",
  };
}

function joinCodesWithRandomCommas(codes: string[]): string {
  return codes
    .map((code, index) =>
      index === codes.length - 1 ? code : `${code}${pick(COMMA_SEPARATORS)}`,
    )
    .join("");
}

function applySilverLabel(text: string, label: "silver" | "silv"): string {
  return label === "silver" ? text : text.replace(/\bsilver\b/gi, "silv");
}

/**
 * Build the `Codes + Currency` clipboard text for one buyer.
 *
 * Layouts:
 *   original      <@id> code, code2 ( 500 silver )
 *   dash          <@id> code, code2 - 500 silver
 *   liner         <@id>
 *                 code, code2 - 500 silver
 *   liner-only    <@id>
 *                 code, code2 - 500 silver only
 *   random-comma  <@id> code ,code2, code3 - 500 silver only
 */
export function formatTradeSummaryCopy(
  discordId: string,
  codes: string[],
  summary: string,
  style: TradeCopyStyle,
): string {
  const id = `<@${discordId}>`;
  const commaCodes = codes.join(", ");
  const summaryText = summary.trim();

  let text: string;
  switch (style.layout) {
    case "dash":
      text = `${id} ${commaCodes} - ${summaryText}`;
      break;
    case "liner":
      text = `${id}\n${commaCodes} - ${summaryText}`;
      break;
    case "liner-only":
      text = `${id}\n${commaCodes} - ${summaryText} only`;
      break;
    case "random-comma":
      text = `${id} ${joinCodesWithRandomCommas(codes)} - ${summaryText} only`;
      break;
    case "original":
    default:
      text = `${id} ${commaCodes} ( ${summaryText} )`;
      break;
  }

  return applySilverLabel(text, style.silverLabel);
}
