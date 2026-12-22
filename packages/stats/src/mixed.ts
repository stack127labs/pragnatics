// Ranges with both kinds of days.
// A connector's day is raw (its export copied whole) or totals (the connector's own
// totals per day), decided per day: the counting copy's profile lists the
// days copied whole (committed on the connector config); they are raw and
// every other day is totals. A range is cut
// into runs of one kind (parts); each part is answered on its own, by the
// totals or raw path, and the parts are put together:
//
// - Numbers that can be added (visits, pageviews, events, engaged visits, new
//   visitors, key events, revenue) are added; rates and averages are worked
//   out again from the sums.
// - Visitors are never added (the same person can be in two parts). The
//   overview's visitors are the connector's own number for the whole range:
//   a stored ISO week or month (the connector stores them over raw days too),
//   else asked from the connector for the range (range-visitors.ts). Only when
//   it cannot answer (and for top list rows) is visitors null, with
//   visitorsAtLeast the biggest part and visitorsAtMost the sum. Chart steps
//   in two parts that are a whole ISO week or month use the stored number;
//   other chart steps with totals days are asked from the connector, all in
//   one question over the whole range (steps on raw days only keep their
//   exact count).
// - Revenue in different currencies is never added: it is null, and a note
//   names the currencies.
// - A filter or breakdown a totals part cannot answer does not fail the
//   question: the answer covers the other days, and meta.unavailable says
//   which days are missing and why.
// - Time zones: a totals day is the connector's day, [00:00, next 00:00) in the
//   connector's time zone. A raw part reads the exact instants between: from the
//   end of the totals day before it (or the range's start in the project's
//   time zone) to the start of the totals day after it (or the range's end).
//   No hour is counted twice or lost where the parts meet.
// - At the range's edges the project's day and the connector's day can differ
//   (Asia/Kolkata and America/New_York). Raw rows are complete only within
//   the copied days' own hours, so a raw part never reads hours of a
//   connector day that is not copied whole: it stops at the copied days' own
//   start or end, and meta.notes and meta.unavailable name the hours left out
//   (a totals day cannot be split into hours). `rawEdges` works this out,
//   for raw parts here and for plain raw ranges in stats.ts.
// - When the connector has hours of its totals days and its days are not the project's, the range is cut by the
//   connector's days instead (hourParts): each run of raw or totals days
//   reads its exact instants inside the range, a totals run through its
//   hours (`totalsBounds`), so nothing is left out where the kinds meet or
//   at the range's edges.
//
// A compared period is answered the same way, on its own (`separateCompare`
// in stats.ts), when its days are of another kind than the asked range's.

export { addParts, currencyNote } from "./mixed/add-parts.ts";
export { answerable, spanText } from "./mixed/answer-parts.ts";
export { joinOverTime, joinOverview, joinTop } from "./mixed/compared.ts";
export { mixedEventProperties, mixedKeyEvents } from "./mixed/events.ts";
export { mixedOverTime } from "./mixed/over-time.ts";
export { mixedOverview } from "./mixed/overview.ts";
export type { DayStart, LeftOut, Part, Split } from "./mixed/split-range.ts";
export {
  askedRange,
  firstDataDay,
  leftOutMeta,
  rawEdges,
  splitRange,
} from "./mixed/split-range.ts";
export { mixedMatchingPages, mixedTop } from "./mixed/top.ts";
export type { Picked } from "./mixed/whole-visitors.ts";
