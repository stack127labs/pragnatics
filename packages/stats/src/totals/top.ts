import { sql } from "drizzle-orm";
import { checkFilters, type FilterField } from "../filters.ts";
import {
  checkMetricFilters,
  type MetricFilter,
  matchesMetricFilters,
  metricFiltersSql,
} from "../metric-filters.ts";
import { addDays, type DateRange } from "../range.ts";
import type { StatsQuery, StatsStores } from "../stats.ts";
import {
  compareText,
  localeKey,
  matcher,
  matchSql,
  orderRows,
  orderSql,
  topOrder,
} from "../top-order.ts";
import { cannotAnswerError, choose, numbersOf, type PeriodKind } from "./breakdowns.ts";
import { meta, missingOf, splitNote } from "./meta.ts";
import { change, metricsOf, newNote, newUnknown, type TotalsMetrics } from "./metrics.ts";
import { TOTALS_NOTES } from "./notes.ts";
import { type Totals, totalsDaysAre } from "./question.ts";
import { totalsRankSql, totalsSortSql } from "./rank.ts";
import { counted, cutDays } from "./rows.ts";
import { groupSums, readOr, type Sums, sums, unreadEventDays } from "./sums.ts";
import {
  type Bounds,
  bothRanges,
  cutVisitorsNote,
  periodVisitors,
  periodVisitorsSql,
  stalePeriods,
  storedWeekNote,
  visitorsBefore,
  widened,
} from "./visitors.ts";

// ---------------------------------------------------------------------------
// 3. Top lists
// ---------------------------------------------------------------------------

export interface TotalsTopQuery extends StatsQuery {
  by: FilterField;
  limit?: number;
  offset?: number;
  search?: string;
  sort?: string;
  dir?: "asc" | "desc";
  /** Internal: only these exact values. */
  values?: (string | null)[];
  /** Internal (mixed.ts): every row of a list counted in memory (by group), unpaged. */
  all?: boolean;
  /** List-level performance filters on this list's rows (`having=`). */
  having?: MetricFilter[];
}

/** Times totalsTop ranks again when the copy changed between its two queries. */
export const RANK_TRIES = 3;

export async function totalsTop(
  s: StatsStores,
  q: TotalsTopQuery,
  t: Totals,
  options: { skipMeta?: boolean } = {},
) {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 10), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const filters = q.filters ?? [];
  checkFilters(filters);
  const having = q.having ?? [];
  checkMetricFilters(having);
  if (q.by === "property")
    throw new Error(
      `${totalsDaysAre(t)} there are no event properties, so there is no property breakdown. by=event lists event counts by name.`,
    );
  const by = q.by;
  const b = choose(t, [...filters.map((f) => f.field), by]);
  const unread = await unreadEventDays(s, t, b);
  const order = topOrder(q);
  const has = numbersOf(t.profile, b);
  for (const f of having) {
    if (f.metric === "pageviews" && !has.has("pageviews"))
      throw cannotAnswerError(
        "This list doesn't have pageviews on daily totals.",
        "The stored breakdown lacks pageviews.",
      );
    if (f.metric === "visits" && !has.has("visits"))
      throw cannotAnswerError(
        "This list doesn't have visits on daily totals.",
        "The stored breakdown lacks visits.",
      );
    if (
      f.metric === "bounceRate" &&
      (by === "group" || !has.has("engaged_visits") || !has.has("visits"))
    )
      throw cannotAnswerError(
        by === "group"
          ? "A group list can't be filtered by bounce rate."
          : "This list doesn't have bounce rate on daily totals.",
        by === "group"
          ? "Page groups combine multiple pages on daily totals."
          : "The stored breakdown lacks engaged visits.",
      );
    if (
      f.metric === "avgVisitDuration" &&
      (by === "group" || !has.has("visit_seconds") || !has.has("visits"))
    )
      throw cannotAnswerError(
        by === "group"
          ? "A group list can't be filtered by visit duration."
          : "This list doesn't have visit duration on daily totals.",
        by === "group"
          ? "Page groups combine multiple pages on daily totals."
          : "The stored breakdown lacks visit duration.",
      );
    if (
      f.metric === "visitors" &&
      (by === "group" || !has.has("visitors") || cutDays(t) || t.metricPages !== undefined)
    )
      throw cannotAnswerError(
        by === "group"
          ? "Daily totals don't have exact visitors per page group. Filter by views."
          : "Daily totals don't have exact visitors per row for these days. Pick one day, week or month, or filter by views or visits.",
        "Visitors on daily totals are ranges here rather than exact numbers.",
      );
  }
  const rank = (r: Sums) => r.pageviews ?? r.visits ?? r.events ?? 0;
  const byRank = (x: Sums, y: Sums) =>
    rank(y) - rank(x) || compareText(String(x.key), String(y.key));
  let rows: Sums[];
  // Page groups hold several pages: their visitors stay a range.
  let periods: Map<string, Map<string | null, Bounds>> | null = null;
  let page: { key: string | null; r: Sums | undefined }[];
  let more: boolean;
  // Days cut by hours: a cut day's part has no visitors of its own, so the
  // listed values' visitors stay what they were before hours were copied
  // (the connector's own days whose dates are asked), never less exact.
  const cut = cutDays(t) && has.has("visitors");
  let before: Map<string, Bounds> | null = null;
  if (by === "group") {
    // A few rows (one per group): searched and sorted here.
    rows = await groupSums(s, t, b, filters);
    const matches = matcher(by, order.search, q.values);
    const current = rows.filter((r) => r.period === 0 && matches(r.key)).sort(byRank);
    // Every group's visitors before sorting: a sort by visitors reads them.
    if (cut && current.length)
      before = await visitorsBefore(
        s,
        t,
        b,
        filters,
        by,
        current.map((r) => r.key),
      );
    if (having.some((f) => f.metric === "visits") && current.some((r) => r.split))
      throw cannotAnswerError(
        "Daily totals don't have exact visits per page group because visits can span multiple pages. Filter by views instead.",
        "Visits on daily totals are ranges when a group has multiple pages on a day.",
      );
    const kept = having.length
      ? current.filter((r) => matchesMetricFilters(toRow(r, r.key).row, having))
      : current;
    page = (
      order.sort
        ? orderRows(
            kept.map((r) => ({ ...toRow(r, r.key).row, value: r.key, r })),
            order,
            (x, y) => byRank(x.r, y.r),
          )
            .slice(q.all ? 0 : offset, q.all ? undefined : offset + limit)
            .map((x) => x.r)
        : q.all
          ? kept
          : kept.slice(offset, offset + limit)
    ).map((r) => ({ key: r.key, r }));
    more = !q.all && kept.length > offset + limit;
  } else {
    // Any number of values (500,000 pages): searched, sorted and paged in
    // the counting copy, then counted again for the shown rows alone. The
    // copy can be refreshed between the two queries (a sync swaps in a new
    // Parquet file): a shown value the second query no longer has means the
    // ranking is from the old copy, so both run again on the new one. If the
    // copy keeps changing, a value still missing is shown with no numbers
    // (zero, as the raw list does), never a failure.
    // Days raw data retention saved keep a missing value as '' (the raw
    // rows' null): listed as null, as the raw list does.
    const plain = (col: string) => (t.keptFrom ? `nullif(${col}, '')` : col);
    const field = sql.raw(plain(b.fields[by] as string));
    const key = { fields: [by], key: (k: PeriodKind) => plain(k.fields[by] as string) };
    // On days raw data retention saved, a value with only events (no
    // pageview, no visit) is not listed, as the raw list ranks pageviews
    // only: a page or country seen only by events (a saved day keeps them for
    // filters). Events are listed by name. A connector's own totals (GA4)
    // list every value they have, as before.
    const listed =
      by === "event" || !t.keptFrom
        ? sql``
        : sql`and (x.pageviews is null or x.pageviews > 0 or coalesce(x.visits, 0) > 0)`;
    const stale = await stalePeriods(s, t.connector.id, t.range.start, addDays(t.range.start, 1));
    const wantsVisitors = having.some((f) => f.metric === "visitors");
    const wantsVisitMetric = having.some(
      (f) => f.metric === "visits" || f.metric === "bounceRate" || f.metric === "avgVisitDuration",
    );
    if (wantsVisitors) {
      const oneDay = addDays(t.range.start, 1) === t.range.end;
      const hasPeriod =
        oneDay ||
        periodVisitorsSql(t, b, filters, [{ id: "0", ...t.range }], key, undefined, stale) !== null;
      if (!hasPeriod)
        throw cannotAnswerError(
          "Daily totals don't have exact visitors per row for these days. Pick one day, week or month, or filter by views or visits.",
          "Per-row visitors on daily totals are only exact for a single day, stored week or calendar month.",
        );
    }
    if (wantsVisitors || wantsVisitMetric) {
      const [check] = await counted<{ inexact_visitors: boolean; split_visits: boolean }>(
        s,
        t,
        sql`select
            coalesce(bool_or(x.v_lo is distinct from x.v_hi or x.v_hi is null), false) as inexact_visitors,
            coalesce(bool_or(x.is_split), false) as split_visits
          from (${totalsRankSql(t, b, filters, field, key, unread, has, stale)}) x
          where ${matchSql(by, order.search, q.values, sql.raw("x.key"))} ${listed}`,
      );
      if (wantsVisitors && check?.inexact_visitors)
        throw cannotAnswerError(
          "Daily totals don't have exact visitors per row for these days. Pick one day, week or month, or filter by views or visits.",
          "Some rows only have visitor ranges on these daily totals.",
        );
      if (wantsVisitMetric && check?.split_visits)
        throw cannotAnswerError(
          "Visits aren't exact here because daily totals count multi-page visits on each page. Filter by views instead.",
          "Multiple pages matched per row, so visits, bounce rate and visit duration are ranges or unavailable.",
        );
    }
    let shown: (string | null)[] = [];
    let now = new Map<string | null, Sums>();
    more = false;
    rows = [];
    for (let attempt = 1; attempt <= RANK_TRIES; attempt++) {
      const ranked = await counted<{ key: string | null }>(
        s,
        t,
        sql`select x.key from (${totalsRankSql(t, b, filters, field, key, unread, has, stale)}) x
          where ${matchSql(by, order.search, q.values, sql.raw("x.key"))}
            and ${metricFiltersSql(having, (f) => totalsSortSql(f, has))} ${listed}
          order by ${orderSql(order, (f) => totalsSortSql(f, has), [
            sql`coalesce(x.pageviews, x.visits, x.events, 0) desc`,
            localeKey(sql.raw("x.key")),
            sql`x.key nulls first`,
          ])}
          limit ${limit + 1} offset ${offset}`,
      );
      more = ranked.length > limit;
      shown = ranked.slice(0, limit).map((r) => r.key);
      rows = shown.length
        ? await sums(s, t, b, filters, field, [matchSql(by, undefined, shown, field)])
        : [];
      periods = shown.length
        ? await periodVisitors(s, t, b, filters, bothRanges(t), key, undefined, shown)
        : null;
      now = new Map(rows.filter((r) => r.period === 0).map((r) => [r.key, r]));
      if (shown.every((k) => now.has(k))) break;
    }
    page = shown.map((k) => ({ key: k, r: now.get(k) }));
  }
  const previous = new Map(rows.filter((r) => r.period === 1).map((r) => [r.key, r]));
  if (cut && by !== "group" && page.length)
    before = await visitorsBefore(
      s,
      t,
      b,
      filters,
      by,
      page.map((x) => x.key),
    );
  function toRow(r: Sums | undefined, value: string | null, p = 0) {
    const range = p === 0 ? t.range : (t.prev as DateRange);
    const base = periods?.get(String(p))?.get(value) ?? before?.get(`${p}|${value}`);
    const m = metricsOf(
      readOr(r, unread, range.start, range.end, p),
      has,
      cut ? widened(base, r) : base,
      newUnknown(t, b, range),
    );
    const row: Record<string, unknown> = {
      value,
      visitors: m.visitors,
      ...(m.visitors === null && has.has("visitors")
        ? { visitorsAtLeast: m.visitorsAtLeast, visitorsAtMost: m.visitorsAtMost }
        : {}),
      visits: m.visits,
      ...(m.visitsAtLeast !== undefined
        ? { visitsAtLeast: m.visitsAtLeast, visitsAtMost: m.visitsAtMost }
        : {}),
      pageviews: m.pageviews,
    };
    if (has.has("engaged_visits")) {
      row.bounceRate = m.bounceRate;
      row.engagedVisits = m.engagedVisits;
      row.engagementRate = m.engagementRate;
    }
    if (has.has("visit_seconds")) row.avgVisitDuration = m.avgVisitDuration;
    if (has.has("events")) row.events = m.events;
    row.newVisitors = m.newVisitors;
    row.keyEvents = m.keyEvents;
    row.revenue = m.revenue;
    return { row, m };
  }
  const out = page.map(({ key: k, r }) => {
    const { row, m } = toRow(r, k);
    if (t.prev) {
      const was = toRow(previous.get(k), k, 1);
      const { value: _v, ...rest } = was.row;
      row.previous = rest;
      row.change = change(m, was.m);
    }
    return row;
  });
  const m = options.skipMeta
    ? ({} as Awaited<ReturnType<typeof meta>>)
    : await meta(s, t, b, missingOf(t, b));
  if (!options.skipMeta)
    splitNote(
      m,
      page.map((x) => x.r),
    );
  const listed = out.flatMap((row) => [
    { m: row as unknown as TotalsMetrics, open: newUnknown(t, b, t.range) },
    ...(row.previous && t.prev
      ? [{ m: row.previous as TotalsMetrics, open: newUnknown(t, b, t.prev) }]
      : []),
  ]);
  newNote(
    m,
    listed.map((x) => x.m),
    listed.map((x) => x.open),
  );
  if (has.has("revenue") && m.currency)
    m.notes.push(`revenue is in the connector's currency (${m.currency}).`);
  const stored = cut ? cutVisitorsNote(t, b, periods) : storedWeekNote(t, periods);
  if (stored) m.notes.splice(Math.max(m.notes.indexOf(TOTALS_NOTES.untrusted), 0), 0, stored);
  return { meta: m, by: q.by, rows: out, more };
}
