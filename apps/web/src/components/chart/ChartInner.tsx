// The ECharts canvas implementation (loaded lazily by Chart.tsx so the ECharts
// bundle never blocks a route's initial paint or skeleton render).

import { useEffect, useRef, useState } from "react";
import { LOCALE } from "../../lib/locale.ts";
import { onThemeChange } from "../../lib/theme.ts";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import type { ChartProps } from "./Chart.tsx";
import { type EChartsCoreOption, echarts } from "./echarts.ts";
import { type ChartTheme, chartTheme, resolveVars } from "./theme.ts";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;

/** `extra` on top of `base`, objects merged all the way down. */
function merge(base: Obj, extra: unknown): Obj {
  if (!isObj(extra)) return base;
  const out: Obj = { ...base };
  for (const [k, v] of Object.entries(extra))
    out[k] = isObj(v) && isObj(out[k]) ? merge(out[k] as Obj, v) : v;
  return out;
}

const each = (value: unknown, fn: (v: Obj, i: number) => Obj) =>
  Array.isArray(value) ? value.map((v, i) => fn(v as Obj, i)) : fn((value ?? {}) as Obj, 0);

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const full = new Intl.NumberFormat(LOCALE);
const compact = new Intl.NumberFormat(LOCALE, { notation: "compact", maximumFractionDigits: 1 });

interface TooltipItem {
  axisValueLabel?: string;
  seriesName?: string;
  color?: string;
  value?: unknown;
}

function tooltip(items: TooltipItem | TooltipItem[], formatValue: (v: number) => string) {
  const list = Array.isArray(items) ? items : [items];
  const rows = list
    .map((p) => {
      const raw = Array.isArray(p.value) ? p.value[p.value.length - 1] : p.value;
      const value = typeof raw === "number" ? esc(formatValue(raw)) : "No data";
      return `<div class="chart-tooltip-row"><span class="chart-tooltip-dot" style="background:${esc(p.color)}"></span><span class="chart-tooltip-name">${esc(p.seriesName)}</span><span class="chart-tooltip-value">${value}</span></div>`;
    })
    .join("");
  return `<div class="chart-tooltip"><div class="chart-tooltip-title">${esc(list[0]?.axisValueLabel)}</div>${rows}</div>`;
}

/** The option with the Supabase look added under the caller's own settings. */
function styled(option: EChartsCoreOption, t: ChartTheme, formatValue: (v: number) => string) {
  const o = option as Obj;
  const series = (Array.isArray(o.series) ? o.series : o.series ? [o.series] : []) as Obj[];
  const allBars = series.length > 0 && series.every((s) => s.type === "bar");
  const label = { color: t.text, fontSize: 11, fontFamily: t.font };
  return {
    ...o,
    color: o.color ?? t.palette,
    textStyle: merge({ fontFamily: t.font, color: t.text }, o.textStyle),
    animationDuration: 300,
    grid: each(o.grid, (g) =>
      merge({ left: 0, right: 0, top: 8, bottom: 0, containLabel: true }, g),
    ),
    tooltip: merge(
      {
        trigger: "axis",
        backgroundColor: "transparent",
        borderWidth: 0,
        padding: 0,
        extraCssText: "box-shadow:none;",
        formatter: (items: TooltipItem | TooltipItem[]) => tooltip(items, formatValue),
        axisPointer: allBars
          ? { type: "shadow", shadowStyle: { color: t.grid, opacity: 0.5 } }
          : { type: "line", lineStyle: { color: t.pointer, width: 1, type: "solid" } },
      },
      o.tooltip,
    ),
    legend: o.legend
      ? merge(
          { icon: "circle", itemWidth: 8, itemHeight: 8, textStyle: label, top: 0, left: 0 },
          o.legend,
        )
      : undefined,
    xAxis: each(o.xAxis, (x) =>
      merge(
        {
          type: "category",
          boundaryGap: allBars,
          axisLine: { show: true, lineStyle: { color: t.axis } },
          axisTick: { show: false },
          splitLine: { show: false },
          axisLabel: { ...label, hideOverlap: true, margin: 10 },
        },
        x,
      ),
    ),
    yAxis: each(o.yAxis, (y) =>
      merge(
        {
          type: "value",
          axisLine: { show: false },
          axisTick: { show: false },
          splitLine: { show: true, lineStyle: { color: t.grid, width: 1, type: "solid" } },
          axisLabel: { ...label, formatter: (v: number) => compact.format(v) },
        },
        y,
      ),
    ),
    series: series.map((s) =>
      s.type === "line"
        ? merge(
            {
              smooth: 0.25,
              // Flat at each point, so a curve never goes past its two points:
              // no dip below zero between days with revenue, no peak above the top.
              smoothMonotone: "x",
              showSymbol: false,
              symbol: "none",
              lineStyle: { width: 1.5 },
              emphasis: { disabled: true },
            },
            s,
          )
        : s.type === "bar"
          ? merge(
              {
                barMaxWidth: 24,
                itemStyle: { borderRadius: [2, 2, 0, 0] },
                emphasis: { disabled: true },
              },
              s,
            )
          : s,
    ),
  };
}

export function ChartInner({
  option,
  height = 240,
  formatValue = full.format,
  className,
}: ChartProps) {
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  // Bumped when the theme or the fonts finish loading, so colours/fonts redraw.
  const [look, setLook] = useState(0);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let alive = true;
    const instance = echarts.init(el, null, { renderer: "canvas" });
    chart.current = instance;
    const resize = new ResizeObserver(() => instance.resize());
    resize.observe(el);
    const stop = onThemeChange(() => setLook((n) => n + 1));
    // Only redraw after fonts finish loading when fonts weren't already ready on mount.
    if (document.fonts && document.fonts.status !== "loaded")
      void document.fonts.ready.then(() => {
        if (alive) setLook((n) => n + 1);
      });
    return () => {
      alive = false;
      stop();
      resize.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `look` re-reads the theme colours.
  useEffect(() => {
    const el = ref.current;
    if (!el || !chart.current) return;
    const theme = chartTheme(el);
    chart.current.setOption(styled(resolveVars(option), theme, formatValue), {
      notMerge: true,
    });
  }, [option, formatValue, look]);

  return <div ref={ref} className={cn("w-full", className)} style={{ height }} />;
}

export default ChartInner;
