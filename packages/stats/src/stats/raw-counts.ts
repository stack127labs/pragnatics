// Counts raw rows per period and key: the counting SQL, a top list's ranked rows, and counts turned into metrics.
import { type SQL, sql } from "drizzle-orm";
import { column, type Filter, type FilterField, inList, whereFilters } from "../filters.ts";
import { metricFiltersSql, needsFullMetrics } from "../metric-filters.ts";
import type { Metrics } from "./answer.ts";
import { type TopQuery, VISIT_METRICS_BY } from "./breakdowns.ts";
import type { StatsStores } from "./question.ts";
import {
  context,
  counted,
  inRanges,
  joins,
  newVisitorParts,
  notBot,
  onlyKeys,
  period,
  usesGroups,
} from "./raw-rows.ts";
import type { Resolved } from "./resolve.ts";

/** SQL selecting page_key values matching whole-dashboard performance filters in the asked range. */
export function metricPagesSubquery(r: Resolved): SQL {
  const asked: Resolved = {
    ...r,
    prev: null,
    prevFrom: null,
    prevTo: null,
    metricFilters: [],
    metricPages: undefined,
    metricPagesCte: undefined,
  };
  const { source } = rawRanked(
    asked,
    { projectId: r.projectId, by: "page", filters: r.allFilters },
    r.allFilters,
    false,
    needsFullMetrics(r.metricFilters),
  );
  const cond = metricFiltersSql(r.metricFilters, (f) => rawSortSql(f, "page", asked.has, false));
  return sql`select x.key as page_key from (${source}) x where x.key is not null and ${cond}`;
}

/** SQL condition restricting rows to pages matching whole-dashboard performance filters. */
export function pageScopeSql(r: Resolved, alias: "p" | "e"): SQL {
  const col = sql.raw(`${alias}.page_key`);
  if (r.metricPagesCte) return sql`${col} in (select page_key from _metric_pages)`;
  if (r.metricPages !== undefined)
    return r.metricPages.length ? sql`${col} in (select page_key from metric_pages)` : sql`false`;
  if (!r.metricFilters.length) return sql`true`;
  return sql`${col} in (${metricPagesSubquery(r)})`;
}

/**
 * Pageviews that match the filters, with extra columns. `uses` names the
 * breakdown fields the extra columns read.
 */
export function views(
  r: Resolved,
  filters: Filter[],
  extra: SQL = sql``,
  uses: string[] = [],
  join: SQL = sql``,
) {
  return sql`select p.visit_id, p.visitor_id, p.viewed_at, ${period("p.viewed_at", r)} as period ${extra}
    from pageviews p ${joins("p", filters, uses)} ${join}
    where ${inRanges("p.viewed_at", r)}
      and ${notBot(r, "p")}
      and ${pageScopeSql(r, "p")}
      and ${whereFilters(filters, "pageview", context(r))}`;
}

/** Custom events that match the filters. */
export function customEvents(
  r: Resolved,
  filters: Filter[],
  extra: SQL = sql``,
  uses: string[] = [],
) {
  return sql`select e.id, e.visit_id, e.visitor_id, e.occurred_at, ${period("e.occurred_at", r)} as period ${extra}
    from events e ${joins("e", filters, uses)}
    where ${inRanges("e.occurred_at", r)}
      and not e.engagement_only and ${notBot(r, "e")} and ${pageScopeSql(r, "e")} and ${whereFilters(filters, "event", context(r))}`;
}

export type Counts = {
  period: number;
  key: string | null;
  visitors: number;
  visits: number;
  pageviews: number;
  bounces: number;
  totaltime: number;
  events: number;
  entries?: number;
  exits?: number;
  new_visitors?: number;
  key_events?: number;
  revenue?: number;
};

/**
 * Counts per period and per `key`, a column of the views (for example the
 * chart step or a breakdown value). Visit time is counted per visit and
 * visitor pair within each key, first to last activity: the matching
 * pageviews and, with `activity`, the visit's events in the same key (or
 * their engagement pings' visible time, when longer).
 * A bounce is a visit that is not
 * engaged (visits.engaged). `events` adds custom event counts (with key
 * events and revenue), keyed by `events.key`; `entries` adds visits that
 * started or ended on the key (for pages).
 */
export async function count(s: StatsStores, r: Resolved, filters: Filter[], key: CountKey) {
  return counted<Counts>(s, r, countSql(r, filters, key), usesGroups(filters));
}

/** What count counts by. */
type CountKey = {
  views: SQL;
  uses?: string[];
  events?: { key: SQL; uses?: string[] };
  /** The key of an event, for visit time; `events` when not given. */
  activity?: { key: SQL; uses?: string[] };
  entries?: boolean;
  /** Turns the grouped key into its label, once per group instead of once per row. */
  format?: (key: SQL) => SQL;
  /** Count only these keys (a top list's shown rows). */
  only?: (string | null)[];
  /**
   * The key of a visitor's first seen time, when the key is a time step:
   * a new visitor is first seen in the same step. Otherwise in the period.
   */
  firstSeenKey?: (col: string) => SQL;
};

/** count's query: columns period, key and Counts' numbers. */
function countSql(r: Resolved, filters: Filter[], key: CountKey): SQL {
  const uses = key.uses ?? [];
  const activity = key.activity ?? key.events;
  // Entries and exits read only the visits that start or end on the counted
  // pages: joining every visit was most of a long range's time.
  const shown = key.only?.filter((k): k is string => k !== null);
  const entryJoin = key.entries
    ? sql`left join (select id, entry_page_key, exit_page_key from visits${
        shown
          ? sql` where ${inList(sql`entry_page_key`, shown)} or ${inList(sql`exit_page_key`, shown)}`
          : sql``
      }) ve on ve.id = p.visit_id`
    : sql``;
  const entryCols = key.entries
    ? sql`, coalesce(ve.entry_page_key = p.page_key, false) as is_entry,
        coalesce(ve.exit_page_key = p.page_key, false) as is_exit`
    : sql``;
  // Whether the visit was engaged: its bounce is the visit's, not the filtered pageviews'.
  const engagedJoin = sql` left join (select id as engaged_visit, engaged from visits) vg on vg.engaged_visit = p.visit_id`;
  const { join: newJoin, col: newCol } = newVisitorParts(
    r,
    key.firstSeenKey ? sql` and ${key.firstSeenKey("vn.first_seen_at")} = ${key.views}` : sql``,
  );
  const pairEntries = key.entries
    ? sql`, bool_or(is_entry) as is_entry, bool_or(is_exit) as is_exit`
    : sql``;
  const totalEntries = key.entries
    ? sql`(count(distinct visit_id) filter (where is_entry))::float8 as entries,
        (count(distinct visit_id) filter (where is_exit))::float8 as exits`
    : sql`0::float8 as entries, 0::float8 as exits`;
  const useMpCte = r.metricFilters.length > 0 && r.metricPages === undefined && !r.metricPagesCte;
  const scoped = useMpCte ? { ...r, metricPagesCte: true as const } : r;
  const events = key.events
    ? sql`union all
      select period, key, 0, 0, 0, 0, 0, count(*)::float8, 0, 0, 0,
        (count(*) filter (where is_key_event))::float8, coalesce(sum(revenue), 0)::float8
      from (${customEvents(scoped, filters, sql`, ${key.events.key} as key, e.is_key_event, e.revenue`, key.events.uses)}) ev
      group by period, key`
    : sql``;
  // Limiting to some keys filters on the key itself, so each key's counts stay the same.
  const restrict = key.only ? onlyKeys(key.views, key.only) : sql``;
  const query = sql`
    with ${useMpCte ? sql`_metric_pages as materialized (${metricPagesSubquery(r)}), ` : sql``}v as (${views(
      scoped,
      filters,
      sql`, ${key.views} as key ${entryCols}, coalesce(vg.engaged, false) as engaged ${newCol}`,
      uses,
      sql`${entryJoin}${engagedJoin}${newJoin}`,
    )}${restrict}),
    viewed as (
      select period, key, visit_id, visitor_id, count(*) as views,
        min(viewed_at) as first_at, max(viewed_at) as last_at,
        bool_or(engaged) as engaged ${r.has.newVisitors ? sql`, bool_or(is_new) as is_new` : sql``} ${pairEntries}
      from v group by period, key, visit_id, visitor_id
    )${activity ? sql`, activity as (${activityTimes(scoped, filters, activity)})` : sql``},
    pairs as (
      select vw.*,
        ${
          // As visits.duration_seconds (visit-summary.ts): first to last
          // activity, or the engagement pings' visible time when longer
          // (bounded to wall + 5 s against forged pings or side-by-side tabs).
          activity
            ? (
                () => {
                  const wall = sql`(epoch_us(greatest(vw.last_at, coalesce(t.last_at, vw.last_at)))
          - epoch_us(least(vw.first_at, coalesce(t.first_at, vw.first_at)))) // 1000000`;
                  return sql`greatest(${wall},
          least((coalesce(t.engaged_ms, 0) // 1000)::bigint, (${wall}) + 5))`;
                }
              )()
            : sql`(epoch_us(vw.last_at) - epoch_us(vw.first_at)) // 1000000`
        } as seconds
      from viewed vw ${
        activity
          ? sql`left join activity t on t.period = vw.period and t.key is not distinct from vw.key
        and t.visit_id = vw.visit_id and t.visitor_id = vw.visitor_id`
          : sql``
      }
    ), rows as (
      select period, key, count(distinct visitor_id)::float8 as visitors,
        count(distinct visit_id)::float8 as visits, sum(views)::float8 as pageviews,
        (count(distinct visit_id) filter (where not engaged))::float8 as bounces,
        coalesce(sum(seconds), 0)::float8 as totaltime, 0::float8 as events, ${totalEntries},
        ${r.has.newVisitors ? sql`(count(distinct visitor_id) filter (where is_new))::float8` : sql`0::float8`} as new_visitors,
        0::float8 as key_events, 0::float8 as revenue
      from pairs
      group by period, key
      ${events}
    )
    select period, ${key.format ? key.format(sql`k`) : sql`k`} as key, visitors, visits, pageviews,
      bounces, totaltime, events, entries, exits, new_visitors, key_events, revenue
    from (
      select period, key as k, sum(visitors) as visitors, sum(visits) as visits, sum(pageviews) as pageviews,
        sum(bounces) as bounces, sum(totaltime) as totaltime, sum(events) as events,
        sum(entries) as entries, sum(exits) as exits, sum(new_visitors) as new_visitors,
        sum(key_events) as key_events, sum(revenue) as revenue
      from rows group by period, key
    ) t
  `;
  return query;
}

/**
 * First and last event per period, key, visit and visitor, for visit time:
 * every event of the visit (engagement-only ones too, as visits.duration_seconds
 * counts them), with the filters except event and property, which choose
 * visits and are already applied to the pageviews. `engaged_ms`: the visible
 * time of the tag's engagement pings among them (null without any).
 */
function activityTimes(r: Resolved, filters: Filter[], key: { key: SQL; uses?: string[] }) {
  const kept = filters.filter((f) => f.field !== "event" && f.field !== "property");
  return sql`
      select ${period("e.occurred_at", r)} as period, ${key.key} as key, e.visit_id, e.visitor_id,
        min(e.occurred_at) as first_at, max(e.occurred_at) as last_at,
        sum(e.engagement_ms) as engaged_ms
      from events e ${joins("e", kept, key.uses)}
      where ${inRanges("e.occurred_at", r)} and ${notBot(r, "e")} and ${pageScopeSql(r, "e")} and ${whereFilters(kept, "event", context(r))}
      group by 1, 2, 3, 4`;
}

export function metrics(c: Counts | undefined, has: Resolved["has"]): Metrics {
  const visits = c?.visits ?? 0;
  const ratio = (n: number, digits: number) =>
    visits ? Math.round((n / visits) * 10 ** digits) / 10 ** digits : null;
  const rate = (n: number) => (visits ? Math.round((n / visits) * 1000) / 10 : null);
  const bounces = c?.bounces ?? 0;
  return {
    visitors: c?.visitors ?? 0,
    visits,
    pageviews: c?.pageviews ?? 0,
    pagesPerVisit: ratio(c?.pageviews ?? 0, 2),
    bounceRate: rate(bounces),
    avgVisitDuration: ratio(c?.totaltime ?? 0, 0),
    events: c?.events ?? 0,
    engagedVisits: visits - bounces,
    engagementRate: rate(visits - bounces),
    newVisitors: has.newVisitors ? (c?.new_visitors ?? 0) : null,
    keyEvents: has.keyEvents ? (c?.key_events ?? 0) : null,
    revenue: has.revenue ? (c?.revenue ?? 0) : null,
  };
}

/**
 * topList's ranking on raw days: every value of the breakdown with its
 * visitors and pageviews in the asked period (`ranked`), and with `full`
 * every other number too (columns key, visitors, pageviews, visits,
 * bounces, totaltime, entries, exits, new_visitors, key_events, revenue).
 * `what` is how count counts the shown rows.
 */
export function rawRanked(
  r: Resolved,
  q: TopQuery,
  filters: Filter[],
  eventsByKey: boolean,
  full: boolean,
) {
  const keyCol = column(q.by as FilterField, "pageview", context(r));
  const ranked = sql`select key, count(distinct visitor_id)::float8 as visitors, count(*)::float8 as pageviews
        from (${views(r, filters, sql`, ${keyCol} as key`, [q.by])}${q.values ? onlyKeys(keyCol, q.values) : sql``}) v
        where period = 0 group by key`;
  const what = {
    views: keyCol,
    uses: [q.by],
    entries: q.by === "page",
    // Visit time of visit-metric breakdowns runs to the visit's last event (for pages, events on that page).
    ...(VISIT_METRICS_BY.has(q.by)
      ? { activity: { key: column(q.by as FilterField, "event", context(r)), uses: [q.by] } }
      : {}),
    ...(eventsByKey
      ? { events: { key: column(q.by as FilterField, "event", context(r)), uses: [q.by] } }
      : {}),
  };
  const asked = { ...r, prev: null, prevFrom: null, prevTo: null };
  const source = full
    ? sql`select x.key, coalesce(c.visitors, 0) as visitors, coalesce(c.pageviews, 0) as pageviews,
        coalesce(c.visits, 0) as visits, coalesce(c.bounces, 0) as bounces,
        coalesce(c.totaltime, 0) as totaltime, coalesce(c.entries, 0) as entries,
        coalesce(c.exits, 0) as exits, coalesce(c.new_visitors, 0) as new_visitors,
        coalesce(c.key_events, 0) as key_events, coalesce(c.revenue, 0) as revenue
      from (${ranked}) x left join (${countSql(asked, filters, what)}) c
        on c.period = 0 and c.key is not distinct from x.key`
    : ranked;
  return { source, what };
}

/**
 * SQL: a raw top list row's field (toRow's numbers, from the counted
 * columns of topList's ranking), or null when its rows don't have it.
 */
export function rawSortSql(
  field: string,
  by: string,
  has: Resolved["has"],
  eventsByKey: boolean,
): SQL | null {
  const rate = (n: string) =>
    sql.raw(`case when x.visits <> 0 then round((${n}) / x.visits * 1000) / 10 end`);
  const whole = VISIT_METRICS_BY.has(by);
  switch (field) {
    case "value":
      return sql.raw("x.key");
    case "visitors":
    case "pageviews":
    case "visits":
      return sql.raw(`x.${field}`);
    case "bounceRate":
      return whole ? rate("x.bounces") : null;
    case "avgVisitDuration":
      return whole
        ? sql.raw("case when x.visits <> 0 then round(x.totaltime / x.visits) end")
        : null;
    case "engagedVisits":
      return whole ? sql.raw("x.visits - x.bounces") : null;
    case "engagementRate":
      return whole ? rate("x.visits - x.bounces") : null;
    case "entries":
    case "exits":
      return by === "page" ? sql.raw(`x.${field}`) : null;
    case "newVisitors":
      return has.newVisitors ? sql.raw("x.new_visitors") : null;
    case "keyEvents":
      return eventsByKey && has.keyEvents ? sql.raw("x.key_events") : null;
    case "revenue":
      return eventsByKey && has.revenue ? sql.raw("x.revenue") : null;
    default:
      return null;
  }
}
