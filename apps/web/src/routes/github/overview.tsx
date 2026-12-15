// /p/SLUG/overview: a GitHub project's Overview (lib/nav.ts GITHUB_SECTIONS),
// every repo together, or one picked in the Repo menu. Top to bottom:
//   the header      "Overview", the range (UTC days) and, with two or more
//                   repos, the Repo menu; the period line; quiet notes
//                   (components/github/GithubHeader.tsx, the same on all four)
//   the top card    Stars gained (picked first), Forks gained, Views, Clones
//   Repositories    one row per repo: stars, forks, open issues and PRs as of
//                   the last sync, views in the range; a row opens the repo's
//                   own page (left out on that page)
//   Languages       bytes of code per language, every repo in view together
//   Recent growth   the newest stargazers and forks in the range
// A project with no repos shows one calm card and asks for nothing.

import { useMemo, useState } from "react";
import { StackedBar } from "../../components/dashboard/StackedBar.tsx";
import { TopList } from "../../components/dashboard/TopList.tsx";
import { REPO_COLUMNS } from "../../components/github/columns.ts";
import { GithubGlance } from "../../components/github/GithubGlance.tsx";
import {
  bodyClass,
  type GithubBodyProps,
  GithubPage,
  GithubSection,
} from "../../components/github/GithubPage.tsx";
import {
  useGithubForks,
  useGithubRepos,
  useGithubStars,
  useGithubTraffic,
} from "../../components/github/github-data.ts";
import { combined, useGithubSection } from "../../components/github/use-github-section.ts";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import type { Project } from "../../lib/api.ts";
import { timeDay } from "../../lib/crawl.ts";
import {
  formatBytes,
  githubPeriodLabel,
  languageParts,
  overviewMetrics,
  recentForkRows,
  recentStarRows,
  repoTableRows,
} from "../../lib/github-page.ts";

export function GithubOverviewPage() {
  return <GithubPage title="Overview" screen={OverviewScreen} />;
}

function OverviewScreen({ project }: { project: Project }) {
  const gh = useGithubSection(project);
  return (
    <GithubSection project={project} title="Overview" gh={gh}>
      {(top) => (
        <OverviewBody
          project={project}
          params={gh.params}
          singleRepo={gh.singleRepo}
          multiRepo={gh.multiRepo}
          year={gh.year}
          repoNames={gh.repoNames}
          enabled={gh.ready}
          top={top}
          periodLabel={githubPeriodLabel(gh.from, gh.to)}
          repoCount={gh.repos.length}
        />
      )}
    </GithubSection>
  );
}

export function OverviewBody({
  project,
  params,
  singleRepo,
  multiRepo,
  year,
  enabled,
  top,
  periodLabel,
  repoCount,
  repoTable = true,
}: GithubBodyProps & {
  /** How many repos the project has: the Repositories placeholder's rows. */
  repoCount: number;
  /** The Repositories card (left out on a repo's own page). */
  repoTable?: boolean;
}) {
  const [growthTab, setGrowthTab] = useState("stars");
  const repos = useGithubRepos(project.id, { repo: params.repo }, enabled);
  const stars = useGithubStars(project.id, { ...params, limit: 10 }, enabled);
  const forks = useGithubForks(project.id, { ...params, limit: 10 }, enabled);
  const traffic = useGithubTraffic(project.id, params, enabled);

  const metrics = useMemo(
    () =>
      overviewMetrics({
        repos: repos.data,
        stars: stars.data,
        forks: forks.data,
        traffic: traffic.data,
        singleRepo,
      }),
    [repos.data, stars.data, forks.data, traffic.data, singleRepo],
  );
  const glance = combined([repos, stars, forks, traffic]);
  const reposState = combined([repos]);
  const growth = growthTab === "forks" ? forks : stars;
  const growthState = combined([growth]);

  return (
    <div className={bodyClass}>
      {top(repos.data?.meta ?? stars.data?.meta ?? traffic.data?.meta)}
      <GithubGlance
        metrics={metrics}
        defaultSelected="stars"
        comparedTool={singleRepo}
        periodLabel={periodLabel}
        loading={glance.loading}
        error={glance.error}
        onRetry={glance.retry}
        busy={glance.busy}
      />
      {repoTable && (
        <TopList
          title="Repositories"
          titleTip={
            <InfoTip label="About these numbers">
              Stars, forks, open issues and open pull requests are as of the last sync. Views are in
              the range.
            </InfoTip>
          }
          nameLabel="Repo"
          rows={repoTableRows(repos.data, traffic.data, project.slug)}
          columns={REPO_COLUMNS}
          limit={50}
          loading={reposState.loading}
          loadingCount={Math.min(Math.max(repoCount, 1), 10)}
          error={reposState.error}
          onRetry={reposState.retry}
          busy={combined([repos, traffic]).busy}
          emptyText="No repositories synced yet."
        />
      )}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <StackedBar
          title="Languages"
          aside="Bytes of code"
          parts={languageParts(repos.data?.repos)}
          formatCount={formatBytes}
          loading={reposState.loading}
          error={reposState.error}
          onRetry={reposState.retry}
          busy={reposState.busy}
          emptyText="No language data yet."
        />
        <TopList
          title="Recent growth"
          tabs={[
            { id: "stars", label: "Stars", nameLabel: "Stargazer" },
            { id: "forks", label: "Forks", nameLabel: "Fork" },
          ]}
          selected={growthTab}
          onSelect={setGrowthTab}
          rows={
            growthTab === "forks"
              ? recentForkRows(forks.data, multiRepo)
              : recentStarRows(stars.data, multiRepo)
          }
          ordered
          bars={false}
          // A date column, not a value and its share (a date is not an amount).
          columns={[{ id: "date", label: "Date", format: timeDay(year), width: 72 }]}
          limit={10}
          loading={growthState.loading}
          error={growthState.error}
          onRetry={growthState.retry}
          busy={growthState.busy}
          emptyText={
            growthTab === "forks" ? "No new forks in this range." : "No new stars in this range."
          }
        />
      </div>
    </div>
  );
}
