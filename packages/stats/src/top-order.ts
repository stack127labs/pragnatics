// Search and sort for top lists: which rows
// to keep and in what order, the same way on raw, totals and mixed days.
// matcher and orderRows do it in JavaScript; matchSql and orderSql do the
// same in the counting copy, so a long list (500,000 pages) is searched,
// sorted and paged there and only the shown rows are read.

import { searchSpellings } from "@pragnatics/core";
import { type SQL, sql } from "drizzle-orm";

/** Longest search text a top list takes. */
export const SEARCH_MAX = 200;

const COMMON = [
  "visitors",
  "visits",
  "pageviews",
  "events",
  "newVisitors",
  "keyEvents",
  "revenue",
] as const;
const VISIT = ["bounceRate", "avgVisitDuration", "engagedVisits", "engagementRate"] as const;

/** The fields a top list by `by` can sort on: its rows' numbers, and `value` (the name). */
export function topSorts(by: string): string[] {
  const numbers: string[] = [...COMMON];
  if (by !== "event" && by !== "property") numbers.push(...VISIT);
  if (by === "page") numbers.push("entries", "exits");
  return ["value", ...numbers];
}

export interface TopOrder {
  /** Kept rows' value contains it (any case). Undefined: every row. */
  search?: string;
  /** The field to sort on. Undefined: the list's own order. */
  sort?: string;
  dir: "asc" | "desc";
}

/** Checks a top list's search, sort and dir. Mistakes are plain Errors (a 400). */
export function topOrder(q: {
  by: string;
  search?: string;
  sort?: string;
  dir?: string;
}): TopOrder {
  const search = q.search?.trim() || undefined;
  if (search && search.length > SEARCH_MAX)
    throw new Error(`search can be at most ${SEARCH_MAX} characters`);
  const sort = q.sort?.trim() || undefined;
  if (sort && !topSorts(q.by).includes(sort))
    throw new Error(
      `A top list by ${q.by} can't sort by "${sort}". Sort by one of: ${topSorts(q.by).join(", ")}`,
    );
  if (q.dir !== undefined && q.dir !== "asc" && q.dir !== "desc")
    throw new Error('dir must be "asc" or "desc"');
  const dir = (q.dir as "asc" | "desc" | undefined) ?? (sort === "value" ? "asc" : "desc");
  return { search, sort, dir };
}

let regions: Intl.DisplayNames | null = null;

/**
 * The one text order of top lists: ICU's English collation, fixed, so a
 * list's order never depends on the server's language settings (LC_ALL,
 * LANG). SQL sorts with the same collation (`collate en`, localeKey).
 */
export const TEXT_LOCALE = "en";
const collator = new Intl.Collator(TEXT_LOCALE);
/** Compares two texts in the top lists' order (TEXT_LOCALE). */
export const compareText = (a: string, b: string) => collator.compare(a, b);

/**
 * Whether a row's value matches the search: its text, or a country code's
 * English name. `values` (when given) keeps only those exact values.
 */
export function matcher(by: string, search: string | undefined, values?: (string | null)[]) {
  const only = values ? new Set(values) : null;
  if (!search) return only ? (value: string | null) => only.has(value) : () => true;
  const needle = search.toLowerCase();
  // A page key keeps `/99%20nights`: `99 nights` finds it too (searchSpellings).
  const needles = searchSpellings(search);
  return (value: string | null) => {
    if (value === null || (only && !only.has(value))) return false;
    const lower = value.toLowerCase();
    if (needles.some((n) => lower.includes(n))) return true;
    if (by !== "country" || !/^[A-Za-z]{2}$/.test(value)) return false;
    regions ??= new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
    try {
      return (regions.of(value.toUpperCase()) ?? "").toLowerCase().includes(needle);
    } catch {
      return false;
    }
  };
}

/**
 * Rows in the asked order: nulls (and missing numbers) last both ways, ties in
 * the list's own order (`fallback`), so paging stays stable.
 */
export function orderRows<T extends { value: string | null }>(
  rows: T[],
  order: TopOrder,
  fallback: (a: T, b: T) => number,
): T[] {
  const { sort, dir } = order;
  if (!sort) return rows.sort(fallback);
  const sign = dir === "asc" ? 1 : -1;
  const read = (r: T): number | string | null => {
    const v = (r as Record<string, unknown>)[sort];
    return typeof v === "number" || typeof v === "string" ? v : null;
  };
  return rows.sort((a, b) => {
    const x = read(a);
    const y = read(b);
    if (x === null || y === null) return x === y ? fallback(a, b) : x === null ? 1 : -1;
    const by =
      typeof x === "number" && typeof y === "number" ? x - y : compareText(String(x), String(y));
    return by * sign || fallback(a, b);
  });
}

// ---------------------------------------------------------------------------
// The same in SQL (the counting copy, DuckDB)
// ---------------------------------------------------------------------------

/**
 * SQL: JavaScript's toLowerCase of a text. DuckDB's own lower, except for a
 * text with one of the few characters where the two differ (`pragnatics_js_lower`,
 * packages/analytics/src/duck.ts).
 */
export const lowerText = (text: SQL) => sql`pragnatics_js_lower(${text})`;

/**
 * SQL: a key whose order is JavaScript's string order (`<`, by UTF-16 code
 * units), as `[...].sort()` sorts: the text's UTF-8 bytes, except for a text
 * with a character in U+E000–U+FFFF (`pragnatics_js_key`).
 */
export const textKey = (text: SQL) => sql`pragnatics_js_key(${text})`;

/** SQL: compareText's order of String(value) (null reads "null"): the same ICU collation. */
export const localeKey = (value: SQL) =>
  sql`coalesce(${value}, 'null') collate ${sql.raw(TEXT_LOCALE)}`;

/** Country codes whose English name has this (lowercase) text. */
function countriesNamed(needle: string): string[] {
  regions ??= new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  const codes: string[] = [];
  for (let a = 65; a <= 90; a++)
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      try {
        if ((regions.of(code) ?? "").toLowerCase().includes(needle)) codes.push(code);
      } catch {}
    }
  return codes;
}

/**
 * SQL: `lowered` (text already lowercased) holds the search in any
 * spelling a stored page key may hold it (searchSpellings): `99 nights`
 * finds `/99%20nights`.
 */
export const holdsSearch = (lowered: SQL, search: string) =>
  sql`(${sql.join(
    searchSpellings(search).map((n) => sql`strpos(${lowered}, ${n}) > 0`),
    sql` or `,
  )})`;

/** SQL: matcher's test of the row value `value`. */
export function matchSql(
  by: string,
  search: string | undefined,
  values: (string | null)[] | undefined,
  value: SQL,
): SQL {
  const parts: SQL[] = [];
  if (values) {
    const named = values.filter((v): v is string => v !== null);
    parts.push(
      sql`(${
        named.length
          ? sql`${value} in (${sql.join(
              named.map((v) => sql`${v}`),
              sql`, `,
            )})`
          : sql`false`
      }${values.includes(null) ? sql` or ${value} is null` : sql``})`,
    );
  }
  if (search) {
    const needle = search.toLowerCase();
    // Half of a character pair can't be sent to the counting copy (nor is it a search).
    if (/\p{Cs}/u.test(needle)) return sql`false`;
    const codes = by === "country" ? countriesNamed(needle) : [];
    const named = codes.length
      ? sql` or (length(${value}) = 2 and regexp_full_match(${value}, '[A-Za-z]{2}') and upper(${value}) in (${sql.join(
          codes.map((c) => sql`${c}`),
          sql`, `,
        )}))`
      : sql``;
    parts.push(sql`(${value} is not null and (${holdsSearch(lowerText(value), search)}${named}))`);
  }
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

/**
 * SQL: orderRows' order, for `order by`. `field` gives the SQL of a row
 * field (null when rows don't have it: every row ties); `fallback` is the
 * list's own order, ending in a unique key so pages never overlap.
 */
export function orderSql(
  order: TopOrder,
  field: (name: string) => SQL | null,
  fallback: SQL[],
): SQL {
  const rest = sql.join(fallback, sql`, `);
  const f = order.sort ? field(order.sort) : null;
  if (!f) return rest;
  const dir = sql.raw(order.dir === "asc" ? "asc" : "desc");
  const by = order.sort === "value" ? sql`${f} collate ${sql.raw(TEXT_LOCALE)}` : f;
  return sql`(${f}) is null, ${by} ${dir}, ${rest}`;
}
