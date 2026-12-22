// Pragnatics' database tables for website analytics.
//
// The large raw tables (`pageviews`, `events`, `event_properties`) are
// partitioned by UTC month. Drizzle cannot express partitioning, so the
// migration that creates them is edited by hand (see migrations/0000_*.sql and
// src/partitions.ts). On a partitioned table, the primary key and every unique
// key must include the partition column.

export * from "./auth-schema.ts";
export type { AdPagesCheck, AdPagesPrint } from "./schema/ads.ts";
export {
  AD_DAY_STATES,
  adDaily,
  adDayState,
  adMetricGroups,
  adOauthFlows,
  adPages,
  adPagesNext,
} from "./schema/ads.ts";
export type { BingIssueKind } from "./schema/bing.ts";
export {
  BING_ISSUE_KINDS,
  bingBacklinks,
  bingCrawlDaily,
  bingDaily,
  bingPages,
  bingPageTerms,
  bingPositions,
  bingSiteIssues,
  bingSitemaps,
  bingTermDaily,
  bingTerms,
  bingUrlInfo,
} from "./schema/bing.ts";
export type { GithubPopularKind } from "./schema/github.ts";
export {
  GITHUB_POPULAR_KINDS,
  githubCodeFrequency,
  githubCommits,
  githubContributors,
  githubDiscussions,
  githubForks,
  githubIssues,
  githubLanguages,
  githubPopular,
  githubReleaseAssets,
  githubReleases,
  githubRepoDaily,
  githubRuns,
  githubStars,
  githubTraffic,
} from "./schema/github.ts";
export type { GscSearchType } from "./schema/gsc.ts";
export {
  GSC_DAY_STATES,
  GSC_SEARCH_TYPES,
  gscAppearance,
  gscBranded,
  gscCountries,
  gscDaily,
  gscDayState,
  gscDevices,
  gscHourly,
  gscPages,
  gscQueries,
  gscQueryPages,
  gscSitemaps,
  gscUrlInspection,
} from "./schema/gsc.ts";
export {
  PAGE_GROUP_RULE_KINDS,
  PAGE_GROUP_SOURCES,
  pageGroupPages,
  pageGroupRules,
  pageGroups,
} from "./schema/page-groups.ts";
export type { MemberRole } from "./schema/people.ts";
export {
  auditLog,
  MEMBER_ROLES,
  oauthGrants,
  projectMembers,
  projectOrder,
  setupCode,
  tagHitCounts,
  tagSalts,
} from "./schema/people.ts";
export type { PageKeysRecount, ProjectType } from "./schema/projects.ts";
export {
  CONNECTOR_STATUSES,
  connectorCredentials,
  connectors,
  PROJECT_TYPES,
  PROPERTY_VALUE_TYPES,
  projectConnectors,
  projects,
  SALT_PERIODS,
  VISIT_DEFINITIONS,
} from "./schema/projects.ts";
export type { SourceCampaign } from "./schema/raw.ts";
export { eventProperties, events, pageviews, visitors, visits } from "./schema/raw.ts";
export { analyticsDirty, rawChanges } from "./schema/raw-changes.ts";
export {
  SITEMAP_FILE_STATUSES,
  siteLinks,
  sitePages,
  siteReaderState,
  siteSitemapFiles,
} from "./schema/site-reader.ts";
export type {
  BingCheckTotals,
  CheckDifference,
  CheckTotals,
  HistoryCopyMode,
  HistoryCopyStatus,
  SyncCheckStatus,
  SyncRejectKind,
  SyncRunStats,
  SyncRunStatus,
  SyncStream,
} from "./schema/sync.ts";
export {
  ga4ExportRows,
  HISTORY_COPY_MODES,
  HISTORY_COPY_STATUSES,
  historyCopies,
  SYNC_CHECK_STATUSES,
  SYNC_REJECT_KINDS,
  SYNC_RUN_STATUSES,
  SYNC_STREAMS,
  syncChecks,
  syncCheckValues,
  syncRejects,
  syncRuns,
  syncState,
  syncWindowWork,
} from "./schema/sync.ts";
export type { HourKind, PeriodVisitorKind, TotalsKind, TotalsPeriod } from "./schema/totals.ts";
export {
  DAY_STATE_PERIODS,
  HOUR_KINDS,
  PERIOD_VISITOR_KINDS,
  TOTALS_KINDS,
  TOTALS_PERIODS,
  totalsBreakdowns,
  totalsDayState,
  totalsDays,
  totalsHours,
  totalsHoursStage,
  totalsPeriodVisitors,
  totalsRangeVisitors,
} from "./schema/totals.ts";
