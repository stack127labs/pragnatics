// Actions page: run totals, its tiles, the outcome breakdown and the workflows table.

import type { TopListRow } from "../../components/dashboard/TopList.tsx";
import { compactNumber, duration, fullNumber } from "../analytics.ts";
import type { BarPart } from "../crawl.ts";
import { fillEventSeries, formatDuration, formatPercent, hasAnySync } from "./format.ts";
import type { GithubMetric, GithubRunsAnswer } from "./types.ts";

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
