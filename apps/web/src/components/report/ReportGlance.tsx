// Quick glance for a report with no website analytics connector: the same
// fixed tiles as with one, every number from `cards/glance` (lib/cards.ts):
// the traffic tiles "—" with the API's one line on what to connect, the
// search and revenue tiles with their numbers and the page's own charts.
// Search clicks is picked first, since it has a chart.

import type { UseQueryResult } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import type { CompareKey } from "../../lib/analytics.ts";
import { earlierLabel } from "../../lib/analytics-page.ts";
import { type GlanceAnswer, glanceTiles, type ShownDays } from "../../lib/cards.ts";
import { SEARCH_CLICKS_ID } from "../../lib/page-report.ts";
import type { QuickGlanceMetric } from "../../lib/quick-glance.ts";
import { reportTileCount, reportTileRows } from "../../lib/report-cards.ts";
import { QuickGlance } from "../dashboard/QuickGlance.tsx";

export function GlanceWithoutAnalytics({
  glance,
  search,
  revenue,
  chartsLoading,
  periodLabel,
  compare,
  shown,
}: {
  glance: UseQueryResult<GlanceAnswer>;
  /** The search tiles' charts (searchTiles). */
  search: QuickGlanceMetric[];
  /** Revenue and RPM's charts, or null without ads. */
  revenue: QuickGlanceMetric[] | null;
  /** The tiles whose charts are still loading: picked, the chart's placeholder after a moment. */
  chartsLoading?: string[];
  periodLabel: string;
  compare: CompareKey;
  /** The days the page shows: search clicks counted over other days say which. */
  shown?: ShownDays;
}) {
  const [selected, setSelected] = useState(SEARCH_CLICKS_ID);
  const answer = glance.data;
  const metrics = useMemo(
    () =>
      answer
        ? glanceTiles({
            answer,
            hasAds: revenue !== null,
            compare,
            charts: [...search, ...(revenue ?? [])],
            ...(shown ? { shown } : {}),
          })
        : [],
    [answer, search, revenue, compare, shown],
  );
  const picked = metrics.find((m) => m.id === selected) ?? metrics[0];
  const loading = !answer && !glance.isError;
  const count = loading ? reportTileCount(revenue !== null) : metrics.length;
  return (
    <QuickGlance
      hideTitle
      hidePeriod
      metrics={metrics}
      rows={reportTileRows(count)}
      selected={selected}
      onSelect={setSelected}
      periodLabel={periodLabel}
      earlierLabel={earlierLabel(compare)}
      loading={loading}
      loadingCount={reportTileCount(revenue !== null)}
      error={glance.isError && !answer ? glance.error : undefined}
      onRetry={() => void glance.refetch()}
      busy={reloading(glance)}
      chartBusy={!!chartsLoading?.includes(picked?.id ?? selected)}
      fixedNote
      emptyText={picked?.value === null && picked.note ? picked.note : "Nothing in this range."}
    />
  );
}
