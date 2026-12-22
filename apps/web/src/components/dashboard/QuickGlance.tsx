// Quick glance: a row of metric tiles that are also tabs, and under them the
// selected metric over time (the period as a brand line with a faint fill,
// the earlier period as a grey dashed line, or another tool's numbers for
// the same time as a solid line in the second chart colour). General, not website-only: it
// takes 2 to 6 metrics, each with its own formatted values and two series.
//
// The layout follows the component's own width (container queries), never
// the window's:
//   820px and wider  all tiles in one line
//   560 to 819px     all in one line, smaller values, "vs …" under the chip
//   under 560px      two to a row; with an odd count the first takes the whole
//                    row (value left, change right): 1 + 2 + 2, no empty cell
// The chart gets lower and shows fewer date labels as the width shrinks
// (lib/quick-glance.ts, where the rules are tested).
//
// `rows` puts the tiles in more than one row (the page report: traffic, then
// search and revenue), each row laid out as above on its own; arrow keys
// still move through every tile. A metric with its own `step` (numbers by
// week next to traffic by day) charts with that step's labels.
//
// `chartMetric` charts a number that is not a tile (the ad revenue page's
// More numbers): no tile is selected then. With `chartTitle` a line over the
// chart names what it shows, always there so nothing moves when it changes.

import { type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import {
  FOCUS_KEPT,
  useDelayedBusy,
  useFocusKept,
  useHeldHeight,
} from "../../hooks/use-delayed-busy.ts";
import { chartHeight } from "../../lib/quick-glance.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "./Failed.tsx";
import { ChartSettings } from "./QuickGlance/ChartSettings.tsx";
import { Loaded } from "./QuickGlance/Loaded.tsx";
import { Loading } from "./QuickGlance/Loading.tsx";
import type { QuickGlanceChartType, QuickGlanceProps } from "./QuickGlance/props.ts";

export { chipBase, chipTone } from "../../lib/glance-styles.ts";

export type { QuickGlanceMetric, SeriesPoint } from "../../lib/quick-glance.ts";
export type { QuickGlanceChartType, QuickGlanceProps } from "./QuickGlance/props.ts";

// ---------------------------------------------------------------------------

/** Maps raw container width to the 5 discrete breakpoints that affect chart height or label count. */
function widthBucket(w: number): number {
  if (w < 420) return 320;
  if (w < 560) return 480;
  if (w < 820) return 680;
  if (w < 1000) return 900;
  return 1200;
}

/** The component's width bucket, measured before paint and updated only across layout breakpoints. */
function useWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(widthBucket(el.getBoundingClientRect().width));
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const next = widthBucket(entry.contentRect.width);
      setWidth((prev) => (prev === next ? prev : next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

export function QuickGlance({
  metrics,
  selected,
  onSelect,
  rows,
  chartMetric = null,
  chartTitle = false,
  periodLabel,
  currentLabel = "This period",
  earlierLabel = "Period before",
  comparedTool = false,
  chartDays = null,
  step = "day",
  loading = false,
  loadingCount,
  error,
  chartError,
  onRetry,
  emptyText = "Nothing in this period.",
  freshLabel = "Not final",
  chartType,
  onChartTypeChange,
  defaultChartType = "line",
  chartControls,
  note,
  fixedNote = false,
  busy = false,
  chartBusy = false,
  title = "Quick glance",
  hideTitle = false,
  hidePeriod = false,
  className,
}: QuickGlanceProps) {
  const [ownType, setOwnType] = useState<QuickGlanceChartType>(defaultChartType);
  const type = chartType ?? ownType;
  const setType = (next: QuickGlanceChartType) => {
    setOwnType(next);
    onChartTypeChange?.(next);
  };
  const ref = useRef<HTMLElement>(null);
  const width = useWidth(ref);
  const height = chartHeight(width);
  const titleId = useId();
  const failed = error !== undefined && error !== null && error !== false;
  // A reload slower than a moment: the placeholder, at the height shown before.
  const late = useDelayedBusy(busy) && !loading && !failed;
  // A tile picked while its chart loads: the chart held is another range's,
  // never seen for this one, so its placeholder shows at once.
  const pickSettled = useRef(selected);
  if (!chartBusy) pickSettled.current = selected;
  const pickedLoading = chartBusy && pickSettled.current !== selected;
  const chartLate = (useDelayedBusy(chartBusy) || pickedLoading) && !late && !loading && !failed;
  const held = useHeldHeight(ref, late || chartLate);
  useFocusKept(ref, late);
  const shownControls =
    typeof chartControls === "function" ? chartControls(late || chartLate) : chartControls;
  const controls = (
    <>
      {shownControls}
      <ChartSettings chartType={type} onChartType={setType} />
    </>
  );

  return (
    <section
      ref={ref}
      aria-labelledby={titleId}
      className={cn("@container", FOCUS_KEPT, className)}
      style={held}
    >
      {hideTitle && hidePeriod ? (
        <h2 id={titleId} className="sr-only">
          {title}
        </h2>
      ) : (
        <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <h2
            id={titleId}
            className={cn("text-[15px] font-medium text-foreground", hideTitle && "sr-only")}
          >
            {title}
          </h2>
          {/* On the right like beside the title, also when the title is hidden. */}
          {!hidePeriod && (
            <span className="ml-auto text-right text-xs text-foreground-lighter @max-[560px]:w-full">
              {periodLabel}
            </span>
          )}
        </div>
      )}
      {failed ? (
        <Card className="flex items-center px-4 py-6" style={{ minHeight: height + 134 }}>
          <Failed what="the numbers" error={error} onRetry={() => onRetry?.()} />
        </Card>
      ) : loading || (late && !metrics.length) ? (
        <Loading
          // A reload: as many tiles as shown, and the chart's controls stay.
          count={late && metrics.length ? metrics.length : (loadingCount ?? (metrics.length || 5))}
          rows={rows}
          height={height}
          note={!!note || fixedNote}
          fixedNote={fixedNote}
          chartTitle={chartTitle}
          controls={late ? controls : undefined}
          comparedTool={comparedTool}
        />
      ) : (
        <Loaded
          metrics={metrics}
          selected={selected}
          onSelect={onSelect}
          rows={rows}
          chartMetric={chartMetric}
          chartTitle={chartTitle}
          periodLabel={periodLabel}
          currentLabel={currentLabel}
          earlierLabel={earlierLabel}
          comparedTool={comparedTool}
          chartDays={chartDays}
          step={step}
          emptyText={emptyText}
          chartError={chartError}
          freshLabel={freshLabel}
          chartType={type}
          onChartType={setType}
          chartControls={shownControls}
          note={note}
          fixedNote={fixedNote}
          busy={busy || chartBusy}
          late={late}
          chartLate={chartLate}
          width={width}
          height={height}
        />
      )}
    </section>
  );
}
