// /p/SLUG/activity: a GitHub project's Activity (lib/nav.ts GITHUB_SECTIONS).
// Top to bottom:
//   the header        the same as every GitHub section page
//   the top card      Commits (default branch), Code changes (weekly lines
//                     added/removed), Issues, Pull requests, Discussions in the range
//   the feed          issues, pull requests and discussions updated in the
//                     range (components/github/IssueFeed.tsx); its Open or
//                     Closed choice lives in the address (?state=)
//   Commit authors    who committed in the range
//   Contributors      all-time commits on the default branch (not the range)

import { useMemo, useState } from "react";
import { TopList } from "../../components/dashboard/TopList.tsx";
import { GithubGlance } from "../../components/github/GithubGlance.tsx";
import {
  bodyClass,
  type GithubBodyProps,
  GithubPage,
  GithubSection,
} from "../../components/github/GithubPage.tsx";
import {
  useGithubCodeFrequency,
  useGithubCommits,
  useGithubContributors,
  useGithubDiscussions,
  useGithubIssues,
} from "../../components/github/github-data.ts";
import {
  IssueFeed,
  type IssueFeedKind,
  type IssueFeedState,
} from "../../components/github/IssueFeed.tsx";
import { combined, useGithubSection } from "../../components/github/use-github-section.ts";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import type { Project } from "../../lib/api.ts";
import {
  activityMetrics,
  commitAuthorRows,
  contributorRows,
  githubPeriodLabel,
} from "../../lib/github-page.ts";

export function GithubActivityPage() {
  return <GithubPage title="Activity" screen={ActivityScreen} />;
}

function ActivityScreen({ project }: { project: Project }) {
  const gh = useGithubSection(project);
  return (
    <GithubSection project={project} title="Activity" gh={gh}>
      {(top) => (
        <ActivityBody
          project={project}
          params={gh.params}
          singleRepo={gh.singleRepo}
          multiRepo={gh.multiRepo}
          year={gh.year}
          today={gh.today}
          repoNames={gh.repoNames}
          enabled={gh.ready}
          top={top}
          periodLabel={githubPeriodLabel(gh.from, gh.to)}
          issueState={gh.search.state ?? "all"}
          onIssueState={gh.setState}
        />
      )}
    </GithubSection>
  );
}

/** Starting page size for the feed; grows up to the API's 1,000-row cap on "Load more". */
const FEED_STEP = 100;
const FEED_MAX = 1000;

export function ActivityBody({
  project,
  params,
  multiRepo,
  year,
  today,
  repoNames,
  enabled,
  top,
  periodLabel,
  issueState,
  onIssueState,
}: GithubBodyProps & {
  /** Today in UTC (YYYY-MM-DD), to mark the in-progress code-frequency week. */
  today?: string;
  /** The feed's Open or Closed choice (the address on the section page). */
  issueState: IssueFeedState;
  onIssueState: (state: IssueFeedState) => void;
}) {
  const [kind, setKind] = useState<IssueFeedKind>("issues");
  const [limit, setLimit] = useState(FEED_STEP);
  const commits = useGithubCommits(project.id, { ...params, limit: 50 }, enabled);
  const codeFrequency = useGithubCodeFrequency(project.id, params, enabled);
  // Filter by `kind` and `state` on the server before pagination so busy PRs
  // never crowd out issues (or vice versa). The API's `days` and open counts
  // always cover both issues and PRs regardless of `kind`/`state`, so one
  // request powers both the tiles and the active feed tab.
  const state = issueState === "all" ? undefined : issueState;
  const issueKind = kind === "prs" ? "pr" : "issue";
  const issues = useGithubIssues(project.id, { ...params, state, kind: issueKind, limit }, enabled);
  const discussions = useGithubDiscussions(project.id, { ...params, limit }, enabled);
  const contributors = useGithubContributors(project.id, { repo: params.repo, limit: 50 }, enabled);

  const metrics = useMemo(
    () =>
      activityMetrics({
        commits: commits.data,
        codeFrequency: codeFrequency.data,
        issues: issues.data,
        discussions: discussions.data,
        today,
      }),
    [commits.data, codeFrequency.data, issues.data, discussions.data, today],
  );
  const glance = combined([commits, codeFrequency, issues, discussions]);
  const activeList = kind === "discussions" ? discussions : issues;
  const feed = combined([activeList]);
  const commitsState = combined([commits]);
  const contributorsState = combined([contributors]);

  return (
    <div className={bodyClass}>
      {top(commits.data?.meta ?? issues.data?.meta ?? discussions.data?.meta)}
      <GithubGlance
        metrics={metrics}
        defaultSelected="commits"
        comparedTool
        periodLabel={periodLabel}
        loading={glance.loading}
        loadingCount={5}
        error={glance.error}
        onRetry={glance.retry}
        busy={glance.busy}
      />
      <IssueFeed
        kind={kind}
        onKind={(next) => {
          setLimit(FEED_STEP);
          setKind(next);
        }}
        state={issueState}
        onState={(next) => {
          setLimit(FEED_STEP);
          onIssueState(next);
        }}
        issues={issues.data?.items ?? []}
        discussions={discussions.data?.items ?? []}
        totalCount={activeList.data?.totalItems}
        canLoadMore={limit < FEED_MAX}
        onLoadMore={() => setLimit((n) => Math.min(n + FEED_STEP, FEED_MAX))}
        repoNames={repoNames}
        multiRepo={multiRepo}
        year={year}
        loading={feed.loading}
        error={feed.error}
        onRetry={feed.retry}
        busy={feed.busy}
      />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <TopList
          title="Commit authors"
          aside="In this range"
          nameLabel="Author"
          valueLabel="Commits"
          rows={commitAuthorRows(commits.data)}
          loading={commitsState.loading}
          error={commitsState.error}
          onRetry={commitsState.retry}
          busy={commitsState.busy}
          emptyText="No commits in this range."
        />
        <TopList
          title="Contributors"
          aside="All history"
          titleTip={
            <InfoTip label="About contributors">
              All-time commits on the default branch (top 500 per repo from GitHub). Not filtered by
              the date range.
            </InfoTip>
          }
          nameLabel="Contributor"
          valueLabel="Commits"
          rows={contributorRows(contributors.data)}
          loading={contributorsState.loading}
          error={contributorsState.error}
          onRetry={contributorsState.retry}
          busy={contributorsState.busy}
          emptyText="No contributors synced yet."
        />
      </div>
    </div>
  );
}
