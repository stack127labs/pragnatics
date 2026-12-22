// Bing Webmaster Tools answers, read only from Pragnatics' own Bing tables (never
// from Bing while someone is reading).
//
// Every answer says where its numbers come from: Bing lists only its top 100
// search terms and pages per week, and pages outside that list get "at least"
// numbers summed from their search terms.
//
// Ranges: presets end at Bing's newest day (Bing is 2 to 3 days behind), see
// delayedRange. Weekly rows (terms, pages, positions) count only for the weeks
// whose 7 days are all inside the range.

export type { BingCrawlPagesQuery, BingCrawlTotals, BingSnapshotChange } from "./bing/crawl.ts";
export { BING_CRAWL_PAGE_SORTS, bingCrawl, bingCrawlPages } from "./bing/crawl.ts";
export type { BingDayPoint, BingNumbers, BingWeekPoint } from "./bing/numbers.ts";
export type { BingPagesQuery } from "./bing/pages.ts";
export { BING_PAGE_SORTS, bingPage, bingPages } from "./bing/pages.ts";
export type { BingMeta, BingPeriod, BingQuery, BingWeeks } from "./bing/question.ts";
export { BING_NOTES } from "./bing/question.ts";
export { bingSearchRange } from "./bing/resolve.ts";
export { bingBacklinks, bingIssues, bingSitemaps, isIndexSitemap } from "./bing/site-reports.ts";
export { bingPositions, bingTerm, bingTerms } from "./bing/terms.ts";
export { bingTotals } from "./bing/totals.ts";
export { coveredWeeks, sameWeekCount } from "./bing/weeks.ts";
