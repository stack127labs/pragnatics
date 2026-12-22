// The Quick glance numbers for a group, a page or the whole website.
import type { Compare, Preset } from "../range.ts";
import type { StatsStores } from "../stats.ts";
import { analyticsNumbers } from "./analytics.ts";
import { revenueNumbers } from "./revenue.ts";
import { groupOf, scopeFilter } from "./scope.ts";
import { searchNumbers } from "./search.ts";
import { analyticsSourceOf, projectConnectors, source } from "./sources.ts";
import type { CardQuery, Glance } from "./values.ts";

/**
 * The Quick glance numbers for a group, a page or the whole website
 * (docs/api.md, "Cards"): each number from one source, named, with its
 * compared number from the same source. The whole website takes no filter:
 * each source's own site numbers, as its own page shows them.
 */
/** All time has no days before it: it compares with nothing, whatever was asked. */
export const allTimeAlone = <Q extends { range?: Preset; from?: string; compare?: Compare }>(
  q: Q,
): Q =>
  !q.from && q.range === "all_time" && q.compare && q.compare !== "none"
    ? { ...q, compare: "none" }
    : q;

export async function glance(s: StatsStores, q0: CardQuery): Promise<Glance> {
  const q = allTimeAlone(q0);
  const all = await projectConnectors(s.db, q.projectId);
  const group = "group" in q.scope ? await groupOf(s.db, q.projectId, q.scope.group) : null;
  const filter = scopeFilter(q.scope, group?.id);
  // The primary, even when the stored flag is missing (the oldest analytics connector).
  const primary = analyticsSourceOf(all);
  const from = analyticsSourceOf(all, q.source);
  const [analytics, search, money] = await Promise.all([
    analyticsNumbers(s, q, from, filter),
    searchNumbers(s, q, all, filter),
    revenueNumbers(s, q, all, filter),
  ]);
  return {
    scope: group ? { group } : "page" in q.scope ? { page: q.scope.page } : { site: true },
    primary: primary ? source(primary) : null,
    source: from ? source(from) : null,
    metrics: {
      ...analytics.values,
      searchClicks: search.clicks,
      position: search.position,
      revenue: money.revenue,
      rpm: money.rpm,
    },
    notes: analytics.notes,
  };
}
