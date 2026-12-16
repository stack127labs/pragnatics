// The Search page's top card: four tiles (Search clicks, Impressions, CTR,
// Avg position), each with its source and change, and under them the site's
// clicks over time, one line per engine. Quick glance's look
// (components/dashboard/QuickGlance.tsx), but the tiles are not tabs: the
// chart is always clicks, by engine, and the tiles are read, not picked.
//
// Each engine keeps its own days (Google's Pacific days, Bing's UTC days, as
// on their own pages) and its own line: they are never added on the chart,
// since their newest days differ and a sum would drop on the last day.
//
// Its size never changes with what loads: the placeholder has the tiles',
// legend's and chart's sizes, and a tile without a number says "No data".

import { ArrowDown, ArrowUp } from "lucide-react";
import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDelayedBusy, useHeldHeight } from "../../../hooks/use-delayed-busy.ts";
import { axisLabel, pointTitle } from "../../../lib/analytics.ts";
import { isolatedValues } from "../../../lib/analytics-glance.ts";
import { chipBase, chipTone } from "../../../lib/glance-styles.ts";
import {
  chartHeight,
  FRESH_DOTS,
  labelIndexes,
  type QuickGlanceMetric,
  tileChip,
} from "../../../lib/quick-glance.ts";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { Chart } from "../../chart/Chart.tsx";
import { Failed } from "../../dashboard/Failed.tsx";
import { InfoTip, NumberText } from "../../report/InfoTip.tsx";
import { SourceLabel } from "../../report/SourceLabel.tsx";
import {
  type ClickPoint,
  clickLines,
  ENGINE_NAME,
  type EngineKey,
  pointValueText,
  stepLength,
} from "./search-page.ts";

type ChartStep = "day" | "week" | "month";

/** Google in the brand colour, Bing in the second chart colour: the same in both themes' tokens. */
const COLOR: Record<EngineKey, string> = { google: "var(--chart-1)", bing: "var(--chart-2)" };
/** Google's days still being processed: its colour, lighter (as Quick glance's points not final). */
const FRESH_COLOR = "color-mix(in srgb, var(--chart-1) 50%, transparent)";
const GOOGLE_STILL_PROCESSING = "Google · still processing";

// Quick glance's tile sizes, but read-only: the canvas's quieter surface
// instead of the card's, no hover, no pointer and no selected bar, so they
// never pass for Quick glance's tiles that pick the chart.
const tileClass =
  "flex min-w-0 cursor-default flex-col gap-1 bg-background p-3 text-left @max-[820px]:p-2.5";
const labelRowClass = "flex min-w-0 items-center gap-1.5 text-xs leading-4 text-foreground-light";
const valueClass =
  "tabular truncate text-[22px] leading-7 tracking-tight text-foreground @max-[820px]:text-[19px] @max-[560px]:text-xl";
// The change line keeps its height without a change, so tiles never change size.
const deltaClass =
  "flex min-h-[18px] min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 @max-[820px]:min-h-9 @max-[820px]:flex-col @max-[820px]:items-start @max-[560px]:min-h-[18px] @max-[560px]:flex-row @max-[560px]:items-center";
const vsClass = "tabular truncate text-xs leading-4 text-foreground-lighter";
const gridClass = "grid grid-cols-2 gap-px border-b bg-border @min-[560px]:grid-cols-4";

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

export function SearchGlance({
  tiles,
  tilesLoading,
  points,
  engines,
  step,
  chartLoading,
  chartError,
  onRetry,
  busy,
  showChart,
}: {
  /** The four tiles (searchPageTiles). */
  tiles: QuickGlanceMetric[];
  tilesLoading: boolean;
  /** Each engine's clicks by step (clickPoints). */
  points: ClickPoint[];
  /** The connected engines, Google first: one line each, in this order. */
  engines: EngineKey[];
  step: ChartStep;
  chartLoading: boolean;
  /** Set when no engine's days loaded. */
  chartError?: unknown;
  onRetry: () => void;
  /**
   * The numbers are the last range's while the next loads: they stay as they
   * are for a moment (useDelayedBusy), then the placeholder shows.
   */
  busy: boolean;
  /** No engine connected: the tiles alone. */
  showChart: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const width = useWidth(ref);
  const height = chartHeight(width);
  // A slow reload: the placeholder (its sizes are the loaded ones), at the height shown before.
  // The tiles go to their placeholder whatever the chart shows (an engine's
  // failure stays in the chart's place).
  const late = useDelayedBusy(busy);
  const held = useHeldHeight(ref, late);
  const chartPlaceholder = chartLoading || (late && !chartError);
  return (
    <section ref={ref} aria-label="Search numbers" className="@container" style={held}>
      <Card aria-busy={busy || tilesLoading || undefined}>
        <div className={cn(gridClass, !showChart && "border-b-0")}>
          {tiles.map((m) => (
            <Tile key={m.id} metric={m} loading={tilesLoading || late} />
          ))}
        </div>
        {showChart && (
          <div className="px-3 pb-1.5 pt-3">
            {/* The legend's row: always one line, so the chart never moves. */}
            <div className="flex h-5 items-center gap-3.5 px-1 pb-1.5 text-xs leading-4 text-foreground-light">
              {chartPlaceholder ? (
                <Skeleton className="h-3 w-28" />
              ) : (
                <>
                  <span className="text-foreground">Clicks</span>
                  {engines.map((e) => (
                    <span key={e} className="inline-flex items-center gap-1.5">
                      <i
                        aria-hidden
                        className="w-3.5 border-t-2"
                        style={{ borderColor: COLOR[e] }}
                      />
                      {ENGINE_NAME[e]}
                    </span>
                  ))}
                  {/* Last on the line: coming or going, it moves nothing. */}
                  {engines.includes("google") && points.some((p) => p.fresh) && (
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <i
                        aria-hidden
                        className="w-3.5 shrink-0 border-t-2 border-dotted"
                        style={{ borderColor: FRESH_COLOR }}
                      />
                      <span className="truncate">Still processing</span>
                    </span>
                  )}
                </>
              )}
            </div>
            <ClicksChart
              points={points}
              engines={engines}
              step={step}
              loading={chartPlaceholder}
              error={chartError}
              onRetry={onRetry}
              width={width}
              height={height}
            />
          </div>
        )}
      </Card>
    </section>
  );
}

/** One tile: label and source, the number (or "No data"), the change and "vs". */
function Tile({ metric: m, loading }: { metric: QuickGlanceMetric; loading: boolean }) {
  const chip = loading ? null : tileChip(m);
  return (
    <div className={tileClass}>
      <span className={labelRowClass}>
        <span className="min-w-0 truncate">{m.label}</span>
        {!loading && m.note && <InfoTip label={`About ${m.label}`}>{m.note}</InfoTip>}
        {!loading && <SourceLabel source={m.source} className="ml-auto max-w-[50%]" />}
      </span>
      <span className={valueClass}>
        {loading ? (
          <Skeleton className="inline-block h-[0.75em] w-20 align-middle" />
        ) : m.value === null ? (
          <span className="text-base text-foreground-lighter">No data</span>
        ) : (
          <NumberText text={m.value} />
        )}
      </span>
      <span className={deltaClass}>
        {chip && (
          <span className={cn(chipBase, chipTone[chip.tone])}>
            {chip.arrow === "up" ? (
              <ArrowUp size={12} aria-label="Up" />
            ) : chip.arrow === "down" ? (
              <ArrowDown size={12} aria-label="Down" />
            ) : null}
            {chip.text}
          </span>
        )}
        {!loading && m.earlier !== null && chip && <span className={vsClass}>vs {m.earlier}</span>}
      </span>
    </div>
  );
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** Clicks over time: one line per engine, the hovered step's numbers in the tooltip. */
function ClicksChart({
  points,
  engines,
  step,
  loading,
  error,
  onRetry,
  width,
  height,
}: {
  points: ClickPoint[];
  engines: EngineKey[];
  step: ChartStep;
  loading: boolean;
  error?: unknown;
  onRetry: () => void;
  width: number;
  height: number;
}) {
  const shownEngines = useMemo(
    () => engines.filter((e) => points.some((p) => p.values[e] !== undefined)),
    [engines, points],
  );
  const empty = !points.some((p) => shownEngines.some((e) => typeof p.values[e] === "number"));
  const option = useMemo(() => {
    const lines = clickLines(points, shownEngines);
    const freshAt = lines.findIndex((l) => l.fresh);
    const multiDay = points.length > 1;
    const labels = points.map((p) => axisLabel(p.time, step, multiDay));
    const shown = new Set(labelIndexes(points.length, width));
    return {
      grid: { left: 0, right: 4, top: 8, bottom: 0 },
      tooltip: {
        confine: true,
        formatter: (items: { dataIndex: number; color?: string; seriesIndex: number }[]) => {
          const list = Array.isArray(items) ? items : [items];
          const i = list[0]?.dataIndex ?? 0;
          const point = points[i];
          if (!point) return "";
          const full = stepLength(point.time, step);
          const colorOf = (s: number) => list.find((p) => p.seriesIndex === s)?.color ?? "";
          const rows = shownEngines.map((e, s) => {
            // Google's step still being processed: its lighter line's colour and name.
            const still = e === "google" && point.fresh;
            const color = esc((still && freshAt >= 0 && colorOf(freshAt)) || colorOf(s));
            const name = still ? GOOGLE_STILL_PROCESSING : ENGINE_NAME[e];
            const value = pointValueText(point.values[e], point.days[e], full);
            return `<div class="chart-tooltip-row"><span class="chart-tooltip-dot" style="background:${color}"></span><span class="chart-tooltip-name">${esc(name)}</span><span class="chart-tooltip-value">${esc(value)}</span></div>`;
          });
          return `<div class="chart-tooltip"><div class="chart-tooltip-title">${esc(pointTitle(point.time, step))}</div>${rows.join("")}</div>`;
        },
      },
      xAxis: {
        data: points.map((p) => p.time),
        axisLabel: {
          formatter: (_: string, i: number) => labels[i] ?? "",
          interval: (i: number) => shown.has(i),
          alignMinLabel: "left",
          alignMaxLabel: "right",
        },
      },
      yAxis: {
        splitNumber: 3,
        minInterval: 1,
        axisLabel: { formatter: (v: number) => compact.format(v) },
      },
      series: [
        ...lines.map((l) => ({
          name: l.fresh ? GOOGLE_STILL_PROCESSING : ENGINE_NAME[l.key],
          type: "line",
          data: l.data,
          lineStyle: l.fresh
            ? { color: FRESH_COLOR, width: 2, type: FRESH_DOTS, cap: "round" }
            : { color: COLOR[l.key], width: 2 },
          itemStyle: { color: l.fresh ? FRESH_COLOR : COLOR[l.key] },
          // The hovered step gets a dot on each line; a lone step (one day) shows its dot.
          symbol: "circle",
          symbolSize: 7,
          showSymbol: points.length === 1,
          emphasis: { disabled: false, scale: false, focus: "none" },
        })),
        // Google's one step still being processed with no step beside it
        // (after a gap): a dot, after the lines the tooltip reads by index.
        ...(freshAt >= 0 && points.length > 1
          ? (() => {
              const lone = isolatedValues(lines[freshAt]?.data ?? []);
              return lone.some((v) => v !== null)
                ? [
                    {
                      name: GOOGLE_STILL_PROCESSING,
                      type: "line",
                      data: lone,
                      lineStyle: { width: 0, opacity: 0 },
                      itemStyle: { color: FRESH_COLOR },
                      symbol: "circle",
                      symbolSize: 7,
                      showSymbol: true,
                      tooltip: { show: false },
                      emphasis: { disabled: true },
                    },
                  ]
                : [];
            })()
          : []),
      ],
    };
  }, [points, shownEngines, step, width]);

  if (loading) return <Skeleton className="w-full" style={{ height }} />;
  if (error && !points.length)
    return (
      <div className="flex items-center px-1" style={{ height }}>
        <Failed what="the clicks" error={error} onRetry={onRetry} />
      </div>
    );
  if (empty)
    return (
      <div
        className="flex items-center justify-center rounded-md border border-dashed border-border-muted text-sm text-foreground-lighter"
        style={{ height }}
      >
        No search clicks in this range.
      </div>
    );
  return (
    <figure
      role="img"
      aria-label={`Search clicks over time by ${shownEngines.map((e) => ENGINE_NAME[e]).join(" and ")}, as a line chart`}
      className="m-0"
    >
      <Chart option={option} height={height} />
    </figure>
  );
}
