// Performance (metric) filters for the Filter bar (`?pf=pageviews>=100`) and
// Full list dialogs (`having=pageviews>=100`). Pure helpers, tested without React.

import { type AnalyticsSearch, MAX_METRIC_FILTERS } from "./analytics-search.ts";
import type { ChipFilter } from "./filter-chips.ts";
import { LOCALE } from "./locale.ts";

export { MAX_METRIC_FILTERS };

export const METRIC_FILTER_FIELDS = [
  "pageviews",
  "visitors",
  "visits",
  "bounceRate",
  "avgVisitDuration",
] as const;
export type MetricFilterField = (typeof METRIC_FILTER_FIELDS)[number];

export const METRIC_FILTER_OPS = ["gt", "gte", "lt", "lte"] as const;
export type MetricFilterOp = (typeof METRIC_FILTER_OPS)[number];

export interface MetricFilter {
  metric: MetricFilterField;
  op: MetricFilterOp;
  /** Counts for views/visitors/visits, 0–100 (%) for bounceRate, seconds for avgVisitDuration. */
  value: number;
}

export const METRIC_LABEL: Record<MetricFilterField, string> = {
  pageviews: "Views",
  visitors: "Visitors",
  visits: "Visits",
  bounceRate: "Bounce rate",
  avgVisitDuration: "Visit duration",
};

export const OP_SYMBOL: Record<MetricFilterOp, string> = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
};

const OP_TEXT: Record<MetricFilterOp, string> = {
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};

const OP_FROM_TEXT: Record<string, MetricFilterOp> = {
  ">": "gt",
  ">=": "gte",
  "<": "lt",
  "<=": "lte",
};

const FILTER_RE =
  /^\s*(pageviews|visitors|visits|bounceRate|avgVisitDuration)\s*(>=|<=|>|<)\s*(\d+(?:\.\d+)?)\s*$/;

/** Parses `pageviews>=100` into a MetricFilter, or null if invalid. */
export function parseMetricFilter(text: string): MetricFilter | null {
  const m = FILTER_RE.exec(text);
  if (!m) return null;
  const [, metric, opText, raw] = m;
  const op = OP_FROM_TEXT[opText as string];
  const value = Number(raw);
  if (!op || !Number.isFinite(value) || value < 0) return null;
  if (metric === "bounceRate" && value > 100) return null;
  return { metric: metric as MetricFilterField, op, value };
}

/** Canonical text form for URLs and API queries (`pageviews>=100`). */
export function formatMetricFilter(f: MetricFilter): string {
  return `${f.metric}${OP_TEXT[f.op]}${f.value}`;
}

/** Performance filters from the address (`?pf=…`), deduplicated. */
export function metricFiltersOf(s: Pick<AnalyticsSearch, "pf">): MetricFilter[] {
  const out: MetricFilter[] = [];
  const seen = new Set<string>();
  for (const text of s.pf ?? []) {
    const parsed = parseMetricFilter(text);
    if (!parsed) continue;
    const key = formatMetricFilter(parsed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed);
  }
  return out;
}

/** Address with these performance filters instead of the ones it has. */
export function withMetricFilters(
  s: AnalyticsSearch,
  filters: readonly MetricFilter[],
): AnalyticsSearch {
  const next: AnalyticsSearch = { ...s };
  const unique = [...new Set(filters.map(formatMetricFilter))].slice(0, MAX_METRIC_FILTERS);
  if (unique.length) next.pf = unique;
  else delete next.pf;
  return next;
}

/** Formats seconds for chips ("0s", "45s", "1m 30s", "2m", "1h 5m"). */
export function formatDurationSeconds(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const mRem = m % 60;
  return mRem ? `${h}h ${mRem}m` : `${h}h`;
}

/** Formats a performance filter's value for chips and summaries. */
export function formatMetricValue(
  metric: MetricFilterField,
  value: number,
  locale = LOCALE,
): string {
  if (metric === "bounceRate") return `${Number(value.toFixed(1))}%`;
  if (metric === "avgVisitDuration") return formatDurationSeconds(value);
  return new Intl.NumberFormat(locale).format(value);
}

/** Stable chip id for a performance filter inside FilterChips. */
export const PERF_CHIP_PREFIX = "\u0002pf:";
export const metricChipId = (f: MetricFilter) => `${PERF_CHIP_PREFIX}${formatMetricFilter(f)}`;

/** Turns a performance filter into a chip for FilterChips. */
export function metricChip(f: MetricFilter, locale = LOCALE): ChipFilter {
  return {
    id: metricChipId(f),
    field: METRIC_LABEL[f.metric],
    verb: OP_SYMBOL[f.op],
    values: [formatMetricValue(f.metric, f.value, locale)],
  };
}

/** True when two performance filter lists are identical in order and values. */
export function metricFiltersEqual(
  a: readonly MetricFilter[],
  b: readonly MetricFilter[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((f, i) => {
    const other = b[i];
    return !!other && f.metric === other.metric && f.op === other.op && f.value === other.value;
  });
}

/** Which performance metrics a top-list breakdown `by` can filter on. */
export function listMetricFields(by: string): MetricFilterField[] {
  if (by === "event" || by === "property") return ["visitors", "visits"];
  if (by === "title" || by === "hostname" || by === "group")
    return ["pageviews", "visitors", "visits"];
  return [...METRIC_FILTER_FIELDS];
}

/** True when [start, end] (inclusive YYYY-MM-DD) is one day, one ISO week (Mon–Sun), or one whole month. */
function isExactTotalsRange(range: { start: string; end: string } | undefined): boolean {
  if (!range) return true;
  if (range.start === range.end) return true;
  const startMs = Date.parse(`${range.start}T00:00:00Z`);
  const endMs = Date.parse(`${range.end}T00:00:00Z`);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) return false;
  const days = Math.round((endMs - startMs) / 86_400_000) + 1;
  const startDate = new Date(startMs);
  if (days === 7 && startDate.getUTCDay() === 1) return true;
  const endDate = new Date(endMs);
  const lastOfMonth = new Date(
    Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + 1, 0),
  ).getUTCDate();
  return (
    startDate.getUTCDate() === 1 &&
    startDate.getUTCFullYear() === endDate.getUTCFullYear() &&
    startDate.getUTCMonth() === endDate.getUTCMonth() &&
    endDate.getUTCDate() === lastOfMonth
  );
}

export interface MetricOption {
  metric: MetricFilterField;
  label: string;
  disabled?: boolean;
  reason?: string;
}

/** Minimal capability shape needed to decide which performance metrics are usable. */
export interface MetricCaps {
  totals: {
    breakdowns: { fields: string[]; numbers?: string[] }[];
  } | null;
}

/**
 * Available performance metrics and why any are disabled for the current view.
 * `by` is `"page"` for the whole-dashboard Performance filter, or a breakdown in Full list.
 */
export function metricOptionsFor(ctx: {
  by: string;
  caps?: MetricCaps;
  days?: "raw" | "totals" | "mixed";
  range?: { start: string; end: string };
  service: string;
}): MetricOption[] {
  const allowed = listMetricFields(ctx.by);
  const usesTotals = ctx.days === "totals" || ctx.days === "mixed";
  const stored = usesTotals
    ? ctx.caps?.totals?.breakdowns.find((b) =>
        b.fields.includes(ctx.by === "group" ? "group" : ctx.by),
      )
    : undefined;
  const numbers = stored?.numbers;

  return allowed.map((metric) => {
    const label = METRIC_LABEL[metric];
    if (metric === "visitors") {
      if (ctx.days === "mixed")
        return {
          metric,
          label,
          disabled: true,
          reason: "Visitors aren't exact across mixed raw and daily-totals days.",
        };
      if (ctx.days === "totals" && (ctx.by === "group" || !isExactTotalsRange(ctx.range)))
        return {
          metric,
          label,
          disabled: true,
          reason:
            ctx.by === "group"
              ? `${ctx.service}'s daily totals don't have exact visitors per page group.`
              : `${ctx.service}'s daily totals only have exact visitors for one day, week or month.`,
        };
    }
    if (usesTotals && numbers && !numbers.includes(metric)) {
      return {
        metric,
        label,
        disabled: true,
        reason: `Not in ${ctx.service}'s daily totals.`,
      };
    }
    return { metric, label };
  });
}
