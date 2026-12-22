// Overview page: its tiles, language bar, repo table and the recent stars and forks lists.

import type { TopListRow } from "../../components/dashboard/TopList.tsx";
import { type BarPart, timeValue } from "../crawl.ts";
import { githubRepoUrl, githubUserUrl } from "./format.ts";
import { buildGrowthMetric } from "./growth-metric.ts";
import { buildTrafficMetric } from "./traffic-metric.ts";
import type {
  GithubForksAnswer,
  GithubMetric,
  GithubRepoSummary,
  GithubReposAnswer,
  GithubStarsAnswer,
  GithubTrafficAnswer,
} from "./types.ts";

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
