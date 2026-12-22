import type { Filter, FilterField } from "../filters.ts";
import { filterGroupRefs } from "../group-tables.ts";
import type { StatsQuery, StatsStores } from "../stats.ts";
import { totalsOverTime } from "./over-time.ts";
import { totalsOverview } from "./overview.ts";
import { type Totals, totalsDaysAre } from "./question.ts";
import { totalsTop } from "./top.ts";

// ---------------------------------------------------------------------------
// 4. Detail
// ---------------------------------------------------------------------------

export async function totalsDetail(
  s: StatsStores,
  q: StatsQuery & { item: Filter; limit?: number },
  t: Totals,
  lists: FilterField[],
) {
  const filters = [...(q.filters ?? []), q.item];
  const base = { ...q, filters };
  const withGroups = { ...t, groups: filterGroupRefs(filters) };
  const [summary, chart, ...tops] = await Promise.all([
    totalsOverview(s, base, withGroups),
    totalsOverTime(s, base, withGroups),
    ...lists
      .filter((by) => by !== q.item.field)
      .map(async (by) => {
        try {
          const list = await totalsTop(s, { ...base, by, limit: q.limit ?? 10 }, withGroups, {
            skipMeta: true,
          });
          return [by, { rows: list.rows, more: list.more }] as const;
        } catch (error) {
          if ((error as Error).constructor !== Error) throw error;
          return [by, { rows: [], more: false, unavailable: (error as Error).message }] as const;
        }
      }),
  ]);
  return {
    meta: withChartNotes(summary.meta, chart.meta),
    item: q.item,
    overview: { current: summary.current, previous: summary.previous, change: summary.change },
    overTime: { step: chart.step, points: chart.points },
    top: Object.fromEntries(tops),
  };
}

/**
 * A detail answer's meta: the overview's, with the chart's notes it lacks
 * added after its own (why chart steps are a range, which steps the connector
 * answered), so they are not lost.
 */
export function withChartNotes<M extends { notes?: string[] }>(
  meta: M,
  chart: { notes?: string[] } | undefined,
): M {
  const extra = (chart?.notes ?? []).filter((n) => !meta.notes?.includes(n));
  if (!extra.length) return meta;
  return { ...meta, notes: [...(meta.notes ?? []), ...new Set(extra)] };
}

export function totalsEventProperties(t?: Pick<Totals, "keptFrom">): never {
  throw new Error(
    `${totalsDaysAre(t ?? { keptFrom: null })} there are event counts by name only and no event properties (top by=event, or key_events).`,
  );
}
