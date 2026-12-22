// Where a network's other numbers are shown, with a quiet ≈ on approximate values: the More numbers tiles and a Pages row's cells for the chosen columns.

import type { CompareKey } from "../analytics.ts";
import { CAN_STILL_CHANGE, type QuickGlanceMetric, type SeriesPoint } from "../quick-glance.ts";
import { alignSeries, round } from "../search-numbers.ts";
import { type AdsGlanceInput, lateOf } from "./glance.ts";
import {
  APPROXIMATE_HINT,
  decimals,
  isAveraged,
  LESS_IS_BETTER,
  metricAxis,
  metricNumber,
  metricText,
  metricTitle,
  UNKNOWN_HINT,
} from "./metric-text.ts";
import { count } from "./money.ts";
import { LATE } from "./notes.ts";
import { BASE_COLUMNS, type PageColumn } from "./page-columns.ts";
import { cellsOf, pageCells } from "./pages-table.ts";
import type { AdsDayPoint, AdsMetricMeta, AdsMetricUnit, AdsNumbers, AdsPageRow } from "./types.ts";

/** A value with a quiet "≈" before it when it is approximate. */
const approx = (text: string | null, on: boolean) => (text !== null && on ? `≈${text}` : text);

/** Whether a metric's value in these numbers is approximate. */
const isApprox = (n: AdsNumbers | null | undefined, key: string) => !!n?.approximate?.includes(key);

/** The two groups of More numbers: worked out or averaged, and added up. */
export type MoreGroup = "rates" | "totals";
export const MORE_GROUPS: { id: MoreGroup; label: string }[] = [
  { id: "rates", label: "Rates" },
  { id: "totals", label: "Totals" },
];

/** One More numbers cell: a Quick glance metric (so it can be charted) and its place. */
export interface MoreMetric extends QuickGlanceMetric {
  unit: AdsMetricUnit;
  group: MoreGroup;
  /** The label, the description and the quiet hints. */
  title: string;
  averaged: boolean;
  /** The value is an approximate average: "≈" before it. */
  approximate: boolean;
}

/**
 * Metrics seen before and now: the ones in `now` in their order, then the
 * ones only `before` had (they keep their place after a range without them,
 * so the More numbers cells and page columns don't come and go). Never a
 * metric no answer of this view had.
 */
export function mergeMetrics(before: AdsMetricMeta[], now: AdsMetricMeta[]): AdsMetricMeta[] {
  const order = [...before.map((m) => m.key)];
  for (const m of now) if (!order.includes(m.key)) order.push(m.key);
  const byKey = new Map([...before, ...now].map((m) => [m.key, m]));
  for (const m of now) byKey.set(m.key, m);
  return order.map((k) => byKey.get(k) as AdsMetricMeta);
}

/**
 * The More numbers cells: every metric of `list` (meta.metrics, merged with
 * the view's earlier ones), rates first (worked out or averaged), then
 * totals (added up), each in the API's order. Values, changes and daily
 * series as the tiles have them (adsMetrics): a percent's change in points
 * ("1.2 pt"), money in another currency never compared. A metric this period
 * lacks shows "—".
 */
export function moreMetrics(
  a: AdsGlanceInput,
  list: AdsMetricMeta[],
  compare: CompareKey,
): MoreMetric[] {
  const was = compare === "none" ? null : (a.previous ?? null);
  const wasCurrency = a.previousCurrency ?? a.currency;
  const sameMoney = !a.currency || !wasCurrency || wasCurrency === a.currency;
  const groupOf = (m: AdsMetricMeta): MoreGroup =>
    m.combine === "sum" || m.combine === "single" ? "totals" : "rates";
  const sorted = MORE_GROUPS.flatMap((g) => list.filter((m) => groupOf(m) === g.id));
  // Sums of numbers that come late (sessions) aren't compared while days miss them.
  const lateCompare = lateOf(a, !!was).compare;
  return sorted.map((m): MoreMetric => {
    const comparable =
      (m.unit !== "money" || sameMoney) && !(LATE.has(m.key) && m.combine === "sum" && lateCompare);
    const raw = a.totals?.metrics?.[m.key];
    const before = was?.metrics?.[m.key];
    // Changes from the numbers as shown (money and rates to 2 decimals, unknown units to 4).
    const shown = (v: number | string | null | undefined) => {
      const n = metricNumber(v);
      return n === null
        ? null
        : m.unit === "count"
          ? n
          : round(n, m.unit === "seconds" ? 1 : m.unit === "unknown" ? 4 : 2);
    };
    const v = shown(raw);
    const e = was && comparable ? shown(before) : null;
    const series = (days: AdsDayPoint[] | undefined): SeriesPoint[] =>
      (days ?? []).map((d) => ({
        time: d.date,
        value: metricNumber(d.metrics?.[m.key]),
        ...(d.fresh ? { fresh: true } : {}),
      }));
    const current = series(a.days);
    const aligned =
      was && comparable && a.previousRange
        ? alignSeries(current, a.range.start, series(a.previousDays), a.previousRange.start)
        : { current, earlier: [] };
    // From a negative number (adjustments) the change keeps its way: -19 to -32 is down.
    const diff =
      v === null || e === null
        ? null
        : m.unit === "percent"
          ? v - e
          : e === 0
            ? null
            : ((v - e) / Math.abs(e)) * 100;
    const approximate = isApprox(a.totals, m.key) && raw !== undefined;
    return {
      id: m.key,
      label: m.label,
      unit: m.unit,
      group: groupOf(m),
      title: metricTitle(m, approximate),
      averaged: isAveraged(m),
      approximate,
      value: metricText(m.unit, raw, a.currency),
      earlier: was ? approx(metricText(m.unit, before, wasCurrency), isApprox(was, m.key)) : null,
      change: diff,
      ...(m.unit === "percent" && diff !== null
        ? { changeLabel: `${decimals(Math.abs(round(diff, 2)), 2)} pt` }
        : {}),
      better: LESS_IS_BETTER.has(m.key) ? "down" : "up",
      current: aligned.current,
      earlierSeries: aligned.earlier,
      formatValue: (x) => metricText(m.unit, x, a.currency) ?? "—",
      formatAxis: (x) => metricAxis(m.unit, x, a.currency),
      freshLabel: CAN_STILL_CHANGE,
    };
  });
}

/**
 * A Pages row's cells for the columns shown: the base numbers as before,
 * each metric in its unit, "≥" on counts and money that add up (a page some
 * days left out).
 */
export function pageRowCells(
  r: AdsPageRow,
  currency: string | null,
  columns: PageColumn[],
): Record<string, { text: string; title?: string }> {
  const base = pageCells(r, currency);
  const at = (text: string | null) => (text === null ? null : `${r.atLeast ? "≥" : ""}${text}`);
  const texts: Record<string, string | null> = {
    networkPageviews: at(count(r.networkPageviews)),
    clicks: at(count(r.clicks)),
  };
  const titles: Record<string, string> = {};
  for (const c of columns) {
    if (c.id in base || c.id in texts || BASE_COLUMNS.some((b) => b.id === c.id)) continue;
    const text = metricText(c.unit, r.metrics?.[c.id], currency);
    // Only what adds up can be "at least": a rate is not.
    const near = text !== null && isApprox(r, c.id);
    texts[c.id] = approx(c.sum ? at(text) : text, near);
    const hints = [near ? APPROXIMATE_HINT : null, c.unit === "unknown" ? UNKNOWN_HINT : null];
    if (text !== null && hints.some(Boolean)) titles[c.id] = hints.filter(Boolean).join(" ");
  }
  const cells: Record<string, { text: string; title?: string }> = cellsOf(texts);
  for (const [id, title] of Object.entries(titles)) {
    const cell = cells[id];
    if (cell) cells[id] = { ...cell, title };
  }
  return { ...base, ...cells };
}
