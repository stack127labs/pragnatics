// The stores a stats question reads from and what a stats question takes.

import type { AnalyticsEngine, ExtraTable } from "@pragnatics/analytics";
import type { Database } from "@pragnatics/db";
import type { Filter } from "../filters.ts";
import type { PreviewGroup } from "../group-tables.ts";
import type { MetricFilter } from "../metric-filters.ts";
import type { DayStart } from "../mixed.ts";
import type { Span } from "../not-in-yet.ts";
import type { Compare, Preset } from "../range.ts";
import type { RangeVisitors } from "../range-visitors.ts";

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
