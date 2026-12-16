// The one chart component. Lazily loads ChartInner (and ECharts) so routes
// render their header, tiles and skeleton immediately while ECharts downloads
// in parallel with the API data.

import type { EChartsCoreOption } from "echarts/core";
import { lazy, Suspense } from "react";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export interface ChartProps {
  option: EChartsCoreOption;
  /** Height in pixels (the width follows the container). Default 240. */
  height?: number;
  /** How the tooltip writes a value. Default: 1,234. Null is "No data". */
  formatValue?: (value: number) => string;
  className?: string;
}

const loadChart = () => import("./ChartInner.tsx");
const ChartInner = lazy(loadChart);

/** Starts loading the chart chunk ahead of time (on route preload or hover). */
export function preloadChart(): void {
  void loadChart();
}

export function Chart(props: ChartProps) {
  const height = props.height ?? 240;
  return (
    <Suspense fallback={<Skeleton className={cn("w-full", props.className)} style={{ height }} />}>
      <ChartInner {...props} />
    </Suspense>
  );
}
