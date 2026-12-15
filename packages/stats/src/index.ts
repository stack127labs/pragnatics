// Pragnatics' stats layer: the only place that counts.

import { toolOverTime, toolOverview } from "./compare-tool.ts";
import { withUnknownGroupNote } from "./group-note.ts";
import * as stats from "./stats.ts";

export {
  AD_CONNECTOR_TYPES,
  ADS_NOTES,
  ADS_PAGE_SORTS,
  AdsCurrencyMixed,
  type AdsMeta,
  type AdsNumbers,
  type AdsPageQuery,
  type AdsPagesQuery,
  type AdsQuery,
  adsOverTime,
  adsPage,
  adsPages,
  adsTotals,
} from "./ads.ts";
export {
  BING_CRAWL_PAGE_SORTS,
  BING_NOTES,
  BING_PAGE_SORTS,
  type BingCrawlPagesQuery,
  type BingMeta,
  type BingPagesQuery,
  type BingQuery,
  bingBacklinks,
  bingCrawl,
  bingCrawlPages,
  bingIssues,
  bingPage,
  bingPages,
  bingPositions,
  bingSitemaps,
  bingTerm,
  bingTerms,
  bingTotals,
} from "./bing.ts";
export { capabilities } from "./capabilities.ts";
export {
  ANALYTICS_METRICS,
  analyticsSourceOf,
  analyticsValues,
  type CardDays,
  type CardQuery,
  type CardScope,
  type CardSource,
  type CardValue,
  type Glance,
  GROUP_CARDS,
  GROUP_CARDS_GA4_MS,
  type GroupBacklinks,
  type GroupCard,
  type GroupCards,
  type GroupLinks,
  glance,
  groupBacklinks,
  groupCards,
  groupLinks,
  LINKS_LISTED,
  type LinksCoverage,
  linksCoverage,
  type MoneyValue,
  type PageLinks,
  pageLinks,
  type SearchClicks,
  type SiteBacklinks,
  type SiteLinks,
  seriesStep,
  siteBacklinks,
  siteLinks,
} from "./cards.ts";
export { COMPARE_CONNECTOR, compareParam } from "./compare-tool.ts";
export { type CopyState, copyState } from "./copy-state.ts";
export {
  FILTER_FIELDS,
  FILTER_OPS,
  type Filter,
  type FilterField,
  type FilterOp,
  parseFilter,
} from "./filters.ts";
export {
  GITHUB_NOTES,
  type GithubMeta,
  type GithubQuery,
  type GithubRepoMeta,
  githubCodeFrequency,
  githubCommits,
  githubContributors,
  githubDiscussions,
  githubForks,
  githubIssues,
  githubNumbers,
  githubPopular,
  githubReleases,
  githubRepos,
  githubRuns,
  githubStars,
  githubTraffic,
} from "./github.ts";
export type { GroupRange } from "./group-days.ts";
export { UNKNOWN_GROUP_NOTE } from "./group-note.ts";
export { PREVIEW_GROUP_ID, type PreviewGroup } from "./group-tables.ts";
export {
  type AddMethod,
  addPages,
  addRule,
  createGroup,
  deleteGroup,
  EXCLUDE_KINDS,
  type ExcludeRuleKind,
  type GroupPage,
  type GroupSummary,
  groupHealth,
  groupIdOf,
  groupNumbers,
  groupPages,
  groupReach,
  HEALTH_SOURCES,
  listGroups,
  MAX_PAGES_PER_CALL,
  MAX_PREVIEW_PAGES,
  PATH_RULE_KINDS,
  type PathRuleKind,
  previewGroup,
  RULE_KINDS,
  type RuleKind,
  removeListed,
  removePages,
  removeRule,
  renameGroup,
  setBreadcrumbLevels,
  validateSitemapRule,
} from "./groups.ts";
export {
  GSC_ATTENTION,
  GSC_FILTER_FIELDS,
  GSC_INDEX_STATUSES,
  GSC_INSPECTION_SORTS,
  GSC_NOTES,
  GSC_PAGE_NOTES,
  GSC_PAGE_SORTS,
  GSC_SEARCH_TYPES,
  type GscBreakdownName,
  type GscBreakdownQuery,
  type GscFilterField,
  type GscFilterFieldInfo,
  GscFilterUnavailable,
  type GscInspectionQuery,
  type GscMeta,
  type GscPagesQuery,
  type GscQuery,
  gscAppearance,
  gscBranded,
  gscCountries,
  gscDevices,
  gscFieldState,
  gscFilterFields,
  gscIndexStatus,
  gscInspectionSummary,
  gscOverTime,
  gscPageQueries,
  gscPages,
  gscQueries,
  gscQueryPages,
  gscSitemaps,
  gscTotals,
  gscUrlInspection,
} from "./gsc.ts";
export {
  checkMetricFilters,
  formatMetricFilter,
  MAX_METRIC_FILTERS,
  METRIC_FILTER_FIELDS,
  METRIC_FILTER_OPS,
  type MetricFilter,
  type MetricFilterField,
  type MetricFilterOp,
  matchesMetricFilters,
  parseMetricFilter,
} from "./metric-filters.ts";
export {
  type Compare,
  compareRange,
  customRange,
  type DateRange,
  type DelayedRange,
  delayedRange,
  PRESETS,
  type Preset,
  presetRange,
  type Step,
} from "./range.ts";
export type {
  RangeVisitors,
  RangeVisitorsAnswer,
  RangeVisitorsAsk,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./range-visitors.ts";
export {
  SITE_HEALTH_PARTS,
  SITE_PROBLEMS,
  type SiteHealth,
  type SiteHealthPage,
  type SiteHealthPart,
  type SiteProblem,
  siteHealth,
} from "./site-health.ts";
export { projectSitemaps, SITEMAP_NOTES, sitemapPath } from "./sitemaps.ts";
export {
  BREAKDOWNS,
  type Breakdown,
  type Change,
  type DetailQuery,
  daysOf,
  type KeyEventsQuery,
  listProjects,
  type Meta,
  type Metrics,
  type OverTime,
  type Overview,
  type StatsQuery,
  type StatsStores,
  type TopList,
  type TopQuery,
  type TopRow,
} from "./stats.ts";

// The questions, each answer with a note on group filter values no group has
// (group-note.ts). Inside the stats layer they call each other unnoted.
// `compareWith` (compare=connector:ID): the same days counted by another tool (compare-tool.ts).
export const overview: typeof stats.overview = (s, q) =>
  withUnknownGroupNote(s, q, q.compareWith ? toolOverview(s, q) : stats.overview(s, q));
export const overTime: typeof stats.overTime = (s, q) =>
  withUnknownGroupNote(s, q, q.compareWith ? toolOverTime(s, q) : stats.overTime(s, q));
export const top: typeof stats.top = (s, q) => withUnknownGroupNote(s, q, stats.top(s, q));
export const detail: typeof stats.detail = (s, q) => withUnknownGroupNote(s, q, stats.detail(s, q));
export const eventProperties: typeof stats.eventProperties = (s, q) =>
  withUnknownGroupNote(s, q, stats.eventProperties(s, q));
export const keyEvents: typeof stats.keyEvents = (s, q) =>
  withUnknownGroupNote(s, q, stats.keyEvents(s, q));
export {
  PAGE_INPUT_MAX,
  type PageNumbersQuery,
  type PageReport,
  pageGroupsOf,
  pageNumbers,
  pageReport,
  pageSuggestions,
  type ResolvedPage,
  resolvePageInput,
  SUGGEST_LIMIT,
} from "./page-report.ts";
export { SEARCH_MAX, topSorts } from "./top-order.ts";
export {
  TOTALS_NOTES,
  type TotalsMeta,
  type TotalsMetrics,
  usersOf,
} from "./totals.ts";
export { type ConnectorUpdate, type ProjectUpdates, projectUpdates } from "./updates.ts";
