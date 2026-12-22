// The numbers and meta every stats answer carries, the overview and chart answer shapes, and how numbers are made unknown or compared.
import type { CopyState } from "../copy-state.ts";
import type { Step } from "../range.ts";
import type { Seam } from "../step-spans.ts";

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

// ---------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------

export interface Overview {
  meta: Meta;
  current: Metrics;
  previous?: Metrics;
  change?: Change;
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
