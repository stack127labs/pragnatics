// Traffic & Releases page: its tiles, the popular referrers and pages lists, and the flat releases list.

import type { TopListRow } from "../../components/dashboard/TopList.tsx";
import { compactNumber, fullNumber } from "../analytics.ts";
import { dayLabel } from "../date-range.ts";
import type { SeriesPoint } from "../quick-glance.ts";
import { allDays, hasAnySync } from "./format.ts";
import { buildTrafficMetric } from "./traffic-metric.ts";
import type {
  GithubMetric,
  GithubPopularRepo,
  GithubReleaseItem,
  GithubReleasesAnswer,
  GithubTrafficAnswer,
} from "./types.ts";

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
