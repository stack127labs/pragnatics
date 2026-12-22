import type { TotalsNumber } from "@pragnatics/analytics";
import { type SQL, sql } from "drizzle-orm";
import { checkFilters, type Filter, type FilterField, OTHER_PAGE_KEY } from "../filters.ts";
import { filterGroupRefs } from "../group-tables.ts";
import { checkMetricFilters, type MetricFilter, metricFiltersSql } from "../metric-filters.ts";
import { addDays } from "../range.ts";
import type { StatsQuery, StatsStores } from "../stats.ts";
import {
  type Breakdown,
  cannotAnswerError,
  choose,
  numbersOf,
  type PeriodKind,
} from "./breakdowns.ts";
import type { Totals } from "./question.ts";
import { counted, cutDays } from "./rows.ts";
import { sumsSql, unreadEventDays } from "./sums.ts";
import type { TotalsTopQuery } from "./top.ts";
import { periodVisitorsSql, type StalePeriod, stalePeriods } from "./visitors.ts";

/**
 * A totals part's values for ranking a mixed range in one query (mixed.ts,
 * mixedTop), with the same columns as rawRankSource: each value's numbers as
 * totalsTop's rows give them (null when the breakdown lacks one), visitors
 * only when exact. Throws a plain Error, as totalsTop, when the totals days
 * cannot answer the question.
 */
export async function totalsRankSource(s: StatsStores, q: TotalsTopQuery, t: Totals) {
  const filters = q.filters ?? [];
  checkFilters(filters);
  const having = q.having ?? [];
  checkMetricFilters(having);
  if (q.by === "property")
    throw new Error(
      "This connector's days are totals per day, with no event properties, so there is no property breakdown. by=event lists event counts by name.",
    );
  if (q.by === "group") throw new Error("No ranking source by group");
  const by = q.by;
  const b = choose(t, [...filters.map((f) => f.field), by]);
  const unread = await unreadEventDays(s, t, b);
  const has = numbersOf(t.profile, b);
  const plain = (col: string) => (t.keptFrom ? `nullif(${col}, '')` : col);
  const field = sql.raw(plain(b.fields[by] as string));
  const key = { fields: [by], key: (k: PeriodKind) => plain(k.fields[by] as string) };
  const stale = await stalePeriods(s, t.connector.id, t.range.start, addDays(t.range.start, 1));
  const missingMetrics: MetricFilter["metric"][] = [];
  if (!has.has("visitors")) missingMetrics.push("visitors");
  if (!has.has("pageviews")) missingMetrics.push("pageviews");
  if (!has.has("visits")) missingMetrics.push("visits");
  if (!has.has("engaged_visits") || !has.has("visits")) missingMetrics.push("bounceRate");
  if (!has.has("visit_seconds") || !has.has("visits")) missingMetrics.push("avgVisitDuration");
  const query = sql`select x.key, case when x.v_lo = x.v_hi then x.v_lo end as visitors,
      x.m_visits as visits, x.m_pageviews as pageviews, x.m_events as events,
      x.m_engaged as engaged, x.m_duration as totaltime, null::float8 as entries,
      null::float8 as exits, x.m_new_visitors as new_visitors, x.m_key_events as key_events,
      x.m_revenue as revenue, x.is_split as is_split
    from (${totalsRankSql(t, b, filters, field, key, unread, has, stale)}) x`;
  return {
    sql: query,
    groups: t.groups,
    preview: t.preview,
    metricPages: t.metricPages,
    missingMetrics,
  };
}

/**
 * Page keys matching whole-dashboard performance filters (`metricFilters`) on
 * totals days. Refuses cleanly when a requested metric is not exact on these days.
 */
export async function totalsMatchingPages(
  s: StatsStores,
  q: StatsQuery,
  t: Totals,
  metricFilters: readonly MetricFilter[],
): Promise<string[]> {
  checkMetricFilters(metricFilters);
  const filters = q.filters ?? [];
  checkFilters(filters);
  const b = choose(t, [...filters.map((f) => f.field), "page"]);
  const has = numbersOf(t.profile, b);
  const plain = (col: string) => (t.keptFrom ? `nullif(${col}, '')` : col);
  const field = sql.raw(plain(b.fields.page as string));
  const key = {
    fields: ["page" as const],
    key: (k: PeriodKind) => plain(k.fields.page as string),
  };
  const stale = await stalePeriods(s, t.connector.id, t.range.start, addDays(t.range.start, 1));
  for (const f of metricFilters) {
    if (f.metric === "visitors") {
      const oneDay = addDays(t.range.start, 1) === t.range.end;
      const hasPeriod =
        oneDay ||
        periodVisitorsSql(t, b, filters, [{ id: "0", ...t.range }], key, undefined, stale) !== null;
      if (!has.has("visitors") || !hasPeriod || cutDays(t))
        throw cannotAnswerError(
          "Daily totals don't have exact per-page visitors for these days. Pick one day, week or month, or filter by views or visits.",
          "Per-page visitors on daily totals are only exact for a single day, stored week or calendar month.",
        );
    }
    if (f.metric === "pageviews" && !has.has("pageviews"))
      throw cannotAnswerError(
        "These daily totals don't have pageviews per page.",
        "The stored page breakdown lacks pageviews.",
      );
    if (f.metric === "visits" && !has.has("visits"))
      throw cannotAnswerError(
        "These daily totals don't have visits per page.",
        "The stored page breakdown lacks visits.",
      );
    if (f.metric === "bounceRate" && (!has.has("engaged_visits") || !has.has("visits")))
      throw cannotAnswerError(
        "These daily totals don't have bounce rate per page.",
        "The stored page breakdown lacks engaged visits.",
      );
    if (f.metric === "avgVisitDuration" && (!has.has("visit_seconds") || !has.has("visits")))
      throw cannotAnswerError(
        "These daily totals don't have visit duration per page.",
        "The stored page breakdown lacks visit duration.",
      );
  }
  const unread = await unreadEventDays(s, t, b);
  const wantsVisitors = metricFilters.some((f) => f.metric === "visitors");
  const wantsVisitMetric = metricFilters.some(
    (f) => f.metric === "visits" || f.metric === "bounceRate" || f.metric === "avgVisitDuration",
  );
  const rows = await counted<{
    key: string | null;
    matched: boolean;
    inexact_visitors: boolean;
    split_visits: boolean;
  }>(
    s,
    t,
    sql`select x.key,
        (${metricFiltersSql(metricFilters, (f) => totalsSortSql(f, has))}) as matched,
        (x.v_lo is distinct from x.v_hi or x.v_hi is null) as inexact_visitors,
        x.is_split as split_visits
      from (${totalsRankSql(t, b, filters, field, key, unread, has, stale)}) x
      where x.key is not null and x.key <> ${OTHER_PAGE_KEY}
        and (
          (${metricFiltersSql(metricFilters, (f) => totalsSortSql(f, has))})
          ${wantsVisitors ? sql`or (x.v_lo is distinct from x.v_hi or x.v_hi is null)` : sql``}
          ${wantsVisitMetric ? sql`or x.is_split` : sql``}
        )`,
    filterGroupRefs(filters),
  );
  if (wantsVisitors && rows.some((r) => r.inexact_visitors))
    throw cannotAnswerError(
      "Daily totals don't have exact per-page visitors for these days. Pick one day, week or month, or filter by views or visits.",
      "Some pages only have visitor ranges on these daily totals.",
    );
  if (wantsVisitMetric && rows.some((r) => r.split_visits))
    throw cannotAnswerError(
      "Visits aren't exact here because daily totals count multi-page visits on each page. Filter by views instead.",
      "Multiple rows matched per page on a day, so visits, bounce rate and visit duration are ranges or unavailable.",
    );
  return rows
    .filter((r) => r.matched)
    .map((r) => r.key)
    .filter((k): k is string => k !== null);
}

/**
 * totalsTop's ranking: each value's numbers in the asked days (sums), with
 * its stored period visitors (periodVisitors), as toRow reads them. Unread
 * events days make every number but visitors unknown, as readOr does.
 */
export function totalsRankSql(
  t: Totals,
  b: Breakdown,
  filters: Filter[],
  field: SQL,
  by: { fields: FilterField[]; key: (kind: PeriodKind) => string },
  unread: string[],
  has: Set<TotalsNumber>,
  stale: StalePeriod,
) {
  const unknown = unread.some((d) => d >= t.range.start && d < t.range.end);
  const asked = { ...t, prev: null };
  const pv = periodVisitorsSql(t, b, filters, [{ id: "0", ...t.range }], by, undefined, stale);
  // Visits of rows of several pages together are not exact (TOTALS_NOTES.split).
  const SHARED = new Set<TotalsNumber>([
    "visits",
    "engaged_visits",
    "visit_seconds",
    "new_visitors",
  ]);
  const num = (n: TotalsNumber, col: string) =>
    sql.raw(
      has.has(n) && !unknown
        ? SHARED.has(n)
          ? `case when s.split then null else s.${col} end`
          : `s.${col}`
        : "null::float8",
    );
  const lo = sql.raw(unknown ? "0" : `coalesce(s."atLeast", 0)`);
  const hi = sql.raw(unknown ? "null::float8" : `s."atMost"`);
  return sql`
    select s.key, s.pageviews, s.visits, s.events, coalesce(s.split, false) as is_split,
      ${num("visits", "visits")} as m_visits, ${num("pageviews", "pageviews")} as m_pageviews,
      ${num("engaged_visits", "engaged")} as m_engaged,
      ${num("visit_seconds", "duration")} as m_duration,
      ${num("events", "events")} as m_events,
      ${num("new_visitors", '"newVisitors"')} as m_new_visitors,
      ${num("key_events", '"keyEvents"')} as m_key_events, ${num("revenue", "revenue")} as m_revenue,
      ${pv ? sql`case when pv.id is not null then pv.lo else ${lo} end` : lo} as v_lo,
      ${pv ? sql`case when pv.id is not null then pv.hi else ${hi} end` : hi} as v_hi
    from (${sumsSql(asked, b, filters, field)}) s
    ${pv ? sql`left join (${pv}) pv on pv.key is not distinct from s.key::varchar` : sql``}`;
}

/** SQL: a totals top list row's field (toRow's), from totalsRankSql, or null when rows don't have it. */
export function totalsSortSql(field: string, has: Set<TotalsNumber>): SQL | null {
  const engaged = has.has("engaged_visits");
  const rate = (n: string) =>
    sql.raw(
      `case when x.m_engaged is not null and x.m_visits <> 0 then round((${n}) / x.m_visits * 1000) / 10 end`,
    );
  switch (field) {
    case "value":
      return sql.raw("x.key");
    case "visitors":
      return has.has("visitors") ? sql.raw("case when x.v_lo = x.v_hi then x.v_lo end") : null;
    case "visits":
      return sql.raw("x.m_visits");
    case "pageviews":
      return sql.raw("x.m_pageviews");
    case "bounceRate":
      return engaged ? rate("x.m_visits - x.m_engaged") : null;
    case "avgVisitDuration":
      return has.has("visit_seconds")
        ? sql.raw(
            "case when x.m_duration is not null and x.m_visits <> 0 then round(x.m_duration / x.m_visits) end",
          )
        : null;
    case "engagedVisits":
      return engaged ? sql.raw("x.m_engaged") : null;
    case "engagementRate":
      return engaged ? rate("x.m_engaged") : null;
    case "events":
      return has.has("events") ? sql.raw("x.m_events") : null;
    case "newVisitors":
      return sql.raw("x.m_new_visitors");
    case "keyEvents":
      return sql.raw("x.m_key_events");
    case "revenue":
      return sql.raw("x.m_revenue");
    default:
      return null;
  }
}
