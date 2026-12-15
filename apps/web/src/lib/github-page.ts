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

import type { TopListRow } from "../components/dashboard/TopList.tsx";
import { compactNumber, duration, fullNumber } from "./analytics.ts";
import { type BarPart, isoDay, shortDay, timeValue } from "./crawl.ts";
import { addDays, dayLabel, spanLabel } from "./date-range.ts";
import { GITHUB_MAX_DAYS } from "./github-search.ts";
import { IN_PROGRESS, type QuickGlanceMetric, type SeriesPoint } from "./quick-glance.ts";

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

// ---------------------------------------------------------------------------
// Query helpers & formatters
// ---------------------------------------------------------------------------

export interface GithubRequestParams {
  repo?: string;
  from?: string;
  to?: string;
  state?: "open" | "closed";
  kind?: "issue" | "pr";
  limit?: number;
  offset?: number;
}

/** Query string for `/api/projects/:id/github/:endpoint`. */
export function githubQueryString(params: GithubRequestParams): string {
  const sp = new URLSearchParams();
  if (params.repo) sp.set("repo", params.repo);
  if (params.from) sp.set("from", params.from);
  if (params.to) sp.set("to", params.to);
  if (params.state) sp.set("state", params.state);
  if (params.kind) sp.set("kind", params.kind);
  if (params.limit !== undefined) sp.set("limit", String(params.limit));
  if (params.offset !== undefined) sp.set("offset", String(params.offset));
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

/** Every UTC day from `from` through `to`, inclusive (capped at GITHUB_MAX_DAYS). */
export function allDays(from: string, to: string): string[] {
  if (from > to) return [];
  const out: string[] = [];
  for (let d = from; d <= to && out.length < GITHUB_MAX_DAYS; d = addDays(d, 1)) {
    out.push(d);
  }
  return out;
}

/**
 * Zero-fills a sparse daily event array across `[from, to]`.
 * Returns `[]` when there are no rows (so charts show a calm empty state rather
 * than a flat 0 line for an inactive or unsynced repo).
 */
export function fillEventSeries<T extends { day: string }>(
  rows: readonly T[],
  from: string,
  to: string,
  pick: (row: T) => number,
): SeriesPoint[] {
  if (!rows.length) return [];
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(r.day, pick(r));
  return allDays(from, to).map((day) => ({
    time: day,
    value: byDay.get(day) ?? 0,
  }));
}

/** Formats bytes cleanly: "0 B", "820 B", "42.1 KB", "4.8 MB", "1.2 GB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const rounded =
    value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, "");
  return `${rounded} ${units[unit]}`;
}

/** GitHub repo size (API stores KB) formatted for display, or null when missing. */
export function formatRepoSizeKb(kb: number | null | undefined): string | null {
  if (kb === null || kb === undefined || !Number.isFinite(kb)) return null;
  return formatBytes(kb * 1024);
}

/** Duration in seconds ("45s", "2m 14s", "1h 4m"), or null when missing. */
export function formatDuration(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0)
    return null;
  return duration(seconds);
}

/** Pass rate percentage ("94.2%", "100%"), or null when denominator <= 0. */
export function formatPercent(numerator: number, denominator: number): string | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const pct = (numerator / denominator) * 100;
  if (pct === 0) return "0%";
  if (pct >= 99.95) return "100%";
  return `${pct.toFixed(1)}%`;
}

/** Signed gained count ("+412", "0"). */
export function formatGained(n: number): string {
  if (n > 0) return `+${fullNumber(n)}`;
  if (n < 0) return `−${fullNumber(-n)}`;
  return "0";
}

/** Period caption for GitHub pages ("15 Sep – 14 Dec 2026 · UTC days"). */
export function githubPeriodLabel(from: string, to: string): string {
  return `${spanLabel(from, to)} · UTC days`;
}

const hasAnySync = (meta: GithubMeta | undefined) =>
  Boolean(meta?.repos.some((r) => r.lastSyncAt !== null));

// ---------------------------------------------------------------------------
// Notices (token expiry, copying history, sync errors)
// ---------------------------------------------------------------------------

export interface GithubNotice {
  id: string;
  kind: "info" | "warning";
  text: string;
}

/** Quiet page-level notices extracted from `meta.repos`. */
export function githubNotices(meta: GithubMeta | undefined): GithubNotice[] {
  if (!meta) return [];
  const out: GithubNotice[] = [];
  const expiring = meta.repos.filter((r) => r.tokenWarning);
  for (const r of expiring) {
    out.push({
      id: `token:${r.id}`,
      kind: "warning",
      text: `${r.repo}: ${r.tokenWarning}. Update the token in Project settings to keep syncing.`,
    });
  }
  const errored = meta.repos.filter((r) => r.lastError);
  if (errored.length === 1 && errored[0]) {
    out.push({
      id: `error:${errored[0].id}`,
      kind: "warning",
      text: `${errored[0].repo} failed its last sync: ${errored[0].lastError}`,
    });
  } else if (errored.length > 1) {
    out.push({
      id: "error:multi",
      kind: "warning",
      text: `${errored.length} repos failed their last sync. Open Project settings → Connectors to see details.`,
    });
  }
  const copying = meta.repos.filter((r) => !r.historyCopied);
  if (copying.length === 1 && copying[0]) {
    out.push({
      id: `copy:${copying[0].id}`,
      kind: "info",
      text: `Still copying history for ${copying[0].repo}. Numbers and lists will fill in as the first sync finishes.`,
    });
  } else if (copying.length > 1) {
    out.push({
      id: "copy:multi",
      kind: "info",
      text: `Still copying history for ${copying.length} repos. Numbers and lists will fill in as their first syncs finish.`,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Traffic helper (views & clones, single-repo uniques vs multi-repo totals)
// ---------------------------------------------------------------------------

export interface TrafficMetricResult {
  metric: GithubMetric;
  allNoTrafficAccess: boolean;
  partialNoTrafficAccess: boolean;
}

function buildTrafficMetric(
  traffic: GithubTrafficAnswer | undefined,
  singleRepo: boolean,
  field: "views" | "clones",
): TrafficMetricResult {
  const isViews = field === "views";
  const label = isViews ? "Views" : "Clones";
  const uniqueLabel = isViews ? "Unique visitors" : "Unique cloners";

  if (!traffic) {
    return {
      allNoTrafficAccess: false,
      partialNoTrafficAccess: false,
      metric: {
        id: field,
        label,
        value: null,
        earlier: null,
        change: null,
        better: "up",
        current: [],
        earlierSeries: [],
        currentLabel: label,
        earlierLabel: singleRepo ? uniqueLabel : undefined,
        formatValue: fullNumber,
        formatAxis: compactNumber,
      },
    };
  }

  const totalRepos = traffic.repos.length;
  const accessible = traffic.repos.filter((r) => !r.noTrafficAccess);
  const allNoTrafficAccess = totalRepos > 0 && accessible.length === 0;
  const partialNoTrafficAccess = accessible.length > 0 && accessible.length < totalRepos;

  if (allNoTrafficAccess) {
    return {
      allNoTrafficAccess: true,
      partialNoTrafficAccess: false,
      metric: {
        id: field,
        label,
        value: null,
        earlier: null,
        change: null,
        better: "up",
        note: "Needs a token with write access",
        current: [],
        earlierSeries: [],
        currentLabel: label,
        earlierLabel: singleRepo ? uniqueLabel : undefined,
        emptyText: "Traffic requires a GitHub token with write access to the repo.",
        formatValue: fullNumber,
        formatAxis: compactNumber,
      },
    };
  }

  const syncedAccessible = accessible.some((r) => {
    const rm = traffic.meta.repos.find((m) => m.id === r.connectorId);
    return rm?.lastSyncAt !== null;
  });

  if (!syncedAccessible) {
    return {
      allNoTrafficAccess: false,
      partialNoTrafficAccess,
      metric: {
        id: field,
        label,
        value: null,
        earlier: null,
        change: null,
        better: "up",
        note: "Waiting for the first sync",
        current: [],
        earlierSeries: [],
        currentLabel: label,
        earlierLabel: singleRepo ? uniqueLabel : undefined,
        emptyText: "Waiting for the first sync.",
        formatValue: fullNumber,
        formatAxis: compactNumber,
      },
    };
  }

  const { from, to } = traffic.meta;
  const daysList = allDays(from, to);
  const single = singleRepo && traffic.repos.length === 1 ? traffic.repos[0] : null;
  const sourceDays = single ? single.days : traffic.total.days;

  // Coverage: check each accessible repo's earliest saved traffic day against
  // the full requested range [from, to], not only `to`, so mixed start dates
  // across repos are never presented as full-range combined totals.
  const firstOf = (r: GithubTrafficAnswer["repos"][number]) => r.firstDay ?? r.days[0]?.day ?? null;
  const firstDays = accessible
    .map(firstOf)
    .filter((d): d is string => d !== null)
    .sort();
  const earliestSaved = firstDays[0] ?? null;
  const coveredRepos = accessible.filter((r) => {
    const first = firstOf(r);
    return first !== null && first <= to;
  });
  const coveredCount = coveredRepos.length;
  const coveredStarts = coveredRepos
    .map(firstOf)
    .filter((d): d is string => d !== null)
    .sort();
  const earliestCovered = coveredStarts[0] ?? null;
  const latestCovered = coveredStarts.at(-1) ?? null;
  const fullRangeCount = coveredRepos.filter((r) => {
    const first = firstOf(r);
    return first !== null && first <= from;
  }).length;
  const staggeredStarts =
    coveredCount > 1 &&
    earliestCovered !== null &&
    latestCovered !== null &&
    earliestCovered < latestCovered &&
    latestCovered > from;

  if (sourceDays.length === 0 && coveredCount === 0) {
    const coverageNote = earliestSaved
      ? `Traffic history starts on ${dayLabel(earliestSaved)}.`
      : "No traffic history saved yet.";
    return {
      allNoTrafficAccess: false,
      partialNoTrafficAccess,
      metric: {
        id: field,
        label,
        sub: partialNoTrafficAccess ? `${accessible.length} of ${totalRepos} repos` : undefined,
        value: null,
        earlier: null,
        change: null,
        better: "up",
        note: coverageNote,
        current: [],
        earlierSeries: [],
        currentLabel: label,
        earlierLabel: single ? uniqueLabel : undefined,
        chartNote: coverageNote,
        emptyText: coverageNote,
        formatValue: fullNumber,
        formatAxis: compactNumber,
      },
    };
  }

  let current: SeriesPoint[] = [];
  let earlierSeries: SeriesPoint[] = [];
  let chartNote: string | undefined;

  const firstDay =
    earliestCovered && (sourceDays.length === 0 || earliestCovered <= (sourceDays[0]?.day ?? from))
      ? earliestCovered
      : (sourceDays[0]?.day ?? from);
  const notes: string[] = [];

  if (sourceDays.length > 0) {
    const byDay = new Map(sourceDays.map((d) => [d.day, d]));
    current = daysList.map((day) => {
      const row = byDay.get(day);
      let pointNote: string | undefined;
      if (row && staggeredStarts && latestCovered && day < latestCovered) {
        const activeOnDay = coveredRepos.filter((r) => {
          const first = firstOf(r);
          return first !== null && first <= day;
        }).length;
        if (activeOnDay < accessible.length) {
          pointNote = `Includes ${activeOnDay} of ${accessible.length} repos with traffic history on this day.`;
        }
      }
      return {
        time: day,
        value: row ? row[field] : null,
        ...(pointNote ? { note: pointNote } : {}),
      };
    });
    if (single) {
      const uniqueField = isViews ? "viewUniques" : "cloneUniques";
      const singleByDay = new Map(single.days.map((d) => [d.day, d]));
      earlierSeries = daysList.map((day) => {
        const row = singleByDay.get(day);
        return { time: day, value: row ? row[uniqueField] : null };
      });
    }
  }
  if (staggeredStarts && latestCovered) {
    notes.push(
      `Traffic starts on ${dayLabel(firstDay)}; all repos in view are covered from ${dayLabel(latestCovered)}.`,
    );
  } else if (firstDay > from) {
    notes.push(
      `Traffic starts on ${dayLabel(firstDay)} (GitHub only shares 14 days before the first sync).`,
    );
  }
  if (partialNoTrafficAccess) {
    notes.push(`Includes ${accessible.length} of ${totalRepos} repos with write-access tokens.`);
  }
  if (coveredCount < accessible.length) {
    notes.push(
      `Includes ${coveredCount} of ${accessible.length} repos with traffic in this range.`,
    );
  }
  if (!single && sourceDays.length > 0) {
    notes.push("Unique visitors and cloners are shown per repo, never summed across repos.");
  }
  if (notes.length) chartNote = notes.join(" ");

  const totalValue = single ? single[field] : traffic.total[field];
  const sub =
    partialNoTrafficAccess || coveredCount < accessible.length
      ? `${coveredCount} of ${totalRepos} repos`
      : staggeredStarts
        ? fullRangeCount > 0
          ? `${fullRangeCount} of ${totalRepos} full range`
          : "partial coverage"
        : undefined;

  return {
    allNoTrafficAccess: false,
    partialNoTrafficAccess,
    metric: {
      id: field,
      label,
      sub,
      value: fullNumber(totalValue),
      earlier: null,
      change: null,
      better: "up",
      current,
      earlierSeries,
      currentLabel: label,
      earlierLabel: single ? uniqueLabel : undefined,
      chartNote,
      emptyText: isViews ? "No views recorded in this range." : "No clones recorded in this range.",
      formatValue: fullNumber,
      formatAxis: compactNumber,
    },
  };
}

// ---------------------------------------------------------------------------
// Growth helper (Stars gained & Forks gained)
// ---------------------------------------------------------------------------

function buildGrowthMetric(
  answer: GithubStarsAnswer | GithubForksAnswer | undefined,
  totalCount: number | null,
  kind: "stars" | "forks",
): GithubMetric {
  const isStars = kind === "stars";
  const label = isStars ? "Stars gained" : "Forks gained";
  const sub = totalCount !== null ? `${fullNumber(totalCount)} total` : undefined;

  if (!answer) {
    return {
      id: kind,
      label,
      sub,
      value: null,
      earlier: null,
      change: null,
      better: "up",
      current: [],
      earlierSeries: [],
      currentLabel: label,
      formatValue: fullNumber,
      formatAxis: compactNumber,
    };
  }

  if (!hasAnySync(answer.meta)) {
    return {
      id: kind,
      label,
      sub,
      value: null,
      earlier: null,
      change: null,
      better: "up",
      note: "Waiting for the first sync",
      current: [],
      earlierSeries: [],
      currentLabel: label,
      emptyText: "Waiting for the first sync.",
      formatValue: fullNumber,
      formatAxis: compactNumber,
    };
  }

  const listUnavailable = answer.repos.some((r) => r.listUnavailable);
  const hasUnknown = listUnavailable || answer.total.some((d) => d.added === null);
  const hasRebuilt = answer.total.some((d) => d.rebuilt);
  // When the star/fork list is unavailable for this token, `added` is not
  // tracked (days after first sync come back 0 even as totals grow), so don't
  // draw a flat zero line or claim 0 gained.
  const current: SeriesPoint[] = listUnavailable
    ? []
    : answer.total.map((d) => ({
        time: d.day,
        value: d.added,
      }));

  if (hasUnknown) {
    const unknownNote = isStars
      ? listUnavailable
        ? "Star list isn't available for this token; daily star gains aren't tracked."
        : "Star list isn't available for this token before the first sync."
      : listUnavailable
        ? "Fork list isn't available; daily fork gains aren't tracked."
        : "Fork history before the first sync isn't available.";
    return {
      id: kind,
      label,
      sub,
      value: null,
      earlier: null,
      change: null,
      better: "up",
      note: unknownNote,
      current,
      earlierSeries: [],
      currentLabel: label,
      chartNote: unknownNote,
      emptyText: unknownNote,
      formatValue: fullNumber,
      formatAxis: compactNumber,
    };
  }

  const gained = answer.total.reduce((n, d) => n + (d.added ?? 0), 0);
  const chartNote = hasRebuilt
    ? isStars
      ? "Days before the first sync are rebuilt from current stars; unstars before then aren't counted."
      : "Days before the first sync are rebuilt from current forks; deleted forks before then aren't counted."
    : undefined;

  return {
    id: kind,
    label,
    sub,
    value: formatGained(gained),
    earlier: null,
    change: null,
    better: "up",
    current,
    earlierSeries: [],
    currentLabel: label,
    chartNote,
    emptyText: isStars ? "No stars recorded in this range." : "No forks recorded in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };
}

// ---------------------------------------------------------------------------
// Page 1: Overview metrics & cards
// ---------------------------------------------------------------------------

export function overviewMetrics(input: {
  repos?: GithubReposAnswer;
  stars?: GithubStarsAnswer;
  forks?: GithubForksAnswer;
  traffic?: GithubTrafficAnswer;
  singleRepo: boolean;
}): GithubMetric[] {
  const { repos, stars, forks, traffic, singleRepo } = input;
  const reposSynced = Boolean(repos?.repos.some((r) => r.stars !== null && r.stars !== undefined));
  const totalStars = repos && reposSynced ? repos.total.stars : null;
  const totalForks = repos && reposSynced ? repos.total.forks : null;

  const starsMetric = buildGrowthMetric(stars, totalStars, "stars");
  const forksMetric = buildGrowthMetric(forks, totalForks, "forks");
  const viewsResult = buildTrafficMetric(traffic, singleRepo, "views");
  const clonesResult = buildTrafficMetric(traffic, singleRepo, "clones");

  return [starsMetric, forksMetric, viewsResult.metric, clonesResult.metric];
}

const LANGUAGE_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
] as const;

/** Aggregates repository language byte counts into a StackedBar parts list (top 5 + Other). */
export function languageParts(repos: readonly GithubRepoSummary[] | undefined): BarPart[] {
  if (!repos?.length) return [];
  const totals = new Map<string, number>();
  for (const r of repos) {
    if (!r.languages) continue;
    for (const [lang, bytes] of Object.entries(r.languages)) {
      if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
        totals.set(lang, (totals.get(lang) ?? 0) + bytes);
      }
    }
  }
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const sum = sorted.reduce((n, [, b]) => n + b, 0);
  if (sum <= 0) return [];

  const top = sorted.slice(0, 5);
  const rest = sorted.slice(5);
  const parts: BarPart[] = top.map(([lang, bytes], i) => ({
    id: lang,
    label: lang,
    count: bytes,
    share: bytes / sum,
    color: LANGUAGE_COLORS[i] ?? "var(--chart-muted)",
  }));

  if (rest.length > 0) {
    const otherBytes = rest.reduce((n, [, b]) => n + b, 0);
    parts.push({
      id: "__other__",
      label: "Other",
      sub: `${rest.length} more`,
      count: otherBytes,
      share: otherBytes / sum,
      color: "var(--chart-muted)",
    });
  }
  return parts;
}

/** Multi-column TopList rows for the Repositories table on Overview. */
export function repoTableRows(
  repos: GithubReposAnswer | undefined,
  traffic: GithubTrafficAnswer | undefined,
  projectSlug: string,
): TopListRow[] {
  if (!repos?.repos.length) return [];
  const trafficById = new Map(traffic?.repos.map((r) => [r.connectorId, r]) ?? []);
  return repos.repos.map((r) => {
    const tr = trafficById.get(r.connectorId);
    const views = tr && !tr.noTrafficAccess ? tr.views : null;
    return {
      id: r.connectorId,
      name: r.repo,
      href: `/p/${projectSlug}/connectors/${r.connectorId}`,
      value: r.stars ?? null,
      values: {
        forks: r.forks ?? null,
        issues: r.openIssues ?? null,
        prs: r.openPullRequests ?? null,
        views,
      },
    };
  });
}

const SAFE_GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SAFE_GITHUB_REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Safe `https://github.com/<login>` URL for a valid GitHub login, else undefined. */
export function githubUserUrl(login: string | null | undefined): string | undefined {
  if (!login || !SAFE_GITHUB_LOGIN.test(login)) return undefined;
  return `https://github.com/${encodeURIComponent(login)}`;
}

/** Safe `https://github.com/<owner>/<repo>` URL for a valid repo slug, else undefined. */
export function githubRepoUrl(repo: string | null | undefined): string | undefined {
  if (!repo) return undefined;
  const parts = repo.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, name] = parts as [string, string];
  if (!SAFE_GITHUB_LOGIN.test(owner)) return undefined;
  if (!SAFE_GITHUB_REPO_NAME.test(name) || name === "." || name === "..") return undefined;
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** Recent stargazers for TopList (ordered newest first, date shown as value). */
export function recentStarRows(
  stars: GithubStarsAnswer | undefined,
  multiRepo: boolean,
): TopListRow[] {
  if (!stars?.list.length) return [];
  return stars.list.map((item, i) => ({
    id: `${item.connectorId}:${item.login}:${item.at}:${i}`,
    name: multiRepo && item.repo ? `${item.login} · ${item.repo}` : item.login,
    value: timeValue(item.at),
    href: githubUserUrl(item.login),
  }));
}

/** Recent forks for TopList (ordered newest first, date shown as value). */
export function recentForkRows(
  forks: GithubForksAnswer | undefined,
  multiRepo: boolean,
): TopListRow[] {
  if (!forks?.list.length) return [];
  return forks.list.map((item, i) => ({
    id: `${item.connectorId}:${item.fork}:${item.at}:${i}`,
    name: multiRepo && item.repo ? `${item.fork} → ${item.repo}` : item.fork,
    value: timeValue(item.at),
    href: githubRepoUrl(item.fork),
  }));
}

// ---------------------------------------------------------------------------
// Page 2: Traffic & Releases metrics & rows
// ---------------------------------------------------------------------------

export function reachMetrics(input: {
  traffic?: GithubTrafficAnswer;
  releases?: GithubReleasesAnswer;
  singleRepo: boolean;
}): { metrics: GithubMetric[]; allNoTrafficAccess: boolean } {
  const { traffic, releases, singleRepo } = input;
  const viewsResult = buildTrafficMetric(traffic, singleRepo, "views");
  const clonesResult = buildTrafficMetric(traffic, singleRepo, "clones");

  const syncedReleases = Boolean(releases && hasAnySync(releases.meta));
  const releaseRepos = releases
    ? releases.repos.filter(
        (r) => r.downloads > 0 || r.releases.some((rel) => rel.files.length > 0),
      )
    : [];
  const hasAnyReleases = Boolean(
    releases && (releases.total.downloads > 0 || releaseRepos.length > 0),
  );
  const measuredDayOf = (r: GithubReleasesAnswer["repos"][number]) =>
    r.firstMeasuredDay !== undefined ? r.firstMeasuredDay : (r.days[0]?.day ?? null);
  const measuredRepos = releases
    ? releaseRepos.filter((r) => {
        const first = measuredDayOf(r);
        return first !== null && first <= releases.meta.to;
      })
    : [];
  const unmeasuredRepos = releases
    ? releaseRepos.filter((r) => {
        const first = measuredDayOf(r);
        return first === null || first > releases.meta.to;
      })
    : [];
  const measuredStarts = measuredRepos
    .map(measuredDayOf)
    .filter((d): d is string => d !== null)
    .sort();
  const allKnownStarts = releaseRepos
    .map(measuredDayOf)
    .filter((d): d is string => d !== null)
    .sort();
  const earliestKnownStart =
    allKnownStarts[0] ?? releases?.total.firstMeasuredDay ?? releases?.total.days[0]?.day ?? null;
  const firstMeasuredDay =
    measuredStarts[0] ?? releases?.total.firstMeasuredDay ?? releases?.total.days[0]?.day ?? null;
  const latestMeasuredDay = measuredStarts.at(-1) ?? firstMeasuredDay;

  const rangeBeforeMeasurement = Boolean(
    releases &&
      syncedReleases &&
      hasAnyReleases &&
      (releaseRepos.length > 0
        ? measuredRepos.length === 0
        : !firstMeasuredDay || releases.meta.to < firstMeasuredDay),
  );
  const partialDownloadCoverage =
    !rangeBeforeMeasurement && releaseRepos.length > 1 && unmeasuredRepos.length > 0;
  const staggeredDownloadStarts = Boolean(
    releases &&
      !rangeBeforeMeasurement &&
      measuredRepos.length > 1 &&
      firstMeasuredDay &&
      latestMeasuredDay &&
      firstMeasuredDay < latestMeasuredDay &&
      latestMeasuredDay > releases.meta.from,
  );
  const rangeDownloads =
    releases && syncedReleases && !rangeBeforeMeasurement
      ? releases.total.days.reduce((n, d) => n + d.downloads, 0)
      : null;

  // Keep days before `firstMeasuredDay` as null (unknown), never fabricated 0s.
  let dailyDownloads: SeriesPoint[] = [];
  if (releases && syncedReleases && firstMeasuredDay && releases.meta.to >= firstMeasuredDay) {
    if (releases.total.days.length > 0) {
      const byDay = new Map(releases.total.days.map((d) => [d.day, d.downloads]));
      dailyDownloads = allDays(releases.meta.from, releases.meta.to).map((day) => {
        let pointNote: string | undefined;
        if (
          staggeredDownloadStarts &&
          latestMeasuredDay &&
          day >= firstMeasuredDay &&
          day < latestMeasuredDay
        ) {
          const activeOnDay = measuredRepos.filter((r) => {
            const first = measuredDayOf(r);
            return first !== null && first <= day;
          }).length;
          if (activeOnDay < releaseRepos.length) {
            pointNote = `Includes ${activeOnDay} of ${releaseRepos.length} repos with measured daily downloads on this day.`;
          }
        }
        return {
          time: day,
          value: day < firstMeasuredDay ? null : (byDay.get(day) ?? 0),
          ...(pointNote ? { note: pointNote } : {}),
        };
      });
    }
  }

  const downloadNotes: string[] = [];
  if (rangeBeforeMeasurement) {
    downloadNotes.push(
      earliestKnownStart
        ? `Daily download tracking starts on ${dayLabel(earliestKnownStart)}; earlier downloads are only in the all-time total.`
        : "Daily download tracking starts after a second daily check; earlier downloads are in the all-time total.",
    );
  } else {
    if (staggeredDownloadStarts && firstMeasuredDay && latestMeasuredDay) {
      downloadNotes.push(
        `Daily download tracking starts on ${dayLabel(firstMeasuredDay)}; all measured repos are covered from ${dayLabel(latestMeasuredDay)}.`,
      );
    } else if (firstMeasuredDay && releases && releases.meta.from < firstMeasuredDay) {
      downloadNotes.push(
        `Daily download tracking starts on ${dayLabel(firstMeasuredDay)}; earlier downloads are only in the all-time total.`,
      );
    } else {
      downloadNotes.push(
        "Daily downloads count growth between daily checks; downloads before the first snapshot are in the all-time total.",
      );
    }
    if (partialDownloadCoverage) {
      downloadNotes.push(
        `Includes ${measuredRepos.length} of ${releaseRepos.length} repos with releases (${unmeasuredRepos.length} still waiting for daily download coverage in this range).`,
      );
    }
  }
  const measurementNote = downloadNotes.join(" ");

  const rangeDownloadsSub = partialDownloadCoverage
    ? `${measuredRepos.length} of ${releaseRepos.length} repos`
    : staggeredDownloadStarts
      ? "partial coverage"
      : "in range";

  const rangeDownloadsMetric: GithubMetric = {
    id: "downloadsRange",
    label: "Downloads",
    sub: rangeDownloadsSub,
    value: rangeDownloads !== null ? fullNumber(rangeDownloads) : null,
    earlier: null,
    change: null,
    better: "up",
    note: rangeBeforeMeasurement ? measurementNote : undefined,
    current: dailyDownloads,
    earlierSeries: [],
    currentLabel: "Daily downloads",
    chartNote: measurementNote,
    emptyText: rangeBeforeMeasurement
      ? measurementNote
      : releases && releases.total.downloads > 0
        ? "No new downloads recorded in this range."
        : "No release downloads recorded in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  const allTimeDownloadsMetric: GithubMetric = {
    id: "downloadsTotal",
    label: "All-time downloads",
    sub: "all releases",
    value: syncedReleases ? fullNumber(releases?.total.downloads ?? 0) : null,
    earlier: null,
    change: null,
    better: "up",
    current: dailyDownloads,
    earlierSeries: [],
    currentLabel: "Daily downloads",
    chartNote:
      rangeBeforeMeasurement || partialDownloadCoverage || staggeredDownloadStarts
        ? measurementNote
        : "Total across every release; chart shows daily download growth in this range.",
    emptyText: rangeBeforeMeasurement
      ? measurementNote
      : releases && releases.total.downloads > 0
        ? "No new downloads recorded in this range; earlier downloads are in the all-time total."
        : "No release downloads recorded yet.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  return {
    allNoTrafficAccess: viewsResult.allNoTrafficAccess,
    metrics: [
      viewsResult.metric,
      clonesResult.metric,
      rangeDownloadsMetric,
      allTimeDownloadsMetric,
    ],
  };
}

/** Single-repo 14-day referring sites for TopList (never combined across repos). */
export function popularReferrerRows(repo: GithubPopularRepo | undefined): TopListRow[] {
  if (!repo || repo.noTrafficAccess) return [];
  return repo.referrers.map((r) => ({
    id: r.referrer,
    name: r.referrer,
    value: r.count,
    values: { uniques: r.uniques },
  }));
}

/** Single-repo 14-day popular content paths for TopList (never combined across repos). */
export function popularPageRows(repo: GithubPopularRepo | undefined): TopListRow[] {
  if (!repo || repo.noTrafficAccess) return [];
  return repo.pages.map((p) => ({
    id: p.path,
    name: p.path,
    value: p.count,
    values: { uniques: p.uniques },
  }));
}

/** Flattened releases across repos, sorted newest first. */
export interface GithubFlatRelease extends GithubReleaseItem {
  connectorId: string;
  repo: string;
}

export function flatReleases(releases: GithubReleasesAnswer | undefined): GithubFlatRelease[] {
  if (!releases) return [];
  const out: GithubFlatRelease[] = [];
  for (const r of releases.repos) {
    for (const rel of r.releases) {
      out.push({ ...rel, connectorId: r.connectorId, repo: r.repo });
    }
  }
  return out.sort((a, b) => {
    const ta = a.publishedAt ? Date.parse(a.publishedAt) : 0;
    const tb = b.publishedAt ? Date.parse(b.publishedAt) : 0;
    return tb - ta || a.tag.localeCompare(b.tag);
  });
}

// ---------------------------------------------------------------------------
// Page 3: Activity metrics & rows
// ---------------------------------------------------------------------------

/** Every UTC Sunday (YYYY-MM-DD) starting inside [from, to]. */
function allSundays(from: string, to: string): string[] {
  const out: string[] = [];
  const wd = new Date(`${from}T00:00:00Z`).getUTCDay();
  let d = addDays(from, (7 - wd) % 7);
  while (d <= to) {
    out.push(d);
    d = addDays(d, 7);
  }
  return out;
}

function buildCodeChangesMetric(
  codeFrequency: GithubCodeFrequencyAnswer | undefined,
  today?: string,
): GithubMetric {
  if (!codeFrequency) {
    return {
      id: "codeChanges",
      label: "Code changes",
      value: null,
      earlier: null,
      change: null,
      better: "up",
      step: "week",
      current: [],
      earlierSeries: [],
      currentLabel: "Lines added",
      earlierLabel: "Lines removed",
      emptyText: "No code changes synced yet.",
      formatValue: fullNumber,
      formatAxis: compactNumber,
    };
  }
  const { from, to } = codeFrequency.meta;
  const sundays = allSundays(from, to);
  if (sundays.length === 0) {
    const note = "GitHub reports code changes in Sun–Sat UTC weeks; pick a range with a Sunday.";
    return {
      id: "codeChanges",
      label: "Code changes",
      value: null,
      earlier: null,
      change: null,
      better: "up",
      step: "week",
      note: "No full week starts in range.",
      current: [],
      earlierSeries: [],
      currentLabel: "Lines added",
      earlierLabel: "Lines removed",
      chartNote: note,
      emptyText: note,
      formatValue: fullNumber,
      formatAxis: compactNumber,
    };
  }

  const totalRepos = codeFrequency.repos.length;
  const availableRepos = codeFrequency.repos.filter((r) => r.additions !== null);
  const unavailableCount = codeFrequency.repos.filter(
    (r) => r.additions === null && r.status === "unavailable",
  ).length;
  const computingCount = codeFrequency.repos.filter(
    (r) => r.additions === null && r.status === "computing",
  ).length;

  if (availableRepos.length === 0) {
    const note =
      unavailableCount === totalRepos && totalRepos > 0
        ? "GitHub skips repos with over 10,000 commits."
        : computingCount > 0
          ? "GitHub is still computing code changes; check back after the next sync."
          : "Code changes will appear after the next sync.";
    const shortNote =
      unavailableCount === totalRepos && totalRepos > 0
        ? "Skipped (>10k commits)"
        : computingCount > 0
          ? "Computing on GitHub"
          : "Waiting for next sync";
    return {
      id: "codeChanges",
      label: "Code changes",
      value: null,
      earlier: null,
      change: null,
      better: "up",
      step: "week",
      note: shortNote,
      current: [],
      earlierSeries: [],
      currentLabel: "Lines added",
      earlierLabel: "Lines removed",
      chartNote: note,
      emptyText: note,
      formatValue: fullNumber,
      formatAxis: compactNumber,
    };
  }

  const added = codeFrequency.total.additions ?? 0;
  const removed = codeFrequency.total.deletions ?? 0;
  const hasActivity = added > 0 || removed > 0;
  const byWeek = new Map(codeFrequency.total.weeks.map((w) => [w.week, w]));
  const latestSavedWeek = codeFrequency.total.weeks.at(-1)?.week ?? null;
  const refDay = today ?? to;

  const current: SeriesPoint[] = hasActivity
    ? sundays.map((week) => {
        const row = byWeek.get(week);
        const fresh = addDays(week, 6) >= refDay;
        if (!row && fresh && latestSavedWeek && week > latestSavedWeek)
          return { time: week, value: null };
        return { time: week, value: row ? row.additions : 0, ...(fresh ? { fresh: true } : {}) };
      })
    : [];
  const earlierSeries: SeriesPoint[] = hasActivity
    ? sundays.map((week) => {
        const row = byWeek.get(week);
        const fresh = addDays(week, 6) >= refDay;
        if (!row && fresh && latestSavedWeek && week > latestSavedWeek)
          return { time: week, value: null };
        return { time: week, value: row ? row.deletions : 0, ...(fresh ? { fresh: true } : {}) };
      })
    : [];

  const staleUnavailableCount = availableRepos.filter((r) => r.status === "unavailable").length;
  const staleComputingCount = availableRepos.filter((r) => r.status === "computing").length;
  const staleCount = staleUnavailableCount + staleComputingCount;

  const notes = [
    `+${fullNumber(added)} added · −${fullNumber(removed)} removed across ${sundays.length} ${sundays.length === 1 ? "week" : "weeks"} (Sun–Sat UTC).`,
  ];
  if (availableRepos.length < totalRepos) {
    const reasons: string[] = [];
    if (unavailableCount > 0) reasons.push(`${unavailableCount} over 10,000 commits`);
    if (computingCount > 0) reasons.push(`${computingCount} still computing`);
    const suffix = reasons.length ? ` (${reasons.join(", ")})` : "";
    notes.push(`Includes ${availableRepos.length} of ${totalRepos} repos${suffix}.`);
  }
  if (staleUnavailableCount > 0) {
    notes.push(
      totalRepos === 1
        ? "Showing earlier saved weeks; GitHub no longer updates repos with over 10,000 commits."
        : `${staleUnavailableCount} ${staleUnavailableCount === 1 ? "repo shows" : "repos show"} earlier saved weeks (GitHub skips repos over 10,000 commits).`,
    );
  }
  if (staleComputingCount > 0) {
    notes.push(
      totalRepos === 1
        ? "Showing earlier saved weeks while GitHub finishes computing updates."
        : `${staleComputingCount} ${staleComputingCount === 1 ? "repo shows" : "repos show"} earlier saved weeks while GitHub finishes computing.`,
    );
  }

  return {
    id: "codeChanges",
    label: "Code changes",
    sub:
      availableRepos.length < totalRepos
        ? `${availableRepos.length} of ${totalRepos} repos${staleCount > 0 ? " · stale" : ""}`
        : staleUnavailableCount > 0
          ? "stale · >10k commits"
          : staleComputingCount > 0
            ? "stale · computing"
            : removed > 0
              ? `−${fullNumber(removed)} removed`
              : "lines added",
    value: added > 0 ? `+${fullNumber(added)}` : "0",
    earlier: null,
    change: null,
    better: "up",
    step: "week",
    freshLabel: IN_PROGRESS,
    current,
    earlierSeries,
    currentLabel: "Lines added",
    earlierLabel: "Lines removed",
    chartNote: notes.join(" "),
    emptyText: "No code changes recorded in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };
}

export function activityMetrics(input: {
  commits?: GithubCommitsAnswer;
  codeFrequency?: GithubCodeFrequencyAnswer;
  issues?: GithubIssuesAnswer;
  discussions?: GithubDiscussionsAnswer;
  today?: string;
}): GithubMetric[] {
  const { commits, codeFrequency, issues, discussions, today } = input;

  const commitsMetric: GithubMetric = {
    id: "commits",
    label: "Commits",
    sub: "default branch",
    value: commits && hasAnySync(commits.meta) ? fullNumber(commits.total.commits) : null,
    earlier: null,
    change: null,
    better: "up",
    current:
      commits && commits.total.days.length > 0
        ? fillEventSeries(commits.total.days, commits.meta.from, commits.meta.to, (d) => d.commits)
        : [],
    earlierSeries: [],
    currentLabel: "Commits",
    emptyText: "No commits recorded in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  const issuesOpened = issues ? issues.total.days.reduce((n, d) => n + d.issuesOpened, 0) : 0;
  const issuesClosed = issues ? issues.total.days.reduce((n, d) => n + d.issuesClosed, 0) : 0;
  const hasIssueActivity = issuesOpened > 0 || issuesClosed > 0;

  const issuesMetric: GithubMetric = {
    id: "issues",
    label: "Issues",
    sub:
      issues && hasAnySync(issues.meta) ? `${fullNumber(issues.total.openIssues)} open` : undefined,
    value: issues && hasAnySync(issues.meta) ? fullNumber(issuesOpened) : null,
    earlier: null,
    change: null,
    better: "up",
    current:
      issues && hasIssueActivity
        ? fillEventSeries(
            issues.total.days,
            issues.meta.from,
            issues.meta.to,
            (d) => d.issuesOpened,
          )
        : [],
    earlierSeries:
      issues && hasIssueActivity
        ? fillEventSeries(
            issues.total.days,
            issues.meta.from,
            issues.meta.to,
            (d) => d.issuesClosed,
          )
        : [],
    currentLabel: "Opened",
    earlierLabel: "Closed",
    chartNote:
      issues && hasAnySync(issues.meta)
        ? `${fullNumber(issuesOpened)} opened · ${fullNumber(issuesClosed)} closed in this range.`
        : undefined,
    emptyText: "No issue activity in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  const prsOpened = issues ? issues.total.days.reduce((n, d) => n + d.pullRequestsOpened, 0) : 0;
  const prsMerged = issues ? issues.total.days.reduce((n, d) => n + d.pullRequestsMerged, 0) : 0;
  const hasPrActivity = prsOpened > 0 || prsMerged > 0;

  const prsMetric: GithubMetric = {
    id: "pullRequests",
    label: "Pull requests",
    sub:
      issues && hasAnySync(issues.meta)
        ? `${fullNumber(issues.total.openPullRequests)} open`
        : undefined,
    value: issues && hasAnySync(issues.meta) ? fullNumber(prsOpened) : null,
    earlier: null,
    change: null,
    better: "up",
    current:
      issues && hasPrActivity
        ? fillEventSeries(
            issues.total.days,
            issues.meta.from,
            issues.meta.to,
            (d) => d.pullRequestsOpened,
          )
        : [],
    earlierSeries:
      issues && hasPrActivity
        ? fillEventSeries(
            issues.total.days,
            issues.meta.from,
            issues.meta.to,
            (d) => d.pullRequestsMerged,
          )
        : [],
    currentLabel: "Opened",
    earlierLabel: "Merged",
    chartNote:
      issues && hasAnySync(issues.meta)
        ? `${fullNumber(prsOpened)} opened · ${fullNumber(prsMerged)} merged in this range.`
        : undefined,
    emptyText: "No pull request activity in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  const discussionsMetric: GithubMetric = {
    id: "discussions",
    label: "Discussions",
    sub: "opened",
    value:
      discussions && hasAnySync(discussions.meta) ? fullNumber(discussions.total.opened) : null,
    earlier: null,
    change: null,
    better: "up",
    current:
      discussions && discussions.total.days.length > 0
        ? fillEventSeries(
            discussions.total.days,
            discussions.meta.from,
            discussions.meta.to,
            (d) => d.opened,
          )
        : [],
    earlierSeries: [],
    currentLabel: "Opened",
    emptyText: "No discussions opened in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  const codeChangesMetric = buildCodeChangesMetric(codeFrequency, today);

  return [commitsMetric, codeChangesMetric, issuesMetric, prsMetric, discussionsMetric];
}

/** Commit authors in range for TopList (null author shown clearly as "(no GitHub login)"). */
export function commitAuthorRows(commits: GithubCommitsAnswer | undefined): TopListRow[] {
  if (!commits?.total.authors.length) return [];
  return commits.total.authors.map((a, i) => ({
    id: a.author ?? `__null__:${i}`,
    name: a.author ?? "(no GitHub login)",
    value: a.commits,
    href: githubUserUrl(a.author),
  }));
}

/** All-history contributors for TopList. */
export function contributorRows(contributors: GithubContributorsAnswer | undefined): TopListRow[] {
  if (!contributors?.total.length) return [];
  return contributors.total.map((c) => ({
    id: c.login,
    name: c.login,
    value: c.commits,
    href: githubUserUrl(c.login),
  }));
}

// ---------------------------------------------------------------------------
// Page 4: Actions metrics, outcome breakdown & workflows table
// ---------------------------------------------------------------------------

interface ActionsTotals {
  runs: number;
  success: number;
  failure: number;
  cancelled: number;
  other: number;
  avgSeconds: number | null;
}

export function aggregateActions(runs: GithubRunsAnswer | undefined): ActionsTotals {
  if (!runs) return { runs: 0, success: 0, failure: 0, cancelled: 0, other: 0, avgSeconds: null };
  let totalRuns = 0;
  let success = 0;
  let failure = 0;
  let cancelled = 0;
  const workflowsWithDuration: number[] = [];
  for (const repo of runs.repos) {
    for (const w of repo.workflows) {
      totalRuns += w.runs;
      success += w.success;
      failure += w.failure;
      cancelled += w.cancelled;
      if (w.seconds !== null) workflowsWithDuration.push(w.seconds);
    }
  }
  const other = Math.max(0, totalRuns - success - failure - cancelled);
  // Use the exact SQL finished-run average from `runs.total.seconds` (never
  // weight per-workflow averages by total runs, which include unfinished runs).
  // Only fall back when a single workflow carries a duration.
  const avgSeconds =
    runs.total.seconds !== undefined
      ? runs.total.seconds
      : workflowsWithDuration.length === 1
        ? (workflowsWithDuration[0] ?? null)
        : null;
  return {
    runs: totalRuns,
    success,
    failure,
    cancelled,
    other,
    avgSeconds,
  };
}

export function actionsMetrics(runs: GithubRunsAnswer | undefined): GithubMetric[] {
  const synced = Boolean(runs && hasAnySync(runs.meta));
  const agg = aggregateActions(runs);
  const hasRuns = Boolean(runs && runs.total.days.length > 0);
  const hasFailures = Boolean(runs && runs.total.failure > 0);

  const runsSeries =
    runs && hasRuns
      ? fillEventSeries(runs.total.days, runs.meta.from, runs.meta.to, (d) => d.runs)
      : [];
  const failureSeries =
    runs && hasRuns
      ? fillEventSeries(runs.total.days, runs.meta.from, runs.meta.to, (d) => d.failure)
      : [];

  const runsMetric: GithubMetric = {
    id: "runs",
    label: "Workflow runs",
    value: synced ? fullNumber(agg.runs) : null,
    earlier: null,
    change: null,
    better: "up",
    current: runsSeries,
    earlierSeries: hasFailures ? failureSeries : [],
    currentLabel: "Runs",
    earlierLabel: "Failed",
    emptyText: "No workflow runs in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  const passRateMetric: GithubMetric = {
    id: "passRate",
    label: "Pass rate",
    sub: synced && agg.runs > 0 ? `${fullNumber(agg.success)} passed` : undefined,
    value: synced ? formatPercent(agg.success, agg.runs) : null,
    earlier: null,
    change: null,
    better: "up",
    current: [],
    earlierSeries: [],
    currentLabel: "Pass rate",
    emptyText:
      agg.runs > 0
        ? "Pass rate is tallied across the whole range, not day by day."
        : "No workflow runs in this range.",
    formatValue: (v) => `${v.toFixed(1)}%`,
  };

  const failedMetric: GithubMetric = {
    id: "failure",
    label: "Failed",
    value: synced ? fullNumber(agg.failure) : null,
    earlier: null,
    change: null,
    better: "down",
    current: hasFailures ? failureSeries : [],
    earlierSeries: [],
    currentLabel: "Failed",
    emptyText: agg.runs > 0 ? "No failed runs in this range." : "No workflow runs in this range.",
    formatValue: fullNumber,
    formatAxis: compactNumber,
  };

  const durationMetric: GithubMetric = {
    id: "duration",
    label: "Avg duration",
    sub: "finished runs",
    value: synced ? formatDuration(agg.avgSeconds) : null,
    earlier: null,
    change: null,
    better: "down",
    current: [],
    earlierSeries: [],
    currentLabel: "Avg duration",
    emptyText:
      agg.runs > 0
        ? "Average run time is tallied across all finished runs in this range, not day by day."
        : "No finished runs in this range.",
    formatValue: (v) => duration(v),
  };

  return [runsMetric, passRateMetric, failedMetric, durationMetric];
}

/** StackedBar parts for GitHub Actions run outcomes. */
export function runOutcomeParts(runs: GithubRunsAnswer | undefined): BarPart[] {
  const agg = aggregateActions(runs);
  if (agg.runs <= 0) return [];
  const parts: BarPart[] = [
    {
      id: "success",
      label: "Passed",
      count: agg.success,
      share: agg.success / agg.runs,
      color: "var(--chart-1)",
    },
    {
      id: "failure",
      label: "Failed",
      sub: "failure, timed out or startup failure",
      count: agg.failure,
      share: agg.failure / agg.runs,
      color: "var(--chart-status-destructive)",
    },
    {
      id: "cancelled",
      label: "Cancelled",
      count: agg.cancelled,
      share: agg.cancelled / agg.runs,
      color: "var(--chart-status-warning)",
    },
  ];
  if (agg.other > 0) {
    parts.push({
      id: "other",
      label: "Other / in progress",
      sub: "skipped, neutral or running",
      count: agg.other,
      share: agg.other / agg.runs,
      color: "var(--chart-muted)",
    });
  }
  return parts;
}

/** Multi-column TopList rows for GitHub Actions workflows. */
export function workflowRows(runs: GithubRunsAnswer | undefined, multiRepo: boolean): TopListRow[] {
  if (!runs) return [];
  const rows: TopListRow[] = [];
  for (const repo of runs.repos) {
    for (const w of repo.workflows) {
      const label = w.workflow?.trim() || "(unnamed workflow)";
      const name = multiRepo ? `${label} · ${repo.repo}` : label;
      const passRate = w.runs > 0 ? (w.success / w.runs) * 100 : null;
      rows.push({
        id: `${repo.connectorId}:${label}`,
        name,
        value: w.runs,
        values: {
          passRate,
          failed: w.failure,
          cancelled: w.cancelled,
          duration: w.seconds,
        },
      });
    }
  }
  return rows;
}

/** Short UTC date helper for ISO timestamps ("14 Dec" in current year, else "14 Dec 2025"). */
export function shortIsoDay(iso: string | null | undefined, year: string): string | null {
  if (!iso || iso.length < 10) return null;
  return shortDay(isoDay(iso), year);
}

/** Label for one option in the GitHub Repo menu: connector name, adding `owner/repo` if it collides with "All repos". */
export function githubRepoOptionLabel(name: string, label: string): string {
  const trimmed = name.trim();
  if (!trimmed) return label;
  return trimmed.toLowerCase() === "all repos" ? `${trimmed} (${label})` : trimmed;
}
