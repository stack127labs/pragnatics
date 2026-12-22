// The shapes of the GitHub API answers (mirrors packages/stats/src/github.ts) and the tile metric built from them.
import type { QuickGlanceMetric } from "../quick-glance.ts";

// ---------------------------------------------------------------------------
// API response types (mirrors packages/stats/src/github.ts)
// ---------------------------------------------------------------------------

export interface GithubRepoMeta {
  id: string;
  name: string;
  repo: string;
  lastSyncAt: string | null;
  lastError: string | null;
  historyCopied: boolean;
  noTrafficAccess: boolean;
  tokenWarning: string | null;
}

export interface GithubMeta {
  connectorType: "github";
  repos: GithubRepoMeta[];
  from: string;
  to: string;
  notes: string[];
}

export interface GithubRepoSummary {
  repo: string;
  connectorId: string;
  day?: string | null;
  fullName?: string | null;
  stars?: number | null;
  forks?: number | null;
  watchers?: number | null;
  size?: number | null;
  defaultBranch?: string | null;
  topics?: string[] | null;
  archived?: boolean | null;
  pushedAt?: string | null;
  repoCreatedAt?: string | null;
  license?: string | null;
  languages?: Record<string, number> | null;
  openIssues?: number;
  openPullRequests?: number;
}

export interface GithubReposAnswer {
  meta: GithubMeta;
  repos: GithubRepoSummary[];
  total: {
    stars: number;
    forks: number;
    openIssues: number;
    openPullRequests: number;
  };
}

export interface GithubNumbersRow {
  day: string;
  stars: number | null;
  forks: number | null;
  watchers: number | null;
  size: number | null;
}

export interface GithubNumbersAnswer {
  meta: GithubMeta;
  repos: { repo: string; connectorId: string; rows: GithubNumbersRow[] }[];
  total: { day: string; stars: number; forks: number }[];
}

export interface GithubGrowthDay {
  day: string;
  added: number | null;
  total: number | null;
  rebuilt: boolean;
}

export interface GithubStarItem {
  connectorId: string;
  repo?: string;
  login: string;
  at: string;
}

export interface GithubForkItem {
  connectorId: string;
  repo?: string;
  fork: string;
  login: string;
  at: string;
}

export interface GithubStarsAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    firstSync: string | null;
    listUnavailable?: boolean;
    days: GithubGrowthDay[];
  }[];
  total: GithubGrowthDay[];
  list: GithubStarItem[];
}

export interface GithubForksAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    firstSync: string | null;
    listUnavailable?: boolean;
    days: GithubGrowthDay[];
  }[];
  total: GithubGrowthDay[];
  list: GithubForkItem[];
}

export interface GithubReleaseFile {
  name: string;
  downloads: number;
  size: number;
}

export interface GithubReleaseItem {
  tag: string;
  name: string | null;
  prerelease: boolean;
  draft: boolean;
  publishedAt: string | null;
  downloads: number;
  files: GithubReleaseFile[];
}

export interface GithubReleasesAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    downloads: number;
    firstMeasuredDay?: string | null;
    releases: GithubReleaseItem[];
    days: { day: string; downloads: number }[];
  }[];
  total: {
    downloads: number;
    firstMeasuredDay?: string | null;
    days: { day: string; downloads: number }[];
  };
}

export interface GithubTrafficDay {
  day: string;
  views: number;
  viewUniques: number;
  clones: number;
  cloneUniques: number;
}

export interface GithubTrafficAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    noTrafficAccess: boolean;
    firstDay?: string | null;
    views: number;
    clones: number;
    days: GithubTrafficDay[];
  }[];
  total: {
    views: number;
    clones: number;
    days: { day: string; views: number; clones: number }[];
  };
}

export interface GithubPopularReferrer {
  referrer: string;
  count: number;
  uniques: number;
}

export interface GithubPopularPage {
  path: string;
  title: string | null;
  count: number;
  uniques: number;
}

export interface GithubPopularRepo {
  repo: string;
  connectorId: string;
  noTrafficAccess: boolean;
  snapshotDay: string | null;
  referrersSnapshotDay?: string | null;
  pagesSnapshotDay?: string | null;
  referrers: GithubPopularReferrer[];
  pages: GithubPopularPage[];
}

export interface GithubPopularAnswer {
  meta: GithubMeta;
  repos: GithubPopularRepo[];
}

export interface GithubCommitsAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    commits: number;
    days: { day: string; commits: number }[];
  }[];
  total: {
    commits: number;
    days: { day: string; commits: number }[];
    authors: { author: string | null; commits: number }[];
  };
}

export interface GithubContributorsAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    rows: { login: string; commits: number }[];
  }[];
  total: { login: string; commits: number }[];
}

export interface GithubIssueDay {
  day: string;
  issuesOpened: number;
  issuesClosed: number;
  pullRequestsOpened: number;
  pullRequestsMerged: number;
}

export interface GithubIssueItem {
  connectorId: string;
  repo?: string;
  number: number;
  isPullRequest: boolean;
  title: string;
  state: "open" | "closed" | string;
  stateReason: string | null;
  author: string | null;
  labels: string[];
  createdAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  comments?: number | null;
  reactions?: number | null;
}

export type GithubCodeFrequencyStatus = "ok" | "computing" | "unavailable" | null;

export interface GithubCodeFrequencyWeek {
  week: string;
  additions: number;
  deletions: number;
}

export interface GithubCodeFrequencyAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    status: GithubCodeFrequencyStatus;
    stale?: boolean;
    additions: number | null;
    deletions: number | null;
    weeks: GithubCodeFrequencyWeek[];
  }[];
  total: {
    stale?: boolean;
    additions: number | null;
    deletions: number | null;
    weeks: GithubCodeFrequencyWeek[];
  };
}

export interface GithubIssuesAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    openIssues: number;
    openPullRequests: number;
    days: GithubIssueDay[];
  }[];
  total: {
    openIssues: number;
    openPullRequests: number;
    days: GithubIssueDay[];
  };
  totalItems?: number;
  items: GithubIssueItem[];
}

export interface GithubWorkflowSummary {
  workflow: string | null;
  runs: number;
  success: number;
  failure: number;
  cancelled: number;
  seconds: number | null;
}

export interface GithubRunsAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    workflows: GithubWorkflowSummary[];
    days: { day: string; runs: number; failure: number }[];
  }[];
  total: {
    runs: number;
    failure: number;
    finishedRuns?: number;
    seconds?: number | null;
    days: { day: string; runs: number; failure: number }[];
  };
}

export interface GithubDiscussionItem {
  connectorId: string;
  repo?: string;
  number: number;
  title: string;
  category: string | null;
  author: string | null;
  createdAt: string;
  answeredAt: string | null;
  closed: boolean;
}

export interface GithubDiscussionsAnswer {
  meta: GithubMeta;
  repos: {
    repo: string;
    connectorId: string;
    days: { day: string; opened: number }[];
  }[];
  total: {
    opened: number;
    days: { day: string; opened: number }[];
  };
  totalItems?: number;
  items: GithubDiscussionItem[];
}

// ---------------------------------------------------------------------------
// Extended QuickGlance metric with per-tile legend, empty text and chart note
// ---------------------------------------------------------------------------

export interface GithubMetric extends QuickGlanceMetric {
  currentLabel: string;
  earlierLabel?: string;
  emptyText?: string;
  chartNote?: string;
}
