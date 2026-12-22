// The extra Quick glance tiles: search clicks and position, revenue and RPM.

import { money } from "../ads-page.ts";
import { type CompareKey, compactNumber, fullNumber, type StepKey } from "../analytics.ts";
import type { BingTotalsAnswer } from "../bing-page.ts";
import type { GscTotalsAnswer } from "../gsc-page.ts";
import {
  CAN_STILL_CHANGE,
  type QuickGlanceMetric,
  type SeriesPoint,
  STILL_PROCESSING,
  withFreshLabel,
} from "../quick-glance.ts";
import { countOf, countText, positionText, round } from "../search-numbers.ts";
import type { CurrencyRevenue, NetworkRevenue } from "./revenue.ts";
import { type EngineTotals, engineSteps, engineTotals, weightedPosition } from "./search.ts";

// ---------------------------------------------------------------------------
// The extra Quick glance tiles: search and revenue next to the traffic
// ---------------------------------------------------------------------------

/**
 * Days put into the chart's steps: each day goes to the last step that
 * starts on or before it (`starts`: the traffic chart's times, by day, week
 * or month). With no steps, or hourly steps (search and ad days have no
 * hours), each day is its own step.
 */
/** A YYYY-MM-DD date moved by whole days. */
function shiftDay(date: string, days: number): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

/** The month after a YYYY-MM month. */
function shiftMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

export function stepsOf(starts: string[], step: StepKey): string[] | null {
  if (!starts.length || step === "hour") return null;
  return starts.map((t) => t.slice(0, 10));
}

export function bucket<T extends { date: string }>(
  days: T[],
  starts: string[] | null,
): { time: string; days: T[] }[] {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  if (!starts) return sorted.map((d) => ({ time: d.date, days: [d] }));
  const out = starts.map((time) => ({ time, days: [] as T[] }));
  for (const d of sorted) {
    let i = -1;
    for (let k = 0; k < starts.length; k++) if ((starts[k] as string) <= d.date) i = k;
    if (i >= 0) out[i]?.days.push(d);
  }
  return out;
}

const pctChange = (from: number | null, to: number | null) =>
  from === null || to === null || from === 0 ? null : ((to - from) / from) * 100;

export const SEARCH_CLICKS_ID = "search-clicks";
export const SEARCH_POSITION_ID = "search-position";
/** Bing's position, when Google's has SEARCH_POSITION_ID. */
export const SEARCH_BING_POSITION_ID = "search-position-bing";
export const REVENUE_ID = "revenue";
export const RPM_ID = "rpm";

interface SearchTileInput {
  google: GscTotalsAnswer | undefined;
  bing: BingTotalsAnswer | undefined;
  hasGoogle: boolean;
  hasBing: boolean;
  /** The traffic chart's step starts and step. */
  starts: string[];
  step: StepKey;
  compare: CompareKey;
}

const engineSub = (g: boolean, b: boolean) =>
  g && b ? "Google + Bing" : g ? "Google" : b ? "Bing" : undefined;

/**
 * The engines that have numbers in one period but not the other ("no earlier Bing data"),
 * or null when both periods have the same engines. Their clicks can't be compared.
 */
export function engineGap(now: EngineTotals, was: EngineTotals): string | null {
  const engines = [
    ["Google", !!now.google, !!was.google],
    ["Bing", !!now.bing, !!was.bing],
  ] as const;
  const missing = (when: string, n: boolean, w: boolean) => {
    const names = engines.filter((e) => e[1] === n && e[2] === w).map((e) => e[0]);
    return names.length ? `no ${when} ${names.join(" or ")} data` : null;
  };
  const notes = [missing("earlier", true, false), missing("current", false, true)].filter(Boolean);
  return notes.length ? notes.join("; ") : null;
}

/**
 * An engine whose compared period has data for a different number of days
 * (Bing: whole weeks) than the range: how much ("5 days"), as the search
 * pages say it. Its clicks are then not compared: a sum over fewer days is
 * not a drop.
 */
function unevenEngine(
  a: GscTotalsAnswer | BingTotalsAnswer | undefined,
  unit: "day" | "week",
): string | null {
  const prev = a?.meta?.previous;
  if (!a?.previous || !prev?.partial) return null;
  const n = unit === "week" ? (prev as { weeks?: { count: number } }).weeks?.count : prev.days;
  return n === undefined ? "a different number of days" : countOf(n, unit);
}

/** A change only between two exact numbers: never from or to an "at least". */
const exactChange = (
  was: { clicks: number; atLeast: boolean } | null,
  now: { clicks: number; atLeast: boolean } | null,
) => (now && was && !now.atLeast && !was.atLeast ? pctChange(was.clicks, now.clicks) : null);

/**
 * Search clicks (Google and Bing added up), then each engine's average
 * position on its own tile (never one number for both: each engine ranks the
 * page its own way). When Bing has numbers in the range, clicks chart by
 * Bing's weeks (engineSteps: Google's days outside them are steps of their
 * own), so the tile charts by week whatever the traffic chart's step. Google's
 * position follows the traffic chart's steps; Bing's is by its weeks.
 */
export function searchTiles(input: SearchTileInput): QuickGlanceMetric[] {
  const { google, bing, hasGoogle, hasBing, compare } = input;
  const sub = engineSub(hasGoogle, hasBing);
  const now = engineTotals(google?.totals, bing?.totals);
  const earlierOn = compare !== "none";
  const was = earlierOn ? engineTotals(google?.previous, bing?.previous) : null;
  // An engine with numbers now but none earlier (or the other way round) would show its whole
  // count as growth: then no change and no "vs", with one short note on the tile.
  const missingEarlier = was && now ? engineGap(now, was) : null;
  // An engine whose two periods have data for different numbers of days:
  // no change. With one engine its earlier clicks say how many days ("50 in
  // 5 days", as on the search pages); with both, the tile's note says it.
  const uneven = was
    ? (
        [
          ["Google", unevenEngine(google, "day")],
          ["Bing", unevenEngine(bing, "week")],
        ] as const
      ).filter((e): e is readonly ["Google" | "Bing", string] => e[1] !== null)
    : [];
  const alone = !(hasGoogle && hasBing);
  const unevenNote = alone
    ? null
    : uneven.map(([name, n]) => `earlier ${name} data covers ${n}`).join("; ") || null;
  const clicksSub = missingEarlier ?? unevenNote ?? undefined;

  const weekly = engineSteps(google?.days, hasBing ? bing?.weeks : undefined);
  const starts = stepsOf(input.starts, input.step);
  const gSteps = google ? bucket(google.days, starts) : [];
  let clicks: SeriesPoint[] = [];
  let clicksStep: StepKey | undefined;
  if (weekly.step === "week") {
    clicksStep = "week";
    clicks = weekly.points.map((p) => ({
      time: p.time,
      value: p.google === null && p.bing === null ? null : (p.google ?? 0) + (p.bing ?? 0),
    }));
  } else if (google) {
    if (!starts) clicksStep = "day";
    clicks = gSteps.map((s) => ({
      time: s.time,
      value: s.days.length ? s.days.reduce((n, d) => n + d.clicks, 0) : null,
      ...(s.days.some((d) => d.fresh) ? { fresh: true } : {}),
    }));
  }

  const tiles: QuickGlanceMetric[] = [
    {
      id: SEARCH_CLICKS_ID,
      label: "Search clicks",
      ...(sub ? { source: sub } : {}),
      ...(clicksSub ? { sub: clicksSub } : {}),
      value: now ? countText(now.clicks, now.atLeast) : null,
      earlier:
        was && !missingEarlier
          ? `${countText(was.clicks, was.atLeast)}${alone && uneven[0] ? ` in ${uneven[0][1]}` : ""}`
          : null,
      change: missingEarlier || uneven.length ? null : exactChange(was, now),
      better: "up",
      current: clicks,
      earlierSeries: [],
      formatValue: fullNumber,
      formatAxis: compactNumber,
      ...(clicksStep ? { step: clicksStep } : {}),
    },
  ];

  const positionTile = (
    id: string,
    engine: "Google" | "Bing",
    pos: number | null | undefined,
    wasPos: number | null | undefined,
    series: SeriesPoint[],
    step: StepKey | undefined,
  ): QuickGlanceMetric => {
    const diff =
      typeof pos === "number" && typeof wasPos === "number" ? round(pos - wasPos, 1) : null;
    return {
      id,
      label: "Avg position",
      source: engine,
      value: typeof pos === "number" ? positionText(pos) : null,
      // The engine answered and has no position: it showed the page in no search.
      ...(pos === null ? { note: `${engine} showed it in no search in this range.` } : {}),
      // No earlier position: no "vs —".
      earlier: earlierOn && typeof wasPos === "number" ? positionText(wasPos) : null,
      change: diff,
      ...(diff !== null ? { changeLabel: Math.abs(diff).toFixed(1) } : {}),
      better: "down",
      current: series,
      earlierSeries: [],
      formatValue: positionText,
      formatAxis: (v) => (Number.isInteger(v) ? String(v) : positionText(v)),
      reverseAxis: true,
      ...(step ? { step } : {}),
    };
  };
  if (hasGoogle)
    tiles.push(
      positionTile(
        SEARCH_POSITION_ID,
        "Google",
        google?.totals?.position,
        google?.previous?.position,
        gSteps.map((s) => ({
          time: s.time,
          value: weightedPosition(
            s.days.map((d) => ({ position: d.position, impressions: d.impressions })),
          ),
        })),
        starts ? undefined : "day",
      ),
    );
  if (hasBing)
    tiles.push(
      positionTile(
        hasGoogle ? SEARCH_BING_POSITION_ID : SEARCH_POSITION_ID,
        "Bing",
        bing?.totals?.position,
        bing?.previous?.position,
        (bing?.weeks ?? []).map((w) => ({ time: w.from, value: w.position })),
        "week",
      ),
    );
  return withFreshLabel(tiles, STILL_PROCESSING);
}

interface RevenueTileInput {
  groups: CurrencyRevenue[];
  networks: NetworkRevenue[];
  /** The page's views per traffic step (for RPM by step), by the step's start. */
  viewsByStep: Map<string, number | null>;
  starts: string[];
  step: StepKey;
}

/**
 * Revenue and RPM. In one currency: the sum, and a series by the traffic
 * chart's steps. In several: no number (they can't be added up); the Revenue
 * section shows each currency apart.
 */
export function revenueTiles(input: RevenueTileInput): QuickGlanceMetric[] {
  const { groups, networks } = input;
  const one = groups.length === 1 ? (groups[0] as CurrencyRevenue) : null;
  const mixed = groups.length > 1;
  const currency = one?.currency ?? null;
  const starts = stepsOf(input.starts, input.step);
  const ownStep: StepKey | undefined = starts ? undefined : "day";
  const days = one
    ? networks.filter((n) => (n.currency ?? null) === currency).flatMap((n) => n.days)
    : [];
  const steps = bucket(days, starts);
  const revenue: SeriesPoint[] = steps.map((s) => {
    const values = s.days.map((d) => d.revenue).filter((v): v is string => v !== null);
    return {
      time: s.time,
      value: values.length ? values.reduce((n, v) => n + Number(v), 0) : null,
      ...(s.days.some((d) => d.fresh) ? { fresh: true } : {}),
    };
  });
  // Networks report late: a step that reaches past the last day every network has (or starts
  // before the first) has revenue for fewer days than its views. No RPM for it, so a step's
  // RPM never divides part of its revenue by all of its views.
  const covering = one ? networks.filter((n) => (n.currency ?? null) === currency) : [];
  const coverFrom = covering
    .map((n) => n.from)
    .reduce<string | null>((m, d) => (d && (!m || d > m) ? d : m), null);
  const coverTo = covering.some((n) => !n.to)
    ? null
    : covering
        .map((n) => n.to as string)
        .reduce<string | null>((m, d) => (!m || d < m ? d : m), null);
  const stepEnd = (i: number): string => {
    const next = starts?.[i + 1];
    if (next) return shiftDay(next, -1);
    const start = steps[i]?.time as string;
    if (input.step === "week") return shiftDay(start, 6);
    if (input.step === "month") return shiftDay(`${shiftMonth(start.slice(0, 7))}-01`, -1);
    return start;
  };
  const covered = (i: number) =>
    !starts ||
    !coverTo ||
    ((!coverFrom || (steps[i]?.time as string) >= coverFrom) && stepEnd(i) <= coverTo);
  const rpm: SeriesPoint[] = revenue.map((p, i) => {
    const views = starts ? input.viewsByStep.get(p.time) : null;
    return {
      time: p.time,
      value:
        p.value !== null && typeof views === "number" && views > 0 && covered(i)
          ? (p.value / views) * 1000
          : null,
    };
  });
  const fmt = (v: number) => money(v, currency) ?? "—";
  const sub = mixed ? `${groups.length} currencies` : undefined;
  const common = {
    earlier: null,
    change: null,
    better: "up" as const,
    earlierSeries: [],
    formatValue: fmt,
    formatAxis: fmt,
    ...(ownStep ? { step: ownStep } : {}),
    freshLabel: CAN_STILL_CHANGE,
  };
  return [
    {
      id: REVENUE_ID,
      label: "Revenue",
      ...(sub ? { sub } : {}),
      value: one ? money(one.revenue, currency) : null,
      current: one ? revenue : [],
      ...common,
    },
    {
      id: RPM_ID,
      label: "RPM",
      ...(sub ? { sub } : {}),
      value: one ? money(one.rpm, currency) : null,
      // Networks on different days: no overall RPM (the Revenue section shows each one's).
      current: one && !one.rpmApart ? rpm : [],
      ...common,
    },
  ];
}
