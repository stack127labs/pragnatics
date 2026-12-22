// Everything about one item: its overview, chart and top lists.
import type { Filter, FilterField } from "../filters.ts";
import { totalsDetail, withChartNotes } from "../totals.ts";
import { unknownNumbers } from "./answer.ts";
import type { Breakdown } from "./breakdowns.ts";
import { firstDataMarks } from "./first-data.ts";
import { lateMarks, lateOverview, lateSteps } from "./late.ts";
import { prepareMetricFilters } from "./metric-pages.ts";
import { overTime } from "./over-time.ts";
import { overview } from "./overview.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { pick, route, separateCompare } from "./route.ts";
import { markIncomplete } from "./steps.ts";
import { top } from "./top.ts";

// ---------------------------------------------------------------------------
// 4. Detail
// ---------------------------------------------------------------------------

export interface DetailQuery extends StatsQuery {
  /** The item: for example `{ field: "page", value: "/blog" }`, or a path with `op: "starts_with"`. */
  item: Filter;
  /** Rows per top list. Default 10. */
  limit?: number;
}

const DETAIL_LISTS: Breakdown[] = [
  "page",
  "channel",
  "referrer",
  "country",
  "device",
  "browser",
  "os",
  "event",
];

/** Everything about one item: the overview, a chart and top lists, all filtered to it. */
export async function detail(s0: StatsStores, q0: DetailQuery) {
  const s: StatsStores = {
    ...s0,
    sharedPicked: s0.sharedPicked ?? new Map(),
    sharedMeta: s0.sharedMeta ?? new Map(),
    lateShared: s0.lateShared ?? new Map(),
  };
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  // Mixed ranges, or a compared period of another kind: the overview, chart
  // and each list put the parts together.
  if (way0.days === "totals" && !separateCompare(q0, picked, way0)) {
    const combined = { ...q0, filters: [...(q0.filters ?? []), q0.item] };
    const combinedWay = route(combined, picked);
    const prepared = await prepareMetricFilters(s, combined, picked, combinedWay, null);
    const extraFilters = (prepared.q.filters ?? []).slice((q0.filters?.length ?? 0) + 1);
    const q: DetailQuery = {
      ...q0,
      filters: [...(q0.filters ?? []), ...extraFilters],
      metricFilters: undefined,
      metricPages: prepared.q.metricPages,
    };
    const way = prepared.way.days === "totals" ? prepared.way : way0;
    const answer = (await totalsDetail(
      s,
      q,
      way.totals,
      DETAIL_LISTS as FilterField[],
    )) as unknown as Awaited<ReturnType<typeof countedDetail>>;
    const first = await firstDataMarks(s, q, answer.meta);
    if (first.noData) {
      const o = answer.overview;
      if (o.previous) o.previous = unknownNumbers(o.previous);
      for (const p of answer.overTime.points)
        if (p.previous) p.previous = unknownNumbers(p.previous);
    }
    if ((first.noData || first.partial) && answer.overview.change)
      answer.overview.change = unknownNumbers(answer.overview.change);
    // Numbers GA4 has not sent yet, as overview() and overTime() mark them,
    // of the item (a page's own page reports).
    const asked = { ...q, filters: [...(q.filters ?? []), q.item] };
    const o = { meta: answer.meta, ...answer.overview };
    lateOverview(await lateMarks(s, asked, answer.meta), o, first);
    answer.overview = { current: o.current, previous: o.previous, change: o.change };
    await lateSteps(s, asked, { meta: answer.meta, ...answer.overTime });
    markIncomplete({ meta: answer.meta, ...answer.overTime }, q.now ?? new Date());
    return answer;
  }
  return countedDetail(s, q0);
}

async function countedDetail(s: StatsStores, q: DetailQuery) {
  const filters = [...(q.filters ?? []), q.item];
  const base = { ...q, filters };
  const [summary, chart, ...lists] = await Promise.all([
    overview(s, base),
    overTime(s, base),
    // A list the days can't give (a range or compared period with totals
    // days: GA4's daily reports have no referrers, or no events per page) is
    // left out with its reason, as totalsDetail does, never failing the rest.
    ...DETAIL_LISTS.filter((by) => by !== q.item.field).map((by) =>
      top(s, { ...base, by, limit: q.limit ?? 10 }).catch((error: unknown) => {
        if ((error as Error)?.constructor !== Error) throw error;
        return { by, rows: [], more: false, unavailable: (error as Error).message };
      }),
    ),
  ]);
  // One note on numbers not in yet: the overview's, when it has one.
  const chartNotes = summary.meta.notInYet
    ? (chart.meta.notes ?? []).filter((n) => n !== chart.meta.notInYet)
    : chart.meta.notes;
  return {
    meta: withChartNotes(summary.meta, { notes: chartNotes }),
    item: q.item,
    overview: { current: summary.current, previous: summary.previous, change: summary.change },
    overTime: { step: chart.step, points: chart.points },
    top: Object.fromEntries(
      lists.map((l) => [
        l.by,
        {
          rows: l.rows,
          more: l.more,
          ...("unavailable" in l ? { unavailable: l.unavailable } : {}),
        },
      ]),
    ),
  };
}
