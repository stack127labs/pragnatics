// Builds the stars gained and forks gained tiles.
import { compactNumber, fullNumber } from "../analytics.ts";
import type { SeriesPoint } from "../quick-glance.ts";
import { formatGained, hasAnySync } from "./format.ts";
import type { GithubForksAnswer, GithubMetric, GithubStarsAnswer } from "./types.ts";

// ---------------------------------------------------------------------------
// Growth helper (Stars gained & Forks gained)
// ---------------------------------------------------------------------------

export function buildGrowthMetric(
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
