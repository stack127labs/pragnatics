// The Page report's address (/p/SLUG/page-report?page=/blog/x&range=7d): the
// time frame as every page with a range keeps it, and the page as typed or
// picked (a path or a full address). Its own small file: the router reads it
// for validateSearch, so it stays in the first file the app loads.

import { type AnalyticsSearch, parseAnalyticsSearch } from "./analytics-search.ts";

/** The time frame (as on every page with a range) and the page asked for, as typed or picked. */
export type PageReportSearch = Omit<AnalyticsSearch, "page"> & { page?: string };

/**
 * The router's validateSearch: the time frame keys as the analytics pages
 * read them, and `page` as one text (a path or a full address). Filters are
 * never read from the address: the page is the only filter. Every key the
 * analytics pages read is in the answer, undefined when it isn't a time
 * frame key, so a typed `?country=US` doesn't stay in the address.
 */
export function parsePageReportSearch(raw: Record<string, unknown>): PageReportSearch {
  const { page: _page, ...rest } = raw;
  const parsed: Record<string, unknown> = { ...parseAnalyticsSearch(rest) };
  for (const key of Object.keys(parsed)) if (!TIME_KEYS.has(key)) parsed[key] = undefined;
  const page = firstText(raw.page)?.trim();
  parsed.page = page ? page : undefined;
  return parsed as PageReportSearch;
}

function firstText(v: unknown): string | undefined {
  const one = Array.isArray(v) ? v[0] : v;
  if (typeof one === "string") return one;
  if (typeof one === "number" && Number.isFinite(one)) return String(one);
  return undefined;
}

/** The address with another page (null: none, the empty search). */
export function withPage(s: PageReportSearch, page: string | null): PageReportSearch {
  const next: PageReportSearch = { ...s };
  if (page?.trim()) next.page = page.trim();
  else delete next.page;
  return next;
}

/** The time frame alone, as the range controls and the analytics rules read it. */
export const timeFrameOf = (s: PageReportSearch): AnalyticsSearch => {
  const { page: _page, ...frame } = s;
  return withoutFilters(frame);
};

/** The stats, Search Console and Bing filters for this page: its key, `is`. */
export const pageSearch = (s: PageReportSearch, pageKey: string): AnalyticsSearch => ({
  ...timeFrameOf(s),
  page: [pageKey],
});

/** The time frame alone: no filter keys (`page`, `not_page`, `country`…). */
function withoutFilters(s: AnalyticsSearch): AnalyticsSearch {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) if (TIME_KEYS.has(k) && v !== undefined) out[k] = v;
  return out as AnalyticsSearch;
}

const TIME_KEYS = new Set(["range", "from", "to", "per", "step", "compare", "source"]);
