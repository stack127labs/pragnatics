// Builds the views and clones tiles: uniques for one repo, plain totals across repos.
import { compactNumber, fullNumber } from "../analytics.ts";
import { dayLabel } from "../date-range.ts";
import type { SeriesPoint } from "../quick-glance.ts";
import { allDays } from "./format.ts";
import type { GithubMetric, GithubTrafficAnswer } from "./types.ts";

// ---------------------------------------------------------------------------
// Traffic helper (views & clones, single-repo uniques vs multi-repo totals)
// ---------------------------------------------------------------------------

export interface TrafficMetricResult {
  metric: GithubMetric;
  allNoTrafficAccess: boolean;
  partialNoTrafficAccess: boolean;
}

export function buildTrafficMetric(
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
