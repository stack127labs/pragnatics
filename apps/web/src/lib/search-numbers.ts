// What the search engine pages (Bing: lib/bing-page.ts, Search Console:
// lib/gsc-page.ts) share: how clicks, impressions, CTR and position are
// written, the four Quick glance tiles and their changes, the Pages columns,
// the period line and dates in the API's notes. No React here, so it is easy
// to test.

import type { TopListColumn } from "../components/dashboard/TopList.tsx";
import { type CompareKey, fullNumber } from "./analytics.ts";
import { addDays, countDays, dayLabel, spanLabel } from "./date-range.ts";
import type { QuickGlanceMetric, SeriesPoint } from "./quick-glance.ts";

/** A period as the APIs give it. */
export interface SearchPeriod {
  start: string;
  /** The day after the last day. */
  end: string;
  noData: boolean;
  /** How many of its days the source has data for. */
  days?: number;
  /** The compared period has data for a different number of days (or weeks) than the range. */
  partial?: boolean;
}

/** A period's numbers, as both APIs give them. */
export interface SearchNumbers {
  clicks: number;
  impressions: number;
  /** 0 to 1. */
  ctr: number | null;
  /** Rounded to 0.1. */
  position: number | null;
  /** The real counts are at least these. */
  atLeast?: boolean;
}

/** The day before an exclusive end. */
export const lastOf = (p: Pick<SearchPeriod, "end">) => addDays(p.end, -1);

/** CTR (0 to 1) as the tile writes it: "2.54%". */
export const ctrText = (ctr: number) => `${(ctr * 100).toFixed(2)}%`;
/** A position: "5.2". */
export const positionText = (p: number) => p.toFixed(1);
/** A count, exact with separators, "≥" first when it is at least this. */
export const countText = (n: number, atLeast = false) => `${atLeast ? "≥" : ""}${fullNumber(n)}`;

/** A row's CTR in the lists: "12.9%". */
export const ctrList = (v: number) => `${(v * 100).toFixed(1)}%`;

/**
 * The Pages card's columns (a multi-column Top list): Impr. and CTR leave on
 * a narrow card (under 470px), Position on a very narrow one (under 280px).
 * "≥" on the counts of a row marked at least.
 */
export const PAGE_COLUMNS: TopListColumn[] = [
  { id: "clicks", label: "Clicks", atLeast: true, width: 64 },
  {
    id: "impressions",
    label: "Impr.",
    spokenLabel: "Impressions",
    atLeast: true,
    width: 72,
    hide: "narrow",
  },
  { id: "ctr", label: "CTR", format: ctrList, width: 56, hide: "narrow" },
  { id: "position", label: "Position", format: positionText, width: 56, hide: "small" },
];

/** Every ISO day in a note ("2026-11-28") as "28 Nov 2026". */
export const readableDays = (text: string) =>
  text.replace(/\b(\d{4}-\d{2}-\d{2})\b/g, (day) => dayLabel(day));

/**
 * The period line on the Filter row's right: the range's name and days, then
 * what it is compared with, by its own days ("Last 30 days, 1 – 30 Nov 2026
 * vs 2 – 31 Oct"). Before the answer comes, the asked name alone.
 */
export function periodLine(
  name: string,
  compare: CompareKey,
  meta?: { to: string; previous?: SearchPeriod },
): string {
  if (compare === "none") return name;
  const prev = meta?.previous;
  if (!prev)
    return `${name} ${compare === "year" ? "vs the same days last year" : "vs the period before"}`;
  const last = lastOf(prev);
  // The year only when it differs from the range's.
  const sameYear = meta && last.slice(0, 4) === meta.to.slice(0, 4);
  return `${name} vs ${spanLabel(prev.start, last, { year: !sameYear })}`;
}

/**
 * The chart legend's two labels, each period's days ("9 Sep – 7 Dec"), with
 * the years when the two periods' years differ ("9 Sep – 7 Dec 2025").
 */
export function legendLabels(
  range: Pick<SearchPeriod, "start" | "end">,
  previous?: Pick<SearchPeriod, "start" | "end">,
): { current: string; earlier: string | null } {
  const last = lastOf(range);
  const year = !!previous && lastOf(previous).slice(0, 4) !== last.slice(0, 4);
  return {
    current: spanLabel(range.start, last, { year }),
    earlier: previous ? spanLabel(previous.start, lastOf(previous), { year }) : null,
  };
}

/** "21 days", "1 week": how much of a compared period has data. */
export const countOf = (n: number, unit: "day" | "week") => `${n} ${unit}${n === 1 ? "" : "s"}`;

// ---------------------------------------------------------------------------
// Quick glance
// ---------------------------------------------------------------------------

export type SearchMetricId = "clicks" | "impressions" | "ctr" | "position";

/** Rounds to `d` decimals, so a change is worked out from the numbers shown. */
export const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const pct = (from: number, to: number) => (from === 0 ? null : ((to - from) / from) * 100);

/** A metric's value from one point (CTR in percent for the chart). */
export function pointValue(
  id: SearchMetricId,
  p: {
    clicks: number | null;
    impressions: number | null;
    ctr: number | null;
    position?: number | null;
  },
): number | null {
  switch (id) {
    case "clicks":
      return p.clicks;
    case "impressions":
      return p.impressions;
    case "ctr":
      return p.ctr === null ? null : round(p.ctr * 100, 2);
    case "position":
      return p.position ?? null;
  }
}

interface MetricDef {
  id: SearchMetricId;
  label: string;
  better: "up" | "down";
  /** The tile's text. */
  text: (n: SearchNumbers) => string | null;
  /** The number the change is worked out from: the one shown, rounded the same way. */
  shown: (n: SearchNumbers) => number | null;
  /** The chip's text when the change isn't a percentage. */
  diff?: (d: number) => string;
  formatValue: (v: number) => string;
  formatAxis: (v: number) => string;
}

const compact = (v: number) =>
  Math.abs(v) >= 1e6
    ? `${round(v / 1e6, 1)}M`
    : Math.abs(v) >= 1e4
      ? `${Math.round(v / 1000)}K`
      : fullNumber(Math.round(v));

export const SEARCH_METRICS: MetricDef[] = [
  {
    id: "clicks",
    label: "Clicks",
    better: "up",
    text: (n) => countText(n.clicks, n.atLeast),
    shown: (n) => n.clicks,
    formatValue: fullNumber,
    formatAxis: compact,
  },
  {
    id: "impressions",
    label: "Impressions",
    better: "up",
    text: (n) => countText(n.impressions, n.atLeast),
    shown: (n) => n.impressions,
    formatValue: fullNumber,
    formatAxis: compact,
  },
  {
    id: "ctr",
    label: "CTR",
    better: "up",
    text: (n) => (n.ctr === null ? null : ctrText(n.ctr)),
    shown: (n) => (n.ctr === null ? null : round(n.ctr * 100, 2)),
    diff: (d) => `${Math.abs(d).toFixed(2)} pt`,
    formatValue: (v) => `${v.toFixed(2)}%`,
    formatAxis: (v) => `${round(v, 1)}%`,
  },
  {
    id: "position",
    label: "Avg position",
    better: "down",
    text: (n) => (n.position === null ? null : positionText(n.position)),
    shown: (n) => n.position,
    diff: (d) => Math.abs(d).toFixed(1),
    formatValue: positionText,
    // Axis steps are whole positions: "20", not "20.0".
    formatAxis: (v) => (Number.isInteger(v) ? String(v) : positionText(v)),
  },
];

/**
 * The two series lined up by their place in their own period, since the
 * chart pairs points by position: the point `k` days (or weeks, `step` 7)
 * after `currentStart` sits with the one `k` after `earlierStart`. A day one
 * side lacks (the earlier period starts before the source's first day) is a
 * null point, a gap, never a zero. Both cover the same places, from the first
 * either has to the last either has. No earlier points: both as they are.
 */
export function alignSeries(
  current: SeriesPoint[],
  currentStart: string,
  earlier: SeriesPoint[],
  earlierStart: string,
  step = 1,
): { current: SeriesPoint[]; earlier: SeriesPoint[] } {
  if (!earlier.length) return { current, earlier };
  const place = (start: string, time: string) => Math.round((countDays(start, time) - 1) / step);
  const byPlace = (points: SeriesPoint[], start: string) =>
    new Map(points.map((p) => [place(start, p.time.slice(0, 10)), p]));
  const now = byPlace(current, currentStart);
  const was = byPlace(earlier, earlierStart);
  const places = [...now.keys(), ...was.keys()];
  const first = Math.min(...places);
  const last = Math.max(...places);
  const fill = (m: Map<number, SeriesPoint>, start: string) =>
    Array.from(
      { length: last - first + 1 },
      (_, i) => m.get(first + i) ?? { time: addDays(start, (first + i) * step), value: null },
    );
  return { current: fill(now, currentStart), earlier: fill(was, earlierStart) };
}

/**
 * The four tiles: each one's text, the earlier text and the change, worked
 * out from the numbers shown (5.2 vs 5.0 is 0.2 worse, 2.54% vs 3.43% is 0.89
 * points down, clicks and impressions in %). `series(id)` gives a metric's
 * two series; `sub` a tile's quiet second label.
 */
export function searchMetrics(
  now: SearchNumbers | null,
  was: SearchNumbers | null,
  series: (id: SearchMetricId) => { current: SeriesPoint[]; earlier: SeriesPoint[] },
  sub: (id: SearchMetricId) => string | undefined = () => undefined,
  /** Comparison is on: a compared period without numbers shows "vs —", as on Analytics. */
  compared = false,
  /**
   * The compared period has data for fewer or more days (or weeks) than the
   * range: how much ("21 days"). Its clicks and impressions are then written
   * with it ("vs 11 in 21 days") and get no change: a sum over fewer days is
   * not a drop. CTR and position are averages and still compare.
   */
  uneven?: string,
): QuickGlanceMetric[] {
  return SEARCH_METRICS.map((m): QuickGlanceMetric => {
    const sum = m.id === "clicks" || m.id === "impressions";
    const v = now ? m.shown(now) : null;
    const e = was ? m.shown(was) : null;
    const d = v !== null && e !== null ? round(v - e, m.id === "ctr" ? 2 : 1) : null;
    // A count that is "at least" (≥) in either period is a bound: never a
    // change from or to it ("≥100" is not 50% below 200).
    const bound = sum && (!!now?.atLeast || !!was?.atLeast);
    const change =
      v === null || e === null || (sum && uneven) || bound ? null : m.diff ? d : pct(e, v);
    const earlierText = was ? m.text(was) : null;
    const s = series(m.id);
    const label = sub(m.id);
    return {
      id: m.id,
      label: m.label,
      ...(label ? { sub: label } : {}),
      value: now ? m.text(now) : null,
      earlier: was
        ? earlierText !== null && sum && uneven
          ? `${earlierText} in ${uneven}`
          : earlierText
        : compared
          ? "—"
          : null,
      change,
      ...(m.diff && d !== null ? { changeLabel: m.diff(d) } : {}),
      better: m.better,
      current: s.current,
      earlierSeries: s.earlier,
      formatValue: m.formatValue,
      formatAxis: m.formatAxis,
      ...(m.id === "position" ? { reverseAxis: true } : {}),
    };
  });
}
