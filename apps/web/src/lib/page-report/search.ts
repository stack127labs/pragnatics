// Google and Bing put together: totals per engine, weighted position, merged terms and steps over time.

import type { BingWeekPoint } from "../bing-page.ts";
import { addDays } from "../date-range.ts";
import type { GscDayPoint } from "../gsc-page.ts";
import { round, type SearchNumbers } from "../search-numbers.ts";

// ---------------------------------------------------------------------------
// Search: Google and Bing together
// ---------------------------------------------------------------------------

/** Both engines' numbers for the period: clicks and impressions add up, positions don't. */
export interface EngineTotals {
  clicks: number;
  impressions: number;
  /** Clicks ÷ impressions, 0 to 1. */
  ctr: number | null;
  google: SearchNumbers | null;
  bing: SearchNumbers | null;
  atLeast: boolean;
}

export function engineTotals(
  google: SearchNumbers | null | undefined,
  bing: SearchNumbers | null | undefined,
): EngineTotals | null {
  if (!google && !bing) return null;
  const clicks = (google?.clicks ?? 0) + (bing?.clicks ?? 0);
  const impressions = (google?.impressions ?? 0) + (bing?.impressions ?? 0);
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : null,
    google: google ?? null,
    bing: bing ?? null,
    atLeast: !!google?.atLeast || !!bing?.atLeast,
  };
}

/** Position over both engines, weighted by impressions (as the API combines connectors). */
export function weightedPosition(
  parts: { position: number | null; impressions: number | null }[],
): number | null {
  let sum = 0;
  let weight = 0;
  for (const p of parts) {
    if (p.position === null || !p.impressions) continue;
    sum += p.position * p.impressions;
    weight += p.impressions;
  }
  return weight > 0 ? round(sum / weight, 1) : null;
}

/** One search term with each engine's clicks and position. */
export interface MergedTerm {
  term: string;
  googleClicks: number | null;
  googlePosition: number | null;
  bingClicks: number | null;
  bingPosition: number | null;
  /** Bing's per-page terms are "at least" these. */
  bingAtLeast: boolean;
  total: number;
}

interface TermRow {
  name: string;
  clicks: number;
  position: number | null;
  atLeast?: boolean;
}

/**
 * Google's queries and Bing's terms as one list, matched by the term (any
 * case, spaces trimmed), most total clicks first, then by name.
 */
export function mergeTerms(google: TermRow[], bing: TermRow[]): MergedTerm[] {
  const byTerm = new Map<string, MergedTerm>();
  const keyOf = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const get = (name: string) => {
    const key = keyOf(name);
    let row = byTerm.get(key);
    if (!row) {
      row = {
        term: name.trim(),
        googleClicks: null,
        googlePosition: null,
        bingClicks: null,
        bingPosition: null,
        bingAtLeast: false,
        total: 0,
      };
      byTerm.set(key, row);
    }
    return row;
  };
  for (const g of google) {
    const row = get(g.name);
    row.googleClicks = (row.googleClicks ?? 0) + g.clicks;
    row.googlePosition = g.position;
  }
  for (const b of bing) {
    const row = get(b.name);
    row.bingClicks = (row.bingClicks ?? 0) + b.clicks;
    row.bingPosition = b.position;
    if (b.atLeast) row.bingAtLeast = true;
  }
  for (const row of byTerm.values()) row.total = (row.googleClicks ?? 0) + (row.bingClicks ?? 0);
  return [...byTerm.values()].sort((a, b) => b.total - a.total || a.term.localeCompare(b.term));
}

/** One step of the search chart: each engine's clicks. */
export interface EngineStep {
  time: string;
  google: number | null;
  bing: number | null;
}

const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/**
 * The search chart's steps. Bing gives a page's numbers per week only, so
 * when Bing has numbers in the range the chart is by Bing's weeks (Google's
 * days added up into them). Google's days before or after Bing's weeks get
 * 7-day steps of their own, lined up with Bing's, Google only (`googleOnly`),
 * so the bars always add up to the tiles. With Google alone, or Bing with no
 * numbers in the range, it is by day.
 */
export function engineSteps(
  gDays: GscDayPoint[] | undefined,
  bWeeks: BingWeekPoint[] | undefined,
): { step: "day" | "week"; points: EngineStep[]; googleOnly: boolean } {
  const weeks = [...(bWeeks ?? [])].sort((a, b) => a.from.localeCompare(b.from));
  const first = weeks[0];
  const last = weeks.at(-1);
  if (first && last && weeks.some((w) => w.clicks !== null)) {
    const points: EngineStep[] = weeks.map((w) => ({
      time: w.from,
      google: gDays ? sumDays(gDays, w.from, w.to, (d) => d.clicks) : null,
      bing: w.clicks,
    }));
    const outside = new Map<string, number>();
    const start0 = dayNumber(first.from);
    for (const d of gDays ?? []) {
      if (d.date >= first.from && d.date <= last.to) continue;
      const start = addDays(first.from, Math.floor((dayNumber(d.date) - start0) / 7) * 7);
      outside.set(start, (outside.get(start) ?? 0) + d.clicks);
    }
    for (const [time, google] of outside) points.push({ time, google, bing: null });
    points.sort((a, b) => a.time.localeCompare(b.time));
    return { step: "week", points, googleOnly: outside.size > 0 };
  }
  return {
    step: "day",
    googleOnly: false,
    points: (gDays ?? []).map((d) => ({ time: d.date, google: d.clicks, bing: null })),
  };
}

function sumDays<T extends { date: string }>(
  days: T[],
  from: string,
  to: string,
  value: (d: T) => number | null,
): number | null {
  let sum = 0;
  let any = false;
  for (const d of days) {
    if (d.date < from || d.date > to) continue;
    const v = value(d);
    if (v === null) continue;
    sum += v;
    any = true;
  }
  return any ? sum : null;
}
