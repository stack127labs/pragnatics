// Finds the pages that pass whole-dashboard metric filters before a question is answered.
import { checkMetricFilters, type MetricFilter } from "../metric-filters.ts";
import { mixedMatchingPages } from "../mixed.ts";
import { totalsMatchingPages } from "../totals.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { metricPagesSubquery } from "./raw-counts.ts";
import { counted, usesGroups } from "./raw-rows.ts";
import { resolve } from "./resolve.ts";
import { type Picked, pick, type Route, route } from "./route.ts";

/** Page keys matching metricFilters on raw days (used when separateCompare splits raw and totals). */
async function rawMatchingPages(
  s: StatsStores,
  q: StatsQuery,
  picked: Picked,
  metricFilters: readonly MetricFilter[],
): Promise<string[]> {
  checkMetricFilters(metricFilters);
  const r = await resolve(s, { ...q, compare: "none", metricFilters: [...metricFilters] }, picked);
  const rows = await counted<{ page_key: string }>(
    s,
    { ...r, prev: null, prevFrom: null, prevTo: null, metricFilters: [], metricPages: undefined },
    metricPagesSubquery(r),
    usesGroups(r.allFilters),
  );
  return rows.map((x) => x.page_key);
}

/**
 * Resolves whole-dashboard performance filters (`metricFilters`) to the exact
 * matching page keys on the asked connector and range (for compare-tool.ts, so
 * both tools are compared on the same matched page set).
 */
export async function resolveMetricPages(s: StatsStores, q: StatsQuery): Promise<string[]> {
  const metricFilters = q.metricFilters ?? [];
  checkMetricFilters(metricFilters);
  if (!metricFilters.length) return [];
  const picked = await pick(s, q);
  const currentOnly: StatsQuery = { ...q, compare: "none", metricFilters: undefined };
  const way = route(currentOnly, picked);
  return way.days === "raw"
    ? rawMatchingPages(s, currentOnly, picked, metricFilters)
    : way.days === "totals"
      ? totalsMatchingPages(s, currentOnly, way.totals, metricFilters)
      : mixedMatchingPages(s, currentOnly, way.split, metricFilters);
}

/**
 * Validates and prepares whole-dashboard performance filters (`metricFilters`).
 * Single-path raw queries evaluate them directly in DuckDB; totals, mixed, and
 * separateCompare queries resolve the matching page keys once on the asked range
 * and apply them to both periods.
 */
export async function prepareMetricFilters<Q extends StatsQuery>(
  s: StatsStores,
  q: Q,
  picked: Picked,
  way: Route,
  before: StatsQuery | null,
): Promise<{ q: Q; way: Route; before: StatsQuery | null }> {
  const metricFilters = q.metricFilters;
  if (!metricFilters?.length) return { q, way, before };
  checkMetricFilters(metricFilters);
  if (way.days === "raw" && !before) return { q, way, before };
  const currentOnly: StatsQuery = { ...q, compare: "none", metricFilters: undefined };
  const matched =
    way.days === "raw"
      ? await rawMatchingPages(s, currentOnly, picked, metricFilters)
      : way.days === "totals"
        ? await totalsMatchingPages(s, currentOnly, way.totals, metricFilters)
        : await mixedMatchingPages(s, currentOnly, way.split, metricFilters);
  // Single matching page on pure totals without separateCompare: keep as a normal
  // page filter so GA4 can still use exact period/range visitors.
  if (matched.length === 1 && way.days === "totals" && !before) {
    const nextQ: Q = {
      ...q,
      filters: [...(q.filters ?? []), { field: "page" as const, values: matched }],
      metricFilters: undefined,
      metricPages: undefined,
    };
    return { q: nextQ, way: route(nextQ, picked), before: null };
  }
  const nextQ: Q = { ...q, metricFilters: undefined, metricPages: matched };
  const nextBefore = before ? { ...before, metricFilters: undefined, metricPages: matched } : null;
  return { q: nextQ, way: route(nextQ, picked), before: nextBefore };
}
