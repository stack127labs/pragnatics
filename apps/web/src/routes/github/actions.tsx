// /p/SLUG/actions: a GitHub project's Actions (lib/nav.ts GITHUB_SECTIONS).
// Top to bottom:
//   the header       the same as every GitHub section page
//   the top card     Workflow runs (with failed runs as a second line), Pass
//                    rate, Failed, Avg duration, all for the range. Pass rate
//                    and duration are tallied over the whole range: no daily
//                    line is made up for them.
//   Run outcomes     passed, failed, cancelled and other runs
//   Workflows        one row per workflow: runs, pass rate, failed, average time

import { useMemo } from "react";
import { StackedBar } from "../../components/dashboard/StackedBar.tsx";
import { TopList } from "../../components/dashboard/TopList.tsx";
import { WORKFLOW_COLUMNS } from "../../components/github/columns.ts";
import { GithubGlance } from "../../components/github/GithubGlance.tsx";
import {
  bodyClass,
  type GithubBodyProps,
  GithubPage,
  GithubSection,
} from "../../components/github/GithubPage.tsx";
import { useGithubRuns } from "../../components/github/github-data.ts";
import { combined, useGithubSection } from "../../components/github/use-github-section.ts";
import type { Project } from "../../lib/api.ts";
import {
  actionsMetrics,
  githubPeriodLabel,
  runOutcomeParts,
  workflowRows,
} from "../../lib/github-page.ts";

export function GithubActionsPage() {
  return <GithubPage title="Actions" screen={ActionsScreen} />;
}

function ActionsScreen({ project }: { project: Project }) {
  const gh = useGithubSection(project);
  return (
    <GithubSection project={project} title="Actions" gh={gh}>
      {(top) => (
        <ActionsBody
          project={project}
          params={gh.params}
          singleRepo={gh.singleRepo}
          multiRepo={gh.multiRepo}
          year={gh.year}
          repoNames={gh.repoNames}
          enabled={gh.ready}
          top={top}
          periodLabel={githubPeriodLabel(gh.from, gh.to)}
        />
      )}
    </GithubSection>
  );
}

export function ActionsBody({
  project,
  params,
  multiRepo,
  enabled,
  top,
  periodLabel,
}: GithubBodyProps) {
  const runs = useGithubRuns(project.id, params, enabled);
  const metrics = useMemo(() => actionsMetrics(runs.data), [runs.data]);
  const state = combined([runs]);

  return (
    <div className={bodyClass}>
      {top(runs.data?.meta)}
      <GithubGlance
        metrics={metrics}
        defaultSelected="runs"
        comparedTool
        periodLabel={periodLabel}
        loading={state.loading}
        error={state.error}
        onRetry={state.retry}
        busy={state.busy}
      />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <StackedBar
          title="Run outcomes"
          aside="In this range"
          parts={runOutcomeParts(runs.data)}
          loading={state.loading}
          error={state.error}
          onRetry={state.retry}
          busy={state.busy}
          emptyText="No workflow runs in this range."
        />
        <TopList
          title="Workflows"
          nameLabel="Workflow"
          rows={workflowRows(runs.data, multiRepo)}
          columns={WORKFLOW_COLUMNS}
          loading={state.loading}
          error={state.error}
          onRetry={state.retry}
          busy={state.busy}
          emptyText="No workflow runs in this range."
        />
      </div>
    </div>
  );
}
