// The rules of the Top list (components/dashboard/TopList.tsx), kept apart so
// they can be tested: the order, each row's bar and share, the numbers, and
// how many rows show.

import { compactNumber, fullNumber, shareText } from "./analytics.ts";

export { shareText };

/** What the rules need from a row. A null value: the connector didn't give one. */
export interface Ranked {
  name: string;
  value: number | null;
}

/** The rows shown in the card. */
export const DEFAULT_LIMIT = 10;
/** Under this card width the share column is hidden (matches the container query). */
export const NARROW = 360;

/** Biggest first; rows with no value last, in the order they came. */
export function sortRows<T extends Ranked>(rows: T[]): T[] {
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const av = a.row.value;
      const bv = b.row.value;
      if (av === null && bv === null) return a.i - b.i;
      if (av === null) return 1;
      if (bv === null) return -1;
      return bv - av || a.i - b.i;
    })
    .map((x) => x.row);
}

const isNumber = (v: number | null | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v);

/**
 * The total the shares are of: `total` when given (the whole list; 0 means no
 * shares), else the sum of the rows' positive values (a negative value counts
 * as 0, as it does in its own share).
 */
export function listTotal(rows: Ranked[], total?: number | null): number {
  if (isNumber(total)) return Math.max(0, total);
  return rows.reduce((sum, r) => sum + (isNumber(r.value) ? Math.max(0, r.value) : 0), 0);
}

/** The biggest value: the top row, whose bar is full. 0 with none. */
export function topValue(rows: Ranked[]): number {
  return rows.reduce((max, r) => (isNumber(r.value) && r.value > max ? r.value : max), 0);
}

/** A row's share of the total, 0 to 100; null with no value or no total. */
export function shareOf(value: number | null, total: number): number | null {
  if (!isNumber(value) || total <= 0) return null;
  return (Math.max(0, value) / total) * 100;
}

/** The bar's width in % of the row: the value against the top row's. Null: no bar. */
export function barWidth(value: number | null, top: number): number | null {
  if (!isNumber(value) || top <= 0 || value <= 0) return null;
  // A thin sliver still shows for a tiny value next to a huge one.
  return Math.min(100, Math.max(1, (value / top) * 100));
}

/** 3, 2,984, 125,000 exact; 1,000,000 and up short: 12.5M. */
export function valueText(value: number): string {
  return Math.abs(value) >= 1_000_000 ? compactNumber(value) : fullNumber(value);
}

/** The first `limit` rows, and whether there are more. */
export function firstRows<T>(rows: T[], limit = DEFAULT_LIMIT): { shown: T[]; more: boolean } {
  const n = Math.max(1, Math.floor(limit));
  return { shown: rows.slice(0, n), more: rows.length > n };
}

/** A link to another site: opens in a new tab. */
export const isExternal = (href: string) => /^(https?:)?\/\//i.test(href);
