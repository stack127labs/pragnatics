// Top lists: ranked rows for one breakdown, and one part's ranking source for a mixed range.

import { inGroupSql } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { column, type Filter, type FilterField, propertyValue } from "../filters.ts";
import type { GroupsNeeded, PreviewGroup } from "../group-tables.ts";
import {
  checkMetricFilters,
  type MetricFilter,
  matchesMetricFilters,
  metricFiltersSql,
  needsFullMetrics,
} from "../metric-filters.ts";
import { answerable, joinTop, mixedTop } from "../mixed.ts";
import {
  compareText,
  localeKey,
  matcher,
  matchSql,
  orderRows,
  orderSql,
  topOrder,
} from "../top-order.ts";
import { totalsRankSource, totalsTop } from "../totals.ts";
import { change } from "./answer.ts";
import {
  BREAKDOWNS,
  checkRawHaving,
  type TopList,
  type TopQuery,
  type TopRow,
  VISIT_METRICS_BY,
} from "./breakdowns.ts";
import { prepareMetricFilters } from "./metric-pages.ts";
import type { StatsStores } from "./question.ts";
import {
  type Counts,
  count,
  customEvents,
  metrics,
  rawRanked,
  rawSortSql,
  views,
} from "./raw-counts.ts";
import { context, counted, newVisitorParts, ranges, usesGroups } from "./raw-rows.ts";
import { meta, type Resolved, resolve } from "./resolve.ts";
import { pick, route, separateCompare } from "./route.ts";

/**
 * Ranked rows for one breakdown, sorted by visitors (or by `sort`). Page group
 * rows have the group's ID as `value` and its name as `label`, so links keep
 * working after a rename; `search`, `sort=value` and `values` use the name
 * (values may also be IDs).
 */
export async function top(s: StatsStores, q: TopQuery): Promise<TopList> {
  if (q.by !== "group") return topList(s, q);
  const groups = await s.db.execute<{ id: string; name: string }>(sql`
    select id::text as id, name from page_groups where project_id = ${q.projectId}`);
  const nameOf = new Map(groups.map((g) => [g.id, g.name]));
  const idOf = new Map(groups.map((g) => [g.name, g.id]));
  const values = q.values?.map((v) => (v !== null && nameOf.get(v)) || v);
  const list = await topList(s, { ...q, values });
  return {
    ...list,
    rows: list.rows.map(({ value, ...rest }) => ({
      value: (value !== null && idOf.get(value)) || value,
      label: value ?? undefined,
      ...rest,
    })),
  };
}

/** top, with page group rows by name (the counting copy's key). Parts of mixed ranges use it. */
export async function topList(s: StatsStores, q0: TopQuery): Promise<TopList> {
  if (!BREAKDOWNS.includes(q0.by)) throw new Error(`Unknown breakdown: ${q0.by}`);
  const order = topOrder(q0);
  const having = q0.having ?? [];
  checkMetricFilters(having);
  const matches = matcher(q0.by, order.search, q0.values);
  const limit = Math.min(Math.max(Math.trunc(q0.limit ?? 10), 1), 1000);
  const offset = Math.max(Math.trunc(q0.offset ?? 0), 0);
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const before0 = separateCompare(q0, picked, way0);
  const { q, way, before } = await prepareMetricFilters(s, q0, picked, way0, before0);
  if (before) {
    // The compared period's numbers for exactly the shown values: a value it
    // has no row for had no traffic then.
    const now = await topList(s, { ...q, compare: "none" });
    const values = now.rows.map((r) => r.value);
    const was = await answerable(() =>
      topList(s, {
        ...before,
        by: q.by,
        key: q.key,
        search: undefined,
        sort: undefined,
        dir: undefined,
        having: undefined,
        values,
        limit: Math.max(values.length, 1),
        offset: 0,
      }),
    );
    return joinTop(now, was);
  }
  if (way.days === "mixed") return mixedTop(s, q, way.split);
  if (way.days === "totals")
    return (await totalsTop(
      s,
      { ...q, by: q.by as FilterField },
      way.totals,
    )) as unknown as TopList;
  checkRawHaving(q.by, having);
  const r = await resolve(s, q, picked);
  const filters = q.filters ?? [];
  type Ranked = Pick<TopRow, "value" | "visitors" | "pageviews" | "events">;
  const byRank = (a: Ranked, b: Ranked) =>
    (b.visitors ?? 0) - (a.visitors ?? 0) ||
    (b.events ?? b.pageviews ?? 0) - (a.events ?? a.pageviews ?? 0) ||
    compareText(String(a.value), String(b.value));
  const metaPromise = meta(s, r);
  let page: TopRow[];
  let more: boolean;
  let previous = new Map<string | null, TopRow>();
  // Key events and revenue per row only for a connector whose events have them.
  const eventsByKey = (r.has.keyEvents || r.has.revenue) && q.by !== "title";
  const toRow = (c: Counts): TopRow => {
    const m = metrics(c, r.has);
    const row: TopRow = {
      value: c.key,
      visitors: m.visitors,
      visits: m.visits,
      pageviews: m.pageviews,
    };
    if (VISIT_METRICS_BY.has(q.by)) {
      row.bounceRate = m.bounceRate;
      row.avgVisitDuration = m.avgVisitDuration;
      row.engagedVisits = m.engagedVisits;
      row.engagementRate = m.engagementRate;
    }
    if (q.by === "page") {
      row.entries = c.entries ?? 0;
      row.exits = c.exits ?? 0;
    }
    row.newVisitors = m.newVisitors;
    row.keyEvents = eventsByKey ? m.keyEvents : null;
    row.revenue = eventsByKey ? m.revenue : null;
    return row;
  };
  if (q.by === "event" || q.by === "property" || q.by === "group") {
    let rows: TopRow[];
    if (q.by === "group") {
      const counts = await groupCounts(s, r, filters);
      rows = counts.filter((c) => c.period === 0 && c.pageviews > 0).map(toRow);
      for (const c of counts) if (c.period === 1 && c.pageviews > 0) previous.set(c.key, toRow(c));
    } else ({ rows, previous } = await eventRows(s, r, filters, q));
    rows = orderRows(
      rows.filter((x) => matches(x.value) && matchesMetricFilters(x, having)),
      order,
      byRank,
    );
    page = q.all ? rows : rows.slice(offset, offset + limit);
    more = !q.all && rows.length > offset + limit;
  } else {
    // Two steps, so a long range stays fast: rank every value by visitors and
    // pageviews (cheap), then count everything else only for the rows shown.
    // The ranking, search, sort and paging run in the counting copy, so only
    // the shown rows are read (a site can have 500,000 pages).
    // Sorting on another number counts every row first, for the asked period
    // only (as toRow makes them); the compared period is counted for the shown rows alone.
    const countAll =
      (!!order.sort && !["value", "visitors", "pageviews"].includes(order.sort)) ||
      needsFullMetrics(having);
    const { source, what } = rawRanked(r, q, filters, eventsByKey, countAll);
    const rows = await counted<{ key: string | null }>(
      s,
      r,
      sql`select x.key from (${source}) x
        where ${matchSql(q.by, order.search, q.values, sql.raw("x.key"))}
          and ${metricFiltersSql(having, (f) => rawSortSql(f, q.by, r.has, eventsByKey))}
        order by ${orderSql(order, (f) => rawSortSql(f, q.by, r.has, eventsByKey), [
          sql`x.visitors desc`,
          sql`x.pageviews desc`,
          localeKey(sql.raw("x.key")),
          sql`x.key nulls first`,
        ])}
        limit ${limit + 1} offset ${offset}`,
      usesGroups(filters),
    );
    more = rows.length > limit;
    const shown = rows.slice(0, limit).map((x) => x.key);
    let counts: Counts[] = [];
    if (shown.length) counts = await count(s, r, filters, { ...what, only: shown });
    const now = new Map(counts.filter((c) => c.period === 0).map((c) => [c.key, c]));
    page = shown.map((value) => toRow(now.get(value) ?? { ...emptyCounts(), key: value }));
    for (const c of counts) if (c.period === 1 && c.pageviews > 0) previous.set(c.key, toRow(c));
  }
  if (r.prev)
    for (const row of page) {
      const { value: _v, ...before } = previous.get(row.value) ?? emptyRow(row);
      row.previous = before;
      const { value: _w, previous: _p, change: _c, ...now } = row;
      row.change = change(now, before);
    }
  return { meta: await metaPromise, by: q.by, rows: page, more };
}

/** Where a part's ranking runs: its connector's counting copy, these days and groups. */
export interface RankSource {
  /** Columns key, visitors, visits, pageviews, events, engaged, totaltime, entries, exits, new_visitors, key_events, revenue. */
  sql: SQL;
  connectorId: string;
  /** Raw days: the UTC ranges read. Totals days: none. */
  ranges?: [Date, Date][];
  groups: GroupsNeeded;
  preview?: PreviewGroup;
  metricPages?: string[];
  /** Totals parts: performance metrics missing from the stored breakdown. */
  missingMetrics?: MetricFilter["metric"][];
}

/**
 * One part's values for ranking a mixed range in one query (mixed.ts,
 * mixedTop): each value's numbers as topList's rows give them, every one
 * null when the part's rows don't have it, and visitors only when exact.
 * `full`: every number; else (ranking by pageviews, visitors or name) raw
 * days count only visitors, visits and pageviews (or events). Throws a plain Error,
 * as topList, when totals days cannot answer the question.
 */
export async function partRankSource(
  s: StatsStores,
  q: TopQuery,
  full: boolean,
): Promise<RankSource> {
  const picked = await pick(s, q);
  const way = route(q, picked);
  const connectorId = picked.connector.id;
  if (way.days === "mixed") throw new Error("A part of a mixed range is raw or totals days");
  if (way.days === "totals")
    return {
      ...(await totalsRankSource(s, { ...q, by: q.by as FilterField }, way.totals)),
      connectorId,
    };
  const r = await resolve(s, q, picked);
  const filters = q.filters ?? [];
  const at = {
    connectorId,
    ranges: ranges(r),
    groups: usesGroups(filters),
    preview: r.preview,
    ...(r.metricPages !== undefined ? { metricPages: r.metricPages } : {}),
  };
  const nulls = (cols: string[]) => sql.raw(cols.map((c) => `null::float8 as ${c}`).join(", "));
  if (q.by === "event") {
    // As eventRows counts them: no pageviews.
    const query = sql`select name as key, count(distinct visitor_id)::float8 as visitors,
        count(distinct visit_id)::float8 as visits, null::float8 as pageviews, count(*)::float8 as events,
        ${nulls(["engaged", "totaltime", "entries", "exits", "new_visitors", "key_events", "revenue"])},
        false as is_split
      from (${customEvents(r, filters, sql`, e.name`)}) e where period = 0 group by 1`;
    return { sql: query, ...at };
  }
  if (q.by === "property" || q.by === "group") throw new Error(`No ranking source by ${q.by}`);
  const eventsByKey = (r.has.keyEvents || r.has.revenue) && q.by !== "title";
  const whole = VISIT_METRICS_BY.has(q.by);
  const col = (yes: boolean, expr: string) => sql.raw(yes ? expr : "null::float8");
  const query = full
    ? sql`select key, visitors, visits, pageviews, null::float8 as events,
        ${col(whole, "visits - bounces")} as engaged, ${col(whole, "totaltime")} as totaltime,
        ${col(q.by === "page", "entries")} as entries, ${col(q.by === "page", "exits")} as exits,
        ${col(r.has.newVisitors, "new_visitors")} as new_visitors,
        ${col(eventsByKey && r.has.keyEvents, "key_events")} as key_events,
        ${col(eventsByKey && r.has.revenue, "revenue")} as revenue,
        false as is_split
      from (${rawRanked(r, q, filters, eventsByKey, true).source}) x`
    : sql`select key, count(distinct visitor_id)::float8 as visitors,
        count(distinct visit_id)::float8 as visits, count(*)::float8 as pageviews,
        null::float8 as events,
        ${nulls(["engaged", "totaltime", "entries", "exits", "new_visitors", "key_events", "revenue"])},
        false as is_split
      from (${views(r, filters, sql`, ${column(q.by as FilterField, "pageview", context(r))} as key`, [q.by])}) v
      where period = 0 group by key`;
  return { sql: query, ...at };
}

const emptyCounts = (): Counts => ({
  period: 0,
  key: null,
  visitors: 0,
  visits: 0,
  pageviews: 0,
  bounces: 0,
  totaltime: 0,
  events: 0,
});

const emptyRow = (shape: TopRow): TopRow =>
  Object.fromEntries(
    Object.entries(shape).map(([k, v]) => [k, typeof v === "number" ? 0 : v]),
  ) as unknown as TopRow;

async function groupCounts(s: StatsStores, r: Resolved, filters: Filter[]): Promise<Counts[]> {
  const fresh = newVisitorParts(r);
  return counted<Counts>(
    s,
    r,
    sql`
    with v as materialized (${views(r, filters, sql`, p.page_key ${fresh.col}`, [], fresh.join)}),
    keys as (select distinct page_key from v),
    member as (
      select k.page_key, g.name from keys k
      join page_groups g on g.project_id = ${r.projectId}
      where ${inGroupSql(sql.raw("k.page_key"), sql.raw("g.id"))}
    )
    select v.period, m.name as key, count(*)::float8 as pageviews,
      count(distinct v.visit_id)::float8 as visits, count(distinct v.visitor_id)::float8 as visitors,
      0::float8 as bounces, 0::float8 as totaltime, 0::float8 as events,
      ${r.has.newVisitors ? sql`(count(distinct v.visitor_id) filter (where v.is_new))::float8` : sql`0::float8`} as new_visitors
    from v join member m using (page_key)
    group by v.period, m.name
  `,
    true,
  );
}

/** Events by name, or one property's values. */
async function eventRows(s: StatsStores, r: Resolved, filters: Filter[], q: TopQuery) {
  if (q.by === "property" && !q.key)
    throw new Error("A property breakdown needs a property name (key)");
  const rows = await counted<{
    period: number;
    value: string | null;
    events: number;
    visitors: number;
    visits: number;
  }>(
    s,
    r,
    q.by === "event"
      ? sql`select period, name as value, count(*)::float8 as events,
          count(distinct visitor_id)::float8 as visitors, count(distinct visit_id)::float8 as visits
        from (${customEvents(r, filters, sql`, e.name`)}) e group by 1, 2`
      : sql`select e.period, ${propertyValue("ep")} as value, count(*)::float8 as events,
          count(distinct e.visitor_id)::float8 as visitors, count(distinct e.visit_id)::float8 as visits
        from (${customEvents(r, filters)}) e
        join event_properties ep on ep.event_id = e.id and ep.occurred_at = e.occurred_at and ep.key = ${q.key}
        group by 1, 2`,
    usesGroups(filters),
  );
  const toRow = (x: (typeof rows)[number]): TopRow => ({
    value: x.value,
    visitors: x.visitors,
    visits: x.visits,
    pageviews: 0,
    events: x.events,
  });
  const previous = new Map<string | null, TopRow>();
  for (const x of rows) if (x.period === 1) previous.set(x.value, toRow(x));
  for (const row of previous.values()) delete (row as Partial<TopRow>).pageviews;
  const current = rows.filter((x) => x.period === 0).map(toRow);
  for (const row of current) delete (row as Partial<TopRow>).pageviews;
  return { rows: current, previous };
}
