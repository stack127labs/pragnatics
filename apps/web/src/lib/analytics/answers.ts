// The shapes of the stats API's answers: numbers, meta, overview, over time, top rows and what each connector can show.
import type { StepKey } from "../analytics-search.ts";

// ---------------------------------------------------------------------------
// The answers
// ---------------------------------------------------------------------------

/** An answer's numbers. A number the connector lacks is null. */
export interface StatsNumbers {
  /** Null on totals days when not exact: see visitorsAtLeast and visitorsAtMost. */
  visitors: number | null;
  visitorsAtLeast?: number;
  visitorsAtMost?: number | null;
  /**
   * Null on saved totals days of several pages together (a page group): a
   * visit can be in two of their rows. See visitsAtLeast and visitsAtMost.
   */
  visits: number | null;
  visitsAtLeast?: number;
  visitsAtMost?: number | null;
  pageviews: number | null;
  bounceRate?: number | null;
  /** Seconds. */
  avgVisitDuration?: number | null;
  pagesPerVisit?: number | null;
  /** Custom events (pageviews are not events). */
  events?: number | null;
  engagedVisits?: number | null;
  /** Engaged visits ÷ visits, as a percentage. */
  engagementRate?: number | null;
  /** Null when the connector's visitor IDs reset (Umami). */
  newVisitors?: number | null;
  /** Key events (conversions); null when the connector has none. */
  keyEvents?: number | null;
  /** In meta.currency; null when there is none or the days have two currencies. */
  revenue?: number | null;
}

export interface CopyState {
  mainData: { ready: boolean; completeUntil: string | null; secondsLeft: number | null };
  completeFrom: string | null;
  /** The asked range has no days still waiting to be copied. */
  rangeComplete: boolean;
}

export interface StatsMeta {
  connector: { connectorId: string; name: string; primary: boolean };
  days: "raw" | "totals" | "mixed";
  timeZone: string;
  /**
   * Local days; `end` is the last day. `from` and `to`: the exact instants
   * counted (ISO, [from, to)), which can differ for the same days (a list
   * that counts the connector's whole days where the tile counts the
   * project's hours).
   */
  range: { start: string; end: string; from?: string; to?: string };
  /** `noData`: the compared period is before the connector's first day of data (its numbers are null). */
  previous?: {
    start: string;
    end: string;
    noData?: boolean;
    /**
     * Another tool's chart (`compare=connector:ID`): its days (some or all)
     * are in this other time zone than the chart's, so those steps have no
     * compared numbers.
     */
    timeZone?: string;
  };
  /**
   * A chart compared with another tool (`compare=connector:ID`) drawn in
   * GA4's own days, in this time zone, not the project's (`timeZone` too).
   */
  chartTimeZone?: string;
  copy: CopyState;
  /**
   * Mixed ranges: days left out because their kind cannot answer (start and
   * end included). `reason`: one or two plain sentences; `detail`: the
   * technical why, when there is more.
   */
  unavailable?: { start: string; end: string; reason: string; detail?: string }[];
  /** Mixed ranges: the runs of one kind, in order (start and end included). */
  parts?: {
    days: "raw" | "totals";
    start: string;
    end: string;
    /** The part's exact instants (ISO, [from, to)). */
    from?: string;
    to?: string;
    unavailable?: string;
  }[];
  notes?: string[];
  /**
   * GA4 has not sent some of the numbers yet: one plain sentence ("GA4
   * hasn't sent today's numbers yet."). Those numbers are null, not 0.
   */
  notInYet?: string;
  /** The currency of revenue (ISO 4217); null when there is none or more than one. */
  currency?: string | null;
  /**
   * GA4 counted the numbers a little earlier (ISO): a page group's long
   * range, or (over-time) the oldest of its chart's weeks and months. The
   * count stands in for up to 2½ hours.
   */
  countedAt?: string;
}

/**
 * The one sentence for a number GA4 counted a little earlier (meta
 * countedAt), for its tooltip: "Counted by GA4 at 14:05; updated every hour
 * or two." The time is in `timeZone`, on a 24-hour clock, as the cards' own.
 */
export function countedTip(iso: string, timeZone: string): string {
  const at = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
  return `Counted by GA4 at ${at}.`;
}

export type MetricKey =
  | "visitors"
  | "visits"
  | "pageviews"
  | "bounceRate"
  | "avgVisitDuration"
  | "pagesPerVisit"
  | "events"
  | "engagementRate"
  | "newVisitors"
  | "keyEvents"
  | "revenue";

export interface OverviewAnswer {
  meta: StatsMeta;
  current: StatsNumbers;
  previous?: StatsNumbers;
  /** % change; null when the compared period had none. */
  change?: Partial<Record<MetricKey, number | null>>;
}

export interface OverTimePoint {
  /** Local time in meta.timeZone: `2026-11-24T10:00+05:30` for hours, `2026-11-24T00:00` else. */
  time: string;
  current: StatsNumbers;
  /** With compare: the compared period's point at the same position. */
  previousTime?: string;
  previous?: StatsNumbers;
  /**
   * A step where two parts' days meet in two time zones (GA4's own days and
   * the project's): with numbers, they count exactly these instants (a week
   * or month a few hours short or long); with null numbers, the step is blank.
   */
  seam?: Seam;
  /** The same for the compared numbers. */
  previousSeam?: Seam;
  /**
   * The step can still grow: it is still going on (today, this hour, this
   * week or month), or GA4 has sent only part of it. Never on compared numbers.
   */
  incomplete?: true;
}

/** The instants a chart step holds where two time zones' days meet (ISO, [from, to)). */
export interface Seam {
  from: string;
  to: string;
  fromTimeZone: string;
  toTimeZone: string;
}

export interface OverTimeAnswer {
  meta: StatsMeta;
  step: StepKey;
  points: OverTimePoint[];
}

export interface TopRow extends StatsNumbers {
  value: string | null;
  /** `by=group` only: the group's name (`value` is its ID, which filters). */
  label?: string;
  /** Pages only: visits that started or ended on the page. */
  entries?: number | null;
  exits?: number | null;
}

export interface TopAnswer {
  meta: StatsMeta;
  /** The breakdown that answered. */
  by?: string;
  rows: TopRow[];
  more: boolean;
}

export interface ConnectorCapabilities {
  connectorId: string;
  name: string;
  /** False while the counting copy is still being built (`message` says why). */
  ready: boolean;
  message?: string;
  raw: { from: string; to: string; breakdowns: string[]; steps: string[] } | null;
  totals: {
    from: string;
    to: string;
    timeZone: string;
    /**
     * The stored breakdowns, in the order the API tries them (the first with
     * every field asked answers), with the numbers each one has.
     */
    breakdowns: { name: string; fields: string[]; numbers?: string[] }[];
  } | null;
}

export interface CapabilitiesAnswer {
  connectors: ConnectorCapabilities[];
}
