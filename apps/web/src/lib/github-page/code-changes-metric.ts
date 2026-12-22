// Builds the weekly lines added and removed tile from GitHub's code frequency.

import { compactNumber, fullNumber } from "../analytics.ts";
import { addDays } from "../date-range.ts";
import { IN_PROGRESS, type SeriesPoint } from "../quick-glance.ts";
import type { GithubCodeFrequencyAnswer, GithubMetric } from "./types.ts";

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

export function buildCodeChangesMetric(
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
