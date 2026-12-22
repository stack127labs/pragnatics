// The glance's search clicks (Google and Bing added) and average position.

import { addDays } from "@pragnatics/core/range";
import { bingPage, bingTotals } from "../bing.ts";
import type { Filter } from "../filters.ts";
import { gscTotals } from "../gsc.ts";
import { bingWeeksAtLeast } from "../page-report.ts";
import type { StatsStores } from "../stats.ts";
import { filtersOf } from "./scope.ts";
import { type ProjectConnector, source } from "./sources.ts";
import {
  type CardDays,
  type CardQuery,
  type CardSource,
  type CardValue,
  empty,
  pct,
  type SearchClicks,
  settle,
} from "./values.ts";

interface EngineNumbers {
  /** Null: unknown (never 0), with `reason`. */
  clicks: number | null;
  reason?: string;
  previous: number | null;
  atLeast: boolean;
  previousAtLeast: boolean;
  /** The two periods can be compared (same number of days, both with data). */
  comparable: boolean;
  position: number | null;
  previousPosition: number | null;
  days: CardDays | null;
  previousDays: CardDays | null;
}

const weightedPosition = (weeks: readonly { position: number | null; impressions: number }[]) => {
  const w = weeks.filter((x) => x.position !== null && x.impressions > 0);
  const shown = w.reduce((n, x) => n + x.impressions, 0);
  return shown
    ? Math.round((w.reduce((n, x) => n + (x.position as number) * x.impressions, 0) / shown) * 10) /
        10
    : null;
};

async function googleNumbers(s: StatsStores, q: CardQuery, filter: Filter | null) {
  const g = await gscTotals(s.db, {
    projectId: q.projectId,
    range: q.range,
    from: q.from,
    to: q.to,
    compare: q.compare,
    filters: filtersOf(filter),
    now: q.now,
  });
  const prev = g.meta.previous;
  const out: EngineNumbers = {
    clicks: g.meta.range.noData ? null : (g.totals?.clicks ?? 0),
    ...(g.meta.range.noData ? { reason: "Google has no numbers for these days." } : {}),
    previous: prev && !prev.noData ? (g.previous?.clicks ?? 0) : null,
    // Google's row limit cut the page rows on a day: the pages' clicks are at least these.
    atLeast: !!g.totals?.atLeast,
    previousAtLeast: !!(prev && !prev.noData && g.previous?.atLeast),
    comparable: !!prev && !prev.noData && !prev.partial && !g.meta.range.noData,
    position: g.totals?.position ?? null,
    previousPosition: prev && !prev.noData ? (g.previous?.position ?? null) : null,
    days: g.meta.range.noData ? null : { from: g.meta.from, to: g.meta.to },
    previousDays: prev ? { from: prev.start, to: addDays(prev.end, -1) } : null,
  };
  return out;
}

async function bingNumbers(
  s: StatsStores,
  q: CardQuery,
  filter: Filter | null,
): Promise<EngineNumbers> {
  const t = await bingTotals(s.db, {
    projectId: q.projectId,
    range: q.range,
    from: q.from,
    to: q.to,
    compare: q.compare,
    filters: filtersOf(filter),
    now: q.now,
  });
  const prev = t.meta.previous;
  const weeks = (w: { from: string | null; to: string | null; count: number } | undefined) =>
    w?.count && w.from && w.to ? { from: w.from, to: w.to } : null;
  if (!filter) {
    // The whole website: Bing's own daily site numbers (exact), as its page
    // shows them; the position from its weekly top pages (null without a whole week).
    const noData = t.meta.range.noData;
    const had = !!prev && !prev.noData;
    return {
      clicks: noData ? null : (t.totals?.clicks ?? 0),
      ...(noData ? { reason: "Bing has no numbers for these days." } : {}),
      previous: had ? (t.previous?.clicks ?? 0) : null,
      atLeast: false,
      previousAtLeast: false,
      comparable: had && !prev?.partial && !noData,
      position: noData ? null : (t.totals?.position ?? null),
      previousPosition: had ? (t.previous?.position ?? null) : null,
      days: noData ? null : { from: t.meta.from, to: t.meta.to },
      previousDays: prev ? { from: prev.start, to: addDays(prev.end, -1) } : null,
    };
  }
  if (filter.field === "group") {
    const comparable = !!prev && !prev.noData && !prev.partial && !t.meta.range.noData;
    // No totals: none of the pages was in Bing's weekly top 100 (their clicks
    // aren't known: unknown, not 0), or the range holds no whole Bing week.
    return {
      clicks: t.totals ? t.totals.clicks : null,
      ...(t.totals
        ? {}
        : {
            reason: t.meta.weeks.count
              ? BING_NOT_LISTED
              : "Bing counts whole weeks, and these days hold none.",
          }),
      previous: prev && !prev.noData && t.previous ? t.previous.clicks : null,
      atLeast: !!(t.totals as { atLeast?: boolean } | null)?.atLeast,
      previousAtLeast: !!(t.previous as { atLeast?: boolean } | null | undefined)?.atLeast,
      comparable,
      position: t.totals?.position ?? null,
      previousPosition: t.previous?.position ?? null,
      days: weeks(t.meta.weeks),
      previousDays: weeks(prev?.weeks),
    };
  }
  // One page: its weeks outside Bing's top 100 are summed from its search
  // terms (at least), as the page report does (bingWeeksAtLeast).
  const page = (filter.values[0] ?? "") as string;
  const sum = (b: Awaited<ReturnType<typeof bingPage>>) => ({
    clicks: b.meta.weeks.count ? b.weeks.reduce((n, w) => n + w.clicks, 0) : null,
    atLeast: bingWeeksAtLeast(b.weeks, b.meta.weeks.count),
    position: weightedPosition(b.weeks),
    weeks: weeks(b.meta.weeks),
  });
  const now = sum(
    await bingPage(s.db, {
      projectId: q.projectId,
      page,
      range: q.range,
      from: q.from,
      to: q.to,
      limit: 1,
      now: q.now,
    }),
  );
  const was =
    prev && !prev.noData
      ? sum(
          await bingPage(s.db, {
            projectId: q.projectId,
            page,
            from: prev.start,
            to: addDays(prev.end, -1),
            limit: 1,
            now: q.now,
          }),
        )
      : null;
  return {
    clicks: now.clicks,
    ...(now.clicks === null
      ? { reason: "Bing counts whole weeks, and these days hold none." }
      : {}),
    previous: was?.clicks ?? null,
    atLeast: now.atLeast,
    previousAtLeast: !!was?.atLeast,
    comparable: !!was && !prev?.partial && now.clicks !== null && was.clicks !== null,
    position: now.position,
    previousPosition: was?.position ?? null,
    days: now.weeks,
    previousDays: was?.weeks ?? null,
  };
}

/** Why Bing's part of a group's clicks isn't known. */
const BING_NOT_LISTED =
  "None of these pages was in Bing's top 100 pages in these weeks, so Bing's clicks for them aren't known.";

const engineSource = (connectors: ProjectConnector[], type: "gsc" | "bing"): CardSource[] =>
  connectors.filter((c) => c.type === type).map(source);

/**
 * Search clicks (Google and Bing added: they are different people's clicks)
 * and the average position (Google's, else Bing's: positions are never mixed).
 */
export async function searchNumbers(
  s: StatsStores,
  q: CardQuery,
  all: ProjectConnector[],
  filter: Filter | null,
): Promise<{ clicks: SearchClicks; position: CardValue }> {
  const gSources = engineSource(all, "gsc");
  const bSources = engineSource(all, "bing");
  const noSearch = "Connect Google Search Console or Bing to see search clicks.";
  if (!gSources.length && !bSources.length)
    return {
      clicks: { ...empty(noSearch), parts: [] },
      position: empty("Connect Google Search Console or Bing to see the average position."),
    };
  const [google, bing] = await Promise.all([
    gSources.length ? settle(googleNumbers(s, q, filter)) : null,
    bSources.length ? settle(bingNumbers(s, q, filter)) : null,
  ]);
  const engines = [
    google && "ok" in google ? { key: "google" as const, n: google.ok, sources: gSources } : null,
    bing && "ok" in bing ? { key: "bing" as const, n: bing.ok, sources: bSources } : null,
  ].filter((e) => e !== null);
  const errors = [google, bing].flatMap((e) => (e && "error" in e ? [e.error] : []));
  const compared = (q.compare ?? "none") !== "none";

  // Clicks: the engines with a number, added. An engine whose number isn't
  // known is left out of the sum (never counted as 0), its part kept with why.
  const withClicks = engines.filter((e) => e.n.clicks !== null);
  const unknown = engines.filter((e) => e.n.clicks === null);
  const unknownPart = (e: (typeof engines)[number]) => ({
    source: e.key,
    value: null,
    previous: null,
    days: e.n.days,
    ...(e.n.reason ? { reason: e.n.reason } : {}),
  });
  let clicks: SearchClicks;
  if (!withClicks.length)
    clicks = {
      ...empty(
        unknown.find((e) => e.n.reason)?.n.reason ??
          errors[0] ??
          "No search numbers for this range yet.",
      ),
      parts: unknown.map(unknownPart),
    };
  else {
    const value = withClicks.reduce((n, e) => n + (e.n.clicks as number), 0);
    // An engine without an earlier number would show its whole count as growth: no previous then.
    const allEarlier = compared && withClicks.every((e) => e.n.previous !== null);
    const previous = allEarlier
      ? withClicks.reduce((n, e) => n + (e.n.previous as number), 0)
      : null;
    const atLeast = withClicks.some((e) => e.n.atLeast);
    const previousAtLeast = allEarlier && withClicks.some((e) => e.n.previousAtLeast);
    // A bound on either side: no change.
    const comparable =
      allEarlier && withClicks.every((e) => e.n.comparable) && !atLeast && !previousAtLeast;
    const sources = withClicks.flatMap((e) => e.sources);
    const both = withClicks.length === 2;
    const only = withClicks[0]?.key === "google" ? "Google" : "Bing";
    // A connected engine left out (its number isn't known, or it couldn't answer): said once.
    const missing = unknown[0];
    const leftOut =
      !both && gSources.length && bSources.length
        ? missing?.n.reason
          ? `${missing.n.reason} These are ${only}'s clicks only.`
          : only === "Google"
            ? "Bing has no numbers for these days, so these are Google's clicks only."
            : "Google has no numbers for these days, so these are Bing's clicks only."
        : null;
    const bounded = withClicks.filter((e) => e.n.atLeast).map((e) => e.key);
    const atLeastNote = !atLeast
      ? null
      : bounded.length === 2
        ? "Google and Bing left some pages out of their reports, so the clicks may be higher."
        : bounded[0] === "google"
          ? "Google left some pages out of its reports on some days, so the clicks may be higher."
          : "Bing lists only its top pages each week, so the clicks may be higher.";
    const notes = [
      atLeastNote,
      leftOut,
      !atLeast && previousAtLeast
        ? "Some pages were left out of the earlier period's reports, so no change is shown."
        : null,
    ].filter((n) => n !== null);
    const note = notes.length
      ? notes.join(" ")
      : compared && previous === null
        ? "No earlier search data to compare with."
        : both && filter
          ? "Google's days and Bing's whole weeks, added."
          : null;
    clicks = {
      value,
      previous,
      change: comparable ? pct(value, previous) : null,
      ...(atLeast ? { atLeast: true as const } : {}),
      ...(previousAtLeast && previous !== null ? { previousAtLeast: true as const } : {}),
      sources,
      label: both ? "Google + Bing" : only,
      days: both ? null : (withClicks[0]?.n.days ?? null),
      ...(compared && !both ? { previousDays: withClicks[0]?.n.previousDays ?? null } : {}),
      parts: [
        ...withClicks.map((e) => ({
          source: e.key,
          value: e.n.clicks,
          previous: e.n.previous,
          ...(e.n.atLeast ? { atLeast: true as const } : {}),
          days: e.n.days,
        })),
        ...unknown.map(unknownPart),
      ],
      ...(note ? { note } : {}),
    };
  }

  // Position: Google's, else Bing's.
  const pos = engines.find((e) => e.n.position !== null);
  const position: CardValue = pos
    ? {
        value: pos.n.position,
        previous: compared ? pos.n.previousPosition : null,
        // Lower is better: the change is in places, not %.
        change:
          compared && pos.n.previousPosition !== null && pos.n.position !== null
            ? Math.round((pos.n.position - pos.n.previousPosition) * 10) / 10
            : null,
        sources: pos.sources,
        label: pos.key === "google" ? "Google" : "Bing",
        days: pos.n.days,
        ...(compared ? { previousDays: pos.n.previousDays } : {}),
        ...(pos.key === "bing" && gSources.length
          ? { note: "Google has no position for this here, so this is Bing's." }
          : {}),
      }
    : empty(
        errors[0] ??
          (!filter
            ? "The site had no search impressions in this range."
            : filter.field === "group"
              ? "These pages had no search impressions in this range."
              : "This page had no search impressions in this range."),
      );
  return { clicks, position };
}
