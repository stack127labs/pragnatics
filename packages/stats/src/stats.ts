// The stats layer's questions: overview, over time, top lists, detail and
// events. Everything is counted from raw rows, the same way the daily checks
// count (see packages/core/src/day-metrics.ts), so the numbers match Umami.
// Postgres answers the project's settings and the copy state; the counting
// itself runs on the counting copy (DuckDB, packages/analytics), which reads
// the same rows in a compact form.
//
// Every answer comes from one website analytics connector: the one asked for
// (`connector`), else the project's primary.
// Numbers from two connectors are never added up: they count differently.
//
// One path for every connector: a connector's
// days are raw (one row per pageview, counted here) or totals (one row per
// day, answered by totals.ts with the same answer shape). The counting copy's
// profile says which; the stats layer never asks which connector it reads.
//
// Counting rules for raw days, per visit and visitor pair (an Umami visit can
// span several sessions): pageviews in the range, visit time is from its first
// to last pageview, and a bounce is a visit that is not engaged (Pragnatics' rule:
// 10 seconds or more, 2 pageviews or more, or a key event; visits.engaged).

export type {
  Change,
  Meta,
  MetricName,
  Metrics,
  OtherWindow,
  OverTime,
  Overview,
} from "./stats/answer.ts";
export { change, unknownNumbers } from "./stats/answer.ts";
export type { Breakdown, TopList, TopQuery, TopRow } from "./stats/breakdowns.ts";
export { BREAKDOWNS, checkRawHaving } from "./stats/breakdowns.ts";
export type { DetailQuery } from "./stats/detail.ts";
export { detail } from "./stats/detail.ts";
export type { KeyEventsQuery } from "./stats/events.ts";
export { eventProperties, keyEvents } from "./stats/events.ts";
export {
  dataInUntil,
  dataSpanOf,
  firstDataDayOf,
  NO_DATA_BEFORE,
  noDataBeforeNote,
  partlyCoveredNote,
  rawCovers,
} from "./stats/first-data.ts";
export { batchRawGroupSeries } from "./stats/group-series.ts";
export { lateRows, pageGapsOf } from "./stats/late.ts";
export { resolveMetricPages } from "./stats/metric-pages.ts";
export { overTime } from "./stats/over-time.ts";
export { overview } from "./stats/overview.ts";
export { listProjects } from "./stats/projects.ts";
export type { StatsQuery, StatsStores } from "./stats/question.ts";
export { allTimeFirstDay, firstRawAt } from "./stats/resolve.ts";
export { daysOf } from "./stats/route.ts";
export { markIncomplete } from "./stats/steps.ts";
export type { RankSource } from "./stats/top.ts";
export { partRankSource, top, topList } from "./stats/top.ts";
