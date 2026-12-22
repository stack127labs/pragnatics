// The overview: the numbers of a range, with the compared period and the change.

import { sql } from "drizzle-orm";
import { answerable, joinOverview, mixedOverview } from "../mixed.ts";
import { totalsOverview } from "../totals.ts";
import { change, type Overview, unknownNumbers } from "./answer.ts";
import { firstDataMarks } from "./first-data.ts";
import { lateMarks, lateOverview } from "./late.ts";
import { prepareMetricFilters } from "./metric-pages.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { count, metrics } from "./raw-counts.ts";
import { meta, resolve } from "./resolve.ts";
import { pick, route, separateCompare } from "./route.ts";

/** The headline numbers for a range, with the compared period when asked. */
export async function overview(s0: StatsStores, q: StatsQuery): Promise<Overview> {
  const s =
    s0.sharedPicked && s0.sharedMeta
      ? s0
      : {
          ...s0,
          sharedPicked: s0.sharedPicked ?? new Map(),
          sharedMeta: s0.sharedMeta ?? new Map(),
        };
  const answer = await overviewOf(s, q);
  const [first, late] = await Promise.all([
    firstDataMarks(s, q, answer.meta),
    lateMarks(s, q, answer.meta),
  ]);
  if (first.none) answer.current = unknownNumbers(answer.current);
  if ((first.noData || first.none) && answer.previous)
    answer.previous = unknownNumbers(answer.previous);
  // A compared period with data on only some of its days: its numbers stay,
  // but a change against it would be a made-up jump ("↑1,874%").
  if ((first.noData || first.partial || first.none) && answer.change)
    answer.change = unknownNumbers(answer.change);
  lateOverview(late, answer, first);
  return answer;
}

async function overviewOf(s: StatsStores, q0: StatsQuery): Promise<Overview> {
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const before0 = separateCompare(q0, picked, way0);
  const { q, way, before } = await prepareMetricFilters(s, q0, picked, way0, before0);
  if (before) {
    const [now, was] = await Promise.all([
      overview(s, { ...q, compare: "none" }),
      answerable(() => overview(s, before)),
    ]);
    return joinOverview(now, was);
  }
  if (way.days === "mixed") return mixedOverview(s, q, way.split, picked);
  if (way.days === "totals") return (await totalsOverview(s, q, way.totals)) as Overview;
  const r = await resolve(s, q, picked);
  const [rows, m] = await Promise.all([
    count(s, r, q.filters ?? [], {
      views: sql`null::text`,
      events: { key: sql`null::text` },
    }),
    meta(s, r),
  ]);
  const current = metrics(
    rows.find((x) => x.period === 0),
    r.has,
  );
  const result: Overview = { meta: m, current };
  if (r.prev) {
    result.previous = metrics(
      rows.find((x) => x.period === 1),
      r.has,
    );
    result.change = change(current, result.previous);
  }
  return result;
}
