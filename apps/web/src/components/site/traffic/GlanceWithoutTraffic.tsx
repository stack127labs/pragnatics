// Quick glance on the Traffic page of a website with no website analytics
// connector: the same four tiles as with one (Visitors, Pageviews, Bounce
// rate, Visit duration), each "—" with the API's one line on what to connect
// in its ⓘ (`cards/glance?site=1`), and "No data" where the chart goes, so
// the page keeps its shape. The page says once, under it, what to connect.

import type { UseQueryResult } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { reloading } from "../../../hooks/use-delayed-busy.ts";
import type { Compare } from "../../../lib/analytics.ts";
import { earlierLabel } from "../../../lib/analytics-page.ts";
import type { GlanceAnswer } from "../../../lib/cards.ts";
import { QuickGlance } from "../../dashboard/QuickGlance.tsx";
import { TRAFFIC_TILE_COUNT, trafficTiles } from "./traffic.ts";

export function GlanceWithoutTraffic({
  glance,
  periodLabel,
  compare,
}: {
  glance: UseQueryResult<GlanceAnswer>;
  periodLabel: string;
  compare: Compare;
}) {
  const [selected, setSelected] = useState("visitors");
  const answer = glance.data;
  const metrics = useMemo(() => (answer ? trafficTiles(answer, compare) : []), [answer, compare]);
  return (
    <QuickGlance
      hideTitle
      hidePeriod
      metrics={metrics}
      selected={selected}
      onSelect={setSelected}
      periodLabel={periodLabel}
      earlierLabel={earlierLabel(compare)}
      loading={!answer && !glance.isError}
      loadingCount={TRAFFIC_TILE_COUNT}
      error={glance.isError && !answer ? glance.error : undefined}
      onRetry={() => void glance.refetch()}
      busy={reloading(glance)}
      fixedNote
      emptyText="No data"
    />
  );
}
