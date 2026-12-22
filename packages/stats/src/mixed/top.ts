// Top lists over raw and totals days, ranked as one list on the counting copy or added up in memory.

import { type SQL, sql } from "drizzle-orm";
import { OTHER_PAGE_KEY } from "../filters.ts";
import { type GroupsNeeded, tablesFor } from "../group-tables.ts";
import {
  checkMetricFilters,
  type MetricFilter,
  type MetricFilterField,
  matchesMetricFilters,
  metricFiltersSql,
  needsFullMetrics,
} from "../metric-filters.ts";
import {
  topList as anyTop,
  type Breakdown,
  checkRawHaving,
  partRankSource,
  type StatsQuery,
  type StatsStores,
  type TopList,
  type TopQuery,
  type TopRow,
} from "../stats.ts";
import { compareText, localeKey, matchSql, orderRows, orderSql, topOrder } from "../top-order.ts";
import { addParts, noRevenue } from "./add-parts.ts";
import { answerable, answerParts, oks, partQuery } from "./answer-parts.ts";
import { mixedMeta } from "./meta.ts";
import type { Part, Split } from "./split-range.ts";

// ---------------------------------------------------------------------------
// 3. Top lists
// ---------------------------------------------------------------------------

const rank = (r: TopRow) => r.pageviews ?? r.events ?? r.visits ?? 0;

/**
 * A top list over raw and totals days: every value of the whole range ranked,
 * searched, sorted and paged in one query on the counting copy, over every
 * part's values (partRankSource) added up as addParts adds them; then the
 * shown values alone are counted in each part and their rows added up. So
 * any number of values (500,000 pages) ranks as one list, and only the shown
 * rows are read in full. Groups and event properties (a few values, counted
 * in memory on raw days anyway) add up every row of each part instead.
 */
const MIXED_METRIC_LABELS: Record<MetricFilterField, string> = {
  pageviews: "pageviews",
  visitors: "visitors",
  visits: "visits",
  bounceRate: "bounce rate",
  avgVisitDuration: "visit duration",
};

function assertMixedMetricsAvailable(
  ranked: { source: { missingMetrics?: MetricFilterField[] } }[],
  filters: readonly MetricFilter[],
) {
  for (const f of filters) {
    if (ranked.some(({ source }) => source.missingMetrics?.includes(f.metric))) {
      const msg = `Daily totals in this range don't have ${MIXED_METRIC_LABELS[f.metric]} for this breakdown. Filter by views or narrow the date range.`;
      throw Object.assign(new Error(msg), { plain: msg });
    }
  }
}

export async function mixedTop(s: StatsStores, q: TopQuery, split: Split): Promise<TopList> {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 10), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  if (q.by === "group" || q.by === "property") return mixedTopInMemory(s, q, split, limit, offset);
  const order = topOrder(q);
  const having = q.having ?? [];
  checkMetricFilters(having);
  checkRawHaving(q.by as Breakdown, having);
  if (having.some((f) => f.metric === "visitors"))
    throw Object.assign(
      new Error(
        "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      ),
      {
        plain:
          "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      },
    );
  // Ranking by another number than pageviews, visitors or the name counts every number.
  const full =
    (!!order.sort && !["value", "visitors", "pageviews"].includes(order.sort)) ||
    needsFullMetrics(having);
  const one = (p: Part): TopQuery => ({
    ...partQuery(q, p),
    search: undefined,
    sort: undefined,
    dir: undefined,
    having: undefined,
  });
  const sources = await Promise.all(
    split.parts.map((p) =>
      p.days === "totals"
        ? answerable(() => partRankSource(s, one(p), full))
        : partRankSource(s, one(p), full).then((ok) => ({ ok })),
    ),
  );
  const ranked = sources.flatMap((a, i) => ("ok" in a ? [{ part: i, source: a.ok }] : []));
  const first = ranked[0]?.source;
  if (!first) throw new Error("No part of the range can answer this question");
  assertMixedMetricsAvailable(ranked, having);
  const known = (col: string) =>
    sql.raw(`case when count(*) = count(${col}) then sum(${col}) end as ${col}`);
  // A missing value is null in raw rows and '' in GA4's daily totals: one
  // "(none)"/"Unknown" row, as its filter ("no value") matches both.
  const union = sql.join(
    ranked.map(
      ({
        part,
        source,
      }) => sql`select ${sql.raw(String(part))} as part, nullif(key::varchar, '') as key,
        visitors::double as visitors, visits::double as visits, pageviews::double as pageviews,
        events::double as events, engaged::double as engaged, totaltime::double as totaltime,
        entries::double as entries, exits::double as exits, new_visitors::double as new_visitors,
        key_events::double as key_events, revenue::double as revenue,
        coalesce(is_split, false) as is_split
      from (${source.sql}) z`,
    ),
    sql` union all `,
  );
  const tables = await tablesFor(
    s,
    q.projectId,
    first.preview,
    ranked.reduce<GroupsNeeded>((a, { source: { groups: b } }) => {
      if (a === true || b === true) return true;
      if (!b) return a;
      return [...new Set([...(a || []), ...b])];
    }, false),
    first.metricPages,
  );
  const ranges = ranked.flatMap(({ source }) => source.ranges ?? []);
  const wantsVisitMetric = having.some(
    (f) => f.metric === "visits" || f.metric === "bounceRate" || f.metric === "avgVisitDuration",
  );
  if (wantsVisitMetric) {
    const [check] = await s.analytics.query<{ split_visits: boolean }>(
      first.connectorId,
      sql`select coalesce(bool_or(x.is_split), false) as split_visits from (
          select key, bool_or(is_split) as is_split from (${union}) u group by key
        ) x
        where ${matchSql(q.by, order.search, q.values, sql.raw("x.key"))}`,
      { ranges, tables },
    );
    if (check?.split_visits) {
      const msg =
        "Visits aren't exact here because daily totals count multi-page visits on each page. Filter by views instead.";
      throw Object.assign(new Error(msg), { plain: msg });
    }
  }
  const shownRows = await s.analytics.query<{ key: string | null; parts: string }>(
    first.connectorId,
    sql`select x.key, x.parts from (
        select key, string_agg(distinct part::varchar, ',') as parts,
          case when count(*) = 1 then max(visitors) end as visitors,
          ${known("visits")}, ${known("pageviews")}, ${known("events")}, ${known("engaged")},
          ${known("totaltime")}, ${known("entries")}, ${known("exits")},
          ${known("new_visitors")}, ${known("key_events")}, ${known("revenue")}
        from (${union}) u group by key
      ) x
      where ${matchSql(q.by, order.search, q.values, sql.raw("x.key"))}
        and ${metricFiltersSql(having, mixedSortSql)}
      order by ${orderSql(order, mixedSortSql, [
        sql`coalesce(x.pageviews, x.events, x.visits, 0) desc`,
        localeKey(sql.raw("x.key")),
        sql`x.key nulls first`,
      ])}
      limit ${limit + 1} offset ${offset}`,
    {
      // Raw parts read their own days; totals rows are not split by day.
      ranges,
      tables,
    },
  );
  const shown = shownRows.slice(0, limit);
  // Each part counts only the shown values it has.
  const has = shown.map((r) => new Set(r.parts.split(",").map(Number)));
  const answers = await Promise.all(
    split.parts.map((p, i) => {
      const values = shown.filter((_, j) => has[j]?.has(i)).map((r) => r.key);
      const run = () =>
        anyTop(s, { ...one(p), values, limit: Math.max(values.length, 1), offset: 0 });
      return p.days === "totals" ? answerable(run) : run().then((ok) => ({ ok }));
    }),
  );
  const { meta, clash } = mixedMeta(split, answers);
  const rows = new Map<string | null, TopRow>();
  for (const a of oks(answers))
    for (const r of a.rows) {
      const there = rows.get(r.value);
      rows.set(r.value, there ? addParts<TopRow>(there, r) : { ...r });
    }
  return {
    meta,
    by: q.by,
    rows: shown.flatMap((r) => {
      const row = rows.get(r.key);
      return row ? [noRevenue(row, clash)] : [];
    }),
    more: shownRows.length > limit,
  };
}

/** SQL: a mixed top list row's field (addParts' numbers), from mixedTop's added-up columns. */
function mixedSortSql(field: string): SQL | null {
  const rate = (n: string) =>
    sql.raw(
      `case when x.engaged is not null and x.visits <> 0 then round((${n}) / x.visits * 1000) / 10 end`,
    );
  switch (field) {
    case "value":
      return sql.raw("x.key");
    case "visitors":
    case "visits":
    case "pageviews":
    case "events":
    case "entries":
    case "exits":
    case "revenue":
      return sql.raw(`x.${field}`);
    case "newVisitors":
      return sql.raw("x.new_visitors");
    case "keyEvents":
      return sql.raw("x.key_events");
    case "engagedVisits":
      return sql.raw("x.engaged");
    case "bounceRate":
      return rate("x.visits - x.engaged");
    case "engagementRate":
      return rate("x.engaged");
    case "avgVisitDuration":
      return sql.raw(
        "case when x.totaltime is not null and x.visits <> 0 then round(x.totaltime / x.visits) end",
      );
    default:
      return null;
  }
}

/** mixedTop for groups and event properties: every row of each part, added up and paged here. */
async function mixedTopInMemory(
  s: StatsStores,
  q: TopQuery,
  split: Split,
  limit: number,
  offset: number,
): Promise<TopList> {
  const having = q.having ?? [];
  checkMetricFilters(having);
  checkRawHaving(q.by as Breakdown, having);
  if (having.some((f) => f.metric === "visitors"))
    throw Object.assign(
      new Error(
        "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      ),
      {
        plain:
          "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      },
    );
  const answers = await answerParts(split, (p) =>
    anyTop(s, { ...partQuery(q, p), having: undefined, all: true }),
  );
  const { meta, clash } = mixedMeta(split, answers);
  const rows = new Map<string | null, TopRow>();
  for (const a of oks(answers))
    for (const r of a.rows) {
      const there = rows.get(r.value);
      rows.set(r.value, there ? addParts<TopRow>(there, r) : { ...r });
    }
  if (
    having.some((f) => f.metric === "visits") &&
    [...rows.values()].some((r) => r.visits === null)
  ) {
    const msg =
      "Daily totals don't have exact visits per page group because visits can span multiple pages. Filter by views instead.";
    throw Object.assign(new Error(msg), { plain: msg });
  }
  // Each part was searched and sorted the same way; the sums are sorted again.
  const merged = orderRows(
    [...rows.values()].filter((r) => matchesMetricFilters(r, having)),
    topOrder(q),
    (a, b) => rank(b) - rank(a) || compareText(String(a.value), String(b.value)),
  );
  return {
    meta,
    by: q.by,
    rows: merged.slice(offset, offset + limit).map((r) => noRevenue(r, clash)),
    more: merged.length > offset + limit,
  };
}

/**
 * Page keys matching whole-dashboard performance filters (`metricFilters`)
 * across a mixed range's raw and totals parts.
 */
export async function mixedMatchingPages(
  s: StatsStores,
  q: StatsQuery,
  split: Split,
  metricFilters: readonly MetricFilter[],
): Promise<string[]> {
  checkMetricFilters(metricFilters);
  if (metricFilters.some((f) => f.metric === "visitors"))
    throw Object.assign(
      new Error(
        "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      ),
      {
        plain:
          "Visitors aren't exact across mixed raw and daily totals days. Filter by views, visits, bounce rate or visit duration, or narrow the date range.",
      },
    );
  const full = needsFullMetrics(metricFilters);
  const one = (p: Part): TopQuery => ({
    ...partQuery(q, p),
    by: "page",
    search: undefined,
    sort: undefined,
    dir: undefined,
    having: undefined,
  });
  const sources = await Promise.all(
    split.parts.map((p) =>
      p.days === "totals"
        ? answerable(() => partRankSource(s, one(p), full))
        : partRankSource(s, one(p), full).then((ok) => ({ ok })),
    ),
  );
  const ranked = sources.flatMap((a, i) => ("ok" in a ? [{ part: i, source: a.ok }] : []));
  const first = ranked[0]?.source;
  if (!first) throw new Error("No part of the range can answer this question");
  assertMixedMetricsAvailable(ranked, metricFilters);
  const known = (col: string) =>
    sql.raw(`case when count(*) = count(${col}) then sum(${col}) end as ${col}`);
  const union = sql.join(
    ranked.map(
      ({ part, source }) => sql`select ${sql.raw(String(part))} as part,
        nullif(key::varchar, '') as key, visitors::double as visitors, visits::double as visits,
        pageviews::double as pageviews, events::double as events, engaged::double as engaged,
        totaltime::double as totaltime, entries::double as entries, exits::double as exits,
        new_visitors::double as new_visitors, key_events::double as key_events,
        revenue::double as revenue, coalesce(is_split, false) as is_split
      from (${source.sql}) z`,
    ),
    sql` union all `,
  );
  const wantsVisitMetric = metricFilters.some(
    (f) => f.metric === "visits" || f.metric === "bounceRate" || f.metric === "avgVisitDuration",
  );
  const rows = await s.analytics.query<{
    key: string | null;
    matched: boolean;
    split_visits: boolean;
  }>(
    first.connectorId,
    sql`select x.key,
        (${metricFiltersSql(metricFilters, mixedSortSql)}) as matched,
        x.is_split as split_visits
      from (
        select key,
          case when count(*) = 1 then max(visitors) end as visitors,
          ${known("visits")}, ${known("pageviews")}, ${known("events")}, ${known("engaged")},
          ${known("totaltime")}, ${known("entries")}, ${known("exits")},
          ${known("new_visitors")}, ${known("key_events")}, ${known("revenue")},
          bool_or(is_split) as is_split
        from (${union}) u group by key
      ) x
      where x.key is not null and x.key <> ${OTHER_PAGE_KEY}
        and ((${metricFiltersSql(metricFilters, mixedSortSql)})${wantsVisitMetric ? sql` or x.is_split` : sql``})`,
    {
      ranges: ranked.flatMap(({ source }) => source.ranges ?? []),
      tables: await tablesFor(
        s,
        q.projectId,
        first.preview,
        ranked.reduce<GroupsNeeded>((a, { source: { groups: b } }) => {
          if (a === true || b === true) return true;
          if (!b) return a;
          return [...new Set([...(a || []), ...b])];
        }, false),
      ),
    },
  );
  if (wantsVisitMetric && rows.some((r) => r.split_visits)) {
    const msg =
      "Visits aren't exact here because daily totals count multi-page visits on each page. Filter by views instead.";
    throw Object.assign(new Error(msg), { plain: msg });
  }
  return rows
    .filter((r) => r.matched)
    .map((r) => r.key)
    .filter((k): k is string => k !== null);
}
