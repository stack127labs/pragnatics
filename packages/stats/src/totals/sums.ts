import { inGroupSql } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { type Filter, notOtherRow } from "../filters.ts";
import type { StatsStores } from "../stats.ts";
import type { Breakdown } from "./breakdowns.ts";
import { inDays, period, type Totals } from "./question.ts";
import { counted, filterAll, known, rowsOf } from "./rows.ts";

// ---------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------

export type Sums = {
  period: number;
  key: string | null;
  visits: number | null;
  pageviews: number | null;
  events: number | null;
  engaged: number | null;
  duration: number | null;
  newVisitors: number | null;
  keyEvents: number | null;
  revenue: number | null;
  /**
   * Visitors: the biggest row of a day (at least), and all rows of every day
   * (at most; null when a row's visitors are unknown).
   */
  atLeast: number | null;
  atMost: number | null;
  /**
   * Some day added rows of several pages (or events): a visit can be in
   * more than one, so visits is at most, and visitsAtLeast is the biggest
   * row of each day, added up.
   */
  split: boolean | null;
  visitsAtLeast: number | null;
};
const SUMS_OF = [
  known("visits", "visits"),
  known("pageviews", "pageviews"),
  known("events", "events"),
  known("engaged_visits", "engaged"),
  known("visit_seconds", "duration"),
  known("new_visitors", "new_visitors"),
  known("key_events", "key_events"),
  known("revenue", "revenue"),
  "max(visitors)::float8 as day_min",
  known("visitors", "day_max"),
  "max(visits)::float8 as visits_max",
];

/**
 * The column whose values can share visits: a visit is in the row of every
 * page (or event) it had, so rows of two values on one day can count it twice.
 */
const sharedCol = (b: Breakdown) =>
  b.kind === "page" || b.kind === "page_split" ? "path" : b.kind === "event" ? "event" : null;

/**
 * A day's numbers of a breakdown's rows (`r` the rows' alias, or none). With
 * hours (hourRowsOf), a cut day's part has no visitors but at most its whole
 * day's (`visitors_hi`): the upper bound adds those.
 */
const sumsOf = (b: Breakdown, r = "", hourly = false) => {
  const col = sharedCol(b);
  return sql.raw(
    [
      ...SUMS_OF.map((x) =>
        hourly && x.endsWith(" as day_max") ? known(`${r}visitors_hi`, "day_max") : x,
      ),
      `${col ? `count(distinct coalesce(${r}${col}, ''))` : "1"} as spread`,
    ].join(", "),
  );
};
const TOTAL = sql.raw(
  [
    known("visits", "visits"),
    known("pageviews", "pageviews"),
    known("events", "events"),
    known("engaged", "engaged"),
    known("duration", "duration"),
    known("new_visitors", '"newVisitors"'),
    known("key_events", '"keyEvents"'),
    known("revenue", "revenue"),
    'max(day_min)::float8 as "atLeast"',
    known("day_max", '"atMost"'),
    "bool_or(spread > 1) as split",
    'sum(visits_max)::float8 as "visitsAtLeast"',
  ].join(", "),
);

/**
 * Numbers per period and `key` (a column, the step, or nothing) from one
 * breakdown, filtered. Visitors are per day: within a day the biggest row is
 * a lower bound and the sum an upper bound; across days the same again.
 */
export async function sums(
  s: StatsStores,
  t: Totals,
  b: Breakdown,
  filters: Filter[],
  key: SQL = sql`null::text`,
  /** More conditions on the breakdown's rows. */
  extra: SQL[] = [],
  /** Whole saved months may come from month rows (rowsOf): not for day or week steps. */
  months = true,
): Promise<Sums[]> {
  return counted<Sums>(s, t, sumsSql(t, b, filters, key, extra, months));
}

/** sums' query: columns period, key and Sums' numbers. */
export function sumsSql(
  t: Totals,
  b: Breakdown,
  filters: Filter[],
  key: SQL,
  extra: SQL[] = [],
  months = true,
) {
  const where = [inDays(t), ...filterAll(b, filters, t), ...extra];
  return sql`
    with d as (
      select ${period(t)} as period, ${key} as key, date, ${sumsOf(b, "", !!t.hours)}
      from ${rowsOf(b, t, months)} and ${sql.join(where, sql` and `)}
      group by 1, 2, 3
    )
    select period, key, ${TOTAL} from d group by 1, 2`;
}

/** Numbers of a range that cannot be known: every one null. */
export const UNKNOWN: Omit<Sums, "period" | "key"> = {
  visits: null,
  pageviews: null,
  events: null,
  engaged: null,
  duration: null,
  newVisitors: null,
  keyEvents: null,
  revenue: null,
  atLeast: null,
  atMost: null,
  split: null,
  visitsAtLeast: null,
};

/**
 * Days of the asked (or compared) days whose events report is not read yet.
 * A day's events (totals_days) are null exactly until that report has stored
 * every event name of the day, so until then the events breakdown has only
 * some names, or none. Numbers from the events breakdown for a range with
 * such a day are unknown (null), never 0 or a partial sum. Other breakdowns: none.
 */
export async function unreadEventDays(s: StatsStores, t: Totals, b: Breakdown): Promise<string[]> {
  if (b.kind !== "event") return [];
  return (
    await counted<{ day: string }>(
      s,
      t,
      sql`select date::varchar as day from totals_days where ${inDays(t)} and events is null`,
      false,
    )
  ).map((r) => r.day);
}

/** The row's numbers, or all unknown when an unread events day is in [start, end). */
export const readOr = <T extends Sums | undefined>(
  r: T,
  unread: string[],
  start: string,
  end: string,
  period = 0,
): Sums | T =>
  unread.some((d) => d >= start && d < end) ? { period, key: r?.key ?? null, ...UNKNOWN } : r;

/** Page groups: a row counts in every group its page key is in. */
export async function groupSums(s: StatsStores, t: Totals, b: Breakdown, filters: Filter[]) {
  const col = b.fields.group as string;
  const where = [inDays(t, "r.date"), ...filterAll(b, filters, t, "r")];
  return counted<Sums>(
    s,
    t,
    sql`
    with r as (select * from ${rowsOf(b, t)}),
    d as (
      select ${t.prev ? sql`(case when r.date >= ${t.range.start}::date then 0 else 1 end)` : sql`0`} as period,
        g.name as key, r.date, ${sumsOf(b, "r.", !!t.hours)}
      from r
      join page_groups g on g.project_id = ${t.projectId} and ${inGroupRow(sql.raw(`r.${col}`))}
      where ${sql.join(where, sql` and `)}
      group by 1, 2, 3
    )
    select period, key, ${TOTAL} from d group by 1, 2`,
    true,
  );
}

/** Whether a page key is in the group `g` (@pragnatics/db page-groups.ts). An (other) row is in none. */
const inGroupRow = (pageKey: SQL) =>
  sql`(${notOtherRow(pageKey)} and ${inGroupSql(pageKey, sql.raw("g.id"))})`;
