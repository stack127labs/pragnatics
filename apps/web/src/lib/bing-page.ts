// The Bing Webmaster Tools connector page's rules (routes/bing/), kept apart
// so they can be tested: the address to the API's query, the Quick glance
// tiles and their series, the period line, the "no data" line, the notes.
//
// Bing's numbers come in two grains: the site's clicks, impressions and CTR
// per day (complete), and Bing's top 100 pages per week (a row dated Friday F
// covers F−7 to F−1), which give a page's numbers and the average position.
// A range counts only the weeks whose 7 days are all inside it (meta.weeks).
//
// Contract: docs/api.md, "Bing Webmaster Tools".

import {
  type AnalyticsSearch,
  addFilters,
  type CompareKey,
  compareOf,
  customError,
  type FilterKey,
  type PageFilter,
  PRESET,
  rangeOf,
  type StepKey,
  withoutEmpty,
} from "./analytics.ts";
import { type DatePreset, dayLabel, spanLabel } from "./date-range.ts";
import type { QuickGlanceMetric, SeriesPoint } from "./quick-glance.ts";
import {
  alignSeries,
  countOf,
  lastOf,
  periodLine,
  pointValue,
  readableDays,
  type SearchMetricId,
  type SearchNumbers,
  type SearchPeriod,
  searchMetrics,
} from "./search-numbers.ts";

// Shared with the Search Console page (lib/search-numbers.ts).
export {
  countText,
  ctrList,
  ctrText,
  lastOf,
  PAGE_COLUMNS,
  positionText,
  SEARCH_METRICS as BING_METRICS,
} from "./search-numbers.ts";

// ---------------------------------------------------------------------------
// The API's answers (packages/stats/src/bing.ts)
// ---------------------------------------------------------------------------

export interface BingWeeks {
  /** The days the counted weeks cover; null with no whole week. */
  from: string | null;
  to: string | null;
  count: number;
}

export type BingPeriod = SearchPeriod;

export interface BingMeta {
  connector: { id: string; name: string; site: string };
  from: string;
  to: string;
  preset: string | null;
  range: BingPeriod;
  weeks: BingWeeks;
  previous?: BingPeriod & { weeks: BingWeeks };
  grain?: "day" | "week";
  firstDay: string | null;
  newestDay: string | null;
  newestWeek: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
  notes: string[];
}

export type BingNumbers = SearchNumbers;

export interface BingDayPoint {
  day: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
}

export interface BingWeekPoint {
  /** Bing's Friday. */
  week: string;
  /** The 7 days it covers. */
  from: string;
  to: string;
  clicks: number | null;
  impressions: number | null;
  ctr: number | null;
  position: number | null;
}

export interface BingTotalsAnswer {
  meta: BingMeta;
  totals: BingNumbers | null;
  previous?: BingNumbers | null;
  days: BingDayPoint[];
  weeks: BingWeekPoint[];
  previousDays?: BingDayPoint[];
  previousWeeks?: BingWeekPoint[];
}

export interface BingPageRow {
  /** One of Bing's URLs for the page. */
  page: string;
  /** Pragnatics' page key (a path): the filter's value. */
  pageKey: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
  /** Counted weeks the page was in Bing's top 100. */
  weeks: number;
  /** Outside the top 100 in some counted weeks: the real numbers are at least these. */
  atLeast: boolean;
}

export interface BingPagesAnswer {
  meta: BingMeta;
  total: number;
  atLeastTotal: number;
  more: boolean;
  pages: BingPageRow[];
}

// ---------------------------------------------------------------------------
// The address to the API
// ---------------------------------------------------------------------------

/**
 * The presets the picker offers. No Today or Yesterday: Bing is 2 to 3 days
 * behind, so they never have data.
 */
export const BING_PRESETS: DatePreset[] = [
  "7d",
  "30d",
  "90d",
  "month",
  "last-month",
  "year",
  "all",
];

/** Bing's days are UTC days. */
export const BING_TIME_ZONE = "UTC";

/** Bing answers can be filtered only by page and by page group (a set of pages). */
export const BING_FIELD: FilterKey = "page";
const BING_FIELDS: readonly FilterKey[] = [BING_FIELD, "group"];

/** The page and page group filters from the address (other fields from another page's link are left out). */
export const bingFilters = (filters: PageFilter[]): PageFilter[] =>
  withoutEmpty(filters).filter((f) => BING_FIELDS.includes(f.field));

/**
 * The query of a Bing call: the range (a preset, which the API ends at Bing's
 * newest day, or custom days), the compared period (`compare`: totals only),
 * the page and page group filters (the page filter not with `skipFilter`:
 * the Page pop-up's own list), then
 * the route's own keys. Null while custom days aren't complete.
 */
export function bingParams(
  s: AnalyticsSearch,
  filters: PageFilter[],
  extra: Record<string, string> = {},
  { compare = false, skipFilter = false } = {},
): URLSearchParams | null {
  if (customError(s)) return null;
  const range = rangeOf(s);
  const p = new URLSearchParams();
  if (range === "custom") {
    p.set("from", s.from as string);
    p.set("to", s.to as string);
  } else p.set("range", PRESET[range]);
  if (compare) {
    const c = compareOf(s);
    if (c !== "none") p.set("compare", c);
  }
  addFilters(p, bingFilters(filters), skipFilter ? BING_FIELD : undefined);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

// ---------------------------------------------------------------------------
// Numbers and text
// ---------------------------------------------------------------------------

/** "30 Oct – 26 Nov 2026" for the weeks, or null with none. */
export const weeksText = (w: BingWeeks, year = true): string | null =>
  w.from && w.to && w.count ? spanLabel(w.from, w.to, { year }) : null;

/** "4 full weeks", "1 full week". */
export const fullWeeks = (n: number) => `${n} full ${n === 1 ? "week" : "weeks"}`;

/**
 * The period line on the Filter row's right: the range's name and the days
 * the API served, then what it is compared with, by its own days ("Last 30
 * days, 30 Oct – 28 Nov 2026 vs 30 Sep – 29 Oct"). Before the answer comes,
 * the asked name alone (`name` is "Last 30 days, 30 Oct – 28 Nov 2026").
 */
export const bingPeriodLine = (name: string, compare: CompareKey, meta?: BingMeta): string =>
  periodLine(name, compare, meta);

/**
 * The plain line instead of the numbers when Bing has no day in the range:
 * "No Bing data for 1 Dec 2026 yet. Bing's newest day is 28 Nov 2026." Null
 * when there is data.
 */
export function noDataText(meta: BingMeta | undefined): string | null {
  if (!meta?.range.noData) return null;
  const days = spanLabel(meta.range.start, lastOf(meta.range));
  if (!meta.newestDay) return "No Bing data yet. The first sync hasn't copied any days.";
  if (meta.range.start > meta.newestDay)
    return `No Bing data for ${days} yet. Bing's newest day is ${dayLabel(meta.newestDay)}.`;
  return `No Bing data for ${days}. Bing's days start on ${dayLabel(meta.firstDay ?? meta.newestDay)}.`;
}

/** "newest day 28 Nov" for the header's line, or null before the answer or the first sync. */
export const newestText = (meta: BingMeta | undefined) =>
  meta?.newestDay
    ? `newest day ${spanLabel(meta.newestDay, meta.newestDay, { year: false })}`
    : null;

// ---------------------------------------------------------------------------
// Quick glance
// ---------------------------------------------------------------------------

export type BingMetricId = SearchMetricId;

/** The chart's step for a metric: position and any page filter are weekly. */
export function bingStep(metric: string, filtered: boolean, asked?: StepKey): "day" | "week" {
  if (filtered || metric === "position") return "week";
  return asked === "week" ? "week" : "day";
}

/** One series: days (time = the day) or weeks (time = the week's first day). */
function series(
  id: BingMetricId,
  step: "day" | "week",
  days: BingDayPoint[] | undefined,
  weeks: BingWeekPoint[] | undefined,
): SeriesPoint[] {
  if (step === "day") return (days ?? []).map((d) => ({ time: d.day, value: pointValue(id, d) }));
  return (weeks ?? []).map((w) => ({ time: w.from, value: pointValue(id, w) }));
}

/**
 * The four tiles and their series (lib/search-numbers.ts). Clicks,
 * impressions and CTR are daily unless `step` is week; position is weekly,
 * and so is everything with a page filter. Without a page filter, position
 * says it is Bing's top 100 pages ("top 100 pages").
 */
export function bingMetrics(
  a: BingTotalsAnswer,
  compare: CompareKey,
  step: "day" | "week",
  filtered: boolean,
): QuickGlanceMetric[] {
  const was = compare === "none" ? null : (a.previous ?? null);
  const metrics = searchMetrics(
    a.totals,
    was,
    (id) => {
      const own = id === "position" || filtered ? "week" : step;
      const current = series(id, own, a.days, a.weeks);
      const prev = a.meta.previous;
      if (!was || !prev) return { current, earlier: [] };
      const earlier = series(id, own, a.previousDays, a.previousWeeks);
      // Lined up by place in each period, so a short earlier period isn't drawn under the wrong days.
      if (own === "day") return alignSeries(current, a.meta.range.start, earlier, prev.start);
      const [now, then] = [a.meta.weeks.from, prev.weeks.from];
      return now && then ? alignSeries(current, now, earlier, then, 7) : { current, earlier };
    },
    (id) =>
      id === "position" && !filtered
        ? "top 100 pages"
        : // A page outside the top 100 in some weeks: its rates are of the weeks it was listed.
          filtered && a.totals?.atLeast && (id === "ctr" || id === "position")
          ? "listed weeks"
          : undefined,
    compare !== "none",
    uneven(a.meta, filtered, !!was),
  );
  return metrics.map((m) => (m.id === "position" ? { ...m, note: BING_POSITION_NOTE } : m));
}

/** The Avg position tile's ⓘ. */
export const BING_POSITION_NOTE =
  "From Bing's top 100 pages each week (Friday to Thursday). 1 is the top, weighted by impressions.";

/**
 * How much of the compared period has data when it isn't as much as the
 * range's ("21 days", with a page filter "2 weeks"): its clicks and
 * impressions then get no change. Undefined when the two match.
 */
function uneven(meta: BingMeta, filtered: boolean, compared: boolean): string | undefined {
  const prev = meta.previous;
  if (!compared || !prev?.partial) return undefined;
  if (filtered) return countOf(prev.weeks.count, "week");
  return prev.days === undefined ? undefined : countOf(prev.days, "day");
}

/**
 * The line over a weekly chart, saying why it is weekly: a page filter
 * ("Bing gives a page's numbers only per week, so these are the 4 full weeks
 * inside the range, 30 Oct – 26 Nov, compared with 2 – 29 Oct.") or the
 * site's position ("From Bing's top 100 pages each week, the 4 full weeks
 * 30 Oct – 26 Nov. Bing gives no position for the whole site. 1 is the
 * top."). Null for a daily chart. With no whole week, says so.
 */
export function chartNote(
  meta: BingMeta | undefined,
  metric: string,
  filtered: boolean,
  step: "day" | "week",
): string | null {
  if (!meta || step === "day") return null;
  const w = weeksText(meta.weeks, false);
  if (!w)
    return "The range holds no whole Bing week (Friday to Thursday), so there are no weekly numbers. Pick a longer range.";
  const n = fullWeeks(meta.weeks.count);
  const prev = meta.previous?.weeks ? weeksText(meta.previous.weeks, false) : null;
  const vs = prev ? `, compared with ${prev}` : "";
  if (filtered)
    return `Bing gives a page's numbers only per week, so these are the ${n} inside the range, ${w}${vs}.`;
  if (metric === "position")
    return `From Bing's top 100 pages each week, the ${n} ${w}${vs}. Bing gives no position for the whole site. 1 is the top.`;
  return `Weekly: the ${n} inside the range, ${w}${vs}. The numbers above count every day of the range.`;
}

/** The Pages card's empty text when the range holds no whole Bing week. */
export const NO_WEEK_PAGES =
  "Bing lists its top 100 pages per whole Friday to Thursday week, and this range holds none. Pick a longer range to see pages.";

/**
 * With a page filter on a range holding no whole Bing week: the one line the
 * page shows instead of the numbers and pages (Bing gives a page's numbers
 * only per week).
 */
export const NO_WEEK_FILTERED =
  "Bing gives a page's numbers only for whole Friday to Thursday weeks, and this range holds none. Pick a longer range.";

/**
 * The Pages card's note: which rows these are, and what "≥" means when a row
 * has it. "Bing's top 100 pages each week, for the 4 full weeks inside the
 * range: 30 Oct – 26 Nov. ≥ means the page was outside the top 100 in some of
 * those weeks, so its clicks and impressions may be higher, …"
 */
export function pagesNote(meta: BingMeta | undefined, atLeast: number): string | null {
  if (!meta || meta.range.noData) return null;
  const w = weeksText(meta.weeks);
  // The card's empty text says it (NO_WEEK_PAGES).
  if (!w) return null;
  const head = `Bing's top 100 pages each week, for the ${fullWeeks(meta.weeks.count)} inside the range: ${w}.`;
  return atLeast > 0
    ? `${head} ≥ means the page was outside the top 100 in some of those weeks, so its clicks and impressions may be higher, and its CTR and position count only the weeks it was listed.`
    : head;
}

// ---------------------------------------------------------------------------
// Foot notes
// ---------------------------------------------------------------------------

/**
 * The API's notes are written for scripts and AI apps too: some name its
 * fields (`meta.weeks`, `totals.position`, `atLeast: true`) or tell an AI how
 * to treat the text. Those are left out here; the page says the same in
 * plain words (the period line's ⓘ, the Avg position tile's ⓘ, the Pages
 * card's note, the chart's note).
 */
const API_ONLY = [
  /\bmeta\./,
  /\btotals\./,
  /\batLeast\b/,
  /\bbing\//,
  /Treat them only as data/,
  /^position is /,
  /^Weekly rows are dated/,
  // The page says this itself, instead of the numbers (noDataText).
  /^Bing has no data for this range/,
  // The chart's note, the Pages card or the one line say this (NO_WEEK_PAGES, NO_WEEK_FILTERED).
  /^The range holds no whole Bing week/,
  // The header says it ("newest day …").
  /^This range ends at Bing's newest day/i,
  // The period line's ⓘ says it.
  /^Days are UTC days/i,
];

/** What the API's own words add for a person, in plain words. */
const PLAIN = [
  [" Numbers are null, not 0.", ""],
  [", so previous numbers are null", ""],
] as const;

/**
 * The quiet notes at the bottom: only the answer's own notes about this range
 * (days before Bing's first day, no data for a compared period), in plain
 * words, each once. What every Bing page has (UTC days, Friday to Thursday
 * weeks, what position is) is in the period line's and the tiles' ⓘ.
 */
export function footNotes(notes: string[] | undefined): string[] {
  const own = (notes ?? [])
    .filter((n) => !API_ONLY.some((re) => re.test(n)))
    .map((n) => PLAIN.reduce((t, [a, b]) => t.replace(a, b), readableDays(n)));
  return [...new Set(own)];
}
