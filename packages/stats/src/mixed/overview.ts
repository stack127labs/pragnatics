// The overview of a range with both raw and totals days.
import {
  overview as anyOverview,
  type Meta,
  type Metrics,
  type Overview,
  type StatsQuery,
  type StatsStores,
} from "../stats.ts";
import { type TotalsMetrics, visitsRanged } from "../totals.ts";
import { addAll, noRevenue } from "./add-parts.ts";
import { answerParts, oks, partQuery } from "./answer-parts.ts";
import { mixedMeta } from "./meta.ts";
import type { Split } from "./split-range.ts";
import { type Picked, wholeVisitors } from "./whole-visitors.ts";

// ---------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------

export async function mixedOverview(
  s: StatsStores,
  q: StatsQuery,
  split: Split,
  picked?: Picked,
): Promise<Overview> {
  // Parts never ask the connector for their own visitors: the whole range is
  // asked once below (a part's number would be thrown away).
  const parts = { ...s, rangeVisitors: undefined };
  const answers = await answerParts(split, (p) => anyOverview(parts, partQuery(q, p)));
  const { meta, clash } = mixedMeta(split, answers);
  const current = addAll(oks(answers).map((a) => a.current)) as Metrics;
  // Parts that could not answer (a filter totals days lack) leave days out:
  // then no number for the whole range fits the other numbers. Hours left out
  // at the range's edges (two time zones) do not stop it: the note says which
  // days GA4's number covers.
  if (
    picked &&
    q.metricPages === undefined &&
    (current.visitors === null || visitsRanged(current as unknown as TotalsMetrics)) &&
    !meta.parts?.some((p) => p.unavailable)
  ) {
    meta.notes ??= [];
    await wholeVisitors(s, q, split, picked, current, meta as Meta & { notes: string[] });
  }
  return { meta, current: noRevenue(current, clash) };
}
