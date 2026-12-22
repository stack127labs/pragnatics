// The range in the address and a change to it, how many days a range covers, and the chart steps a range offers.
import {
  type AnalyticsSearch,
  DEFAULT_RANGE,
  isDay,
  RANGE_KEYS,
  type RangeKey,
  type StepKey,
} from "../analytics-search.ts";

// ---------------------------------------------------------------------------
// Ranges and queries
// ---------------------------------------------------------------------------

/** The API's preset names (`range=`) for the address's range keys. */
export const PRESET: Record<Exclude<RangeKey, "custom">, string> = {
  today: "today",
  yesterday: "yesterday",
  "7d": "last_7_days",
  "30d": "last_30_days",
  "90d": "last_90_days",
  month: "this_month",
  "last-month": "last_month",
  year: "this_year",
  all: "all_time",
};

/** The page's range: the address's, or the default for none or one the page doesn't know. */
export const rangeOf = (s: AnalyticsSearch): RangeKey =>
  s.range && (RANGE_KEYS as readonly string[]).includes(s.range) ? s.range : DEFAULT_RANGE;

/** Why custom dates can't be asked yet, or null. */
export function customError(s: AnalyticsSearch): string | null {
  if (rangeOf(s) !== "custom") return null;
  if (!s.from || !s.to) return "Pick a From and a To day.";
  if (s.from > s.to) return "From must be on or before To.";
  return null;
}

/** A change to the address's choices (not the filters): a key set to "" leaves it. */
export type Change = Partial<
  Record<"range" | "from" | "to" | "per" | "step" | "compare" | "source" | "type", string>
>;

/**
 * A new address from a change: the defaults, empty keys and a custom range's
 * dates leave when not needed. The filters stay as they are.
 */
export function withChoice(s: AnalyticsSearch, change: Change): AnalyticsSearch {
  const next: Record<string, unknown> = { ...s, ...change };
  if (next.range === DEFAULT_RANGE) delete next.range;
  if (next.compare === "previous") delete next.compare;
  if (next.range !== "custom") {
    delete next.from;
    delete next.to;
    delete next.per;
  }
  for (const key of ["from", "to"] as const) if (next[key] && !isDay(next[key])) delete next[key];
  for (const [key, value] of Object.entries(next))
    if (!value || (Array.isArray(value) && !value.length)) delete next[key];
  return next as AnalyticsSearch;
}

// ---------------------------------------------------------------------------
// Days and chart steps
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
export const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Days from `from` to `to`, both included. */
export const daysIn = (from: string, to: string) =>
  Math.round((dayMs(to) - dayMs(from)) / DAY_MS) + 1;

/**
 * How many days the range covers. `today` is today in the project's time
 * zone; `firstDay` (the connector's first copied day) sizes All time.
 */
export function rangeDays(s: AnalyticsSearch, today: string, firstDay?: string | null): number {
  switch (rangeOf(s)) {
    case "today":
    case "yesterday":
      return 1;
    case "7d":
      return 7;
    case "30d":
      return 30;
    case "90d":
      return 90;
    case "month":
      return daysIn(`${today.slice(0, 8)}01`, today);
    case "last-month": {
      const [y, m] = today.split("-").map(Number) as [number, number];
      const start = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
      const end = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
      return daysIn(start, end);
    }
    case "year":
      return daysIn(`${today.slice(0, 4)}-01-01`, today);
    case "all":
      return firstDay && firstDay <= today ? daysIn(firstDay, today) : Number.POSITIVE_INFINITY;
    case "custom":
      return s.from && s.to && s.from <= s.to ? daysIn(s.from, s.to) : 1;
  }
}

export interface StepOption {
  value: StepKey;
  label: string;
  /** False: shown but greyed out (hours on totals days). */
  enabled: boolean;
}

const STEP_LABEL: Record<StepKey, string> = {
  hour: "Hour",
  day: "Day",
  week: "Week",
  month: "Month",
};

/**
 * The chart steps that make sense for a range of `days`. `hours` is whether
 * the connector has hours for it: totals days are per day, so hour answers 400.
 */
export function stepOptions(days: number, hours: boolean): StepOption[] {
  const out: StepOption[] = [];
  if (days <= 7) out.push({ value: "hour", label: STEP_LABEL.hour, enabled: hours });
  if (days <= 400 || days === Number.POSITIVE_INFINITY)
    out.push({ value: "day", label: STEP_LABEL.day, enabled: true });
  if (days >= 14) out.push({ value: "week", label: STEP_LABEL.week, enabled: true });
  if (days >= 60) out.push({ value: "month", label: STEP_LABEL.month, enabled: true });
  return out;
}

/** The step used: the person's pick when it fits the range, else the range's own. */
export function pickStep(days: number, hours: boolean, asked?: StepKey): StepKey {
  const options = stepOptions(days, hours);
  if (asked && options.some((o) => o.value === asked && o.enabled)) return asked;
  if (days <= 2 && hours) return "hour";
  if (days <= 90) return "day";
  if (days <= 400) return "week";
  return "month";
}
