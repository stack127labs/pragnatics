// Activity page: its tiles and the commit author and contributor lists.

import type { TopListRow } from "../../components/dashboard/TopList.tsx";
import { compactNumber, fullNumber } from "../analytics.ts";
import { buildCodeChangesMetric } from "./code-changes-metric.ts";
import { fillEventSeries, githubUserUrl, hasAnySync } from "./format.ts";
import type {
  GithubCodeFrequencyAnswer,
  GithubCommitsAnswer,
  GithubContributorsAnswer,
  GithubDiscussionsAnswer,
  GithubIssuesAnswer,
  GithubMetric,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Page 3: Activity metrics & rows
// ---------------------------------------------------------------------------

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
