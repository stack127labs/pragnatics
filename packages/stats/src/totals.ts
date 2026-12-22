// Answers for totals days: days a connector gives only as counts per day, not
// one row per pageview.
// Read only from the counting copy (DuckDB) of the totals tables, like raw
// days. Nothing here knows which connector it reads: the copy's profile says
// which breakdowns and numbers exist.
//
// Totals are counted numbers per day, not single visits, so:
// - Visitors are never added up. `visitors` is exact for one day, a stored
//   week (ISO weeks; months raw retention saved keep weeks of the week start
//   their project used then) or a calendar month (the connector's own numbers: totals_days and
//   totals_period_visitors). For other ranges the overview asks the connector
//   for its own number of the range (range-visitors.ts); only when it cannot
//   answer is visitors null, with the range the stored numbers allow
//   (visitorsAtLeast, visitorsAtMost).
// - A filter or breakdown is answered only from a stored breakdown that has
//   all its fields. Anything else gets a clear message instead of wrong numbers.
// - Numbers a breakdown does not have are null, and meta.notes says why.
// - A page or event row counts every visit that had that page or event, so
//   rows of several pages (a page group, a page prefix) or events together
//   count a visit once per row: their visits are at least and at most, and
//   the numbers made from visits are null.
// - Days are the project's days when the connector has hours of its days
//   (hours.ts): a connector day the range or
//   a chart step cuts counts its hours inside; days without hours yet are the
//   connector's own days, in its time zone, as before.

export { askedSteps, askRange, exactVisits, visitsRanged, windowAsk } from "./totals/asked.ts";
export type { Breakdown } from "./totals/breakdowns.ts";
export {
  BREAKDOWNS,
  cannotAnswerError,
  cannotPlain,
  dailyTotalsName,
  FIELD_WORDS,
  kindFor,
  storedBreakdowns,
} from "./totals/breakdowns.ts";
export { totalsDetail, totalsEventProperties, withChartNotes } from "./totals/detail.ts";
export { totalsKeyEvents } from "./totals/key-events.ts";
export type { TotalsMeta } from "./totals/meta.ts";
export { hourNotes, otherWindowOf, whoseZone } from "./totals/meta.ts";
export type { TotalsMetrics } from "./totals/metrics.ts";
export { countedSteps, pagesBlanked } from "./totals/metrics.ts";
export { TOTALS_NOTES } from "./totals/notes.ts";
export { firstInstantOf, notSentYet, stepCuts, totalsOverTime } from "./totals/over-time.ts";
export { totalsOverview } from "./totals/overview.ts";
export { connectorZoneOn, totalsCurrency, zoneChangeNotes } from "./totals/property-changes.ts";
export type { Totals } from "./totals/question.ts";
export { connectorTimeZone, retentionKeptFrom, totalsDaysAre } from "./totals/question.ts";
export { totalsMatchingPages, totalsRankSource } from "./totals/rank.ts";
export { resolveTotals } from "./totals/resolve.ts";
export { coverOf, cutDays, planOf } from "./totals/rows.ts";
export type { TotalsTopQuery } from "./totals/top.ts";
export { RANK_TRIES, totalsTop } from "./totals/top.ts";
export { storedPeriodVisitors, usersOf } from "./totals/visitors.ts";
