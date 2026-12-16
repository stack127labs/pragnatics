// The stats layer's questions: overview, over time, top lists, detail and
// events. Everything is counted from raw rows, the same way the daily checks
// count (see packages/core/src/day-metrics.ts), so the numbers match Umami.
// Postgres answers the project's settings and the copy state; the counting
// itself runs on the counting copy (DuckDB, packages/analytics), which reads
// the same rows in a compact form.
//
// Every answer comes from one website analytics connector: the one asked for
// (`connector`), else the project's primary.
// Numbers from two connectors are never added up: they count differently.
//
// One path for every connector: a connector's
// days are raw (one row per pageview, counted here) or totals (one row per
// day, answered by totals.ts with the same answer shape). The counting copy's
// profile says which; the stats layer never asks which connector it reads.
//
// Counting rules for raw days, per visit and visitor pair (an Umami visit can
// span several sessions): pageviews in the range, visit time is from its first
// to last pageview, and a bounce is a visit that is not engaged (Pragnatics' rule:
// 10 seconds or more, 2 pageviews or more, or a key event; visits.engaged).

import {
  type AnalyticsEngine,
  analyticsWaiting,
  type CopyProfile,
  type ExtraTable,
} from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import {
  type AnalyticsConnectorRow,
  analyticsConnector,
  type Database,
  inGroupSql,
  pageRulesOf,
  schema,
} from "@pragnatics/db";
import { asc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { type CopyState, copyState } from "./copy-state.ts";
import {
  column,
  type Filter,
  type FilterContext,
  type FilterField,
  inList,
  propertyValue,
  VISIT_FIELDS,
  VISITOR_FIELDS,
  whereFilters,
} from "./filters.ts";
import {
  filterGroupRefs,
  type GroupsNeeded,
  type PreviewGroup,
  tablesFor,
} from "./group-tables.ts";
import { dayStart, ownDayOf } from "./hours.ts";
import {
  checkMetricFilters,
  type MetricFilter,
  matchesMetricFilters,
  metricFiltersSql,
  needsFullMetrics,
} from "./metric-filters.ts";
import {
  answerable,
  currencyNote,
  type DayStart,
  firstDataDay,
  joinOverTime,
  joinOverview,
  joinTop,
  leftOutMeta,
  mixedEventProperties,
  mixedKeyEvents,
  mixedMatchingPages,
  mixedOverTime,
  mixedOverview,
  mixedTop,
  rawEdges,
  type Split,
  splitRange,
} from "./mixed.ts";
import {
  ga4InUntil,
  joinSpans,
  notInYetNote,
  pagesNote,
  pagesNotIn,
  periodIn,
  type Span,
  spanIn,
  stepInstant,
} from "./not-in-yet.ts";
import {
  addDays,
  autoStep,
  type Compare,
  compareRange,
  customRange,
  type DateRange,
  dayText,
  noEarlierDataNote,
  PRESETS,
  type Preset,
  presetRange,
  type Step,
  today,
  type WeekStart,
  weekShiftDays,
} from "./range.ts";
import type { RangeVisitors } from "./range-visitors.ts";
import type { Seam } from "./step-spans.ts";
import {
  compareText,
  localeKey,
  matcher,
  matchSql,
  orderRows,
  orderSql,
  topOrder,
} from "./top-order.ts";
import {
  connectorTimeZone,
  connectorZoneOn,
  countedSteps,
  kindFor,
  pagesBlanked,
  resolveTotals,
  retentionKeptFrom,
  stepCuts,
  type Totals,
  totalsDetail,
  totalsEventProperties,
  totalsKeyEvents,
  totalsMatchingPages,
  totalsOverTime,
  totalsOverview,
  totalsRankSource,
  totalsTop,
  withChartNotes,
} from "./totals.ts";

type Db = Pick<Database, "execute" | "select">;

/** Where the stats layer reads: Postgres for settings, the counting copy for counts. */
export interface StatsStores {
  db: Db;
  analytics: AnalyticsEngine;
  /**
   * Optional: the connector's own visitors for an exact range of its days
   * (range-visitors.ts; the API and CLI pass packages/sync's ga4RangeVisitors).
   * Without it, totals ranges that are not one day, ISO week or month keep
   * visitorsAtLeast and visitorsAtMost.
   */
  rangeVisitors?: RangeVisitors;
  /**
   * Optional: every page group's tables for the counting copy, fetched once
   * and shared by the questions of one answer (groupNumbers). Only for the
   * project those questions ask about.
   */
  sharedGroups?: Promise<Record<string, ExtraTable>>;
  /**
   * Optional: what GA4 has sent and copied (not-in-yet.ts), read once and
   * shared by the questions of one answer (the groups list's cards). Only
   * for one answer: never kept across requests.
   */
  lateShared?: Map<string, Promise<unknown>>;
  /**
   * Optional: request-scoped cache of picked project/connector/profile and
   * meta objects shared across sub-queries of a single answer (never across requests).
   */
  sharedPicked?: Map<string, Promise<unknown>>;
  sharedMeta?: Map<string, Promise<unknown>>;
}

export interface StatsQuery {
  projectId: string;
  /** A website analytics connector of the project (connector ID or name). Default: its primary. */
  connector?: string;
  /** A preset, or custom dates (`to` is the last day). Default `last_30_days`. */
  range?: Preset | { from: string; to: string };
  /** Default `none`. */
  compare?: Compare;
  /**
   * Another website analytics connector of the project (its ID): the same
   * days counted by that tool are the compared numbers (`compare=connector:ID`,
   * compare-tool.ts). Only `overview` and `overTime` take it, through the
   * package's index; `compare` is then `none`.
   */
  compareWith?: string;
  filters?: Filter[];
  /** Whole-dashboard performance filters: restrict to pages matching all rules in the asked range. */
  metricFilters?: MetricFilter[];
  /** Internal: matching page keys pre-resolved from metricFilters for totals/mixed/separateCompare. */
  metricPages?: string[];
  /** For tests. */
  now?: Date;
  /**
   * Set by mixed.ts for a raw part of a range: the exact instants it reads,
   * [start, end), each the start of a day in a time zone. Not for callers.
   */
  bounds?: { start: DayStart; end: DayStart };
  /**
   * Set by mixed.ts for a totals part of a range whose connector has hours:
   * the exact instants it counts, [start,
   * end), each the start of a day in a time zone. Not for callers.
   */
  totalsBounds?: { start: DayStart; end: DayStart };
  /**
   * Set by mixed.ts for a totals part of a range not cut by hours: the
   * connector's whole days on their own dates, as before hours existed.
   * Not for callers.
   */
  totalsWhole?: true;
  /**
   * Internal (compare-tool.ts): a chart of another connector's exact steps.
   * With `bounds` (any instants, as UTC local times), the raw path counts
   * each pageview and event in the step whose spans ([from, to), ms) hold
   * it, labelled with that step's time; rows in no span are not counted.
   * The caller judges each step by the connector's data (dataSpanOf).
   */
  stepSpans?: { time: string; spans: Span[] }[];
  /**
   * Internal (compare-tool.ts): count in this time zone instead of the
   * project's (its days, weeks and months; `meta.timeZone` says it). A tool
   * compare chart is drawn in GA4's own time zone, so both tools count the
   * same days (chartZone).
   */
  timeZone?: string;
  /**
   * Internal: a part of a mixed range (mixed.ts). Numbers GA4 has not sent
   * yet are marked on the whole range, not on each part (lateMarks).
   */
  part?: true;
  /**
   * Internal (groups.ts, previewGroup): count an unsaved group instead of the
   * project's groups; filter it with group=PREVIEW_GROUP_ID. Not for callers.
   */
  previewGroup?: PreviewGroup;
}

/** The numbers of an answer. A number the connector lacks is null. */
export interface Metrics {
  /** Null on totals days when not exact (see visitorsAtLeast and visitorsAtMost). */
  visitors: number | null;
  visitorsAtLeast?: number;
  visitorsAtMost?: number | null;
  visits: number | null;
  pageviews: number | null;
  /** Pageviews ÷ visits. */
  pagesPerVisit: number | null;
  /** Visits that were not engaged ÷ visits, as a percentage. */
  bounceRate: number | null;
  /** Seconds. */
  avgVisitDuration: number | null;
  /** Custom events (pageviews are not events). */
  events: number | null;
  /** Visits of 10 seconds or more, 2 pageviews or more, or a key event. */
  engagedVisits: number | null;
  /** Engaged visits ÷ visits, as a percentage. */
  engagementRate: number | null;
  /** Visitors first seen in the period. Null when the connector's visitor IDs reset. */
  newVisitors: number | null;
  /** Key events (conversions). Null when the connector has none. */
  keyEvents: number | null;
  /** In meta.currency. Null when the connector has none, or the days have two currencies. */
  revenue: number | null;
}
export type MetricName = keyof Metrics;

/** % change from the compared period; null when it had none. */
export type Change = Partial<Record<MetricName, number | null>>;

export interface Meta {
  /** The connector that answered, and whether it is the project's primary. */
  connector: { connectorId: string; name: string; primary: boolean };
  /**
   * Which kind of days answered: raw (one row per pageview), totals (one row
   * per day), or mixed (a range with both; see parts).
   */
  days: "raw" | "totals" | "mixed";
  /**
   * Mixed ranges: each part (a run of days of one kind) with the exact times
   * it covers, or why it could not answer.
   */
  parts?: {
    days: "totals" | "raw";
    start: string;
    end: string;
    from?: string;
    to?: string;
    /** The time zone the part's days and chart steps are in (a totals part without hours: the connector's). */
    timeZone?: string;
    unavailable?: string;
  }[];
  /** Mixed ranges: the days this answer leaves out because their kind cannot answer it. */
  /**
   * `reason`: one or two plain sentences, for people; `detail`: the
   * technical why (what the stored breakdowns can answer), when there is more.
   */
  unavailable?: { start: string; end: string; reason: string; detail?: string }[];
  /** The currency of revenue (ISO 4217); null when there is none or more than one. */
  currency?: string | null;
  /** Totals days whose currency changed and are still read again: revenue in one of these. */
  pendingCurrencies?: string[];
  timeZone: string;
  range: { start: string; end: string; from: string; to: string };
  /**
   * The compared period, when asked. `noData`: it ends before the
   * connector's first day of data, so its numbers are unknown (null), not 0.
   * `partial`: the connector's first data falls inside it, so it covers only
   * part of its days: its numbers are kept, but no change is given.
   */
  previous?: {
    start: string;
    end: string;
    from: string;
    to: string;
    noData?: boolean;
    partial?: boolean;
    /**
     * `compare=connector:ID`: the tool that counted the compared numbers, over
     * the same days. `noData` then: it has no data for some or all of them.
     */
    connector?: { connectorId: string; name: string; type: string };
    /**
     * `compare=connector:ID` over time: the compared tool's days (some or
     * all) are days in this other time zone than the chart's, so those
     * steps are not the same instants and have no compared numbers (gaps).
     */
    timeZone?: string;
  };
  /**
   * `compare=connector:ID` over time, with GA4 in another time zone than the
   * project's: the chart's days, weeks and months are days in GA4's time
   * zone (this one, as `timeZone`), for both tools (compare-tool.ts, chartZone).
   */
  chartTimeZone?: string;
  copy: CopyState;
  /**
   * Parts of the counting copy still being rewritten after a change in
   * Postgres. Above 0, the newest changes may not be counted yet.
   */
  countingWaiting: number;
  /** Totals days: the stored breakdown that answered. */
  breakdown?: string;
  /** Totals days: what the numbers mean and what is missing. */
  notes?: string[];
  /**
   * GA4 has not sent some of this answer's numbers yet (not-in-yet.ts): the
   * one plain sentence for people, also first in `notes`. Periods and chart
   * steps not in yet are null, not 0.
   */
  notInYet?: string;
  /**
   * The range's visitors (and visits) are GA4's count then (ISO), a little
   * before now: a page group's long range, which GA4 counts again every hour
   * or two, so its newest hours may not be in yet. Left out: counted now.
   * In `over-time`: the oldest such count of a chart's steps (a page group's
   * ISO weeks and months).
   */
  countedAt?: string;
  /**
   * Numbers counted over other instants than `range` (or, in `over-time`,
   * than some chart step's): GA4's whole days in its own time zone, when it
   * couldn't count the project's exact hours. They are never compared with
   * another tool (compare-tool.ts). Left out: every number covers `range`.
   */
  otherWindow?: OtherWindow[];
}

/** The numbers that can cover other instants than their answer's (Meta otherWindow). */
export type OtherWindow = "visitors" | "visits";

interface Resolved {
  projectId: string;
  connector: AnalyticsConnectorRow;
  tz: string;
  /** The day the project's weeks start on. */
  weekStart: WeekStart;
  hosts: string[];
  range: DateRange;
  prev: DateRange | null;
  from: Date;
  to: Date;
  prevFrom: Date | null;
  prevTo: Date | null;
  now: Date | undefined;
  /** What the connector's raw rows have: new visitors (visitor IDs kept), key events, revenue. */
  has: { newVisitors: boolean; keyEvents: boolean; revenue: boolean };
  /** The currencies of the raw rows' revenue: more than one means revenue is null. */
  currencies: string[];
  /** Hours the range (and the compared period) leave out at their edges (mixed.ts, rawEdges). */
  leftOut: { notes: string[]; unavailable: NonNullable<Meta["unavailable"]> };
  /** An unsaved group counted instead of the project's groups. */
  preview?: PreviewGroup;
  /** Hide bot rows (`is_bot = true`) when Pragnatics' tag bot filter is enabled. */
  filterBots: boolean;
  /** Whole-dashboard performance filters (resolved in DuckDB on single-path raw queries). */
  metricFilters: MetricFilter[];
  /** Pre-resolved page keys from metricFilters (totals, mixed, or separateCompare). */
  metricPages?: string[];
  /** Internal: `_metric_pages` CTE is already materialized in the outer `with` clause. */
  metricPagesCte?: true;
  /** The query's dimension filters, used when matching pages for metricFilters. */
  allFilters: Filter[];
}

const host = (h: string) =>
  h
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");

interface Picked {
  tz: string;
  /** The project's own time zone (`tz` is another one in a chart drawn in GA4's days), for notes. */
  projectTz: string;
  weekStart: WeekStart;
  connector: Awaited<ReturnType<typeof analyticsConnector>>;
  profile: CopyProfile;
}

/**
 * The project's time zone, the website analytics connector a question reads,
 * and what its counting copy holds.
 */
async function pick(s: StatsStores, q: StatsQuery): Promise<Picked> {
  const cacheKey = `${q.projectId}:${q.connector ?? ""}:${q.timeZone ?? ""}`;
  const cached = s.sharedPicked?.get(cacheKey) as Promise<Picked> | undefined;
  if (cached) return cached;
  const load: Promise<Picked> = (async () => {
    const [[project], connector] = await Promise.all([
      s.db
        .select({ tz: schema.projects.timeZone, weekStart: schema.projects.weekStart })
        .from(schema.projects)
        .where(eq(schema.projects.id, q.projectId)),
      analyticsConnector(s.db, q.projectId, q.connector),
    ]);
    if (!project) throw new Error(`No project with ID ${q.projectId}`);
    return {
      tz: q.timeZone ?? project.tz,
      projectTz: project.tz,
      weekStart: project.weekStart as WeekStart,
      connector,
      profile: await s.analytics.profile(connector.id),
    };
  })();
  s.sharedPicked?.set(cacheKey, load);
  return load;
}

/**
 * Whether a question reads raw days (one row per pageview), totals days (one
 * row per day), or both (mixed.ts). A day is one or the other for a connector,
 * never both, decided per day (mixed.ts, splitRange).
 */
export function daysOf(
  profile: CopyProfile,
  q: StatsQuery,
  tz: string,
  connectorTz = tz,
  /** The connector's time zone on a day (connectorZoneOn: a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string = () => connectorTz,
  weekStart?: WeekStart,
): "raw" | "totals" | "mixed" {
  if (q.bounds) return "raw";
  if (q.totalsBounds || q.totalsWhole) return "totals";
  const { parts } = splitRange(profile, q, tz, connectorTz, zoneOn, weekStart);
  return parts.length > 1 ? "mixed" : (parts[0]?.days ?? "raw");
}

/** A totals layer with no days stored. */
const noTotals = (day: string): NonNullable<CopyProfile["totals"]> => ({
  from: day,
  to: day,
  firstData: null,
  spans: [],
  numbers: [],
  kinds: {},
  periodKinds: [],
});

type Route =
  | { days: "raw"; split?: Split }
  | { days: "totals"; totals: Totals; split: Split }
  | { days: "mixed"; split: Split };

/** Which path answers a question: raw rows, totals rows (totals.ts), or both (mixed.ts). */
function route(q: StatsQuery, picked: Picked): Route {
  const { profile, connector, tz, weekStart } = picked;
  if (q.bounds) return { days: "raw" };
  // A totals part of a mixed range is answered by totals days only: split
  // again, its edges would read raw hours the part next to it already reads.
  if (q.totalsBounds || q.totalsWhole) {
    const totals = resolveTotals(
      q,
      connector,
      tz,
      profile.totals ?? noTotals(today(tz, q.now)),
      weekStart,
      retentionKeptFrom(profile, connector),
      picked.projectTz,
    );
    return {
      days: "totals",
      totals,
      split: { range: totals.range, parts: [{ days: "totals", ...totals.range }] },
    };
  }
  const split = splitRange(
    profile,
    q,
    tz,
    connectorTimeZone(connector),
    connectorZoneOn(connector),
    weekStart,
  );
  if (split.parts.length > 1) return { days: "mixed", split };
  if (split.parts[0]?.days === "totals")
    return {
      days: "totals",
      // A connector whose export copy began before any totals were stored: its
      // days not copied yet answer empty, never from their partial raw rows.
      totals: resolveTotals(
        q,
        connector,
        tz,
        profile.totals ?? noTotals(split.range.start),
        weekStart,
        retentionKeptFrom(profile, connector),
        picked.projectTz,
      ),
      split,
    };
  return { days: "raw", split };
}

/**
 * A compared period whose days are of another kind than the asked range's
 * (or a mixed range on either side) is answered on its own and joined
 * (mixed.ts, join*). Returns its question, or null when one path answers both.
 */
function separateCompare(q: StatsQuery, picked: Picked, way: Route): StatsQuery | null {
  if ((q.compare ?? "none") === "none" || q.bounds || q.totalsBounds || q.totalsWhole) return null;
  const range = way.days === "totals" ? way.totals.range : way.split?.range;
  const preset = way.split?.preset;
  if (!range) return null;
  const prev = compareRange(range, q.compare ?? "none", preset);
  if (!prev) return null;
  const before: StatsQuery = {
    ...q,
    range: { from: prev.start, to: addDays(prev.end, -1) },
    compare: "none",
  };
  const other = route(before, picked);
  return way.days === "mixed" || other.days !== way.days ? before : null;
}

/** Visitor IDs that never reset, so a visitor's first visit is known. */
const keepsVisitors = (connector: AnalyticsConnectorRow) =>
  connector.saltPeriod === null || connector.saltPeriod === "fixed";

/**
 * The first day `all_time` covers for a connector, in the project's time
 * zone. A connector whose raw days come from an export: its first copied or
 * totals day (mixed.ts, firstDataDay). A connector without an export: its
 * first pageview, from the first day files of the counting copy. Else (only
 * totals days) undefined, and splitRange starts at its first totals day.
 * Every all_time answer (stats, group dashboard: group-days.ts) starts here.
 */
export async function allTimeFirstDay(
  s: Pick<StatsStores, "analytics">,
  connector: AnalyticsConnectorRow,
  profile: CopyProfile,
  tz: string,
): Promise<string | undefined> {
  if (profile.raw.days)
    return firstDataDay(profile, tz, connectorTimeZone(connector), connectorZoneOn(connector));
  const first = await firstRawAt(s, connector.id, profile, filtersBots(connector));
  return first === undefined ? undefined : today(tz, new Date(first));
}

/**
 * A connector without an export: the instant (ms) of its first recorded
 * pageview or event (an event can come before the first pageview, as a
 * tag's event the day before), from the day files up to two days after its
 * first pageview day. Undefined when it has none. When `filterBots` is true,
 * ignores bot-tagged rows and falls back to an uncapped scan if the earliest
 * day files held only bot rows.
 */
export async function firstRawAt(
  s: Pick<StatsStores, "analytics">,
  connectorId: string,
  profile: CopyProfile,
  filterBots = false,
): Promise<number | undefined> {
  // Fast path: profile.json caches the earliest non-bot raw instant (profile.ts).
  if (filterBots && profile.raw.firstRawAt !== undefined) {
    if (profile.raw.firstRawAt === null) return undefined;
    const ms = Date.parse(profile.raw.firstRawAt);
    return Number.isFinite(ms) ? ms : undefined;
  }
  const end = profile.raw.from
    ? new Date(Date.parse(`${profile.raw.from}T00:00:00Z`) + 2 * 86_400_000)
    : null;
  const where = filterBots ? sql` where not coalesce(is_bot, false)` : sql``;
  const ask = async (table: string, col: string, capped: boolean) => {
    const [row] = await s.analytics
      .query<{ first: string | null }>(
        connectorId,
        sql`select epoch_ms(min(${sql.raw(col)}))::varchar as first from ${sql.raw(table)}${where}`,
        // Only the day files before the end (a connector without pageviews: all).
        capped && end ? { ranges: [[new Date(0), end]] } : {},
      )
      .catch(() => [] as { first: string | null }[]);
    return row?.first ? Number(row.first) : undefined;
  };
  const scan = async (capped: boolean) => {
    const found = (
      await Promise.all([
        ask("pageviews", "viewed_at", capped),
        ask("events", "occurred_at", capped),
      ])
    ).filter((t): t is number => t !== undefined && Number.isFinite(t));
    return found.length ? Math.min(...found) : undefined;
  };
  const fast = await scan(true);
  if (fast !== undefined || !filterBots || !end) return fast;
  return scan(false);
}

/** Turns the question's range into exact UTC times in the project's time zone. */
async function resolve(
  s: StatsStores,
  q: StatsQuery,
  picked?: Awaited<ReturnType<typeof pick>>,
): Promise<Resolved> {
  const { tz, weekStart, connector, profile } = picked ?? (await pick(s, q));
  const currencies = profile.raw.currencies ?? [];
  const has = {
    newVisitors: keepsVisitors(connector),
    keyEvents: profile.raw.keyEvents,
    // Revenue in two currencies is never added.
    revenue: profile.raw.revenue && currencies.length <= 1,
  };
  if (q.bounds) {
    // A raw part of a mixed range: exact instants, labelled with the project's days.
    const { start, end } = q.bounds;
    const fromMs = dayStart(start.day, start.tz);
    const toMs = dayStart(end.day, end.tz);
    const sDay = today(tz, new Date(fromMs));
    const eDay = addDays(today(tz, new Date(toMs - 1)), 1);
    return {
      projectId: q.projectId,
      connector,
      tz,
      weekStart,
      hosts: connector.hostnames.map(host),
      range: { start: sDay, end: eDay },
      prev: null,
      from: new Date(fromMs),
      to: new Date(toMs),
      prevFrom: null,
      prevTo: null,
      now: q.now,
      has,
      currencies,
      leftOut: { notes: [], unavailable: [] },
      preview: q.previewGroup,
      filterBots: filtersBots(connector),
      metricFilters: q.metricFilters ?? [],
      ...(q.metricPages !== undefined ? { metricPages: q.metricPages } : {}),
      allFilters: q.filters ?? [],
    };
  }
  const day = today(tz, q.now);
  const input = q.range ?? "last_30_days";
  let range: DateRange;
  let preset: Preset | undefined;
  if (typeof input === "string") {
    if (!PRESETS.includes(input)) throw new Error(`Unknown time range: ${input}`);
    preset = input;
    const firstDay =
      input === "all_time" ? await allTimeFirstDay(s, connector, profile, tz) : undefined;
    range = presetRange(input, day, firstDay, weekStart);
  } else range = customRange(input.from, input.to);
  const prev = compareRange(range, q.compare ?? "none", preset);
  // A connector whose raw days come from an export: never the hours of a
  // connector day not copied whole, at either edge (mixed.ts, rawEdges).
  const connectorTz = connectorTimeZone(connector);
  const zoneOn = connectorZoneOn(connector);
  const edges = rawEdges(profile.raw.days, range, tz, connectorTz, zoneOn);
  const prevEdges = prev ? rawEdges(profile.raw.days, prev, tz, connectorTz, zoneOn) : null;
  const fromDate = new Date(dayStart(edges.start.day, edges.start.tz));
  const toDate = new Date(dayStart(edges.end.day, edges.end.tz));
  const prevFromDate = prevEdges
    ? new Date(dayStart(prevEdges.start.day, prevEdges.start.tz))
    : null;
  const prevToDate = prevEdges ? new Date(dayStart(prevEdges.end.day, prevEdges.end.tz)) : null;
  const now = leftOutMeta([edges.leftOut.start, edges.leftOut.end].filter((l) => l !== undefined));
  const was = leftOutMeta(
    [prevEdges?.leftOut.start, prevEdges?.leftOut.end].filter((l) => l !== undefined),
    "Compared period, ",
  );
  return {
    projectId: q.projectId,
    connector,
    tz,
    weekStart,
    hosts: connector.hostnames.map(host),
    range,
    prev,
    from: fromDate,
    to: toDate,
    prevFrom: prevFromDate,
    prevTo: prevToDate,
    now: q.now,
    has,
    currencies,
    leftOut: {
      notes: [...now.notes, ...was.notes],
      unavailable: [...now.unavailable, ...was.unavailable],
    },
    preview: q.previewGroup,
    filterBots: filtersBots(connector),
    metricFilters: q.metricFilters ?? [],
    ...(q.metricPages !== undefined ? { metricPages: q.metricPages } : {}),
    allFilters: q.filters ?? [],
  };
}

const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/** The UTC ranges a question reads, so the counting copy opens only those days. */
const ranges = (r: Resolved): [Date, Date][] =>
  r.prevFrom && r.prevTo
    ? [
        [r.from, r.to],
        [r.prevFrom, r.prevTo],
      ]
    : [[r.from, r.to]];

/** Runs a counting query for a question. */
async function counted<T>(s: StatsStores, r: Resolved, query: SQL, groups: GroupsNeeded) {
  return s.analytics.query<T>(r.connector.id, query, {
    ranges: ranges(r),
    tables: await tablesFor(s, r.projectId, r.preview, groups, r.metricPages),
  });
}

/** The groups the filters need in the counting copy (only theirs). */
const usesGroups = (filters: Filter[]) => filterGroupRefs(filters);

/** SQL condition excluding bot rows when the connector's bot filter is enabled. */
const notBot = (r: Resolved, alias: string) =>
  r.filterBots ? sql`not coalesce(${sql.raw(`${alias}.is_bot`)}, false)` : sql`true`;

/** SQL selecting page_key values matching whole-dashboard performance filters in the asked range. */
function metricPagesSubquery(r: Resolved): SQL {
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
function pageScopeSql(r: Resolved, alias: "p" | "e"): SQL {
  const col = sql.raw(`${alias}.page_key`);
  if (r.metricPagesCte) return sql`${col} in (select page_key from _metric_pages)`;
  if (r.metricPages !== undefined)
    return r.metricPages.length ? sql`${col} in (select page_key from metric_pages)` : sql`false`;
  if (!r.metricFilters.length) return sql`true`;
  return sql`${col} in (${metricPagesSubquery(r)})`;
}

/** Page keys matching metricFilters on raw days (used when separateCompare splits raw and totals). */
async function rawMatchingPages(
  s: StatsStores,
  q: StatsQuery,
  picked: Picked,
  metricFilters: readonly MetricFilter[],
): Promise<string[]> {
  checkMetricFilters(metricFilters);
  const r = await resolve(s, { ...q, compare: "none", metricFilters: [...metricFilters] }, picked);
  const rows = await counted<{ page_key: string }>(
    s,
    { ...r, prev: null, prevFrom: null, prevTo: null, metricFilters: [], metricPages: undefined },
    metricPagesSubquery(r),
    usesGroups(r.allFilters),
  );
  return rows.map((x) => x.page_key);
}

/**
 * Resolves whole-dashboard performance filters (`metricFilters`) to the exact
 * matching page keys on the asked connector and range (for compare-tool.ts, so
 * both tools are compared on the same matched page set).
 */
export async function resolveMetricPages(s: StatsStores, q: StatsQuery): Promise<string[]> {
  const metricFilters = q.metricFilters ?? [];
  checkMetricFilters(metricFilters);
  if (!metricFilters.length) return [];
  const picked = await pick(s, q);
  const currentOnly: StatsQuery = { ...q, compare: "none", metricFilters: undefined };
  const way = route(currentOnly, picked);
  return way.days === "raw"
    ? rawMatchingPages(s, currentOnly, picked, metricFilters)
    : way.days === "totals"
      ? totalsMatchingPages(s, currentOnly, way.totals, metricFilters)
      : mixedMatchingPages(s, currentOnly, way.split, metricFilters);
}

/**
 * Validates and prepares whole-dashboard performance filters (`metricFilters`).
 * Single-path raw queries evaluate them directly in DuckDB; totals, mixed, and
 * separateCompare queries resolve the matching page keys once on the asked range
 * and apply them to both periods.
 */
async function prepareMetricFilters<Q extends StatsQuery>(
  s: StatsStores,
  q: Q,
  picked: Picked,
  way: Route,
  before: StatsQuery | null,
): Promise<{ q: Q; way: Route; before: StatsQuery | null }> {
  const metricFilters = q.metricFilters;
  if (!metricFilters?.length) return { q, way, before };
  checkMetricFilters(metricFilters);
  if (way.days === "raw" && !before) return { q, way, before };
  const currentOnly: StatsQuery = { ...q, compare: "none", metricFilters: undefined };
  const matched =
    way.days === "raw"
      ? await rawMatchingPages(s, currentOnly, picked, metricFilters)
      : way.days === "totals"
        ? await totalsMatchingPages(s, currentOnly, way.totals, metricFilters)
        : await mixedMatchingPages(s, currentOnly, way.split, metricFilters);
  // Single matching page on pure totals without separateCompare: keep as a normal
  // page filter so GA4 can still use exact period/range visitors.
  if (matched.length === 1 && way.days === "totals" && !before) {
    const nextQ: Q = {
      ...q,
      filters: [...(q.filters ?? []), { field: "page" as const, values: matched }],
      metricFilters: undefined,
      metricPages: undefined,
    };
    return { q: nextQ, way: route(nextQ, picked), before: null };
  }
  const nextQ: Q = { ...q, metricFilters: undefined, metricPages: matched };
  const nextBefore = before ? { ...before, metricFilters: undefined, metricPages: matched } : null;
  return { q: nextQ, way: route(nextQ, picked), before: nextBefore };
}

function context(r: Resolved): FilterContext {
  return {
    projectId: r.projectId,
    hosts: r.hosts,
    inRanges: (col) => inRanges(col, r),
    period: (col) => period(col, r),
    notBot: (alias) => notBot(r, alias),
  };
}

/** Rows in the range, or in either range when comparing. */
function inRanges(col: string, r: Resolved) {
  const c = sql.raw(col);
  const current = sql`(${c} >= ${ts(r.from)} and ${c} < ${ts(r.to)})`;
  if (!r.prevFrom || !r.prevTo) return current;
  return sql`(${current} or (${c} >= ${ts(r.prevFrom)} and ${c} < ${ts(r.prevTo)}))`;
}

/** 0 for the asked period, 1 for the compared one (always earlier). */
const period = (col: string, r: Resolved) =>
  r.prev ? sql`(case when ${sql.raw(col)} >= ${ts(r.from)} then 0 else 1 end)` : sql`0`;

const VISIT_SET = new Set<string>(VISIT_FIELDS);
const VISITOR_SET = new Set<string>(VISITOR_FIELDS);

/** Joins to the visit (`vi`) and visitor (`vr`), only when a filter or breakdown uses them. */
function joins(alias: "p" | "e", filters: Filter[], uses: string[] = []) {
  const fields = [...filters.map((f) => f.field), ...uses];
  const parts: SQL[] = [];
  if (fields.some((f) => VISIT_SET.has(f)))
    parts.push(sql.raw(` join visits vi on vi.id = ${alias}.visit_id`));
  if (fields.some((f) => VISITOR_SET.has(f)))
    parts.push(sql.raw(` join visitors vr on vr.id = ${alias}.visitor_id`));
  return sql.join(parts, sql``);
}

/**
 * Pageviews that match the filters, with extra columns. `uses` names the
 * breakdown fields the extra columns read.
 */
function views(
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
function customEvents(r: Resolved, filters: Filter[], extra: SQL = sql``, uses: string[] = []) {
  return sql`select e.id, e.visit_id, e.visitor_id, e.occurred_at, ${period("e.occurred_at", r)} as period ${extra}
    from events e ${joins("e", filters, uses)}
    where ${inRanges("e.occurred_at", r)}
      and not e.engagement_only and ${notBot(r, "e")} and ${pageScopeSql(r, "e")} and ${whereFilters(filters, "event", context(r))}`;
}

type Counts = {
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
async function count(s: StatsStores, r: Resolved, filters: Filter[], key: CountKey) {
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

/** ` and` the key is one of these (null too, when listed): appended to views(). */
function onlyKeys(col: SQL, keys: (string | null)[]) {
  const named = keys.filter((k): k is string => k !== null);
  return sql` and (${inList(col, named)}${keys.includes(null) ? sql` or ${col} is null` : sql``})`;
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

/**
 * A new visitor: first seen in the same period as the pageview (and, with
 * `more`, the same chart step). Only for a connector whose visitor IDs never reset.
 */
function newVisitorParts(r: Resolved, more: SQL = sql``) {
  if (!r.has.newVisitors) return { join: sql``, col: sql`` };
  return {
    join: sql` left join (select id as new_visitor, first_seen_at from visitors) vn on vn.new_visitor = p.visitor_id`,
    col: sql`, coalesce(${inRanges("vn.first_seen_at", r)} and ${period("vn.first_seen_at", r)} = ${period("p.viewed_at", r)}${more}, false) as is_new`,
  };
}

function metrics(c: Counts | undefined, has: Resolved["has"]): Metrics {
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
 * The first instant the connector can have data at, and the project's day it
 * is in: the start of its first raw or totals day in the connector's time
 * zone (a totals day's numbers may be anywhere in it), or its first
 * pageview. Undefined when it can't tell.
 */
async function firstDataAt(
  s: StatsStores,
  q: StatsQuery,
): Promise<{ at: number; day: string } | undefined> {
  const picked = await pick(s, q);
  const { connector, profile } = picked;
  const zoneOn = connectorZoneOn(connector);
  const starts: number[] = [];
  const own = [profile.raw.days?.[0]?.[0], profile.totals?.firstData ?? undefined].filter(
    (d): d is string => Boolean(d),
  );
  for (const d of own) starts.push(dayStart(d, zoneOn(d)));
  if (!profile.raw.days) {
    // No export: the first recorded pageview or event itself.
    const first = await firstRawAt(s, connector.id, profile, filtersBots(connector));
    if (first !== undefined) starts.push(first);
  }
  if (!starts.length) return undefined;
  const at = Math.min(...starts);
  return { at, day: today(picked.tz, new Date(at)) };
}

/**
 * The project's day of the connector's first data (firstDataAt), or
 * undefined when it can't tell. The cards use it to say how much of a range
 * a source covers.
 */
export async function firstDataDayOf(s: StatsStores, q: StatsQuery): Promise<string | undefined> {
  return (await firstDataAt(s, q).catch(() => undefined))?.day;
}

/**
 * The instant up to which the connector has all its data (compare-tool.ts):
 * GA4's instant it has sent its numbers up to (not-in-yet.ts; Infinity when
 * it has sent everything up to now); a synced connector's copy cursor, the
 * end of its latest copied window (-Infinity when it has none), however
 * recent; Infinity for Pragnatics' tag (its hits are stored as they come).
 */
export async function dataInUntil(s: StatsStores, q: StatsQuery): Promise<number> {
  const { connector, profile } = await pick(s, q);
  const now = (q.now ?? new Date()).getTime();
  if (connector.type === "pragnatics") return Number.POSITIVE_INFINITY;
  if (connector.type === "ga4")
    return (await ga4InUntil(s, connector, profile, now)) ?? Number.POSITIVE_INFINITY;
  const copy = await copyState(s.db, connector.id, new Date(now), new Date(now));
  return copy.mainData.completeUntil
    ? Date.parse(copy.mainData.completeUntil)
    : Number.NEGATIVE_INFINITY;
}

/**
 * The instants a connector has all its data between (compare-tool.ts): from
 * its first data (firstDataAt: the start of its first day, or its first
 * pageview without days; undefined when it can't tell) up to dataInUntil.
 */
export async function dataSpanOf(
  s: StatsStores,
  q: StatsQuery,
): Promise<{ from: number | undefined; until: number }> {
  const [first, until] = await Promise.all([
    firstDataAt(s, q).catch(() => undefined),
    dataInUntil(s, q).catch(() => Number.NEGATIVE_INFINITY),
  ]);
  return { from: first?.at, until };
}

/**
 * The instants a page or page group question's page data isn't copied yet
 * (compare-tool.ts): GA4's page report days not copied whole (pagesNotIn),
 * as the question counts them (`step`: a chart's step, whose steps cut
 * days). Empty when the question reads no page data, for another connector,
 * or when everything is copied. A comparison of two tools needs none of
 * these (not even the small part a change tolerates).
 */
export async function pageGapsOf(s: StatsStores, q: StatsQuery, step?: Step): Promise<Span[]> {
  const now = (q.now ?? new Date()).getTime();
  try {
    const p = await pick(s, q);
    return (await pagesOf(s, q, p, now, step)) ?? [];
  } catch {
    // Can't tell: the whole time isn't known to be copied.
    return [{ from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY }];
  }
}

/**
 * Where the answer's periods stand against the connector's first data
 * (compared as instants: a property day starts at another hour than the
 * project's, so a project day before the property's first date may still
 * hold its first hours), with one short note first for each:
 *
 * - `none`: the asked range ends before it (its numbers are unknown, not 0);
 * - `noData`: the compared period ends before it (nothing to compare with),
 *   marked `meta.previous.noData`;
 * - `partial`: the first data falls inside the compared period, marked
 *   `meta.previous.partial`: it keeps its numbers (a real 0 too), but a
 *   change against part of a period would be a made-up jump, so none is given.
 *
 * `at` and `day`: the first data's instant and the project's day it is in
 * (absent when unknown). The callers make the numbers null.
 */
async function firstDataMarks(
  s: StatsStores,
  q: StatsQuery,
  meta: Meta,
): Promise<{ at?: number; day?: string; noData?: boolean; partial?: boolean; none?: boolean }> {
  const first = await firstDataAt(s, q).catch(() => undefined);
  if (!first) return {};
  const out: { at: number; day: string; noData?: boolean; partial?: boolean; none?: boolean } = {
    ...first,
  };
  const notes: string[] = [];
  // The asked range itself ends before the first data: nothing to show (unknown, not 0).
  const rangeTo = Date.parse(meta.range.to);
  if (!Number.isNaN(rangeTo) && rangeTo <= first.at) {
    out.none = true;
    notes.push(noDataBeforeNote(first.day));
  }
  const prev = meta.previous;
  if (prev) {
    const from = Date.parse(prev.from);
    const to = Date.parse(prev.to);
    if (!Number.isNaN(to) && to <= first.at) {
      prev.noData = true;
      out.noData = true;
      if (!out.none) notes.push(noEarlierDataNote(first.day));
    } else if (!Number.isNaN(from) && from < first.at && first.at < to) {
      prev.partial = true;
      out.partial = true;
      notes.push(partlyCoveredNote(first.day));
    }
  }
  if (notes.length)
    meta.notes = [...notes, ...(meta.notes ?? []).filter((n) => !notes.includes(n))];
  return out;
}

/** How every note on days before a connector's first data starts (the page shows them by the chart). */
export const NO_DATA_BEFORE = "No data before ";

/** "No data before 11 Jul 2026.": steps (or a whole range) before the connector's first data. */
export const noDataBeforeNote = (first: string) => `${NO_DATA_BEFORE}${dayText(first)}.`;

/**
 * "No data before 11 Jul 2026, so the earlier period is only partly covered
 * and no change is shown.": the compared period holds the first data.
 */
export const partlyCoveredNote = (first: string) =>
  `${NO_DATA_BEFORE}${dayText(first)}, so the earlier period is only partly covered and no change is shown.`;

/** Every number unknown (null), and no range: a compared period without data. */
export function unknownNumbers<T extends object>(m: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m)) {
    if (/(AtLeast|AtMost)$/.test(k)) continue;
    out[k] = typeof v === "number" ? null : v;
  }
  return out as T;
}

/** % change for each number, one decimal. */
export function change(current: object, previous: object): Change {
  const out: Record<string, number | null> = {};
  const before = previous as Record<string, unknown>;
  for (const [name, a] of Object.entries(current)) {
    if (typeof a !== "number" && a !== null) continue;
    const b = before[name];
    out[name] =
      a === null || typeof b !== "number" || !b ? null : Math.round(((a - b) / b) * 1000) / 10;
  }
  return out as Change;
}

async function meta(s: StatsStores, r: Resolved): Promise<Meta> {
  const { db } = s;
  const fmt = (range: DateRange, from: Date, to: Date) => ({
    start: range.start,
    end: lastDay(range.end),
    from: from.toISOString(),
    to: to.toISOString(),
  });
  const fromDay = r.prev?.start ?? r.range.start;
  const stateKey = `${r.connector.id}:${r.to.getTime()}:${fromDay}`;
  let pair = s.sharedMeta?.get(stateKey) as Promise<[CopyState, number]> | undefined;
  if (!pair) {
    pair = Promise.all([
      copyState(db, r.connector.id, r.to, r.now, fromDay),
      analyticsWaiting({ db }, r.connector.id),
    ]);
    s.sharedMeta?.set(stateKey, pair);
  }
  const [copy, countingWaiting] = await pair;
  return {
    connector: {
      connectorId: r.connector.id,
      name: r.connector.name,
      primary: r.connector.primary,
    },
    days: "raw",
    timeZone: r.tz,
    range: fmt(r.range, r.from, r.to),
    ...(r.prev && r.prevFrom && r.prevTo ? { previous: fmt(r.prev, r.prevFrom, r.prevTo) } : {}),
    copy,
    countingWaiting,
    currency: r.currencies.length === 1 ? (r.currencies[0] as string) : null,
    ...(r.leftOut.unavailable.length ? { unavailable: r.leftOut.unavailable } : {}),
    ...(r.currencies.length > 1 || r.leftOut.notes.length
      ? {
          notes: [
            ...r.leftOut.notes,
            ...(r.currencies.length > 1 ? [currencyNote(r.currencies)] : []),
          ],
        }
      : {}),
  };
}

const lastDay = (end: string) =>
  new Date(Date.parse(`${end}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * Projects, for clients choosing which one to ask about: each with its
 * connectors (which website analytics connector is primary) and the hostnames of
 * its page rules.
 */
export async function listProjects({ db }: Pick<StatsStores, "db">, ids?: Set<string>) {
  if (ids && ids.size === 0) return [];
  const visibleIds = ids ? [...ids] : null;
  const rows = await db
    .select({
      id: schema.projects.id,
      name: schema.projects.name,
      slug: schema.projects.slug,
      type: schema.projects.type,
      timeZone: schema.projects.timeZone,
      weekStart: schema.projects.weekStart,
      rawKeepMonths: schema.projects.rawKeepMonths,
    })
    .from(schema.projects)
    .where(visibleIds ? inArray(schema.projects.id, visibleIds) : undefined)
    .orderBy(schema.projects.name);
  if (!rows.length) return [];
  const projectIds = rows.map((p) => p.id);
  const linked = await db
    .select({
      projectId: schema.projectConnectors.projectId,
      id: schema.connectors.id,
      name: schema.connectors.name,
      type: schema.connectors.type,
      status: schema.connectors.status,
      primary: schema.projectConnectors.isPrimary,
      hostnames: schema.connectors.hostnames,
      lowercasePaths: schema.connectors.lowercasePaths,
      queryAllowlist: schema.connectors.queryAllowlist,
      mergeSlashes: schema.connectors.mergeSlashes,
      mergeHostnames: schema.connectors.mergeHostnames,
    })
    .from(schema.projectConnectors)
    .innerJoin(schema.connectors, eq(schema.connectors.id, schema.projectConnectors.connectorId))
    .where(inArray(schema.projectConnectors.projectId, projectIds))
    .orderBy(asc(schema.projectConnectors.createdAt), asc(schema.connectors.createdAt));
  const byProject = new Map<string, typeof linked>();
  for (const row of linked) {
    let list = byProject.get(row.projectId);
    if (!list) {
      list = [];
      byProject.set(row.projectId, list);
    }
    list.push(row);
  }
  const defaultRules = {
    hostnames: [] as string[],
    lowercasePaths: true,
    queryAllowlist: [] as string[],
    mergeSlashes: true,
    mergeHostnames: false,
  };
  return rows.map((p) => {
    const list = byProject.get(p.id) ?? [];
    const primary = list.find((r) => r.primary);
    const rules = primary ?? list.find((r) => r.type !== "github") ?? defaultRules;
    return {
      ...p,
      hostnames: pageRulesOf(rules).hostnames,
      connectors: list.map(({ id, name, type, status, primary: isPrimary }) => ({
        id,
        name,
        type,
        status,
        primary: isPrimary,
      })),
    };
  });
}

// ---------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------

export interface Overview {
  meta: Meta;
  current: Metrics;
  previous?: Metrics;
  change?: Change;
}

/** The headline numbers for a range, with the compared period when asked. */
export async function overview(s0: StatsStores, q: StatsQuery): Promise<Overview> {
  const s =
    s0.sharedPicked && s0.sharedMeta
      ? s0
      : {
          ...s0,
          sharedPicked: s0.sharedPicked ?? new Map(),
          sharedMeta: s0.sharedMeta ?? new Map(),
        };
  const answer = await overviewOf(s, q);
  const [first, late] = await Promise.all([
    firstDataMarks(s, q, answer.meta),
    lateMarks(s, q, answer.meta),
  ]);
  if (first.none) answer.current = unknownNumbers(answer.current);
  if ((first.noData || first.none) && answer.previous)
    answer.previous = unknownNumbers(answer.previous);
  // A compared period with data on only some of its days: its numbers stay,
  // but a change against it would be a made-up jump ("↑1,874%").
  if ((first.noData || first.partial || first.none) && answer.change)
    answer.change = unknownNumbers(answer.change);
  lateOverview(late, answer, first);
  return answer;
}

/**
 * Numbers GA4 has not sent yet (lateMarks): unknown, not 0, and no change
 * against part of a period. Changes `answer` in place.
 */
function lateOverview(
  late: LateMarks | undefined,
  answer: Pick<Overview, "meta" | "current" | "previous" | "change">,
  first: { noData?: boolean; none?: boolean },
) {
  if (!late) return;
  const current = first.none ? null : late.period(answer.meta.range);
  const previous = answer.previous && !first.noData ? late.period(answer.meta.previous) : null;
  // A period only its page reports are missing for: the totals answer made
  // its stored numbers unknown and kept GA4's own visitors (pagesBlanked).
  const kept = (m: object, p: { from: string; to: string } | undefined) =>
    pagesBlanked.has(m) && late.sitePeriod(p) !== "none";
  if (current === "none" && !kept(answer.current, answer.meta.range))
    answer.current = unknownNumbers(answer.current);
  if (previous === "none" && answer.previous && !kept(answer.previous, answer.meta.previous))
    answer.previous = unknownNumbers(answer.previous);
  if ((current || previous) && answer.change) answer.change = unknownNumbers(answer.change);
  late.note(
    current === "none"
      ? late.today
        ? "today"
        : "range"
      : previous === "none"
        ? "earlier"
        : current || previous
          ? "part"
          : null,
  );
}

/**
 * When GA4 has not sent all of an answer's numbers up to now (not-in-yet.ts):
 * how much of a period is in, and the note (first in the notes, and
 * `meta.notInYet`). Undefined when all is in, or for another connector.
 * `step`: a chart's step (the one it was drawn with), whose steps cut days.
 */
async function lateMarks(s: StatsStores, q: StatsQuery, meta: Meta, step?: Step) {
  // A part of a mixed range: the whole range is marked (mixed.ts adds the parts).
  if (q.part) return undefined;
  const now = (q.now ?? new Date()).getTime();
  const inUntil = await pick(s, q)
    .then(async (p) => ({
      site: await ga4InUntil(s, p.connector, p.profile, now),
      // Never in the way of the site's marks.
      pages: await pagesOf(s, q, p, now, step).catch(() => undefined),
      tz: p.tz,
    }))
    .catch(() => undefined);
  if (!inUntil || (inUntil.site === undefined && inUntil.pages === undefined)) return undefined;
  const { site, pages } = inUntil;
  // What isn't in yet: everything after the site's instant, and each page
  // day not copied whole (each period and step judged by its own days).
  const gaps = joinSpans([
    ...(site !== undefined ? [{ from: site, to: Number.POSITIVE_INFINITY }] : []),
    ...(pages ?? []),
  ]);
  const at = gaps[0]?.from as number;
  // The page reports end first: the note says so, not that GA4 hasn't sent.
  const byPages = pages?.[0] !== undefined && (site === undefined || pages[0].from < site);
  // Not one stretch up to now: the note gives no "up to" time.
  const some = gaps.length > 1 || (gaps[0]?.to ?? now) < now;
  const range = meta.range;
  const rangeTo = Date.parse(range.to);
  const trailingStop = Number.isNaN(rangeTo) ? now : Math.min(now, rangeTo);
  // Only a gap running up to the end of the asked range (capped at now) counts
  // as trailing; an older gap inside the range stays settled.
  const trailingGap = gaps.filter((g) => g.from < trailingStop && g.to >= trailingStop);
  const periodAt = (notIn: number | Span[], p: { from: string; to: string } | undefined) => {
    const from = Date.parse(p?.from ?? "");
    const to = Date.parse(p?.to ?? "");
    return Number.isNaN(from) || Number.isNaN(to) ? null : periodIn(notIn, now, { from, to });
  };
  return {
    at,
    now,
    /** How long [from, to) is not in yet. */
    out: (from: number, to: number) => spanIn(gaps, from, to),
    /** How long [from, to) sits in the trailing gap up to min(now, range.to). */
    trailingOut: (from: number, to: number) => spanIn(trailingGap, from, to),
    /** How long [from, to) GA4 hasn't sent of the site's numbers (page reports aside). */
    siteOut: (from: number, to: number) =>
      site === undefined ? 0 : spanIn([{ from: site, to: Number.POSITIVE_INFINITY }], from, to),
    period: (p: { from: string; to: string } | undefined) => periodAt(gaps, p),
    /** How much of a period GA4 has sent of the site's numbers (page reports aside). */
    sitePeriod: (p: { from: string; to: string } | undefined) =>
      site === undefined ? null : periodAt(site, p),
    /** The asked range is today. */
    today: range.start === range.end && range.start === today(meta.timeZone, new Date(now)),
    note: (what: Parameters<typeof notInYetNote>[0] | null) => {
      if (!what) return;
      const note = byPages
        ? pagesNote(what, at, inUntil.tz, now, some)
        : notInYetNote(what, at, inUntil.tz, now);
      meta.notInYet = note;
      meta.notes = [note, ...(meta.notes ?? []).filter((n) => n !== note)];
    },
  };
}

/**
 * A page or page group question on GA4's totals days: the spans its copied
 * page reports don't hold yet (pagesNotIn). A chart's steps cut days as the
 * chart counts them (`step`); not for an hourly chart, which reads only
 * hours.
 */
async function pagesOf(s: StatsStores, q: StatsQuery, p: Picked, now: number, step?: Step) {
  if (p.connector.type !== "ga4" || !p.profile.totals || step === "hour") return undefined;
  const way = route(q, p);
  const t =
    way.days === "totals"
      ? way.totals
      : way.days === "mixed"
        ? resolveTotals(
            q,
            p.connector,
            p.tz,
            p.profile.totals,
            p.weekStart,
            retentionKeptFrom(p.profile, p.connector),
            p.projectTz,
          )
        : null;
  const pageLike = q.metricFilters?.length
    ? [...(q.filters ?? []), { field: "page" as const, values: ["/"] }]
    : (q.filters ?? []);
  if (!t || kindFor(t, pageLike) !== "page") return undefined;
  return pagesNotIn(s, step ? stepCuts(t, step) : t, p.profile.raw.days, now);
}

/**
 * Numbers not in yet for a list's rows that all ask alike (the groups list:
 * each group's page reports are the same days): lateMarks read once for
 * `q`, and `apply` marks one row's answer as overview() marks it. Undefined
 * when everything of these periods (their meta) is in. `none`: nothing of
 * the asked period is in.
 */
export async function lateRows(
  s: StatsStores,
  q: StatsQuery,
  meta: Pick<Meta, "range" | "previous" | "timeZone">,
) {
  const m = { ...meta } as Meta;
  const late = await lateMarks(s, q, m);
  const current = late?.period(meta.range) ?? null;
  if (!late || (current === null && late.period(meta.previous) === null)) return undefined;
  return {
    none: current === "none",
    apply: <A extends Pick<Overview, "current" | "previous" | "change">>(answer: A): A => {
      const a = { ...answer, meta: m };
      lateOverview(late, a, { noData: meta.previous?.noData });
      return { ...answer, current: a.current, previous: a.previous, change: a.change };
    },
    /** The note (after apply). */
    note: () => m.notInYet,
  };
}

type LateMarks = NonNullable<Awaited<ReturnType<typeof lateMarks>>>;

async function overviewOf(s: StatsStores, q0: StatsQuery): Promise<Overview> {
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const before0 = separateCompare(q0, picked, way0);
  const { q, way, before } = await prepareMetricFilters(s, q0, picked, way0, before0);
  if (before) {
    const [now, was] = await Promise.all([
      overview(s, { ...q, compare: "none" }),
      answerable(() => overview(s, before)),
    ]);
    return joinOverview(now, was);
  }
  if (way.days === "mixed") return mixedOverview(s, q, way.split, picked);
  if (way.days === "totals") return (await totalsOverview(s, q, way.totals)) as Overview;
  const r = await resolve(s, q, picked);
  const [rows, m] = await Promise.all([
    count(s, r, q.filters ?? [], {
      views: sql`null::text`,
      events: { key: sql`null::text` },
    }),
    meta(s, r),
  ]);
  const current = metrics(
    rows.find((x) => x.period === 0),
    r.has,
  );
  const result: Overview = { meta: m, current };
  if (r.prev) {
    result.previous = metrics(
      rows.find((x) => x.period === 1),
      r.has,
    );
    result.change = change(current, result.previous);
  }
  return result;
}

// ---------------------------------------------------------------------------
// 2. Over time
// ---------------------------------------------------------------------------

export interface OverTime {
  meta: Meta;
  step: Step;
  points: {
    time: string;
    current: Metrics;
    previousTime?: string;
    previous?: Metrics;
    /**
     * A week or month where two parts' days meet in two time zones (a GA4
     * range of totals days in its own time zone and raw days in the
     * project's): drawn, its numbers the exact count of these instants, a
     * few hours more or less than one step. On a blank step (null numbers: a
     * day, or a step off by a day or more): the instants it would hold.
     */
    seam?: Seam;
    /** The same for the compared numbers (another period's, or another tool's own days). */
    previousSeam?: Seam;
    /**
     * The step's numbers can still grow: it is still going on (today, this
     * hour, this week or month, up to the range's end), or GA4 has sent only
     * part of it so far. Left out when the step is finished. Only for the
     * asked numbers, never the compared ones.
     */
    incomplete?: true;
  }[];
}

const STEPS: Step[] = ["hour", "day", "week", "month"];

/** `2026-11-01T01:00|-240` → `2026-11-01T01:00-04:00`; other steps are unchanged. */
function label(key: string | undefined) {
  if (!key?.includes("|")) return key ?? "";
  const [time, minutes] = key.split("|");
  const m = Number(minutes);
  const abs = Math.abs(m);
  return `${time}${m < 0 ? "-" : "+"}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/**
 * The numbers for each hour, day, week or month in the range. Steps with no
 * data are zero. Compared steps line up by position: the first day with the
 * first day of the compared period.
 */
export async function overTime(
  s0: StatsStores,
  q: StatsQuery & { step?: Step },
): Promise<OverTime> {
  const s =
    s0.sharedPicked && s0.sharedMeta
      ? s0
      : {
          ...s0,
          sharedPicked: s0.sharedPicked ?? new Map(),
          sharedMeta: s0.sharedMeta ?? new Map(),
        };
  const answer = await overTimeOf(s, q);
  // Another connector's exact steps (compare-tool.ts): judged there, by this
  // connector's data, never by the steps' labels.
  if (q.stepSpans) return answer;
  // Steps that start later than now have no numbers yet (unknown, not 0): a
  // chart of today stops at the current hour instead of falling to 0.
  const now = q.now ?? new Date();
  const local = today(answer.meta.timeZone, now);
  for (const p of answer.points)
    if (stepAfter(p.time, now.getTime(), local)) p.current = unknownNumbers(p.current);
  const [, first] = await Promise.all([lateSteps(s, q, answer), firstDataMarks(s, q, answer.meta)]);
  if (first.at === undefined) return markIncomplete(answer, now);
  // Steps that end before the connector's first data have no numbers
  // (unknown), not zeros: a chart never draws months of 0 before a site was
  // connected, and Traffic by hour never averages them in.
  const ends = (times: (string | undefined)[], to: string | undefined) =>
    times.map((_, i) => times[i + 1] ?? to);
  const nowEnds = ends(
    answer.points.map((p) => p.time),
    answer.meta.range.to,
  );
  const prevEnds = ends(
    answer.points.map((p) => p.previousTime),
    answer.meta.previous?.to,
  );
  let blanked = false;
  answer.points.forEach((p, i) => {
    if (stepBefore(nowEnds[i], first)) {
      if (p.current.pageviews !== null || p.current.visitors !== null) blanked = true;
      p.current = unknownNumbers(p.current);
    }
    if (p.previous && (first.noData || stepBefore(prevEnds[i], first)))
      p.previous = unknownNumbers(p.previous);
  });
  if (blanked && first.day) {
    const note = noDataBeforeNote(first.day);
    if (!answer.meta.notes?.some((n) => n.startsWith(NO_DATA_BEFORE)))
      answer.meta.notes = [note, ...(answer.meta.notes ?? [])];
  }
  return markIncomplete(answer, now);
}

/** The first day of the month after the one holding `day` ("2026-12-12" → "2027-01-01"). */
const nextMonthStart = (day: string) => {
  const [y = 0, m = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

/**
 * Marks the steps still going on at `now` (`incomplete`): a step that has
 * started and ends after now, its end cut at the range's end. Days, weeks and
 * months are the chart's (`meta.chartTimeZone`, else the project's). A step
 * with no numbers (a future hour, days before the first data, a step not in
 * yet) is never marked; one GA4 has sent part of (lateSteps) stays marked.
 */
export function markIncomplete<T extends Pick<OverTime, "meta" | "step" | "points">>(
  answer: T,
  now: Date,
): T {
  const tz = answer.meta.chartTimeZone ?? answer.meta.timeZone;
  const at = now.getTime();
  const rangeTo = Date.parse(answer.meta.range.to ?? "");
  answer.points.forEach((p, i) => {
    if (!hasNumbers(p.current)) {
      delete p.incomplete;
      return;
    }
    const start = stepInstant(p.time, tz);
    if (Number.isNaN(start)) return;
    const day = p.time.slice(0, 10);
    const next = answer.points[i + 1]?.time;
    const natural =
      answer.step === "hour"
        ? next
          ? stepInstant(next, tz)
          : start + 3_600_000
        : answer.step === "day"
          ? stepInstant(addDays(day, 1), tz)
          : answer.step === "week"
            ? stepInstant(addDays(day, 7), tz)
            : stepInstant(nextMonthStart(day), tz);
    const end = Number.isNaN(rangeTo) ? natural : Math.min(natural, rangeTo);
    if (start <= at && at < end) p.incomplete = true;
  });
  return answer;
}

/** Some drawn chart number is known (not null); range-only bounds (*AtLeast/*AtMost) don't count. */
const hasNumbers = (m: object) =>
  Object.entries(m).some(
    ([k, v]) => typeof v === "number" && !k.endsWith("AtLeast") && !k.endsWith("AtMost"),
  );

/**
 * Chart steps GA4 has not sent yet (not-in-yet.ts) are unknown, not 0: a
 * step whose asked days (the step cut to the range: a week that starts
 * before the range counts from the range's start) start after the instant
 * GA4 sent its numbers up to, and an hour that ends after it. A day, week or
 * month GA4 sent part of keeps its numbers. One note when a step had numbers
 * (0s) before, unless the answer already has one (a detail's overview).
 */
async function lateSteps(
  s: StatsStores,
  q: StatsQuery,
  answer: Pick<OverTime, "meta" | "step" | "points">,
) {
  const late = await lateMarks(s, q, answer.meta, answer.step);
  if (!late) return;
  const tz = answer.meta.timeZone;
  const hourly = answer.step === "hour";
  // How much of a step GA4 hasn't sent: "all" (blanked), "part" (a day,
  // week or month GA4 sent part of: kept, but marked incomplete) or "none".
  const state = (
    time: string | undefined,
    end: string | undefined,
    range: { from: string; to: string } | undefined,
    outOf = late.out,
  ): "all" | "part" | "none" => {
    if (!time) return "none";
    const from = Math.max(stepInstant(time, tz), Date.parse(range?.from ?? "") || -Infinity);
    const to = Math.min(
      end ? stepInstant(end, tz) : Number.NaN,
      Date.parse(range?.to ?? "") || Infinity,
    );
    if (!(from < late.now)) return "none";
    // A step judged by its own instants up to now: an hour when any of it
    // isn't in, any other step when none of it is (as one wholly after the
    // instant GA4 has sent up to).
    const stop = Math.max(Math.min(Number.isNaN(to) ? from + 1 : to, late.now), from + 1);
    const out = outOf(from, stop);
    if (hourly && !Number.isNaN(to)) return out > 0 ? "all" : "none";
    if (out >= stop - from) return "all";
    // Only a trailing gap running up to now marks a step as still in progress;
    // an older page-report gap in the middle of a range stays settled.
    return outOf === late.out && late.trailingOut(from, stop) > 0 ? "part" : "none";
  };
  const open = (...at: Parameters<typeof state>) => state(...at) === "all";
  // A step only its page reports are missing for keeps the numbers GA4
  // itself counted for exactly that step, stored or asked (countedSteps).
  const blank = <T extends object>(
    m: T,
    ...at: [string | undefined, string | undefined, { from: string; to: string } | undefined]
  ): T => {
    const out = unknownNumbers(m);
    const kept = countedSteps.get(m);
    if (!kept || open(...at, late.siteOut)) return out;
    for (const name of kept)
      (out as Record<string, unknown>)[name] = (m as Record<string, unknown>)[name];
    return out;
  };
  const ends = (times: (string | undefined)[], to: string | undefined) =>
    times.map((_, i) => times[i + 1] ?? to);
  const nowEnds = ends(
    answer.points.map((p) => p.time),
    answer.meta.range.to,
  );
  const prevEnds = ends(
    answer.points.map((p) => p.previousTime),
    answer.meta.previous?.to,
  );
  let blanked = false;
  answer.points.forEach((p, i) => {
    const sent = state(p.time, nowEnds[i], answer.meta.range);
    if (sent === "all") {
      if (p.current.pageviews !== null || p.current.visitors !== null) blanked = true;
      p.current = blank(p.current, p.time, nowEnds[i], answer.meta.range);
    } else if (sent === "part") p.incomplete = true;
    if (p.previous && open(p.previousTime, prevEnds[i], answer.meta.previous))
      p.previous = blank(p.previous, p.previousTime, prevEnds[i], answer.meta.previous);
  });
  if (!blanked || answer.meta.notInYet) return;
  late.note(late.period(answer.meta.range) === "none" ? (late.today ? "today" : "range") : "steps");
}

/**
 * Whether a step starts after now: an hour (with its offset) after the
 * instant, any other step on a later local day than today's.
 */
function stepAfter(time: string, now: number, today: string): boolean {
  if (/(Z|[+-]\d{2}:\d{2})$/.test(time)) {
    const t = Date.parse(time);
    return !Number.isNaN(t) && t > now;
  }
  return time.slice(0, 10) > today;
}

/**
 * Whether a step that ends at `end` is wholly before the connector's first
 * data. `end` is the next step's label (the project's local "2026-07-11T00:00",
 * or an hour with its offset, "2026-07-11T05:00+05:30") or the range's end
 * instant (ISO). A local date-only step ends at that day's midnight, before
 * the first data when that day is the first day or earlier.
 */
function stepBefore(end: string | undefined, first: { at?: number; day?: string }): boolean {
  if (!end || first.at === undefined || !first.day) return false;
  if (/(Z|[+-]\d{2}:\d{2})$/.test(end)) {
    const t = Date.parse(end);
    return !Number.isNaN(t) && t <= first.at;
  }
  return end.slice(0, 10) <= first.day;
}

async function overTimeOf(s: StatsStores, q0: StatsQuery & { step?: Step }): Promise<OverTime> {
  const { db } = s;
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const before0 = separateCompare(q0, picked, way0);
  const { q, way, before } = await prepareMetricFilters(s, q0, picked, way0, before0);
  if (before) {
    const now = await overTime(s, { ...q, compare: "none" });
    return joinOverTime(now, await answerable(() => overTime(s, { ...before, step: now.step })));
  }
  if (way.days === "mixed") return mixedOverTime(s, q, way.split, picked);
  if (way.days === "totals") return (await totalsOverTime(s, q, way.totals)) as OverTime;
  const r = await resolve(s, q, picked);
  if (q.stepSpans) return spannedOverTime(s, q, r, q.stepSpans);
  const step = q.step ?? autoStep(r.range);
  if (!STEPS.includes(step)) throw new Error(`Unknown chart step: ${step}`);
  const unit = sql.raw(`'${step}'`);
  // Weeks start on the project's week start: SQL's weeks start on Monday, so
  // the time is moved forward before cutting it to its week and back after.
  const shift = step === "week" ? weekShiftDays(r.weekStart) : 0;
  const days = sql.raw(`interval '${shift} days'`);
  const trunc = (local: SQL) =>
    shift
      ? sql`(date_trunc('week', ${local} + ${days}) - ${days})`
      : sql`date_trunc(${unit}, ${local})`;
  // Hours carry the UTC offset, so the repeated hour when clocks go back is
  // two steps, not one.
  // Postgres lists the steps, and the counting copy (DuckDB) labels the rows;
  // both write the same key, for example 2026-11-01T01:00|-240.
  const offset = (col: SQL) =>
    sql`(extract(epoch from (${col} at time zone ${r.tz}) - (${col} at time zone 'UTC')) / 60)::int`;
  // Rows are grouped by a number and labelled once per step: for hours, the
  // local hour's epoch seconds times 10,000 plus the UTC offset in minutes + 1,000.
  const bucket = (col: string) => {
    const c = sql.raw(col);
    const local = trunc(sql`${c} at time zone ${r.tz}`);
    if (step !== "hour") return local;
    const minutes = sql`date_diff('minute', ${c} at time zone 'UTC', ${c} at time zone ${r.tz})`;
    return sql`(epoch(${local})::bigint * 10000 + ${minutes} + 1000)`;
  };
  const format = (k: SQL) =>
    step === "hour"
      ? sql`strftime(make_timestamp((${k} // 10000) * 1000000), '%Y-%m-%dT%H:%M') || '|' || ((${k} % 10000) - 1000)::varchar`
      : sql`strftime(${k}, '%Y-%m-%dT%H:%M')`;
  const counting = count(s, r, q.filters ?? [], {
    views: bucket("p.viewed_at"),
    events: { key: bucket("e.occurred_at") },
    format,
    firstSeenKey: bucket,
  });
  // Hours start at the project's hour that holds `from`: a raw range cut at
  // a connector's day start (mixed.ts, rawEdges) can begin mid-hour, as
  // 10:30 in India for New York's midnight, and rows are grouped by the
  // project's whole hours. Rows are still read from the exact instant.
  const hourOf = (t: Date) =>
    sql`(${ts(t)} - ((${ts(t)} at time zone ${r.tz}) - date_trunc('hour', ${ts(t)} at time zone ${r.tz})))`;
  // An hour step is a local hour with its UTC offset, as the rows are keyed.
  // Clocks can move by half an hour (Australia/Lord_Howe), so the instants are
  // walked every 15 minutes and each step listed once, labelled with its first
  // local time: the half hour left after clocks go forward 30 minutes is
  // 02:30+11:00, the half hour repeated after they go back is 01:30+10:30.
  const localCalendarSeries = (range: DateRange): { key: string; time: string }[] => {
    const out: { key: string; time: string }[] = [];
    if (step === "day") {
      for (let d = range.start; d < range.end; d = addDays(d, 1)) {
        const t = `${d}T00:00`;
        out.push({ key: t, time: t });
      }
    } else if (step === "week") {
      const dow = new Date(Date.parse(`${range.start}T00:00:00Z`)).getUTCDay();
      const back = (dow - r.weekStart + 7) % 7;
      for (let d = addDays(range.start, -back); d < range.end; d = addDays(d, 7)) {
        const t = `${d}T00:00`;
        out.push({ key: t, time: t });
      }
    } else {
      for (let d = `${range.start.slice(0, 7)}-01`; d < range.end; d = nextMonthStart(d)) {
        const t = `${d}T00:00`;
        out.push({ key: t, time: t });
      }
    }
    return out;
  };
  const series = async (range: DateRange, from: Date, to: Date) =>
    step === "hour"
      ? await db.execute<{ key: string; time: string }>(sql`
            with b as (
              select b from generate_series(${hourOf(from)}, ${ts(to)} - interval '1 microsecond', interval '15 minutes') b
              union select ${ts(to)} - interval '1 microsecond'),
            k as (
              select b, to_char(date_trunc('hour', b at time zone ${r.tz}), 'YYYY-MM-DD"T"HH24:MI') as hour,
                ${offset(sql`b`)} as off
              from b)
            select hour || '|' || off as key,
              to_char(min(b) at time zone ${r.tz}, 'YYYY-MM-DD"T"HH24:MI') || '|' || off as time
            from k group by hour, off order by min(b)`)
      : localCalendarSeries(range);
  const [rows, m, times, prevTimes] = await Promise.all([
    counting,
    meta(s, r),
    series(r.range, r.from, r.to),
    r.prev && r.prevFrom && r.prevTo ? series(r.prev, r.prevFrom, r.prevTo) : [],
  ]);
  const byPeriodKey = new Map<string, Counts>();
  for (const x of rows) byPeriodKey.set(`${x.period}:${x.key}`, x);
  const find = (p: number, key: string | undefined) =>
    key === undefined ? undefined : byPeriodKey.get(`${p}:${key}`);
  return {
    meta: m,
    step,
    points: times.map((t, i) => ({
      time: label(t.time),
      current: metrics(find(0, t.key), r.has),
      ...(r.prev
        ? {
            previousTime: label(prevTimes[i]?.time),
            previous: metrics(find(1, prevTimes[i]?.key), r.has),
          }
        : {}),
    })),
  };
}

/** An instant (ms) as SQL, from a number only. */
const instant = (ms: number) => {
  if (!Number.isFinite(ms)) throw new Error("A chart step's instant is not a time");
  return sql.raw(`'${new Date(ms).toISOString()}'::timestamptz`);
};

/**
 * A chart of another connector's exact steps (StatsQuery stepSpans): each
 * row counted in the step whose spans hold it, in one question. Steps are
 * labels of a chart answer (dates, hours with their offset), checked before
 * they go into SQL.
 */
async function spannedOverTime(
  s: StatsStores,
  q: StatsQuery & { step?: Step },
  r: Resolved,
  steps: NonNullable<StatsQuery["stepSpans"]>,
): Promise<OverTime> {
  const name = (time: string) => {
    if (!/^[0-9T:.+\-Z]+$/.test(time)) throw new Error(`Unknown chart step: ${time}`);
    return sql.raw(`'${time}'`);
  };
  const whens = steps.flatMap((x) => x.spans.map((span) => ({ time: x.time, span })));
  const bucket = (col: string) => {
    const c = sql.raw(col);
    if (!whens.length) return sql`null::varchar`;
    const cases = whens.map(
      ({ time, span }) =>
        sql`when ${c} >= ${instant(span.from)} and ${c} < ${instant(span.to)} then ${name(time)}`,
    );
    return sql`(case ${sql.join(cases, sql` `)} end)`;
  };
  const [rows, m] = await Promise.all([
    count(s, r, q.filters ?? [], {
      views: bucket("p.viewed_at"),
      events: { key: bucket("e.occurred_at") },
      firstSeenKey: bucket,
    }),
    meta(s, r),
  ]);
  return {
    meta: m,
    step: q.step ?? "day",
    points: steps.map((x) => ({
      time: x.time,
      current: metrics(
        rows.find((row) => row.period === 0 && row.key === x.time),
        r.has,
      ),
    })),
  };
}

/**
 * Whether a connector's raw rows hold every visit of [from, to) (ms), so it
 * can count any instants there (compare-tool.ts): a connector without an
 * export or totals days (Umami, the tag), or one whose every day touching
 * them is copied whole from its export.
 */
export async function rawCovers(
  s: StatsStores,
  q: StatsQuery,
  from: number,
  to: number,
): Promise<boolean> {
  if (!(from < to)) return false;
  const { connector, profile } = await pick(s, q);
  const copied = profile.raw.days;
  if (!copied) return !profile.totals;
  if (!profile.raw.from) return false;
  const zoneOn = connectorZoneOn(connector);
  const first = ownDayOf(from, zoneOn, connectorTimeZone(connector));
  // At most about 11 years of days.
  for (let d = first, i = 0; i < 4000; d = addDays(d, 1), i++) {
    if (dayStart(d, zoneOn(d)) >= to) return true;
    if (!copied.some(([a, b]) => d >= a && d <= b)) return false;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. Top lists
// ---------------------------------------------------------------------------

export const BREAKDOWNS = [
  "page",
  "title",
  "hostname",
  "group",
  ...VISIT_FIELDS,
  ...VISITOR_FIELDS,
  "event",
  "property",
] as const;
export type Breakdown = (typeof BREAKDOWNS)[number];

export interface TopRow {
  value: string | null;
  /** Page groups: the group's name (value is its ID). */
  label?: string;
  /** Null on totals days when not exact (see visitorsAtLeast and visitorsAtMost). */
  visitors: number | null;
  visitorsAtLeast?: number;
  visitorsAtMost?: number | null;
  visits: number | null;
  pageviews: number | null;
  /** Visit numbers, for breakdowns that describe a whole visit or visitor. */
  bounceRate?: number | null;
  avgVisitDuration?: number | null;
  engagedVisits?: number | null;
  engagementRate?: number | null;
  /** Null when the connector lacks them. */
  newVisitors?: number | null;
  keyEvents?: number | null;
  revenue?: number | null;
  /** Pages only: visits that started or ended on the page. */
  entries?: number;
  exits?: number;
  /** Events and properties: times it happened. */
  events?: number | null;
  previous?: Omit<TopRow, "value" | "previous" | "change">;
  change?: Change;
}

export interface TopList {
  meta: Meta;
  by: Breakdown;
  rows: TopRow[];
  /** More rows after these. */
  more: boolean;
}

export interface TopQuery extends StatsQuery {
  by: Breakdown;
  /** For `property`: the property name. */
  key?: string;
  /** Default 10, at most 1000. */
  limit?: number;
  offset?: number;
  /** Keep rows whose value contains this (any case; countries also by English name). */
  search?: string;
  /** Sort on this row field, or `value`; see topSorts. Default: the list's own order. */
  sort?: string;
  /** Default desc for numbers, asc for value. */
  dir?: "asc" | "desc";
  /** Internal: only these exact values (a compared period's numbers for the shown rows). */
  values?: (string | null)[];
  /**
   * Internal (mixed.ts): every row, unpaged, for the lists counted in memory
   * anyway (by group, event and property; their values are few).
   */
  all?: boolean;
  /** List-level performance filters on this list's rows (`having=`). */
  having?: MetricFilter[];
}

const VISIT_METRICS_BY = new Set<string>([...VISIT_FIELDS, ...VISITOR_FIELDS, "page"]);

export function checkRawHaving(by: Breakdown, having: readonly MetricFilter[]) {
  if (!having.length) return;
  for (const f of having) {
    if (
      (by === "event" || by === "property") &&
      (f.metric === "pageviews" || f.metric === "bounceRate" || f.metric === "avgVisitDuration")
    )
      throw new Error(`A ${by} list can't be filtered by ${f.metric}`);
    if (
      (by === "title" || by === "hostname" || by === "group") &&
      (f.metric === "bounceRate" || f.metric === "avgVisitDuration")
    )
      throw new Error(`A ${by} list can't be filtered by ${f.metric}`);
  }
}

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

/**
 * topList's ranking on raw days: every value of the breakdown with its
 * visitors and pageviews in the asked period (`ranked`), and with `full`
 * every other number too (columns key, visitors, pageviews, visits,
 * bounces, totaltime, entries, exits, new_visitors, key_events, revenue).
 * `what` is how count counts the shown rows.
 */
function rawRanked(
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

/**
 * SQL: a raw top list row's field (toRow's numbers, from the counted
 * columns of topList's ranking), or null when its rows don't have it.
 */
function rawSortSql(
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

/**
 * Page groups: a pageview counts in every group its page is in. Membership is
 * worked out once per distinct page, not per pageview.
 */
/**
 * Batched sparkline series for multiple page groups in ONE counting-copy query
 * on pure raw ranges (cards.ts groupCards). Returns null when the range is not
 * purely raw, letting groupCards fall back to per-group overTime().
 */
export async function batchRawGroupSeries(
  s: StatsStores,
  q: StatsQuery & { step: "day" | "week" | "month"; groupIds: string[] },
): Promise<Map<
  string,
  { time: string; visitors: number | null; pageviews: number | null; incomplete?: true }[]
> | null> {
  if (!q.groupIds.length) return new Map();
  const picked = await pick(s, q);
  const way = route(q, picked);
  if (way.days !== "raw") return null;
  const r = await resolve(s, q, picked);
  const step = q.step;
  const unit = sql.raw(`'${step}'`);
  const shift = step === "week" ? weekShiftDays(r.weekStart) : 0;
  const shiftDays = sql.raw(`interval '${shift} days'`);
  const trunc = (local: SQL) =>
    shift
      ? sql`(date_trunc('week', ${local} + ${shiftDays}) - ${shiftDays})`
      : sql`date_trunc(${unit}, ${local})`;
  const bucket = trunc(sql`p.viewed_at at time zone ${r.tz}`);
  const idList = sql.join(
    q.groupIds.map((id) => sql`${id}`),
    sql`, `,
  );
  const [rows, m] = await Promise.all([
    counted<{ gid: string; key: string; visitors: number; pageviews: number }>(
      s,
      r,
      sql`
        with v as materialized (
          select p.visitor_id, p.page_key, ${bucket} as b
          from pageviews p
          where ${inRanges("p.viewed_at", r)} and ${notBot(r, "p")} and ${pageScopeSql(r, "p")}
        ),
        keys as (select distinct page_key from v),
        member as (
          select k.page_key, g.id as gid from keys k
          join page_groups g on g.project_id = ${r.projectId} and g.id in (${idList})
          where ${inGroupSql(sql.raw("k.page_key"), sql.raw("g.id"))}
        )
        select m.gid, strftime(v.b, '%Y-%m-%dT%H:%M') as key,
          count(distinct v.visitor_id)::float8 as visitors,
          count(*)::float8 as pageviews
        from v join member m using (page_key)
        group by m.gid, v.b`,
      true,
    ),
    meta(s, r),
  ]);
  const times: string[] = [];
  if (step === "day") {
    for (let d = r.range.start; d < r.range.end; d = addDays(d, 1)) times.push(`${d}T00:00`);
  } else if (step === "week") {
    const dow = new Date(Date.parse(`${r.range.start}T00:00:00Z`)).getUTCDay();
    const back = (dow - r.weekStart + 7) % 7;
    for (let d = addDays(r.range.start, -back); d < r.range.end; d = addDays(d, 7))
      times.push(`${d}T00:00`);
  } else {
    for (let d = `${r.range.start.slice(0, 7)}-01`; d < r.range.end; d = nextMonthStart(d))
      times.push(`${d}T00:00`);
  }
  const byGid = new Map<string, Map<string, { visitors: number; pageviews: number }>>();
  for (const row of rows) {
    let inner = byGid.get(row.gid);
    if (!inner) {
      inner = new Map();
      byGid.set(row.gid, inner);
    }
    inner.set(row.key, { visitors: Number(row.visitors), pageviews: Number(row.pageviews) });
  }
  const now = q.now ?? new Date();
  const local = today(m.timeZone, now);
  const first = await firstDataMarks(s, q, m);
  const labeled = times.map((t) => label(t));
  const ends = labeled.map((_, i) => labeled[i + 1] ?? m.range.to);
  const out = new Map<
    string,
    { time: string; visitors: number | null; pageviews: number | null; incomplete?: true }[]
  >();
  for (const gid of q.groupIds) {
    const inner = byGid.get(gid);
    const points: OverTime["points"] = labeled.map((time, i) => {
      const hit = inner?.get(times[i] as string);
      const unknown =
        stepAfter(time, now.getTime(), local) ||
        (first.at !== undefined && stepBefore(ends[i], first));
      return {
        time,
        current: {
          visitors: unknown ? null : (hit?.visitors ?? 0),
          pageviews: unknown ? null : (hit?.pageviews ?? 0),
        } as Metrics,
      };
    });
    const marked = markIncomplete({ meta: m, step, points }, now);
    out.set(
      gid,
      marked.points.map((p) => ({
        time: p.time,
        visitors: p.current.visitors,
        pageviews: p.current.pageviews,
        ...(p.incomplete ? { incomplete: true as const } : {}),
      })),
    );
  }
  return out;
}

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

// ---------------------------------------------------------------------------
// 4. Detail
// ---------------------------------------------------------------------------

export interface DetailQuery extends StatsQuery {
  /** The item: for example `{ field: "page", value: "/blog" }`, or a path with `op: "starts_with"`. */
  item: Filter;
  /** Rows per top list. Default 10. */
  limit?: number;
}

const DETAIL_LISTS: Breakdown[] = [
  "page",
  "channel",
  "referrer",
  "country",
  "device",
  "browser",
  "os",
  "event",
];

/** Everything about one item: the overview, a chart and top lists, all filtered to it. */
export async function detail(s0: StatsStores, q0: DetailQuery) {
  const s: StatsStores = {
    ...s0,
    sharedPicked: s0.sharedPicked ?? new Map(),
    sharedMeta: s0.sharedMeta ?? new Map(),
    lateShared: s0.lateShared ?? new Map(),
  };
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  // Mixed ranges, or a compared period of another kind: the overview, chart
  // and each list put the parts together.
  if (way0.days === "totals" && !separateCompare(q0, picked, way0)) {
    const combined = { ...q0, filters: [...(q0.filters ?? []), q0.item] };
    const combinedWay = route(combined, picked);
    const prepared = await prepareMetricFilters(s, combined, picked, combinedWay, null);
    const extraFilters = (prepared.q.filters ?? []).slice((q0.filters?.length ?? 0) + 1);
    const q: DetailQuery = {
      ...q0,
      filters: [...(q0.filters ?? []), ...extraFilters],
      metricFilters: undefined,
      metricPages: prepared.q.metricPages,
    };
    const way = prepared.way.days === "totals" ? prepared.way : way0;
    const answer = (await totalsDetail(
      s,
      q,
      way.totals,
      DETAIL_LISTS as FilterField[],
    )) as unknown as Awaited<ReturnType<typeof countedDetail>>;
    const first = await firstDataMarks(s, q, answer.meta);
    if (first.noData) {
      const o = answer.overview;
      if (o.previous) o.previous = unknownNumbers(o.previous);
      for (const p of answer.overTime.points)
        if (p.previous) p.previous = unknownNumbers(p.previous);
    }
    if ((first.noData || first.partial) && answer.overview.change)
      answer.overview.change = unknownNumbers(answer.overview.change);
    // Numbers GA4 has not sent yet, as overview() and overTime() mark them,
    // of the item (a page's own page reports).
    const asked = { ...q, filters: [...(q.filters ?? []), q.item] };
    const o = { meta: answer.meta, ...answer.overview };
    lateOverview(await lateMarks(s, asked, answer.meta), o, first);
    answer.overview = { current: o.current, previous: o.previous, change: o.change };
    await lateSteps(s, asked, { meta: answer.meta, ...answer.overTime });
    markIncomplete({ meta: answer.meta, ...answer.overTime }, q.now ?? new Date());
    return answer;
  }
  return countedDetail(s, q0);
}

async function countedDetail(s: StatsStores, q: DetailQuery) {
  const filters = [...(q.filters ?? []), q.item];
  const base = { ...q, filters };
  const [summary, chart, ...lists] = await Promise.all([
    overview(s, base),
    overTime(s, base),
    // A list the days can't give (a range or compared period with totals
    // days: GA4's daily reports have no referrers, or no events per page) is
    // left out with its reason, as totalsDetail does, never failing the rest.
    ...DETAIL_LISTS.filter((by) => by !== q.item.field).map((by) =>
      top(s, { ...base, by, limit: q.limit ?? 10 }).catch((error: unknown) => {
        if ((error as Error)?.constructor !== Error) throw error;
        return { by, rows: [], more: false, unavailable: (error as Error).message };
      }),
    ),
  ]);
  // One note on numbers not in yet: the overview's, when it has one.
  const chartNotes = summary.meta.notInYet
    ? (chart.meta.notes ?? []).filter((n) => n !== chart.meta.notInYet)
    : chart.meta.notes;
  return {
    meta: withChartNotes(summary.meta, { notes: chartNotes }),
    item: q.item,
    overview: { current: summary.current, previous: summary.previous, change: summary.change },
    overTime: { step: chart.step, points: chart.points },
    top: Object.fromEntries(
      lists.map((l) => [
        l.by,
        {
          rows: l.rows,
          more: l.more,
          ...("unavailable" in l ? { unavailable: l.unavailable } : {}),
        },
      ]),
    ),
  };
}

// ---------------------------------------------------------------------------
// 5. Events
// ---------------------------------------------------------------------------

/** Property names used by an event in the range, with how often each was sent. */
export async function eventProperties(s: StatsStores, q0: StatsQuery & { event: string }) {
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const { q, way } = await prepareMetricFilters(s, q0, picked, way0, null);
  if (way.days === "mixed") return mixedEventProperties(s, q, way.split);
  if (way.days === "totals") totalsEventProperties(way.totals);
  const r = await resolve(s, q, picked);
  const filters = [...(q.filters ?? []), { field: "event" as const, values: [q.event] }];
  const one = { ...r, prev: null, prevFrom: null, prevTo: null };
  const rows = await counted<{ key: string; events: number }>(
    s,
    one,
    sql`
    select ep.key, count(*)::float8 as events
    from (${customEvents(one, filters)}) e
    join event_properties ep on ep.event_id = e.id and ep.occurred_at = e.occurred_at
    group by ep.key order by 2 desc, 1`,
    usesGroups(filters),
  );
  return { meta: await meta(s, r), event: q.event, properties: rows };
}

// ---------------------------------------------------------------------------
// 6. Key events
// ---------------------------------------------------------------------------

export interface KeyEventsQuery extends StatsQuery {
  /** Default 50, at most 1000. */
  limit?: number;
  offset?: number;
  /** Internal (mixed.ts): every row, unpaged (they are counted in memory anyway). */
  all?: boolean;
}

/**
 * Key events (conversions): each event name with key events in the range,
 * with its key events, events and visitors, and key events per day. A connector
 * without key events answers no rows and says so.
 */
export async function keyEvents(s: StatsStores, q0: KeyEventsQuery) {
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const { q, way } = await prepareMetricFilters(s, q0, picked, way0, null);
  if (way.days === "mixed") return mixedKeyEvents(s, q, way.split);
  if (way.days === "totals") return totalsKeyEvents(s, q, way.totals);
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const r = await resolve(s, q, picked);
  const one: Resolved = { ...r, prev: null, prevFrom: null, prevTo: null };
  const filters = q.filters ?? [];
  const m: Meta = await meta(s, one);
  if (!r.has.keyEvents)
    return {
      meta: { ...m, notes: ["This connector has no key events, so there is nothing to list."] },
      rows: [],
      days: [],
      more: false,
    };
  const [rows, daily] = await Promise.all([
    counted<{
      event: string;
      keyEvents: number;
      events: number;
      visitors: number;
      revenue: number;
    }>(
      s,
      one,
      sql`select name as event, (count(*) filter (where is_key_event))::float8 as "keyEvents",
          count(*)::float8 as events, count(distinct visitor_id)::float8 as visitors,
          coalesce(sum(revenue), 0)::float8 as revenue
        from (${customEvents(one, filters, sql`, e.name, e.is_key_event, e.revenue`)}) e
        group by 1 having count(*) filter (where is_key_event) > 0`,
      usesGroups(filters),
    ),
    counted<{ date: string; keyEvents: number }>(
      s,
      one,
      sql`select strftime(occurred_at at time zone ${r.tz}, '%Y-%m-%d') as date,
          (count(*) filter (where is_key_event))::float8 as "keyEvents"
        from (${customEvents(one, filters, sql`, e.is_key_event`)}) e group by 1`,
      usesGroups(filters),
    ),
  ]);
  rows.sort(
    (a, b) => b.visitors - a.visitors || b.events - a.events || compareText(a.event, b.event),
  );
  const perDay = new Map(daily.map((d) => [d.date, d.keyEvents]));
  const days: { date: string; keyEvents: number }[] = [];
  for (let d = r.range.start; d < r.range.end; d = addDays(d, 1))
    days.push({ date: d, keyEvents: perDay.get(d) ?? 0 });
  return {
    meta: m,
    rows: (q.all ? rows : rows.slice(offset, offset + limit)).map((x) => ({
      ...x,
      revenue: r.has.revenue ? x.revenue : null,
    })),
    days,
    more: !q.all && rows.length > offset + limit,
  };
}
