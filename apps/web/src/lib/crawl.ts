// The Crawl tab's rules, for the Bing and the Search Console connector pages
// (routes/bing/crawl.tsx, routes/gsc/crawl.tsx, the shared parts in
// routes/search/crawl.tsx), kept apart so they can be tested: the API's
// answers, the crawl tiles, the HTTP codes and index statuses as stacked bar
// parts, the sitemap tables (one look for Bing, Google and both side by
// side), the pages needing attention and the quiet notes.
//
// Two kinds of numbers, never mixed up:
//   day counts   pages crawled, crawl errors, timeouts: that day's count, so
//                a period is compared by its average per day (Bing leaves out
//                some days, so two periods can have different day counts)
//   snapshots    in index, links in, HTTP codes, blocked by robots.txt,
//                sitemaps, URL inspection: what the engine holds on one day,
//                never added up over days
//
// Contract: docs/api.md, "The Crawl tab" (Bing and Search Console) and
// "Sitemaps, Bing and Google side by side".

export type {
  BingBacklinksAnswer,
  BingCrawlAnswer,
  BingCrawlDay,
  BingCrawlPage,
  BingCrawlPagesAnswer,
  BingCrawlTotals,
  BingIssueKind,
  BingIssuesAnswer,
  BingSitemap,
  BingSitemapsAnswer,
  HttpCode,
  SnapshotChange,
} from "./crawl/bing-answers.ts";
export type { CrawlPageTab } from "./crawl/bing-notes.ts";
export {
  CRAWL_PAGE_TABS,
  crawlFootNotes,
  crawlPagesNote,
  crawlSettingsNote,
  emptyListNotes,
  ISSUE_LISTS,
  issueName,
  sizeText,
} from "./crawl/bing-notes.ts";
export type { IndexMeasure } from "./crawl/bing-overview.ts";
export {
  crawlMetrics,
  crawlNote,
  indexView,
  noCrawlText,
  perDayText,
  signed,
} from "./crawl/bing-overview.ts";
export type {
  GscAttention,
  GscCrawlMeta,
  GscIndexStatus,
  GscInspectionAnswer,
  GscInspectionPage,
  GscInspectionSummary,
} from "./crawl/gsc-inspection.ts";
export {
  ATTENTION_LOOK,
  checkedText,
  daysAgoText,
  firstAttention,
  inspectedName,
  lastCrawledRows,
  NO_INSPECTION,
  nextInspectionOffset,
  pagesCount,
  SITELINK_NOTE,
  statusParts,
} from "./crawl/gsc-inspection.ts";
export type { BarPart, HttpChoice, HttpDailySeries, HttpFilter } from "./crawl/http-codes.ts";
export {
  HTTP_ERROR_CODES,
  httpDailySeries,
  httpEmptyText,
  httpFilterCodes,
  httpFilterLabel,
  httpFilterOf,
  httpParts,
  shareLabel,
} from "./crawl/http-codes.ts";
export type {
  BothSitemapsAnswer,
  Cell,
  GscSitemap,
  GscSitemapsAnswer,
  SitemapRow,
} from "./crawl/sitemaps.ts";
export {
  bingSitemapRows,
  bingSitemapsPath,
  bothSides,
  bothSitemapRows,
  growthStart,
  gscSitemapRows,
  sitemapOrder,
  sitemapPath,
  sitemapsLine,
  sitemapsNote,
} from "./crawl/sitemaps.ts";
export type { ConnectorView } from "./crawl/tab.ts";
export {
  daysList,
  dayTime,
  isoDay,
  NOT_A_RANGE,
  shortDay,
  timeDay,
  timeValue,
  viewOf,
  withView,
} from "./crawl/tab.ts";
