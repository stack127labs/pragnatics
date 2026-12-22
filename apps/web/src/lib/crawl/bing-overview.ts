// Bing's crawl tiles (per-day averages), the note about missing days, and the Index card's numbers (in index, links in).
import { type CompareKey, fullNumber } from "../analytics.ts";
import { spanLabel } from "../date-range.ts";
import type { QuickGlanceMetric, SeriesPoint } from "../quick-glance.ts";
import { alignSeries, lastOf } from "../search-numbers.ts";
import type { BingCrawlAnswer, BingCrawlTotals, DayCount } from "./bing-answers.ts";
import { daysList } from "./tab.ts";

// ---------------------------------------------------------------------------
// Bing: crawl overview (Quick glance)
// ---------------------------------------------------------------------------

/** A per-day average: "45,819" from 100 up, "32.1" under. */
export const perDayText = (n: number) =>
  Math.abs(n) >= 100 ? fullNumber(Math.round(n)) : fullNumber(Math.round(n * 10) / 10);

/** The change in % between two per-day averages, from the numbers as shown. */
function change(now: number, was: number): number | null {
  const shown = (v: number) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  const a = shown(now);
  const b = shown(was);
  return b === 0 ? null : ((a - b) / b) * 100;
}

const CRAWL_TILES: { id: DayCount; label: string; better: "up" | "down" }[] = [
  { id: "crawled", label: "Pages crawled", better: "up" },
  { id: "crawlErrors", label: "Crawl errors", better: "down" },
  { id: "timeouts", label: "Timeouts", better: "down" },
];

type CrawlSeriesKey = DayCount | "blockedByRobots";

function crawlSeries(a: BingCrawlAnswer, key: CrawlSeriesKey, compare: CompareKey) {
  const current: SeriesPoint[] = a.days.map((d) => ({ time: d.day, value: d[key] }));
  const prev = a.meta.previous;
  if (compare === "none" || !prev || !a.previousDays?.length) return { current, earlier: [] };
  const earlier: SeriesPoint[] = a.previousDays.map((d) => ({ time: d.day, value: d[key] }));
  // Lined up by place in each period, so a missing day doesn't shift the line.
  return alignSeries(current, a.meta.range.start, earlier, prev.start);
}

/**
 * The crawl overview's four tiles: pages crawled, crawl errors and timeouts
 * per day (averages over the days Bing has, compared with the period
 * before's averages), and blocked by robots.txt (one day's value: the
 * period's newest crawl day, against the period before's newest).
 */
export function crawlMetrics(a: BingCrawlAnswer, compare: CompareKey): QuickGlanceMetric[] {
  const now = a.totals;
  const was = compare === "none" ? null : (a.previous ?? null);
  const tiles = CRAWL_TILES.map((t): QuickGlanceMetric => {
    const s = crawlSeries(a, t.id, compare);
    return {
      id: t.id,
      label: t.label,
      sub: "a day",
      value: now ? perDayText(now.perDay[t.id]) : null,
      earlier: was ? perDayText(was.perDay[t.id]) : null,
      change: now && was ? change(now.perDay[t.id], was.perDay[t.id]) : null,
      better: t.better,
      current: s.current,
      earlierSeries: s.earlier,
      formatValue: fullNumber,
    };
  });
  const s = crawlSeries(a, "blockedByRobots", compare);
  const day = now ? spanLabel(now.newestDay, now.newestDay, { year: false }) : undefined;
  tiles.push({
    id: "blockedByRobots",
    label: "Blocked by robots.txt",
    sub: day ? `on ${day}` : undefined,
    value: now ? fullNumber(now.blockedByRobots) : null,
    earlier: was ? fullNumber(was.blockedByRobots) : null,
    change:
      now && was
        ? was.blockedByRobots === 0
          ? null
          : ((now.blockedByRobots - was.blockedByRobots) / was.blockedByRobots) * 100
        : null,
    better: "down",
    current: s.current,
    earlierSeries: s.earlier,
    formatValue: fullNumber,
  });
  return tiles;
}

/**
 * The quiet line over the crawl chart: which days are missing and why the
 * tiles compare averages ("Bing has no crawl numbers for 26 and 27 Oct 2026,
 * so the period before has 28 days. Changes compare averages per day."). The
 * snapshot tile is said too. Null when nothing is missing and blocked by
 * robots.txt isn't the selected tile.
 */
/**
 * The line instead of the crawl numbers when the range has days but Bing gave
 * no crawl numbers for any of them ("Bing has no crawl numbers for 4 Dec
 * 2026."), never dashes next to "vs". Null otherwise.
 */
export function noCrawlText(a: BingCrawlAnswer | undefined): string | null {
  if (!a || a.totals || a.meta.range.noData) return null;
  return `Bing has no crawl numbers for ${spanLabel(a.meta.range.start, lastOf(a.meta.range))}.`;
}

export function crawlNote(a: BingCrawlAnswer | undefined, compare: CompareKey, selected: string) {
  if (!a?.totals) return null;
  const parts: string[] = [];
  const lack = (t: BingCrawlTotals | null | undefined, which: string) =>
    t?.missingDays.length
      ? `Bing has no crawl numbers for ${daysList(t.missingDays)}, so ${which} has ${t.days} ${t.days === 1 ? "day" : "days"}.`
      : null;
  const own = lack(a.totals, "this period");
  const prev = a.meta.previous;
  // The period before has days, but Bing gave no crawl numbers for any of them.
  const none =
    compare !== "none" && prev && !prev.noData && a.previous === null
      ? `Bing has no crawl numbers for ${spanLabel(prev.start, lastOf(prev))}, so there is nothing to compare with.`
      : null;
  const was = compare === "none" || none ? null : lack(a.previous, "the period before");
  if (own) parts.push(own);
  if (none) parts.push(none);
  if (was) parts.push(was);
  if ((own && !none) || was) parts.push("Changes compare averages per day.");
  if (selected === "blockedByRobots")
    parts.push(
      "Blocked by robots.txt is what Bing holds on one day, not a count per day: the tile shows the newest day.",
    );
  return parts.length ? parts.join(" ") : null;
}

// ---------------------------------------------------------------------------
// Bing: index (in index, links in)
// ---------------------------------------------------------------------------

export type IndexMeasure = "inIndex" | "linksIn";

/** "+1,887", "−12", "0". */
export const signed = (n: number) =>
  n > 0 ? `+${fullNumber(n)}` : n < 0 ? `−${fullNumber(-n)}` : "0";

/** The Index card's number, its change since the range's first crawl day, and the chart's points. */
export function indexView(a: BingCrawlAnswer | undefined, measure: IndexMeasure) {
  const snap = a?.index?.[measure];
  if (!a?.index || !snap) return null;
  return {
    value: fullNumber(snap.newest),
    on: spanLabel(a.index.to, a.index.to, { year: false }),
    change: snap.change,
    changeText: signed(snap.change),
    since: spanLabel(a.index.from, a.index.from, { year: false }),
    points: a.days.map((d) => ({ time: d.day, value: d[measure] })),
  };
}
