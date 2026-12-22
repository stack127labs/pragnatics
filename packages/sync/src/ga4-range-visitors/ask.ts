// What the stats layer asks and gets back, and the limits on range asks: time, token budget and pattern size.

import { type Ga4Quota, ga4Budget, nextHour, nextPacificMidnight } from "@pragnatics/connectors";
import { schema } from "@pragnatics/db";

export const { totalsRangeVisitors, syncState, pageGroups, pageGroupPages, pageGroupRules } =
  schema;

/** A Pragnatics filter (packages/stats/src/filters.ts), as the stats layer passes it. */
export interface RangeFilter {
  field: string;
  op?: "is" | "starts_with" | "ends_with" | "contains";
  values: string[];
  not?: boolean;
  key?: string;
}

/** What the stats layer asks: the connector's own visitors of [start, end) (its days). */
export interface RangeVisitorsAsk {
  projectId: string;
  connector: {
    id: string;
    type: string;
    config: Record<string, unknown>;
    hostnames: string[];
    lowercasePaths: boolean;
    queryAllowlist: string[];
    /** Page rules set later: left out, the rules before they could be set (both on). */
    mergeSlashes?: boolean;
    mergeHostnames?: boolean;
  };
  start: string;
  /** The day after the last day. */
  end: string;
  filters: RangeFilter[];
  /**
   * The caller stops waiting for GA4 then (its time for a whole answer, such
   * as the groups list's): a kept answer is still given, and an ask already
   * started goes on and is kept for the next read.
   */
  signal?: AbortSignal;
  /**
   * The caller needs visits too (the stored rows give them only as a range).
   * Left out: true. Only then is an answer kept before visits were asked
   * (visits null) asked again; never for the whole site (`site`), whose
   * visits the stored days give exactly.
   */
  visits?: boolean;
  /**
   * The exact instants asked (ISO, [from, to)), inside the property's days
   * [start, end): only those hours and minutes count (hourFilter).
   */
  window?: { from: string; to: string };
}

/**
 * GA4's numbers (visitors and visits: its users and sessions), or why there
 * are none (`quiet`: not a failure, nothing to say).
 */
export type RangeVisitorsAnswer =
  | {
      visitors: number;
      visits?: number;
      saved: boolean;
      /**
       * A page group's long range: GA4 counted these numbers then (ISO), and
       * its newest hours have moved on since (LONG_KEPT_MS).
       */
      countedAt?: string;
    }
  | { reason: string; quiet?: boolean };

/** A chart's step: a day, an ISO week (Monday to Sunday) or a calendar month. */
export type StepKind = "day" | "week" | "month";

/** Why week steps that don't start on Monday have no GA4 visitors. */
export const NOT_ISO_WEEKS =
  "GA4 counts weekly visitors only for Monday-to-Sunday weeks, and this project's weeks start on another day";

/**
 * What the stats layer asks for a chart: the connector's own visitors of each
 * step in [start, end) (its days). A step at the range's edge counts only its
 * days inside the range.
 */
export interface StepVisitorsAsk extends RangeVisitorsAsk {
  step: StepKind | "hour";
  /** The steps wanted, by their first day (not cut to the range), or their key with `windows`. */
  steps: string[];
  /** Each step's exact instants (ISO, [from, to)): asked one by one with hourFilter. */
  windows?: Record<string, { from: string; to: string }>;
}

/** Steps with windows asked in one read at most (4 batchRunReports requests of 5). */
export const STEP_WINDOWS_MAX = 20;

/**
 * GA4's numbers for the steps asked (by their first day), or why there are
 * none. A step asked but not in `visitors` (nor `visits`) has no exact
 * number: `missing` says why (GA4 may have withheld it under thresholding).
 */
export type StepVisitorsAnswer =
  | {
      visitors: Record<string, number>;
      visits: Record<string, number>;
      saved: boolean;
      missing?: string;
      /** Week or month steps of a page group counted earlier (the oldest such count, ISO): LONG_KEPT_MS. */
      countedAt?: string;
    }
  | { reason: string; quiet?: boolean };

/**
 * A page group's ranges of this many days or more are long: GA4's count from
 * the last LONG_KEPT_MS stands in for them.
 */
export const LONG_RANGE_DAYS = 32;
/**
 * How long GA4's count of a page group's long range (or its ISO week and
 * month steps) stands in after today's data moved on. GA4's count comes
 * from the daily job's asks ahead and from people's reads (kept in the
 * background), so it costs no extra tokens.
 */
export const LONG_KEPT_MS = 150 * 60_000;

/**
 * Whether an ask is a page group's own question, as the sync asks it ahead
 * (one group, no other filter, no exact hours): only that one is counted
 * again on the long cycle.
 */
export function groupOnly(ask: Pick<RangeVisitorsAsk, "filters" | "window">) {
  const [f, ...rest] = ask.filters;
  return (
    !rest.length &&
    !ask.window &&
    f?.field === "group" &&
    !f.not &&
    (f.op ?? "is") === "is" &&
    f.values.length === 1
  );
}

/** Days from `start` to `lastDay`, both included. */
export const daysIn = (start: string, lastDay: string) =>
  Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) +
  1;

/** Range asks stop while this share of a GA4 token budget or less is left. */
export const RANGE_BUDGET_SHARE = 0.5;
/** Default wait for a live ask, so a page never waits long. */
export const RANGE_TIMEOUT_MS = 4000;
/**
 * How long an ask goes on after its read stopped waiting: GA4's answer is
 * kept when it comes, so the next read of the same question is exact.
 */
export const RANGE_BACKGROUND_MS = 60_000;
/** How long a question of exact hours that GA4 answered incompletely is not asked again. */
export const LEFT_OUT_MS = 6 * 3_600_000;
/** At most this many asks ahead per sync run (presets and their compared periods). */
export const RANGE_AHEAD_MAX = 60;
/**
 * Pragnatics' limits on page path patterns in one question. Google documents
 * no limit on a filter's length or parts. Measured on 2026-12-07 on one
 * property (scripts/ga4-filter-probe.ts): one
 * FULL_REGEXP of 300,000 characters was accepted (5.1 s) and one of 1,000,000
 * refused (HTTP 400); an orGroup of 100 expressions of 10,000 characters
 * (1,000,000 in all) was accepted (9.3 s, 70 tokens); GA4 takes about 1 to
 * 1.5 s per 100,000 characters; a real 2,003-page group (94,874 characters in
 * 10 parts) took 1.9 s and 16 tokens. These limits keep a live ask under
 * about 3 s, inside RANGE_TIMEOUT_MS (4 s).
 * A pattern longer than one expression takes is split into several
 * FULL_REGEXP expressions in one `orGroup` of the same dimension filter, so
 * it stays one request and GA4 still counts each person once.
 */
/** The longest pattern in one FULL_REGEXP expression. */
export const GA4_REGEX_MAX_CHARS = 10_000;
/** At most this many FULL_REGEXP expressions in one question. */
export const GA4_REGEX_MAX_EXPRESSIONS = 20;
/** At most this many pattern characters in one question, all expressions together. */
export const GA4_REGEX_MAX_TOTAL_CHARS = 200_000;
/** The plain words for a page group whose filter is over these limits (about 45 characters a listed page). */
export const GROUP_TOO_LARGE =
  "GA4 can't count visitors for a group this large (over about 4,000 listed pages)";

const DAY_MS = 86_400_000;
export const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** When less than RANGE_BUDGET_SHARE of a budget is left: until it resets, else null. */
export function lowBudget(quota: Ga4Quota | null, serviceLevel: string, now: Date): Date | null {
  if (!quota) return null;
  const budget = ga4Budget(serviceLevel);
  const low = (part: { remaining: number } | null, limit: number) =>
    part !== null && part.remaining <= limit * RANGE_BUDGET_SHARE;
  if (low(quota.tokensPerDay, budget.day)) return nextPacificMidnight(now);
  if (
    low(quota.tokensPerHour, budget.hour) ||
    low(quota.tokensPerProjectPerHour, budget.projectHour)
  )
    return nextHour(now);
  return null;
}
