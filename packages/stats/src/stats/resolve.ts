// Turns a question on raw days into its connector, exact instants and compared period, and builds the answer's meta.

import { analyticsWaiting, type CopyProfile } from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { type CopyState, copyState } from "../copy-state.ts";
import type { Filter } from "../filters.ts";
import type { PreviewGroup } from "../group-tables.ts";
import { dayStart } from "../hours.ts";
import type { MetricFilter } from "../metric-filters.ts";
import { currencyNote, firstDataDay, leftOutMeta, rawEdges } from "../mixed.ts";
import {
  addDays,
  compareRange,
  customRange,
  type DateRange,
  PRESETS,
  type Preset,
  presetRange,
  today,
  type WeekStart,
} from "../range.ts";
import { connectorTimeZone, connectorZoneOn } from "../totals.ts";
import type { Meta } from "./answer.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { pick } from "./route.ts";

export interface Resolved {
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
export async function resolve(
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

export async function meta(s: StatsStores, r: Resolved): Promise<Meta> {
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
