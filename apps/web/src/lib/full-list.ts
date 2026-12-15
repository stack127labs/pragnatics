// The rules of the Full list (components/dashboard/FullList.tsx), kept apart
// so they can be tested: which column is the main one, which columns show,
// sorting and searching (the showcase does them in memory; a real page does
// them on the server with the same rules), the share text and the footer.
// The bar, the share's maths and the value text are Top list's
// (lib/top-list.ts).

import { duration, fullNumber } from "./analytics.ts";
import { shownName } from "./page-name.ts";
import { valueText } from "./top-list.ts";

/** A value column. The name column is always there and is not one of these. */
export interface FullListColumn {
  id: string;
  /** The header: "Visitors", "Bounce rate". */
  label: string;
  /** For the phone's sort chips and the small line under the name ("50% bounce"). Default: `label`. */
  shortLabel?: string;
  /** Writes a value. Default: Top list's (exact with separators, 1M and up short). */
  format?: (value: number) => string;
  /** The column the bar and the share are of. Default: the first column. */
  main?: boolean;
  /** Marked "≥" on rows with `atLeast` (counts that are at least this, not rates). */
  atLeast?: boolean;
}

/** What the rules need from a row. A null value: the connector didn't give one. */
export interface Valued {
  name: string;
  values: Record<string, number | null | undefined>;
  /** The real numbers are at least these: the `atLeast` columns get "≥". */
  atLeast?: boolean;
}

/** The id the name column sorts by. */
export const NAME_SORT = "name";

export type SortDir = "asc" | "desc";
export interface FullListSort {
  /** A column's id, or "name". */
  by: string;
  dir: SortDir;
}

/** The page size the showcase loads by; real pages pick their own. */
export const PAGE_SIZE = 50;

/** The main column: the one marked `main`, else the first. Undefined with none. */
export function mainColumn<C extends FullListColumn>(columns: C[]): C | undefined {
  return columns.find((c) => c.main) ?? columns[0];
}

/** The columns that show: all but the hidden ones. The main column always shows. */
export function visibleColumns<C extends FullListColumn>(columns: C[], hidden: string[] = []): C[] {
  const main = mainColumn(columns);
  return columns.filter((c) => c === main || !hidden.includes(c.id));
}

/** A row's value in a column: a finite number, else null. */
export function cellValue(row: Valued, id: string): number | null {
  const v = row.values[id];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * The next sort after clicking a header: the same column flips; another
 * column starts biggest first (the name column starts A to Z).
 */
export function nextSort(current: FullListSort, by: string): FullListSort {
  if (current.by === by) return { by, dir: current.dir === "desc" ? "asc" : "desc" };
  return { by, dir: by === NAME_SORT ? "asc" : "desc" };
}

/**
 * Sorted by a column (or the name). Rows with no value go last whichever the
 * direction; ties keep the order they came in.
 */
export function sortFullRows<T extends Valued>(rows: T[], sort: FullListSort): T[] {
  const sign = sort.dir === "asc" ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      if (sort.by === NAME_SORT) {
        return (
          sign * a.row.name.localeCompare(b.row.name, "en", { sensitivity: "base" }) || a.i - b.i
        );
      }
      const av = cellValue(a.row, sort.by);
      const bv = cellValue(b.row, sort.by);
      if (av === null && bv === null) return a.i - b.i;
      if (av === null) return 1;
      if (bv === null) return -1;
      return sign * (av - bv) || a.i - b.i;
    })
    .map((x) => x.row);
}

/** The rows whose name has the search in it, any case. Blank search: all. */
export function searchRows<T extends Valued>(rows: T[], search: string): T[] {
  const q = search.trim().toLowerCase();
  if (!q) return rows;
  // As stored (`/99%20nights`) or as shown (`/99 nights`).
  return rows.filter(
    (r) => r.name.toLowerCase().includes(q) || shownName(r.name).toLowerCase().includes(q),
  );
}

/** A column's value as text; null is "—". "≥" first when the row's number is at least this. */
export function cellText(column: FullListColumn, value: number | null, atLeast = false): string {
  if (value === null) return "—";
  return `${atLeast && column.atLeast ? "≥" : ""}${(column.format ?? valueText)(value)}`;
}

/**
 * What a Full list's shares are of: `mainTotal` when given (the whole list's
 * total; 0 means no shares); else the rows' sum, but only once every row is
 * loaded. A part's sum would make each share too big, and change as more
 * rows load: no shares then (0).
 */
export function fullListTotal(
  rows: Valued[],
  main: FullListColumn | undefined,
  mainTotal?: number | null,
  hasMore = false,
): number {
  if (typeof mainTotal === "number" && Number.isFinite(mainTotal)) return Math.max(0, mainTotal);
  if (hasMore || !main) return 0;
  return rows.reduce((s, r) => s + Math.max(0, cellValue(r, main.id) ?? 0), 0);
}

/** Whether a row's main value is only a lower bound ("≥"): it gets no share, which would be a guess. */
export const lowerBound = (row: Valued, main: FullListColumn | undefined) =>
  !!row.atLeast && !!main?.atLeast;

/** A share to one decimal: "54.2%", "1.9%", "<0.1%", "0%". */
export function shareTextExact(share: number): string {
  if (share > 0 && share < 0.05) return "<0.1%";
  return `${share.toFixed(1)}%`;
}

/**
 * Whether scrolling near the bottom asks for the next rows: only while there
 * are more, nothing is loading and the last try didn't fail (a failed page
 * waits for Retry instead of asking again and again).
 */
export function autoLoadMore(s: {
  hasMore: boolean;
  loadingMore: boolean;
  loading: boolean;
  moreFailed: boolean;
}): boolean {
  return s.hasMore && !s.loadingMore && !s.loading && !s.moreFailed;
}

/** The footer: "50 of 214"; "50" when the total isn't known. */
export function countText(shown: number, total?: number | null): string {
  if (typeof total !== "number" || !Number.isFinite(total)) return fullNumber(shown);
  return `${fullNumber(shown)} of ${fullNumber(Math.max(shown, total))}`;
}

/** The phone's small line under the name: "50% bounce · 3m 52s duration". */
export function detailText(row: Valued, columns: FullListColumn[]): string {
  return columns
    .map(
      (c) =>
        `${cellText(c, cellValue(row, c.id), row.atLeast)} ${(c.shortLabel ?? c.label).toLowerCase()}`,
    )
    .join(" · ");
}

/** Common formats for value columns. */
export const formats = {
  percent: (v: number) => `${Math.round(v)}%`,
  duration,
};

/**
 * The Full list's next page, from its infinite query. A page that failed
 * stops the loading on scroll (it would ask again and again) and keeps the
 * rows loaded; `moreError` is then the reason, shown with Retry under them.
 */
export function nextPageState(q: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isFetchNextPageError: boolean;
  error: unknown;
}): { hasMore: boolean; loadingMore: boolean; moreError: unknown } {
  const failed = q.isFetchNextPageError && !q.isFetchingNextPage;
  return {
    hasMore: q.hasNextPage,
    loadingMore: q.isFetchingNextPage,
    moreError: failed ? (q.error ?? new Error("The next rows didn't load.")) : undefined,
  };
}
