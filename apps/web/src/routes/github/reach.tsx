// /p/SLUG/reach: a GitHub project's Traffic & Releases (lib/nav.ts
// GITHUB_SECTIONS). Top to bottom:
//   the header         the same as every GitHub section page
//   a note             only when no repo's token can read traffic
//   the top card       Views, Clones (one repo: with its unique visitors or
//                      cloners), Downloads in the range, All-time downloads
//   14-day snapshot    GitHub's referring sites and popular content: the last
//                      14 days of one repo, never added across repos. Shown
//                      when one repo is in view; under All repos, a quiet note
//                      points to the top Repo menu.
//   Releases           every release, newest first, with its files
// Honest: a repo whose token can't read traffic is never counted as 0.

import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { Note, noteActionClass } from "../../components/dashboard/Note.tsx";
import { TopList } from "../../components/dashboard/TopList.tsx";
import { POPULAR_COLUMNS } from "../../components/github/columns.ts";
import { GithubGlance } from "../../components/github/GithubGlance.tsx";
import {
  bodyClass,
  type GithubBodyProps,
  GithubPage,
  GithubSection,
} from "../../components/github/GithubPage.tsx";
import {
  useGithubPopular,
  useGithubReleases,
  useGithubTraffic,
} from "../../components/github/github-data.ts";
import { ReleaseList } from "../../components/github/ReleaseList.tsx";
import { combined, useGithubSection } from "../../components/github/use-github-section.ts";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import type { Project } from "../../lib/api.ts";
import {
  flatReleases,
  type GithubPopularAnswer,
  githubPeriodLabel,
  popularPageRows,
  popularReferrerRows,
  reachMetrics,
  shortIsoDay,
} from "../../lib/github-page.ts";

export function GithubReachPage() {
  return <GithubPage title="Traffic & Releases" screen={ReachScreen} />;
}

function ReachScreen({ project }: { project: Project }) {
  const gh = useGithubSection(project);
  return (
    <GithubSection project={project} title="Traffic & Releases" gh={gh}>
      {(top) => (
        <ReachBody
          project={project}
          params={gh.params}
          singleRepo={gh.singleRepo}
          multiRepo={gh.multiRepo}
          year={gh.year}
          repoNames={gh.repoNames}
          enabled={gh.ready}
          top={top}
          periodLabel={githubPeriodLabel(gh.from, gh.to)}
          canReadTraffic={
            // Unknown until the connectors load: expect it (no note, placeholders).
            !gh.loaded ||
            gh.repos.some((c) => (!gh.repoId || c.id === gh.repoId) && c.github?.traffic !== false)
          }
        />
      )}
    </GithubSection>
  );
}

export function ReachBody({
  project,
  params,
  singleRepo,
  multiRepo,
  year,
  enabled,
  top,
  periodLabel,
  canReadTraffic = true,
}: GithubBodyProps & {
  /**
   * Whether a repo in view has a token that can read traffic, from the
   * connectors list (known before any answer): the 14-day cards and the
   * token note take their places at once instead of after the answers.
   */
  canReadTraffic?: boolean;
}) {
  const traffic = useGithubTraffic(project.id, params, enabled);
  const releases = useGithubReleases(project.id, { ...params, limit: 100 }, enabled);
  const reach = useMemo(
    () => reachMetrics({ traffic: traffic.data, releases: releases.data, singleRepo }),
    [traffic.data, releases.data, singleRepo],
  );
  const noTraffic = traffic.data ? reach.allNoTrafficAccess : !canReadTraffic;
  const popular = useGithubPopular(
    project.id,
    { repo: params.repo },
    enabled && singleRepo && !noTraffic,
  );

  const glance = combined([traffic, releases]);
  const releasesState = combined([releases]);
  const releaseRows = useMemo(() => flatReleases(releases.data), [releases.data]);

  return (
    <div className={bodyClass}>
      {top(traffic.data?.meta ?? releases.data?.meta ?? popular.data?.meta)}
      {noTraffic && (
        <Note
          kind="info"
          look="box"
          action={
            <Link
              to="/p/$slug/settings/connectors"
              params={{ slug: project.slug }}
              className={noteActionClass}
            >
              Open connectors
            </Link>
          }
        >
          Views, clones, referring sites and popular content need a GitHub token with write access
          to the repo.
        </Note>
      )}
      <GithubGlance
        metrics={reach.metrics}
        defaultSelected="views"
        comparedTool={singleRepo}
        periodLabel={periodLabel}
        loading={glance.loading}
        error={glance.error}
        onRetry={glance.retry}
        busy={glance.busy}
      />
      {!noTraffic &&
        (singleRepo ? (
          <PopularSnapshot popular={popular} year={year} />
        ) : (
          enabled && (
            <Note look="quiet">
              Referring sites and popular content cover the last 14 days of one repo at a time. Pick
              a repo above to see them.
            </Note>
          )
        ))}
      <ReleaseList
        releases={releaseRows}
        multiRepo={multiRepo}
        year={year}
        loading={releasesState.loading}
        error={releasesState.error}
        onRetry={releasesState.retry}
        busy={releasesState.busy}
      />
    </div>
  );
}

const SNAPSHOT_TIP =
  "GitHub shares referring sites and popular content only for the last 14 days, one repo at a time. They don't follow the range above and are never added across repos.";

/**
 * Referring sites and popular content: one repo's 14-day snapshot. Shown only
 * when at least one repo in view can read traffic (and while that is still
 * unknown, as placeholders).
 */
function PopularSnapshot({
  popular,
  year,
}: {
  popular: ReturnType<typeof useGithubPopular>;
  year: string;
}) {
  const answer: GithubPopularAnswer | undefined = popular.data;
  const accessible = answer?.repos.filter((r) => !r.noTrafficAccess) ?? [];
  const failed = popular.isError && !answer;
  const loading = !answer && !failed;
  if (answer && !accessible.length) return null;

  const repo = accessible[0];
  const refDay = shortIsoDay(
    repo?.referrersSnapshotDay !== undefined
      ? repo.referrersSnapshotDay
      : (repo?.snapshotDay ?? null),
    year,
  );
  const pageDay = shortIsoDay(
    repo?.pagesSnapshotDay !== undefined ? repo.pagesSnapshotDay : (repo?.snapshotDay ?? null),
    year,
  );
  const state = {
    loading,
    error: failed ? popular.error : undefined,
    onRetry: () => void popular.refetch(),
    busy: combined([popular]).busy,
  };
  const refAside = loading ? null : refDay ? `14 days up to ${refDay}` : "No snapshot yet";
  const pageAside = loading ? null : pageDay ? `14 days up to ${pageDay}` : "No snapshot yet";

  return (
    <section aria-label="Last 14 days" className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <TopList
        title="Referring sites"
        aside={refAside}
        titleTip={<InfoTip label="About the 14-day snapshot">{SNAPSHOT_TIP}</InfoTip>}
        nameLabel="Site"
        rows={popularReferrerRows(repo)}
        columns={POPULAR_COLUMNS}
        emptyText="No referring sites in the last 14 days."
        {...state}
      />
      <TopList
        title="Popular content"
        aside={pageAside}
        nameLabel="Path"
        rows={popularPageRows(repo)}
        columns={POPULAR_COLUMNS}
        emptyText="No popular content in the last 14 days."
        {...state}
      />
    </section>
  );
}
