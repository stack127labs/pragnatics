// The range as the Date range picker holds it, the address change for a picked range, and the words for the period and what it is compared with.
import {
  type AnalyticsSearch,
  type Change,
  type Compare,
  type CompareKey,
  rangeOf,
} from "../analytics.ts";
import { isDay } from "../analytics-search.ts";
import type { DateRangeValue } from "../date-range.ts";

// ---------------------------------------------------------------------------
// The range in the Date range picker
// ---------------------------------------------------------------------------

/**
 * The address's range as the picker holds it. A custom range missing a day
 * (an address typed by hand) shows the day it has, or today; the page says
 * what to fix and asks nothing until then.
 */
export function rangeValue(s: AnalyticsSearch, today: string): DateRangeValue {
  const range = rangeOf(s);
  if (range !== "custom") return { preset: range };
  const from = isDay(s.from) ? s.from : undefined;
  const to = isDay(s.to) ? s.to : undefined;
  const days = { from: from ?? to ?? today, to: to ?? from ?? today };
  return s.per ? { ...days, per: s.per } : days;
}

/**
 * The address change for a range picked in the picker or reached with its
 * arrows: `per` comes and goes with the value, so a step keeps its unit
 * through back, forward and links. A new range starts on its own chart step.
 */
export function rangeChange(v: DateRangeValue): Change {
  if ("preset" in v) return { range: v.preset, from: "", to: "", per: "", step: "" };
  return { range: "custom", from: v.from, to: v.to, per: v.per ?? "", step: "" };
}

const COMPARE_TEXT: Record<CompareKey, string> = {
  previous: "vs the period before",
  year: "vs the same days last year",
  none: "",
};

/**
 * The line on the right of Quick glance's title: "Last 30 days vs the period
 * before", or "Last 30 days vs Umami" compared with another tool (`tool`, its label).
 */
export const periodLine = (rangeName: string, compare: Compare, tool?: string) =>
  [
    rangeName,
    compare in COMPARE_TEXT ? COMPARE_TEXT[compare as CompareKey] : `vs ${tool ?? "another tool"}`,
  ]
    .filter(Boolean)
    .join(" ");

/** The legend's name for the dashed line: the period, or the other tool's label. */
export const earlierLabel = (compare: Compare, tool?: string) =>
  compare === "year"
    ? "Same days last year"
    : compare === "previous" || compare === "none"
      ? "Period before"
      : (tool ?? "Other tool");
