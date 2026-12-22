// Pure rules and data transforms for GitHub project pages (Overview,
// Traffic & Releases, Activity, Actions) and the Single Repo source page.
// Kept free of React so every number, honesty rule and edge case can be unit
// tested directly.
//
// Contract: packages/stats/src/github.ts and apps/api/src/server.ts
// (/api/projects/:id/github/*).
//
// Honesty rules:
//   - Never add unique visitors or cloners across repos or across days.
//   - Never combine 14-day top referrers or popular pages across repos.
//   - Never turn unknown star/fork days (null) or noTrafficAccess into 0.
//   - Keep one line style on rebuilt star/fork history; explain in a quiet note.
//   - Never fabricate daily pass-rate or duration series that the API doesn't track.

export {
  actionsMetrics,
  aggregateActions,
  runOutcomeParts,
  workflowRows,
} from "./github-page/actions.ts";
export { activityMetrics, commitAuthorRows, contributorRows } from "./github-page/activity.ts";
export type { GithubRequestParams } from "./github-page/format.ts";
export {
  allDays,
  fillEventSeries,
  formatBytes,
  formatDuration,
  formatGained,
  formatPercent,
  formatRepoSizeKb,
  githubPeriodLabel,
  githubQueryString,
  githubRepoOptionLabel,
  githubRepoUrl,
  githubUserUrl,
  shortIsoDay,
} from "./github-page/format.ts";
export type { GithubNotice } from "./github-page/notices.ts";
export { githubNotices } from "./github-page/notices.ts";
export {
  languageParts,
  overviewMetrics,
  recentForkRows,
  recentStarRows,
  repoTableRows,
} from "./github-page/overview.ts";
export type { GithubFlatRelease } from "./github-page/reach.ts";
export {
  flatReleases,
  popularPageRows,
  popularReferrerRows,
  reachMetrics,
} from "./github-page/reach.ts";
export type { TrafficMetricResult } from "./github-page/traffic-metric.ts";
export type {
  GithubCodeFrequencyAnswer,
  GithubCodeFrequencyStatus,
  GithubCodeFrequencyWeek,
  GithubCommitsAnswer,
  GithubContributorsAnswer,
  GithubDiscussionItem,
  GithubDiscussionsAnswer,
  GithubForkItem,
  GithubForksAnswer,
  GithubGrowthDay,
  GithubIssueDay,
  GithubIssueItem,
  GithubIssuesAnswer,
  GithubMeta,
  GithubMetric,
  GithubNumbersAnswer,
  GithubNumbersRow,
  GithubPopularAnswer,
  GithubPopularPage,
  GithubPopularReferrer,
  GithubPopularRepo,
  GithubReleaseFile,
  GithubReleaseItem,
  GithubReleasesAnswer,
  GithubRepoMeta,
  GithubRepoSummary,
  GithubReposAnswer,
  GithubRunsAnswer,
  GithubStarItem,
  GithubStarsAnswer,
  GithubTrafficAnswer,
  GithubTrafficDay,
  GithubWorkflowSummary,
} from "./github-page/types.ts";
