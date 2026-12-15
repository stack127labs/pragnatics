// The GitHub pages' top card: QuickGlance with GitHub's tiles
// (lib/github-page.ts GithubMetric). The page's period line says the days,
// so neither the title nor the period shows here. Each tile names its own
// legend ("Views" and "Unique visitors"), its own empty line and its own note
// (rebuilt star history, traffic that starts late), in the note's fixed place
// so the chart never moves when another tile is picked.
//
// `comparedTool`: the second line is another number for the same days (unique
// visitors, failed runs), never an earlier period. Keep it the same for every
// tile of a page, so the legend keeps its height on a phone.

import { useState } from "react";
import type { GithubMetric } from "../../lib/github-page.ts";
import { Note } from "../dashboard/Note.tsx";
import { QuickGlance } from "../dashboard/QuickGlance.tsx";

export function GithubGlance({
  metrics,
  defaultSelected,
  comparedTool,
  periodLabel,
  loading,
  error,
  onRetry,
  busy,
  title = "Quick glance",
  loadingCount = 4,
}: {
  metrics: GithubMetric[];
  defaultSelected: string;
  comparedTool: boolean;
  /** For screen readers only (the page's period line shows it). */
  periodLabel: string;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  busy?: boolean;
  title?: string;
  loadingCount?: number;
}) {
  const [selected, setSelected] = useState(defaultSelected);
  const metric = metrics.find((m) => m.id === selected) ?? metrics[0];
  return (
    <QuickGlance
      title={title}
      hideTitle
      hidePeriod
      metrics={metrics}
      selected={metric?.id ?? selected}
      onSelect={setSelected}
      periodLabel={periodLabel}
      currentLabel={metric?.currentLabel ?? "This period"}
      earlierLabel={metric?.earlierLabel ?? ""}
      comparedTool={comparedTool}
      emptyText={metric?.emptyText ?? "Nothing in this range."}
      note={
        metric?.chartNote ? (
          <Note look="quiet" kind="info">
            {metric.chartNote}
          </Note>
        ) : undefined
      }
      fixedNote
      loading={loading}
      loadingCount={loadingCount}
      error={error}
      onRetry={onRetry}
      busy={busy}
    />
  );
}
