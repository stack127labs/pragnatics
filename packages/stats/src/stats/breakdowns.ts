// The breakdowns a top list can be by, and the shapes of a top list question and its rows.
import { VISIT_FIELDS, VISITOR_FIELDS } from "../filters.ts";
import type { MetricFilter } from "../metric-filters.ts";
import type { Change, Meta } from "./answer.ts";
import type { StatsQuery } from "./question.ts";

// ---------------------------------------------------------------------------
// 3. Top lists
// ---------------------------------------------------------------------------

export const BREAKDOWNS = [
  "page",
  "title",
  "hostname",
  "group",
  ...VISIT_FIELDS,
  ...VISITOR_FIELDS,
  "event",
  "property",
] as const;
export type Breakdown = (typeof BREAKDOWNS)[number];

export interface TopRow {
  value: string | null;
  /** Page groups: the group's name (value is its ID). */
  label?: string;
  /** Null on totals days when not exact (see visitorsAtLeast and visitorsAtMost). */
  visitors: number | null;
  visitorsAtLeast?: number;
  visitorsAtMost?: number | null;
  visits: number | null;
  pageviews: number | null;
  /** Visit numbers, for breakdowns that describe a whole visit or visitor. */
  bounceRate?: number | null;
  avgVisitDuration?: number | null;
  engagedVisits?: number | null;
  engagementRate?: number | null;
  /** Null when the connector lacks them. */
  newVisitors?: number | null;
  keyEvents?: number | null;
  revenue?: number | null;
  /** Pages only: visits that started or ended on the page. */
  entries?: number;
  exits?: number;
  /** Events and properties: times it happened. */
  events?: number | null;
  previous?: Omit<TopRow, "value" | "previous" | "change">;
  change?: Change;
}

export interface TopList {
  meta: Meta;
  by: Breakdown;
  rows: TopRow[];
  /** More rows after these. */
  more: boolean;
}

export interface TopQuery extends StatsQuery {
  by: Breakdown;
  /** For `property`: the property name. */
  key?: string;
  /** Default 10, at most 1000. */
  limit?: number;
  offset?: number;
  /** Keep rows whose value contains this (any case; countries also by English name). */
  search?: string;
  /** Sort on this row field, or `value`; see topSorts. Default: the list's own order. */
  sort?: string;
  /** Default desc for numbers, asc for value. */
  dir?: "asc" | "desc";
  /** Internal: only these exact values (a compared period's numbers for the shown rows). */
  values?: (string | null)[];
  /**
   * Internal (mixed.ts): every row, unpaged, for the lists counted in memory
   * anyway (by group, event and property; their values are few).
   */
  all?: boolean;
  /** List-level performance filters on this list's rows (`having=`). */
  having?: MetricFilter[];
}

export const VISIT_METRICS_BY = new Set<string>([...VISIT_FIELDS, ...VISITOR_FIELDS, "page"]);

export function checkRawHaving(by: Breakdown, having: readonly MetricFilter[]) {
  if (!having.length) return;
  for (const f of having) {
    if (
      (by === "event" || by === "property") &&
      (f.metric === "pageviews" || f.metric === "bounceRate" || f.metric === "avgVisitDuration")
    )
      throw new Error(`A ${by} list can't be filtered by ${f.metric}`);
    if (
      (by === "title" || by === "hostname" || by === "group") &&
      (f.metric === "bounceRate" || f.metric === "avgVisitDuration")
    )
      throw new Error(`A ${by} list can't be filtered by ${f.metric}`);
  }
}
