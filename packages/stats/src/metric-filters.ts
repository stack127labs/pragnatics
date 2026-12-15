// Performance (metric) filters: filter pages (whole-dashboard `metricFilters`)
// or top-list rows (`having`) by their numbers in the asked range
// (pageviews, visitors, visits, bounceRate, avgVisitDuration).
//
// Text form (API, CLI, MCP, URL): `pageviews>=100`, `visitors>50`,
// `bounceRate>70`, `avgVisitDuration<=30`. Different filters all must match.

import { type SQL, sql } from "drizzle-orm";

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

/** Most performance filters one question takes. */
export const MAX_METRIC_FILTERS = 20;

const OP_FROM_TEXT: Record<string, MetricFilterOp> = {
  ">": "gt",
  ">=": "gte",
  "<": "lt",
  "<=": "lte",
};

const TEXT_FROM_OP: Record<MetricFilterOp, string> = {
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};

/**
 * Parses a performance filter from text: `pageviews>=100`, `visitors>50`,
 * `bounceRate>70`, `avgVisitDuration<30`. Throws a plain Error on bad input.
 */
export function parseMetricFilter(text: string): MetricFilter {
  const match = /^\s*([A-Za-z]+)\s*(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!match)
    throw new Error(
      `Write performance filters like pageviews>=100 or bounceRate>70 (got "${text}")`,
    );
  const [, metric = "", opText = "", rawValue = ""] = match;
  const op = OP_FROM_TEXT[opText];
  const value = Number(rawValue);
  const parsed: MetricFilter = {
    metric: metric as MetricFilterField,
    op: op as MetricFilterOp,
    value,
  };
  checkMetricFilters([parsed]);
  return parsed;
}

/** Writes a performance filter in its canonical text form (`pageviews>=100`). */
export function formatMetricFilter(f: MetricFilter): string {
  return `${f.metric}${TEXT_FROM_OP[f.op]}${f.value}`;
}

/** Checks performance filters before they reach SQL, with plain messages people can act on. */
export function checkMetricFilters(filters: readonly MetricFilter[]): void {
  if (filters.length > MAX_METRIC_FILTERS)
    throw new Error(`At most ${MAX_METRIC_FILTERS} performance filters can be combined at once`);
  for (const f of filters) {
    if (!(METRIC_FILTER_FIELDS as readonly string[]).includes(f.metric))
      throw new Error(
        `Unknown performance filter "${String(f.metric)}". Use one of: ${METRIC_FILTER_FIELDS.join(", ")}`,
      );
    if (!(METRIC_FILTER_OPS as readonly string[]).includes(f.op))
      throw new Error(`Unknown performance filter operator "${String(f.op)}". Use >, >=, < or <=`);
    if (typeof f.value !== "number" || !Number.isFinite(f.value) || f.value < 0)
      throw new Error(`The ${f.metric} filter needs a number of 0 or more`);
    if (f.metric === "bounceRate" && f.value > 100)
      throw new Error("The bounceRate filter must be between 0 and 100");
  }
}

/** True when any filter needs metrics beyond the fast visitors + pageviews ranking. */
export function needsFullMetrics(filters: readonly MetricFilter[] | undefined): boolean {
  if (!filters?.length) return false;
  return filters.some((f) => f.metric !== "visitors" && f.metric !== "pageviews");
}

/** In-memory test of one row against every performance filter (null metrics never pass). */
export function matchesMetricFilters(
  row: Partial<Record<MetricFilterField, number | null | undefined>>,
  filters: readonly MetricFilter[] | undefined,
): boolean {
  if (!filters?.length) return true;
  for (const f of filters) {
    const v = row[f.metric];
    if (typeof v !== "number" || !Number.isFinite(v)) return false;
    switch (f.op) {
      case "gt":
        if (!(v > f.value)) return false;
        break;
      case "gte":
        if (!(v >= f.value)) return false;
        break;
      case "lt":
        if (!(v < f.value)) return false;
        break;
      case "lte":
        if (!(v <= f.value)) return false;
        break;
    }
  }
  return true;
}

/**
 * SQL condition for DuckDB `WHERE` clauses. `fieldExpr` returns the SQL expression
 * for one metric (matching the row's rounded value), or null when the rows don't
 * have that metric (in which case no row matches).
 */
export function metricFiltersSql(
  filters: readonly MetricFilter[] | undefined,
  fieldExpr: (metric: MetricFilterField) => SQL | null,
): SQL {
  if (!filters?.length) return sql`true`;
  checkMetricFilters(filters);
  const parts: SQL[] = [];
  for (const f of filters) {
    const expr = fieldExpr(f.metric);
    if (!expr) return sql`false`;
    const op = sql.raw(TEXT_FROM_OP[f.op]);
    parts.push(sql`((${expr}) is not null and (${expr}) ${op} ${f.value})`);
  }
  return sql.join(parts, sql` and `);
}
