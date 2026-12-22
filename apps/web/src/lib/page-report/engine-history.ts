// Google's inspection history and Bing's weekly numbers for one page.
import type { BingMeta, BingTotalsAnswer, BingWeekPoint } from "../bing-page.ts";
import { addDays } from "../date-range.ts";
import type { SearchNumbers } from "../search-numbers.ts";
import { weightedPosition } from "./search.ts";

// ---------------------------------------------------------------------------
// Google's inspection history (gsc/inspection?page=KEY)
// ---------------------------------------------------------------------------

/** One of Google's answers for a URL of the page, kept when it changed. */
export interface InspectionRow {
  page: string;
  day: string;
  verdict: string | null;
  coverageState: string | null;
}

export interface InspectionHistoryAnswer {
  pages: InspectionRow[];
}

/** How many of Google's answers the Google card lists. */
export const HISTORY_MAX = 5;

/**
 * The newest answers first, at most HISTORY_MAX: the day, what Google said,
 * and the URL when the page has more than one (http, www and slash forms are
 * separate URLs to Google).
 */
export function inspectionHistory(
  rows: InspectionRow[] | undefined,
): { key: string; day: string; text: string; url: string | null }[] {
  const list = [...(rows ?? [])].sort((a, b) => b.day.localeCompare(a.day));
  const many = new Set(list.map((r) => r.page)).size > 1;
  return list.slice(0, HISTORY_MAX).map((r) => ({
    key: `${r.page} ${r.day}`,
    day: r.day,
    text: r.coverageState ?? r.verdict ?? "No state given",
    url: many ? r.page : null,
  }));
}

// ---------------------------------------------------------------------------
// Bing's numbers for one page (bing/page)
// ---------------------------------------------------------------------------

/** One of the page's Bing weeks: Bing's own page row, or summed from its search terms (`atLeast`). */
export interface BingPageWeek {
  page: string;
  week: string;
  clicks: number;
  impressions: number;
  position: number | null;
  atLeast: boolean;
}

/** GET bing/page?page=KEY: the page's weeks, search terms, page info and backlinks. */
export interface BingPageAnswer {
  meta: BingMeta;
  page: string;
  weeks: BingPageWeek[];
  terms: {
    term: string;
    clicks: number;
    impressions: number;
    position: number | null;
    weeks: number;
  }[];
}

function bingSum(rows: BingPageWeek[], weekCount: number): SearchNumbers | null {
  if (!rows.length) return null;
  const clicks = rows.reduce((n, r) => n + r.clicks, 0);
  const impressions = rows.reduce((n, r) => n + r.impressions, 0);
  const weeksWithRows = new Set(rows.map((r) => r.week)).size;
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : null,
    position: weightedPosition(rows),
    // Summed from search terms in some week, or no row at all in some: Bing's real numbers are
    // higher. The MCP's page numbers use the same rule (packages/stats/src/page-report.ts, bingWeeksAtLeast).
    atLeast: rows.some((r) => r.atLeast) || weeksWithRows < weekCount,
  };
}

/** Every counted week (Bing's Fridays) of an answer, with the page's numbers or nulls. */
function bingWeekPoints(a: BingPageAnswer): BingWeekPoint[] {
  const { from, count } = a.meta.weeks;
  if (!from || !count) return [];
  const byWeek = new Map<string, BingPageWeek[]>();
  for (const r of a.weeks) byWeek.set(r.week, [...(byWeek.get(r.week) ?? []), r]);
  return Array.from({ length: count }, (_, i) => {
    const start = addDays(from, 7 * i);
    const week = addDays(start, 7);
    const n = bingSum(byWeek.get(week) ?? [], 1);
    return {
      week,
      from: start,
      to: addDays(start, 6),
      clicks: n?.clicks ?? null,
      impressions: n?.impressions ?? null,
      ctr: n?.ctr ?? null,
      position: n?.position ?? null,
    };
  });
}

/**
 * The page's Bing numbers in the totals shape the search tiles and chart
 * read: summed over the counted weeks (a URL of the page per row, so rows
 * of one week add up), `atLeast` when a week was summed from search terms or
 * is missing. `previous`: the same for the compared period, when asked, with
 * its whole weeks in `meta.previous` (`partial` when they are not as many as
 * the range's: its clicks then aren't compared, as on the Bing page).
 */
export function bingPageTotals(
  now: BingPageAnswer,
  previous?: BingPageAnswer | null,
): BingTotalsAnswer {
  const n = now.meta.weeks.count;
  const m = previous?.meta.weeks.count ?? 0;
  return {
    meta: previous
      ? {
          ...now.meta,
          previous: {
            ...previous.meta.range,
            weeks: previous.meta.weeks,
            ...(n && m && n !== m ? { partial: true } : {}),
          },
        }
      : now.meta,
    totals: bingSum(now.weeks, now.meta.weeks.count),
    ...(previous ? { previous: bingSum(previous.weeks, previous.meta.weeks.count) } : {}),
    days: [],
    weeks: bingWeekPoints(now),
  };
}
