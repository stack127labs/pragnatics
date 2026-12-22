// The chart panel under the tiles: the selected metric over time with its title, legend, note and tooltip.

import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import { axisLabel, pointTitle, type StepKey } from "../../../lib/analytics.ts";
import { isolatedValues } from "../../../lib/analytics-glance.ts";
import {
  defaultFormat,
  earlierLook,
  earlierRowName,
  FRESH_DOTS,
  hasValues,
  isEmptyPeriod,
  labelIndexes,
  type QuickGlanceMetric,
  splitFresh,
  wholeValues,
} from "../../../lib/quick-glance.ts";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { Chart } from "../../chart/Chart.tsx";
import { ChartSettings } from "./ChartSettings.tsx";
import {
  BAR_MAX,
  CURRENT_COLOR,
  CURRENT_FILL,
  chartTitleClass,
  FRESH_BAR,
  FRESH_COLOR,
  noteSlot,
  noteSlotFixed,
} from "./classes.ts";
import { Legend, LegendPlaceholder } from "./Legend.tsx";
import type { QuickGlanceChartType } from "./props.ts";

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function Panel({
  metric,
  chartTitle,
  periodLabel,
  currentLabel,
  earlierLabel,
  comparedTool,
  chartDays,
  step,
  emptyText,
  chartError,
  freshLabel: blockFreshLabel,
  chartType,
  onChartType,
  chartControls,
  note,
  fixedNote,
  late,
  width,
  height,
}: {
  metric: QuickGlanceMetric;
  chartTitle: boolean;
  periodLabel: string;
  currentLabel: string;
  earlierLabel: string;
  comparedTool: boolean;
  chartDays?: string | null;
  step: StepKey;
  emptyText: string;
  chartError?: ReactNode;
  freshLabel: string;
  chartType: QuickGlanceChartType;
  onChartType: (type: QuickGlanceChartType) => void;
  chartControls?: ReactNode;
  note?: ReactNode;
  fixedNote: boolean;
  /** The chart is reloading slowly: the first-load placeholder in its place, the controls stay. */
  late: boolean;
  width: number;
  height: number;
}) {
  const { current, earlierSeries: earlier } = metric;
  // The metric's own name for points not final, else the block's.
  const freshLabel = metric.freshLabel ?? blockFreshLabel;
  const bars = chartType === "bar";
  const empty = isEmptyPeriod(current, earlier);
  const showEarlier = hasValues(earlier);
  const split = useMemo(() => splitFresh(current), [current]);
  const anyFresh = split.fresh !== null;
  const option = useMemo(() => {
    const look = earlierLook(comparedTool);
    const format = metric.formatValue ?? defaultFormat;
    const multiDay = new Set(current.map((p) => p.time.slice(0, 10))).size > 1;
    const labels = current.map((p) => axisLabel(p.time, step, multiDay));
    const shown = new Set(labelIndexes(current.length, width));
    // A blank point with a note (why it is blank) says so under its row, not "No data".
    const value = (v: number | null | undefined, why?: string) =>
      typeof v === "number" ? esc(format(v)) : why ? "" : "No data";
    const row = (color: string, name: string, v: number | null | undefined, why?: string) =>
      `<div class="chart-tooltip-row"><span class="chart-tooltip-dot" style="background:${color}"></span><span class="chart-tooltip-name">${esc(name)}</span><span class="chart-tooltip-value">${value(v, why)}</span></div>`;
    const noteLine = (text: string) => `<div class="chart-tooltip-note">${esc(text)}</div>`;
    return {
      grid: { left: 0, right: 4, top: 8, bottom: 0 },
      tooltip: {
        confine: true,
        // Colours are resolved by Chart.tsx before the formatter runs, so read them from the series.
        formatter: (
          items: { dataIndex: number; color?: string; seriesIndex: number; seriesName?: string }[],
        ) => {
          const list = Array.isArray(items) ? items : [items];
          const i = list[0]?.dataIndex ?? 0;
          const point = current[i];
          if (!point) return "";
          const colorOf = (s: number) => esc(list.find((p) => p.seriesIndex === s)?.color ?? "");
          const before = earlier[i];
          // A step where two time zones' days meet: one quiet line under its
          // row (its span, or why it is blank); the same line for both rows once.
          const nowNote = point.note;
          const beforeNote = showEarlier ? before?.note : undefined;
          // A point not final yet: its own (lighter) colour and its name after the label.
          const rows = [
            point.fresh
              ? row(
                  colorOf(2) || colorOf(1),
                  `${metric.label} · ${freshLabel}`,
                  point.value,
                  nowNote,
                )
              : row(colorOf(1) || colorOf(2), metric.label, point.value, nowNote),
          ];
          if (nowNote && nowNote !== beforeNote) rows.push(noteLine(nowNote));
          if (showEarlier) {
            rows.push(
              row(
                colorOf(0),
                earlierRowName(comparedTool, earlierLabel, before, step, multiDay),
                before?.value,
                beforeNote,
              ),
            );
            if (beforeNote) rows.push(noteLine(beforeNote));
          }
          return `<div class="chart-tooltip"><div class="chart-tooltip-title">${esc(pointTitle(point.time, step))}</div>${rows.join("")}</div>`;
        },
      },
      xAxis: {
        data: current.map((p) => p.time),
        axisLabel: {
          formatter: (_: string, i: number) => labels[i] ?? "",
          interval: (i: number) => shown.has(i),
          alignMinLabel: "left",
          alignMaxLabel: "right",
        },
      },
      yAxis: {
        splitNumber: 3,
        // Counts step by whole numbers: no "0, 0, 1, 1, 1" for a new site.
        ...(wholeValues(current, earlier) ? { minInterval: 1 } : {}),
        axisLabel: { formatter: metric.formatAxis ?? defaultFormat },
        // Upside down (position): smaller at the top, fitted to the data
        // (whole steps, never above 1) so small moves still show.
        ...(metric.reverseAxis
          ? {
              inverse: true,
              scale: true,
              min: (v: { min: number }) => Math.max(1, Math.floor(v.min)),
              max: (v: { max: number }) => Math.ceil(v.max),
            }
          : {}),
      },
      series: bars
        ? [
            // Side by side per day: the compared series first (left); an
            // earlier period lighter, another tool in its own colour.
            {
              name: earlierLabel,
              type: "bar",
              data: current.map((_, i) => earlier[i]?.value ?? null),
              itemStyle: { color: look.bar, borderRadius: [2, 2, 0, 0] },
              // Wide bars, almost touching. With nothing compared the
              // current bar lies over the empty earlier one (-100%), so it
              // takes the whole slot (the series stay, the tooltip reads
              // them by index).
              barGap: showEarlier ? "0%" : "-100%",
              barCategoryGap: "12%",
              barMaxWidth: BAR_MAX,
              // Hourly ranges have more bars than pixels: let them be thinner than 1px rather than overlap (a string: ECharts reads the number 0 as its 1px default).
              barMinWidth: "0",
            },
            {
              name: metric.label,
              type: "bar",
              // A point not final yet: a paler bar.
              data: current.map((p) =>
                p.fresh ? { value: p.value, itemStyle: { color: FRESH_BAR } } : p.value,
              ),
              itemStyle: { color: CURRENT_COLOR, borderRadius: [2, 2, 0, 0] },
              barMaxWidth: BAR_MAX,
              barMinWidth: "0",
            },
          ]
        : [
            {
              name: earlierLabel,
              type: "line",
              data: current.map((_, i) => earlier[i]?.value ?? null),
              lineStyle: {
                color: look.line,
                width: look.width,
                type: look.dashed ? [4, 3] : "solid",
              },
              itemStyle: { color: look.line },
              z: 1,
            },
            {
              name: metric.label,
              type: "line",
              data: split.settled,
              lineStyle: { color: CURRENT_COLOR, width: 2 },
              itemStyle: { color: CURRENT_COLOR },
              // Upside down, the fill still runs to the bottom of the chart.
              areaStyle: { color: CURRENT_FILL, ...(metric.reverseAxis ? { origin: "end" } : {}) },
              // The hovered day gets a dot on the line.
              symbol: "circle",
              symbolSize: 7,
              emphasis: { disabled: false, scale: false, focus: "none" },
              z: 2,
            },
            // Points not final yet: the same line, lighter and dotted, from the last final one.
            ...(split.fresh
              ? [
                  {
                    name: `${metric.label} · ${freshLabel}`,
                    type: "line",
                    data: split.fresh,
                    lineStyle: { color: FRESH_COLOR, width: 2, type: FRESH_DOTS, cap: "round" },
                    itemStyle: { color: FRESH_COLOR },
                    symbol: "circle",
                    symbolSize: 7,
                    emphasis: { disabled: false, scale: false, focus: "none" },
                    z: 2,
                  },
                ]
              : []),
            // A point with no point on either side (one day, or one step
            // between unknown ones) draws no line: a dot of its line's colour,
            // after the three series the tooltip reads by index.
            ...dots(
              current.map((_, i) => earlier[i]?.value ?? null),
              earlierLabel,
              look.line,
              1,
            ),
            ...dots(
              split.settled,
              metric.label,
              CURRENT_COLOR,
              2,
              current.map((p) => p.value),
            ),
            ...(split.fresh
              ? dots(
                  split.fresh,
                  `${metric.label} · ${freshLabel}`,
                  FRESH_COLOR,
                  2,
                  current.map((p) => p.value),
                )
              : []),
          ],
    };
  }, [
    metric,
    current,
    earlier,
    earlierLabel,
    comparedTool,
    showEarlier,
    step,
    width,
    bars,
    split,
    freshLabel,
  ]);

  return (
    <>
      {chartTitle && (
        <p className={chartTitleClass} title={metric.label}>
          {metric.label}
        </p>
      )}
      <div className="flex items-center justify-between gap-2 px-1 pb-1.5">
        {late ? (
          <LegendPlaceholder comparedTool={comparedTool} />
        ) : (
          <Legend
            currentLabel={currentLabel}
            earlierLabel={earlierLabel}
            freshLabel={freshLabel}
            showEarlier={showEarlier}
            showFresh={anyFresh}
            bars={bars}
            comparedTool={comparedTool}
            chartDays={chartDays}
          />
        )}
        <div className="flex shrink-0 items-center gap-1">
          {chartControls}
          <ChartSettings chartType={chartType} onChartType={onChartType} />
        </div>
      </div>
      {late ? (
        <>
          {(note || fixedNote) && (
            <div className={cn(fixedNote ? noteSlotFixed : noteSlot, "flex")}>
              <Skeleton className="my-0.5 h-3 w-56 max-w-full" />
            </div>
          )}
          <Skeleton className="w-full" style={{ height }} aria-label="Loading the chart" />
        </>
      ) : (
        <>
          {fixedNote ? (
            // Kept without a note too, so the chart and what's under it never move.
            <FixedNote width={width}>{note || null}</FixedNote>
          ) : (
            note && <div className={noteSlot}>{note}</div>
          )}
          {chartError ? (
            // The chart's own height: nothing under Quick glance moves.
            <div className="flex items-center px-1" style={{ height }}>
              {chartError}
            </div>
          ) : empty ? (
            <div
              className="flex items-center justify-center rounded-md border border-dashed border-border-muted text-sm text-foreground-lighter"
              style={{ height }}
            >
              {emptyText}
            </div>
          ) : (
            <figure
              role="img"
              aria-label={`${metric.label} over time, ${periodLabel}, as a ${bars ? "bar" : "line"} chart`}
              className="m-0"
            >
              <Chart option={option} height={height} />
            </figure>
          )}
        </>
      )}
    </>
  );
}

/**
 * The dots of a line's isolated points (isolatedValues), as one more series
 * after the chart's own (the tooltip reads series 0 to 2 by index), drawn
 * only where a line can't be; none when there are none.
 */
function dots(
  values: (number | null)[],
  name: string,
  color: string,
  z: number,
  all: (number | null)[] = values,
) {
  const alone = isolatedValues(all);
  const lone = values.map((v, i) => (v !== null && alone[i] !== null ? v : null));
  if (!lone.some((v) => v !== null)) return [];
  return [
    {
      name,
      type: "line",
      data: lone,
      showSymbol: true,
      symbol: "circle",
      symbolSize: 7,
      lineStyle: { width: 0, opacity: 0 },
      itemStyle: { color },
      tooltip: { show: false },
      emphasis: { disabled: true },
      z,
    },
  ];
}

/**
 * The note in its fixed place. When the words are cut, the whole text is the
 * place's title (on hover); screen readers read it whole either way, as the
 * cut is only drawn.
 */
function FixedNote({ width, children }: { width: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again when the words or the width change.
  useLayoutEffect(() => {
    const el = ref.current;
    const text = el?.firstElementChild;
    if (!el) return;
    if (!text) {
      el.removeAttribute("title");
      return;
    }
    const cut = text.scrollHeight > text.clientHeight + 1;
    if (cut) el.title = el.textContent?.trim() ?? "";
    else el.removeAttribute("title");
  }, [children, width]);
  return (
    <div ref={ref} className={noteSlotFixed}>
      {children}
    </div>
  );
}
