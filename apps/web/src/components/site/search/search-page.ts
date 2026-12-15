// The website's Search page (routes/site/search.tsx): its plain rules, no
// React, so they are easy to test.
//
//   - The four tiles: Search clicks and Avg position from `cards/glance`
//     (site=1), Impressions and CTR from each engine's own site totals
//     (gsc/totals, bing/totals). Google and Bing are different people's
//     searches, so clicks and impressions may be added (and CTR is the added
//     clicks over the added impressions); the tile's source says which
//     engines are in it. Position is never mixed: Google's, else Bing's.
//   - The Clicks chart: each engine's own days, one line each, never added
//     (their newest days differ, so a sum would dip on the last day).

import { type CompareKey, fullNumber, type StepKey } from "../../../lib/analytics.ts";
import { type BingTotalsAnswer, fullWeeks, weeksText } from "../../../lib/bing-page.ts";
import { type CardValue, cardTile, GLANCE_TILES, type ShownDays } from "../../../lib/cards.ts";
import { addDays, type Resolved, rangeNameAndDates, spanLabel } from "../../../lib/date-range.ts";
import type { GscTotalsAnswer } from "../../../lib/gsc-page.ts";
import { type QuickGlanceMetric, splitFresh } from "../../../lib/quick-glance.ts";
import {
  countOf,
  countText,
  ctrText,
  lastOf,
  periodLine,
  type SearchNumbers,
  type SearchPeriod,
} from "../../../lib/search-numbers.ts";

export type EngineKey = "google" | "bing";
export const ENGINE_NAME: Record<EngineKey, string> = { google: "Google", bing: "Bing" };

// ---------------------------------------------------------------------------
// Tiles
// ---------------------------------------------------------------------------

export const TILE_IDS = ["searchClicks", "impressions", "ctr", "position"] as const;
export const TILE_LABELS: Record<(typeof TILE_IDS)[number], string> = {
  searchClicks: "Search clicks",
  impressions: "Impressions",
  ctr: "CTR",
  position: "Avg position",
};

/** One engine's site totals, as far as the tiles need them. */
interface EngineAnswer {
  meta: { range: SearchPeriod; previous?: SearchPeriod };
  totals: SearchNumbers | null;
  previous?: SearchNumbers | null;
}

/** A search period ends at the start of the next day. Keep the two
 * engine rows in place even while one answer is still on its way. */
export function searchPeriodLine(
  engine: EngineKey,
  answer: EngineAnswer | null | undefined,
  selected: Resolved,
  compare: CompareKey,
  both: boolean,
): string | null {
  if (!answer) return null;
  const { range, previous } = answer.meta;
  const hasRange = range.start < range.end;
  const from = hasRange ? range.start : selected.from;
  const to = hasRange ? lastOf(range) : selected.to;
  const label = both
    ? `${ENGINE_NAME[engine]} · ${from ? spanLabel(from, to) : rangeNameAndDates(selected)}`
    : from
      ? rangeNameAndDates(selected, { start: from, end: to })
      : rangeNameAndDates(selected);
  return periodLine(
    label,
    hasRange && previous && previous.start < previous.end && !previous.noData && !range.noData
      ? compare
      : "none",
    {
      to,
      previous,
    },
  );
}

/** The period shown above the tiles: the single engine's (or shared) returned days. */
export function searchShownDays(
  selected: Resolved,
  google: EngineAnswer | null | undefined,
  bing: EngineAnswer | null | undefined,
  hasGoogle: boolean,
  hasBing: boolean,
): { from: string | null; to: string; previous?: { from: string; to: string } } {
  const single =
    hasGoogle && !hasBing
      ? google
      : hasBing && !hasGoogle
        ? bing
        : hasGoogle && hasBing && google && bing && !differentPeriods(google, bing)
          ? google
          : null;
  const range = single?.meta.range;
  if (!range || range.noData || range.start >= range.end)
    return { from: selected.from, to: selected.to };
  const prev = single.meta.previous;
  return {
    from: range.start,
    to: lastOf(range),
    ...(prev && !prev.noData && prev.start < prev.end
      ? { previous: { from: prev.start, to: lastOf(prev) } }
      : {}),
  };
}

function differentPeriods(a: EngineAnswer | null | undefined, b: EngineAnswer | null | undefined) {
  if (!a || !b || a.meta.range.noData || b.meta.range.noData) return false;
  const different = (x?: SearchPeriod, y?: SearchPeriod) =>
    x?.start !== y?.start || x?.end !== y?.end;
  return different(a.meta.range, b.meta.range) || different(a.meta.previous, b.meta.previous);
}

/** One engine's numbers in the range and the compared period (null: none to compare). */
interface EnginePart {
  key: EngineKey;
  now: SearchNumbers;
  was: SearchNumbers | null;
  /** The compared period has data for another number of days than the range. */
  uneven: string | null;
}

const ZERO: SearchNumbers = { clicks: 0, impressions: 0, ctr: null, position: null };

/** An engine's part, or null when it has no day in the range (unknown, never 0). */
export function enginePart(
  key: EngineKey,
  a: EngineAnswer | null | undefined,
  compare: CompareKey,
): EnginePart | null {
  if (!a || a.meta.range.noData) return null;
  const prev = a.meta.previous;
  const had = compare !== "none" && !!prev && !prev.noData;
  return {
    key,
    now: a.totals ?? ZERO,
    was: had ? (a.previous ?? ZERO) : null,
    uneven: had && prev.partial && prev.days !== undefined ? countOf(prev.days, "day") : null,
  };
}

const pct = (now: number, was: number) =>
  was ? Math.round(((now - was) / was) * 1000) / 10 : null;

/** "Google + Bing", "Google" or "Bing": the engines a number holds. */
const sourceOf = (parts: EnginePart[]) => parts.map((p) => ENGINE_NAME[p.key]).join(" + ");

/** A tile with no number: "No data" and why, in its ⓘ (none when the page says it once). */
export function emptyTile(
  id: string,
  label: string,
  note: string | null,
  better: "up" | "down" = "up",
): QuickGlanceMetric {
  return {
    id,
    label,
    ...(note ? { note } : {}),
    value: null,
    earlier: null,
    change: null,
    better,
    current: [],
    earlierSeries: [],
  };
}

/**
 * Impressions and CTR for the whole site: the engines with a day in the
 * range, added. The compared numbers only when every engine in it has an
 * earlier period of as many days (a sum over fewer days is not a drop); one
 * engine alone compares its CTR anyway (a rate) and says its earlier days
 * ("vs 1,200 in 21 days"), as its own page does. Never "vs 0", never "vs —".
 */
export function impressionTiles(input: {
  google: GscTotalsAnswer | null | undefined;
  bing: BingTotalsAnswer | null | undefined;
  hasGoogle: boolean;
  hasBing: boolean;
  compare: CompareKey;
}): QuickGlanceMetric[] {
  const { hasGoogle, hasBing, compare } = input;
  const parts = [
    hasGoogle ? enginePart("google", input.google, compare) : null,
    hasBing ? enginePart("bing", input.bing, compare) : null,
  ].filter((p): p is EnginePart => p !== null);
  if (!parts.length) {
    // No engine connected: the page's one line under the tiles says what to connect.
    const why = !hasGoogle && !hasBing ? null : "No search numbers for these days.";
    return [
      emptyTile("impressions", TILE_LABELS.impressions, why),
      emptyTile("ctr", TILE_LABELS.ctr, why),
    ];
  }
  const source = sourceOf(parts);
  // A connected engine with no day in the range: said once, in the tip.
  const leftOut =
    hasGoogle && hasBing && parts.length === 1
      ? `${parts[0]?.key === "google" ? "Bing" : "Google"} has no numbers for these days, so this is ${source}'s only.`
      : undefined;
  const sum = (pick: (n: SearchNumbers) => number, of: SearchNumbers[]) =>
    of.reduce((n, x) => n + pick(x), 0);
  const nows = parts.map((p) => p.now);
  const impressions = sum((n) => n.impressions, nows);
  const clicks = sum((n) => n.clicks, nows);
  const atLeast = nows.some((n) => n.atLeast);
  const alone = parts.length === 1;
  const wasAll = parts.every((p) => p.was !== null);
  const uneven = parts.some((p) => p.uneven !== null);
  // Both engines: compared only when both have as many earlier days.
  const was = wasAll && (alone || !uneven) ? parts.map((p) => p.was as SearchNumbers) : null;
  const wasImpressions = was ? sum((n) => n.impressions, was) : null;
  const wasClicks = was ? sum((n) => n.clicks, was) : null;
  const wasAtLeast = !!was?.some((n) => n.atLeast);
  const unevenText = alone ? (parts[0]?.uneven ?? null) : null;

  const impressionsEarlier =
    wasImpressions !== null && wasImpressions > 0 && !atLeast && !wasAtLeast
      ? `${countText(wasImpressions)}${unevenText ? ` in ${unevenText}` : ""}`
      : null;
  const impressionsTile: QuickGlanceMetric = {
    id: "impressions",
    label: TILE_LABELS.impressions,
    source,
    ...(leftOut ? { note: leftOut } : atLeast ? { note: AT_LEAST } : {}),
    value: countText(impressions, atLeast),
    earlier: impressionsEarlier,
    change:
      impressionsEarlier !== null && !unevenText && wasImpressions !== null
        ? pct(impressions, wasImpressions)
        : null,
    better: "up",
    current: [],
    earlierSeries: [],
  };

  const ctr = impressions > 0 ? clicks / impressions : null;
  const wasCtr =
    wasClicks !== null && wasImpressions !== null && wasImpressions > 0
      ? wasClicks / wasImpressions
      : null;
  // CTR in points, as the engines' own pages: 2.54% vs 3.43% is 0.89 pt down.
  const diff =
    ctr !== null && wasCtr !== null && !atLeast && !wasAtLeast
      ? Math.round((ctr - wasCtr) * 10000) / 100
      : null;
  const ctrTile: QuickGlanceMetric =
    ctr === null
      ? emptyTile("ctr", TILE_LABELS.ctr, "No impressions in this range, so no CTR.")
      : {
          id: "ctr",
          label: TILE_LABELS.ctr,
          source,
          ...(leftOut ? { note: leftOut } : {}),
          value: ctrText(ctr),
          earlier: diff !== null && wasCtr !== null ? ctrText(wasCtr) : null,
          change: diff,
          ...(diff !== null ? { changeLabel: `${Math.abs(diff).toFixed(2)} pt` } : {}),
          better: "up",
          current: [],
          earlierSeries: [],
        };
  return [impressionsTile, ctrTile];
}

const NO_NUMBER = "No search numbers for these days.";
const AT_LEAST =
  "Some pages were left out of the engine's reports, so the real number may be higher.";

/** The glance answer's two search numbers, as `cards/glance` gives them. */
export interface GlanceSearch {
  searchClicks: CardValue;
  position: CardValue;
}

/**
 * The Avg position tile's tip names the engine its number is from: Google's
 * with Bing connected says Bing's is on its own card; Bing's says it comes
 * from Bing's top 100 pages each week, and which weeks (as Bing's page says).
 */
function withPositionTip(
  tile: QuickGlanceMetric,
  v: CardValue,
  bing: BingTotalsAnswer | null | undefined,
  hasBing: boolean,
): QuickGlanceMetric {
  if (tile.value === null) return tile;
  let tip: string | null = null;
  if (v.label === "Bing") {
    const weeks = bing?.meta.weeks;
    const w = weeks ? weeksText(weeks, false) : null;
    tip =
      weeks && w
        ? `Bing gives positions only for its top 100 pages each week, here the ${fullWeeks(weeks.count)} ${w}.`
        : "Bing gives positions only for its top 100 pages each week.";
  } else if (v.label === "Google" && hasBing)
    tip = "Google's average position; Bing's is on its card below.";
  if (!tip) return tile;
  return { ...tile, note: [tile.note, tip].filter(Boolean).join(" ") };
}

/**
 * The four tiles in order: Search clicks (cards/glance: Google + Bing
 * added), Impressions, CTR, Avg position (cards/glance: Google's, else
 * Bing's). A tile without a number says "No data" with the reason in its tip.
 */
export function searchPageTiles(input: {
  glance: GlanceSearch | null | undefined;
  google: GscTotalsAnswer | null | undefined;
  bing: BingTotalsAnswer | null | undefined;
  hasGoogle: boolean;
  hasBing: boolean;
  compare: CompareKey;
  shown?: ShownDays;
}): QuickGlanceMetric[] {
  const def = (key: "searchClicks" | "position") =>
    GLANCE_TILES.find((t) => t.key === key) as (typeof GLANCE_TILES)[number];
  const none = !input.hasGoogle && !input.hasBing;
  // Keep the individual comparisons below. Only combine changes for matching windows.
  const combinedCompare =
    input.hasGoogle && input.hasBing && differentPeriods(input.google, input.bing)
      ? "none"
      : input.compare;
  const clicks =
    input.glance && !none
      ? cardTile(
          def("searchClicks"),
          input.glance.searchClicks,
          undefined,
          combinedCompare,
          input.shown,
        )
      : emptyTile("searchClicks", TILE_LABELS.searchClicks, none ? null : NO_NUMBER);
  const position =
    input.glance && !none
      ? withPositionTip(
          cardTile(def("position"), input.glance.position, undefined, input.compare),
          input.glance.position,
          input.bing,
          input.hasBing,
        )
      : emptyTile("position", TILE_LABELS.position, none ? null : NO_NUMBER, "down");
  return [
    { ...clicks, id: "searchClicks" },
    ...impressionTiles({ ...input, compare: combinedCompare }),
    { ...position, id: "position" },
  ];
}

// ---------------------------------------------------------------------------
// The Clicks chart
// ---------------------------------------------------------------------------

/** One engine's clicks on its own days (Google's are Pacific days, Bing's UTC days). */
export interface EngineDays {
  key: EngineKey;
  days: { day: string; clicks: number; fresh?: boolean }[];
}

export function googleDays(a: GscTotalsAnswer | null | undefined): EngineDays | null {
  if (!a || a.meta.range.noData) return null;
  return {
    key: "google",
    days: a.days.map((d) => ({
      day: d.date,
      clicks: d.clicks,
      ...(d.fresh ? { fresh: true } : {}),
    })),
  };
}

export function bingDays(a: BingTotalsAnswer | null | undefined): EngineDays | null {
  if (!a || a.meta.range.noData) return null;
  return { key: "bing", days: a.days.map((d) => ({ day: d.day, clicks: d.clicks })) };
}

/** The chart's step for a range of this many days: days up to 90, then weeks, then months. */
export function chartStep(days: number): Exclude<StepKey, "hour"> {
  if (days <= 90) return "day";
  if (days <= 400) return "week";
  return "month";
}

/** The first day of the step a day is in (weeks start on the project's `weekStart`, 0 Sunday). */
export function stepStart(day: string, step: Exclude<StepKey, "hour">, weekStart = 1): string {
  if (step === "day") return day;
  if (step === "month") return `${day.slice(0, 8)}01`;
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow - weekStart + 7) % 7));
}

export interface ClickPoint {
  /** The step's first day. */
  time: string;
  /** Each engine's clicks in the step; null when it has no day in it. */
  values: Partial<Record<EngineKey, number | null>>;
  /** How many of the engine's days the step holds (a week or month at the range's ends has fewer). */
  days: Partial<Record<EngineKey, number>>;
  /** Google is still processing a day in the step. */
  fresh?: boolean;
}

/**
 * Each engine's clicks by step, on one time line: every step from the
 * earliest to the latest day either engine has. An engine with no day in a
 * step has null there (its line ends, it never drops to 0).
 */
export function clickPoints(
  engines: (EngineDays | null)[],
  step: Exclude<StepKey, "hour">,
  weekStart = 1,
): ClickPoint[] {
  const present = engines.filter((e): e is EngineDays => e !== null && e.days.length > 0);
  const byStep = new Map<string, ClickPoint>();
  for (const e of present)
    for (const d of e.days) {
      const time = stepStart(d.day, step, weekStart);
      const p = byStep.get(time) ?? { time, values: {}, days: {} };
      p.values[e.key] = (p.values[e.key] ?? 0) + d.clicks;
      p.days[e.key] = (p.days[e.key] ?? 0) + 1;
      if (d.fresh) p.fresh = true;
      byStep.set(time, p);
    }
  const times = [...byStep.keys()].sort();
  const first = times[0];
  const last = times[times.length - 1];
  if (!first || !last) return [];
  // Every step between (a day with no row at all is a gap in both engines' data, kept as null).
  const out: ClickPoint[] = [];
  for (let t = first; t <= last; t = nextStep(t, step)) {
    const p = byStep.get(t) ?? { time: t, values: {}, days: {} };
    for (const e of present) if (p.values[e.key] === undefined) p.values[e.key] = null;
    out.push(p);
  }
  return out;
}

/** One line of the Clicks chart: an engine's steps, or Google's still being processed. */
export interface ClickLine {
  key: EngineKey;
  /** Google's steps it is still processing, from its last final step on: lighter and dotted. */
  fresh: boolean;
  data: (number | null)[];
}

/**
 * The Clicks chart's lines: one per engine, in the engines' order (the
 * tooltip reads them by index), then Google's steps still being processed
 * as a line of their own from its last final step (splitFresh), so the two
 * join. Bing's days are final: always one whole line.
 */
export function clickLines(
  points: readonly ClickPoint[],
  engines: readonly EngineKey[],
): ClickLine[] {
  const lines: ClickLine[] = [];
  let fresh: ClickLine | null = null;
  for (const key of engines) {
    const series = points.map((p) => ({
      time: p.time,
      value: p.values[key] ?? null,
      ...(key === "google" && p.fresh ? { fresh: true } : {}),
    }));
    const split = splitFresh(series);
    lines.push({ key, fresh: false, data: split.settled });
    if (split.fresh) fresh = { key, fresh: true, data: split.fresh };
  }
  return fresh ? [...lines, fresh] : lines;
}

function nextStep(start: string, step: Exclude<StepKey, "hour">): string {
  if (step === "day") return addDays(start, 1);
  if (step === "week") return addDays(start, 7);
  const [y, m] = start.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

/** How many days a step has in full (a week 7, a month its length). */
export function stepLength(time: string, step: Exclude<StepKey, "hour">): number {
  if (step === "day") return 1;
  if (step === "week") return 7;
  const next = nextStep(time, "month");
  return Math.round(
    (Date.parse(`${next}T00:00:00Z`) - Date.parse(`${time}T00:00:00Z`)) / 86_400_000,
  );
}

/** A tooltip row's value: "1,204", with the days counted when the step isn't whole ("1,204 in 3 days"). */
export function pointValueText(
  value: number | null | undefined,
  days: number | undefined,
  full: number,
): string {
  if (value === null || value === undefined) return "No data";
  return days !== undefined && days < full
    ? `${fullNumber(value)} in ${countOf(days, "day")}`
    : fullNumber(value);
}
