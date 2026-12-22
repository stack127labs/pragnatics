// The Page report's plain rules (routes/page-report/): the address, the
// search box (suggestions, keys, recent searches), the chips under the
// title, which sections can show, the live check's states, the search
// engines put together, the SEO checklist, revenue by currency and the extra
// Quick glance tiles. No React here, so it is easy to test.
//
// Contract: GET /api/projects/:project/page-report?url=,
// GET …/page-report/suggest?q=&limit=8, POST …/page-report/check {url}, and
// the stats, Search Console, Bing and ad answers filtered to the page's key
// (docs/api.md).

import { ctrText } from "./search-numbers.ts";

export type {
  Backlinks,
  BingInfo,
  BingStatus,
  GoogleInfo,
  LiveCheck,
  PageReport,
  PageReportSources,
  SiteReaderInfo,
  SuggestAnswer,
  Suggestion,
} from "./page-report/answers.ts";
export {
  checkPath,
  looksLikeUrl,
  reportPath,
  SUGGEST_DELAY_MS,
  SUGGEST_LIMIT,
  suggestPath,
} from "./page-report/answers.ts";
export type { BacklinkListAnswer, BacklinksView } from "./page-report/backlinks.ts";
export { BACKLINKS_TOP_ONLY, backlinksLine, backlinksView } from "./page-report/backlinks.ts";
export type {
  BingPageAnswer,
  BingPageWeek,
  InspectionHistoryAnswer,
  InspectionRow,
} from "./page-report/engine-history.ts";
export { bingPageTotals, HISTORY_MAX, inspectionHistory } from "./page-report/engine-history.ts";
export {
  bucket,
  engineGap,
  REVENUE_ID,
  RPM_ID,
  revenueTiles,
  SEARCH_BING_POSITION_ID,
  SEARCH_CLICKS_ID,
  SEARCH_POSITION_ID,
  searchTiles,
  stepsOf,
} from "./page-report/glance-tiles.ts";
export type { CheckView } from "./page-report/live-check.ts";
export {
  canonicalText,
  checkErrorText,
  checkProblem,
  checkView,
  clockText,
  dayText,
  redirectRows,
  shortUrl,
  sizeText,
  TOO_BIG_TEXT,
} from "./page-report/live-check.ts";
export type { CurrencyRevenue, NetworkRevenue } from "./page-report/revenue.ts";
export {
  currencyNote,
  networkRevenue,
  pageViewsOf,
  percentText,
  REVENUE_LATE,
  RPM_APART_NOTE,
  revenueByCurrency,
  revenueDays,
  revenueDaysLine,
  revenueEmptyText,
  sameDays,
  spanText,
} from "./page-report/revenue.ts";
export type { EngineStep, EngineTotals, MergedTerm } from "./page-report/search.ts";
export { engineSteps, engineTotals, mergeTerms, weightedPosition } from "./page-report/search.ts";
export type { BoxAction, BoxOption } from "./page-report/search-box.ts";
export {
  addRecent,
  boxKey,
  RECENT_KEY,
  RECENT_MAX,
  readRecent,
  recentOptions,
  saveRecent,
  suggestionOptions,
} from "./page-report/search-box.ts";
export type { SectionId, StatusChip, Tone } from "./page-report/sections.ts";
export {
  BING_STATUS_TEXT,
  bingStatusText,
  connectLine,
  redirectOf,
  SECTIONS,
  sectionAnchor,
  statusChips,
  statusText,
  statusTone,
} from "./page-report/sections.ts";
export type { CheckItem } from "./page-report/seo.ts";
export {
  cut,
  DESCRIPTION_MAX,
  listText,
  seoChecklist,
  serpCrumb,
  TITLE_MAX,
} from "./page-report/seo.ts";

export {
  type PageReportSearch,
  pageSearch,
  parsePageReportSearch,
  withPage,
} from "./page-report-search.ts";

export { ctrText };
