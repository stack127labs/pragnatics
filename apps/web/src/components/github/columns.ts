// TopList columns shared by the GitHub section pages and a repo's own page.

import { duration } from "../../lib/analytics.ts";
import type { TopListColumn } from "../dashboard/TopList.tsx";

/** Referring sites and popular content: views, then unique visitors (never summed across repos). */
export const POPULAR_COLUMNS: TopListColumn[] = [
  { id: "views", label: "Views" },
  { id: "uniques", label: "Unique", spokenLabel: "Unique visitors", hide: "small" },
];

/** Workflows: runs (the order), pass rate, failed runs, average run time. */
export const WORKFLOW_COLUMNS: TopListColumn[] = [
  { id: "runs", label: "Runs" },
  {
    id: "passRate",
    label: "Pass rate",
    format: (v) => (v === 0 ? "0%" : v >= 99.95 ? "100%" : `${v.toFixed(1)}%`),
    width: 72,
  },
  { id: "failed", label: "Failed", spokenLabel: "Failed runs" },
  {
    id: "duration",
    label: "Avg time",
    spokenLabel: "Average run time",
    format: (v) => duration(v),
    hide: "narrow",
    width: 72,
  },
];

/** Repositories: stars now (the order), forks, open issues and PRs now, views in the range. */
export const REPO_COLUMNS: TopListColumn[] = [
  { id: "stars", label: "Stars" },
  { id: "forks", label: "Forks" },
  { id: "issues", label: "Issues", spokenLabel: "Open issues", hide: "narrow" },
  { id: "prs", label: "PRs", spokenLabel: "Open pull requests", hide: "narrow" },
  { id: "views", label: "Views", spokenLabel: "Views in the range", hide: "small" },
];
