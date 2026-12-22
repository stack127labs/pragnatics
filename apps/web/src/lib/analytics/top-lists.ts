// Top lists: which column a list shows, share text, flags, country and row names, and whether a breakdown is possible.
import type { ConnectorCapabilities, StatsNumbers } from "./answers.ts";

// ---------------------------------------------------------------------------
// Top lists
// ---------------------------------------------------------------------------

/** The number a list shows: visitors when every row has them, else visits, else views. */
export type ListColumn = "visitors" | "visits" | "pageviews";

export const COLUMN_LABEL: Record<ListColumn, string> = {
  visitors: "Visitors",
  visits: "Visits",
  pageviews: "Views",
};

export function listColumn(rows: StatsNumbers[]): ListColumn {
  if (rows.every((r) => r.visitors !== null)) return "visitors";
  if (rows.every((r) => r.visits !== null)) return "visits";
  return "pageviews";
}

/** "42%", "<1%", "0%". */
export function shareText(share: number): string {
  if (share > 0 && share < 0.5) return "<1%";
  return `${Math.round(share)}%`;
}

/** A two-letter country code's flag, from its regional indicator letters; "" otherwise. */
export function flag(code: string | null): string {
  const cc = code?.slice(0, 2).toUpperCase() ?? "";
  if (!/^[A-Z]{2}$/.test(cc) || (code && code.length > 2 && code[2] !== "-")) return "";
  return String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

let regionNames: Intl.DisplayNames | null | undefined;

/** A country's name from its ISO code (United States for US); the code when unknown. */
export function countryName(code: string, locale?: string): string {
  try {
    if (locale) return new Intl.DisplayNames([locale], { type: "region" }).of(code) ?? code;
    regionNames ??= new Intl.DisplayNames(undefined, { type: "region" });
    return regionNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** A row's name as the list shows it. */
export function rowName(by: string, value: string | null, locale?: string): string {
  if (value === null || value === "") return by === "referrer" ? "(none)" : "Unknown";
  if (by === "country" && /^[A-Za-z]{2}$/.test(value))
    return countryName(value.toUpperCase(), locale);
  return value;
}

/** Whether a connector can answer a breakdown at all (raw days, or one of its stored totals). */
export function canBreakdown(caps: ConnectorCapabilities | undefined, by: string): boolean {
  if (!caps) return true;
  if (caps.raw?.breakdowns.includes(by)) return true;
  return !!caps.totals?.breakdowns.some((b) => b.fields.includes(by));
}
