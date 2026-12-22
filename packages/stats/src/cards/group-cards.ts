// The groups list's cards: one answer with every group's numbers and sparkline.

import { isAd } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { Filter } from "../filters.ts";
import { groupTables } from "../group-tables.ts";
import type { RangeVisitorsAsk, StepVisitorsAsk } from "../range-visitors.ts";
import {
  batchRawGroupSeries,
  firstDataDayOf,
  lateRows,
  type Metrics,
  type Overview,
  overTime,
  overview,
  type StatsStores,
  top,
} from "../stats.ts";
import {
  type AnalyticsAnswer,
  analyticsValue,
  ownDays,
  type Reach,
  reachOf,
  readMetric,
} from "./analytics.ts";
import { allTimeAlone } from "./glance.ts";
import { revenueNumbers } from "./revenue.ts";
import { searchNumbers } from "./search.ts";
import {
  analyticsSourceOf,
  type ProjectConnector,
  projectConnectors,
  serviceLabel,
  source,
} from "./sources.ts";
import {
  type CardQuery,
  type CardSource,
  type CardValue,
  empty,
  known,
  type MoneyValue,
  pct,
  type SearchClicks,
  settle,
} from "./values.ts";

// ---------------------------------------------------------------------------
// The groups list's cards
// ---------------------------------------------------------------------------

/** Groups answered at most per request (the list pages through them). */
export const GROUP_CARDS = { default: 24, max: 100 };
/**
 * How long one groups list waits for GA4 in all, from its start: each group's
 * own asks (its visitors, the compared period, its chart's steps) queue for
 * the property one at a time, so a list of many groups would wait for each in
 * turn. Asks not answered by then go on and are kept for the next view; the
 * cards show their range now. Kept answers are read whatever the time.
 */
export const GROUP_CARDS_GA4_MS = 4000;

export interface GroupCard {
  id: string;
  name: string;
  /** Pages in the group (as groupPages counts them); null when they can't be counted. */
  pages: number | null;
  visitors: CardValue;
  /**
   * Visitors (and pageviews) per step, from the same source as `visitors`.
   * `incomplete`: the step is still going on (or GA4 sent only part of it);
   * left out when finished.
   */
  series: {
    time: string;
    visitors: number | null;
    pageviews: number | null;
    incomplete?: true;
  }[];
  /** Null when no search engine (Search Console, Bing) is connected. */
  searchClicks: SearchClicks | null;
  /** Null when no ad network is connected. */
  revenue: MoneyValue | null;
}

export interface GroupCards {
  groups: GroupCard[];
  /** More groups after these (send offset). */
  more: boolean;
  total: number;
  /** The visitors' and series' source for every group (one per project). */
  source: CardSource | null;
  step: string | null;
  notes: string[];
}

/** Runs `f` over `items`, `limit` at a time, in order. */
async function pool<T, R>(items: T[], limit: number, f: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await f(items[i] as T);
      }
    }),
  );
  return out;
}

/**
 * The groups list's cards for a range: per group its visitors (one source for
 * the whole list, as the Quick glance takes it: `source`, else the primary,
 * over its own days) with the compared number, a small series of
 * the group's chart, search clicks, revenue (with ad networks) and page
 * count. Groups by name, paged (`limit`, `offset`); visitors for all of them
 * come from one counting copy query, the series and the search and ad
 * numbers per group, a few at a time.
 */
export async function groupCards(
  s0: StatsStores,
  q0: Omit<CardQuery, "scope"> & {
    limit?: number;
    offset?: number;
    pages?: Map<string, number>;
    /** For tests: GROUP_CARDS_GA4_MS. */
    ga4Ms?: number;
  },
): Promise<GroupCards> {
  const q = allTimeAlone(q0);
  // What GA4 has sent and copied: read once for every card's questions. GA4
  // is waited for GROUP_CARDS_GA4_MS in all.
  const ga4 = s0.rangeVisitors;
  const steps = ga4?.steps;
  const signal = AbortSignal.timeout(q.ga4Ms ?? GROUP_CARDS_GA4_MS);
  const sharedGroups = s0.sharedGroups ?? groupTables(s0.db, q.projectId);
  sharedGroups.catch(() => {});
  const s: StatsStores = {
    ...s0,
    sharedGroups,
    sharedPicked: s0.sharedPicked ?? new Map(),
    sharedMeta: s0.sharedMeta ?? new Map(),
    lateShared: s0.lateShared ?? new Map(),
    ...(ga4
      ? {
          rangeVisitors: Object.assign(
            (ask: RangeVisitorsAsk) => ga4({ ...ask, signal }),
            steps ? { steps: (ask: StepVisitorsAsk) => steps({ ...ask, signal }) } : {},
          ),
        }
      : {}),
  };
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? GROUP_CARDS.default), 1), GROUP_CARDS.max);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const [groups, all] = await Promise.all([
    s.db.execute<{ id: string; name: string }>(sql`
      select id::text as id, name from page_groups where project_id = ${q.projectId} order by name, id`),
    projectConnectors(s.db, q.projectId),
  ]);
  const shown = groups.slice(offset, offset + limit);
  const notes: string[] = [];
  const range = q.from ? { from: q.from, to: q.to ?? q.from } : (q.range ?? "last_30_days");
  const compare = q.compare ?? "none";

  // Visitors of every shown group, in one list, from the one source the
  // Quick glance takes (`source`, else the primary); never another tool's.
  // Its numbers must be in for these days by the same rule as the Quick
  // glance (readMetric, on the source's overview for the range): a source
  // whose numbers aren't in yet (GA4's today) is never read as 0 from a list
  // that has no rows for it.
  const chosen = analyticsSourceOf(all, q.source);
  type List = Awaited<ReturnType<typeof top>>;
  let from: ProjectConnector | null = null;
  let rows = new Map<string, List["rows"][number]>();
  let meta: List["meta"] | null = null;
  let reach: Reach | undefined;
  let previousUnknown = false;
  const got =
    shown.length && chosen
      ? await (async () => {
          const ask = { projectId: q.projectId, connector: chosen.connectorId, range, now: q.now };
          const [ov, list] = await Promise.all([
            overview(s, { ...ask, compare }).then(
              async (ok): Promise<AnalyticsAnswer> => ({
                ok,
                firstDay: await firstDataDayOf(s, ask),
              }),
              (error): AnalyticsAnswer => {
                const why = known(error);
                if (why === null) throw error;
                return { error: why };
              },
            ),
            settle(
              top(s, {
                ...ask,
                compare,
                by: "group",
                values: shown.map((g) => g.id),
                limit: shown.length,
              }),
            ),
          ]);
          const read = readMetric(ov, "visitors");
          const why =
            read.kind === "value"
              ? "error" in list
                ? list.error
                : null
              : read.kind === "missing"
                ? read.why
                : null;
          if (why && !notes.includes(why)) notes.push(why);
          return read.kind === "missing" ? null : { c: chosen, a: { ov, list } };
        })()
      : null;
  if (got && "ok" in got.a.list) {
    from = got.c;
    meta = got.a.list.ok.meta;
    rows = new Map(got.a.list.ok.rows.map((r) => [r.value as string, r]));
    if ("ok" in got.a.ov) reach = reachOf(got.a.ov);
    // What the source's overview knows of these days and the compared ones
    // (numbers not in yet, no earlier data), which the list doesn't mark.
    if ("ok" in got.a.ov) {
      const ov = got.a.ov.ok;
      meta = {
        ...meta,
        ...(ov.meta.notInYet && !meta.notInYet ? { notInYet: ov.meta.notInYet } : {}),
        ...(meta.previous && ov.meta.previous
          ? {
              previous: {
                ...meta.previous,
                ...(ov.meta.previous.noData ? { noData: true } : {}),
                ...(ov.meta.previous.partial ? { partial: true } : {}),
              },
            }
          : {}),
      };
      // The compared period's numbers aren't in yet: unknown for every group.
      if (ov.previous && ov.previous.visitors === null && ov.previous.visitorsAtLeast === undefined)
        previousUnknown = true;
    }
    if (meta.notInYet && !notes.includes(meta.notInYet)) notes.push(meta.notInYet);
  }
  // Groups without visitors now have no row, so the list holds no compared
  // number for them: ask the compared period for exactly those groups (the
  // same days the list compared with), so 4 visitors before and none now
  // shows 4, not 0.
  type Row = List["rows"][number];
  let earlier = new Map<string, Row>();
  let earlierUnknown = false;
  const quiet = shown.filter((g) => !rows.has(g.id)).map((g) => g.id);
  if (from && meta?.previous && !meta.previous.noData && !meta.notInYet && quiet.length) {
    const was = await settle(
      top(s, {
        projectId: q.projectId,
        connector: from.connectorId,
        range: { from: meta.previous.start, to: meta.previous.end },
        compare: "none",
        by: "group",
        values: quiet,
        limit: quiet.length,
        now: q.now,
      }),
    );
    if ("ok" in was && !was.ok.meta.notInYet)
      earlier = new Map(was.ok.rows.map((r) => [r.value as string, r]));
    else earlierUnknown = true;
  }
  // GA4's page reports not all copied for these days or the compared ones:
  // each group's row (or 0 without one) marked as its own answer would be
  // (lateRows), read once for all (the same days for every group).
  const late =
    from && meta && shown[0]
      ? lateRows(
          s,
          {
            projectId: q.projectId,
            connector: from.connectorId,
            range,
            compare,
            filters: [{ field: "group", values: [shown[0].id] }],
            now: q.now,
          },
          meta,
        ).catch(() => undefined)
      : Promise.resolve(undefined);
  const step = meta ? seriesStep(meta.range.start, meta.range.end) : null;
  // Batch all shown groups' sparkline series into ONE DuckDB query on pure raw ranges.
  const batchedSeries =
    from && step && meta?.days === "raw"
      ? await batchRawGroupSeries(s, {
          projectId: q.projectId,
          connector: from.connectorId,
          range,
          step: step as "day" | "week" | "month",
          groupIds: shown.map((g) => g.id),
          now: q.now,
        }).catch(() => null)
      : null;
  const hasSearch = all.some((c) => c.type === "gsc" || c.type === "bing");
  const hasAds = all.some((c) => isAd(c.type));
  const cards = await pool(shown, 12, async (g): Promise<GroupCard> => {
    const filter: Filter = { field: "group", values: [g.id] };
    const scoped = { ...q, scope: { group: g.id } };
    // The visitors (with the group's own answer when the list's isn't exact),
    // alongside the series and the search and ad numbers.
    const visitorsOf = async (): Promise<CardValue> => {
      const row = rows.get(g.id);
      let visitors: CardValue;
      if (!from || !meta)
        visitors = empty(
          notes[0] ?? "Connect the Pragnatics tag, Umami or Google Analytics to see visitors.",
        );
      else if (!row && meta.notInYet)
        // No row while the source hasn't sent all its numbers: unknown, not 0.
        visitors = { ...empty(meta.notInYet), sources: [source(from)], label: serviceLabel(from) };
      else if ((await late)?.none && s.rangeVisitors) {
        // No page numbers of these days copied: the group's own answer,
        // which asks GA4 for the group's visitors.
        const own = await settle(
          overview(s, {
            projectId: q.projectId,
            connector: from.connectorId,
            range,
            compare,
            filters: [filter],
            now: q.now,
          }),
        );
        if ("ok" in own) {
          visitors = analyticsValue(own.ok, "visitors", from);
          const why = own.ok.meta.notInYet;
          if (why && visitors.value === null) visitors.reason = why;
        } else
          visitors = { ...empty(own.error), sources: [source(from)], label: serviceLabel(from) };
        if (reach) visitors = ownDays(visitors, reach);
      } else {
        const m: Metrics | undefined = row as unknown as Metrics | undefined;
        const before = row?.previous ?? earlier.get(g.id) ?? zeroRow();
        const marks = await late;
        const listed: Overview = {
          meta,
          current: (m ?? zeroRow()) as Metrics,
          ...(compare !== "none" ? { previous: before as Metrics } : {}),
          ...(row?.change ? { change: row.change } : {}),
        };
        // Page numbers not all copied: unknown, not 0 with −100%.
        const answer = marks ? marks.apply(listed) : listed;
        visitors = analyticsValue(answer, "visitors", from);
        if (compare !== "none" && !row?.change)
          visitors.change = pct(
            visitors.previousAtLeast ? null : (visitors.value as number | null),
            visitors.previous,
          );
        if (marks) {
          // No change of a part against a whole.
          visitors.change = null;
          const why = marks.note();
          if (why && visitors.value === null) visitors.reason = why;
        }
        // The compared period of a group without visitors now couldn't be read: unknown, not 0.
        if (compare !== "none" && !row && earlierUnknown && !meta.previous?.noData) {
          visitors.previous = null;
          visitors.change = null;
          delete visitors.previousAtLeast;
        }
        // The compared period's numbers aren't in yet: unknown, not 0.
        if (previousUnknown) {
          visitors.previous = null;
          visitors.change = null;
          delete visitors.previousAtLeast;
        }
        // A compared period only partly covered by the source's data, or numbers
        // not all in yet (a part against a whole): no change.
        if (meta.previous?.partial || meta.notInYet) visitors.change = null;
        // Not exact in the list (GA4's totals days: a group's visitors there are
        // a range): the group's own answer, as its group page asks it
        // (stats/overview with the group filter), which reads GA4's stored
        // answer for the group, or asks GA4, when it can.
        if (visitors.atLeast || visitors.previousAtLeast) {
          const own = await settle(
            overview(s, {
              projectId: q.projectId,
              connector: from.connectorId,
              range,
              compare,
              filters: [filter],
              now: q.now,
            }),
          );
          if ("ok" in own) visitors = analyticsValue(own.ok, "visitors", from);
        }
        // A source that started inside the range: its own days.
        if (reach) visitors = ownDays(visitors, reach);
      }
      return visitors;
    };
    const [visitors, series, search, money] = await Promise.all([
      visitorsOf(),
      batchedSeries
        ? null
        : from && step
          ? settle(
              overTime(s, {
                projectId: q.projectId,
                connector: from.connectorId,
                range,
                step: step as "day" | "week" | "month",
                filters: [filter],
                now: q.now,
              }),
            )
          : null,
      hasSearch ? searchNumbers(s, scoped, all, filter).then((x) => x.clicks) : null,
      hasAds
        ? revenueNumbers(s, scoped, all, filter, { skipViews: true }).then((x) => x.revenue)
        : null,
    ]);
    return {
      id: g.id,
      name: g.name,
      pages: q.pages?.get(g.id) ?? null,
      visitors,
      series: batchedSeries
        ? (batchedSeries.get(g.id) ?? [])
        : series && "ok" in series
          ? series.ok.points.map((p) => ({
              time: p.time,
              visitors: p.current.visitors,
              pageviews: p.current.pageviews,
              ...(p.incomplete ? { incomplete: true as const } : {}),
            }))
          : [],
      searchClicks: search,
      revenue: money,
    };
  });
  return {
    groups: cards,
    more: offset + limit < groups.length,
    total: groups.length,
    source: from ? source(from) : null,
    step,
    notes,
  };
}

const zeroRow = () => ({ visitors: 0, visits: 0, pageviews: 0 });

/** The sparkline's step: days up to 2 months, weeks up to about a year, else months. */
export function seriesStep(start: string, end: string): "day" | "week" | "month" {
  const n = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000 + 1;
  return n <= 62 ? "day" : n <= 371 ? "week" : "month";
}
