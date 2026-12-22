// The Pages table: page size, pager text, row cells and the notes about pages a network leaves out.
import { fullNumber } from "../analytics.ts";
import type { AdType } from "../api.ts";
import { cents, count, money } from "./money.ts";
import type { AdsNumbers, AdsPageRow } from "./types.ts";

// ---------------------------------------------------------------------------
// The Pages table
// ---------------------------------------------------------------------------

/** Rows per page of the Pages table. */
export const PAGE_SIZE = 20;

/** "1–20 of 214", "21–34 of 34"; "No pages" with none. */
export function pagerText(offset: number, shown: number, total: number): string {
  if (total === 0 || shown === 0) return "No pages";
  return `${fullNumber(offset + 1)}–${fullNumber(offset + shown)} of ${fullNumber(total)}`;
}

/** Table cells from texts: a null text has no cell ("—"). */
export function cellsOf(texts: Record<string, string | null>): Record<string, { text: string }> {
  const out: Record<string, { text: string }> = {};
  for (const [k, v] of Object.entries(texts)) if (v !== null) out[k] = { text: v };
  return out;
}

/** A Pages table row's cells, with "≥" on the counts of a page some days left out. */
export function pageCells(r: AdsPageRow, currency: string | null) {
  const at = (text: string | null) => (text === null ? null : `${r.atLeast ? "≥" : ""}${text}`);
  return cellsOf({
    revenue: at(money(r.revenue, currency)),
    rpm: money(cents(r.rpm), currency),
    pragnaticsRpm: money(cents(r.pragnaticsRpm), currency),
    pageviews: count(r.pageviews),
    impressions: at(count(r.impressions)),
  });
}

/** A connector's part of a page (the page view's By network), as table cells. */
export function partCells(n: AdsNumbers, currency: string | null) {
  const revenue = money(n.revenue, currency);
  return cellsOf({
    revenue: revenue !== null && n.atLeast ? `≥${revenue}` : revenue,
    rpm: money(cents(n.rpm), currency),
    networkPageviews: count(n.networkPageviews),
  });
}

/** What "≥" on page revenue means, for any of the reasons a network's page list can miss a page. */
export const AT_LEAST_PAGES =
  "≥ means the network left some pages out of its page list on a day in this range, so the real amount may be higher.";

/** The Pages card's note, only when a row has "≥". */
export const pagesNote = (rows: AdsPageRow[]) =>
  rows.some((r) => r.atLeast) ? AT_LEAST_PAGES : null;

/** Networks that give revenue per day only: their connectors have no page rows. */
const NO_PAGES: readonly string[] = ["gam", "mgid", "sovrn"];

const NETWORK_NAMES: Partial<Record<string, string>> = {
  gam: "Google Ad Manager",
  mgid: "MGID",
  sovrn: "Sovrn",
};

/** "A", "A and B", "A, B and C". */
const andList = (names: string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * The Pages card's sentence in place of rows when no network in view gives
 * pages ("Google Ad Manager gives revenue per day only, not per page."), else null.
 */
export function perDayOnlyText(types: readonly string[]): string | null {
  if (!types.length || types.some((t) => !NO_PAGES.includes(t))) return null;
  const names = [...new Set(types.map((t) => NETWORK_NAMES[t] ?? t))];
  return `${andList(names)} ${names.length === 1 ? "gives" : "give"} revenue per day only, not per page.`;
}

/**
 * The Pages card's note when some networks in view give pages and some don't:
 * the others' revenue is not in the rows.
 */
export function perDayOnlyNote(types: readonly string[]): string | null {
  const without = [
    ...new Set(types.filter((t) => NO_PAGES.includes(t)).map((t) => NETWORK_NAMES[t] ?? t)),
  ];
  if (!without.length || perDayOnlyText(types)) return null;
  return `${andList(without)} ${without.length === 1 ? "gives" : "give"} revenue per day only, so ${without.length === 1 ? "its" : "their"} revenue isn't in these pages.`;
}

/** The connector types in view, for `tileIds`. */
export const typesOf = (connectors: { type: string }[]): AdType[] =>
  connectors.map((c) => c.type as AdType);
