// GA4's own visitors for an exact range of its days. Visitors cannot be added up across days, so for a range that
// is not one day, ISO week or month Pragnatics asks GA4 itself: one small
// report (no dimension, activeUsers, or totalUsers for events, as the daily
// breakdowns use) with the question's filters as GA4's dimension filter.
// The same report asks `sessions`: the visits that had a matching page (or
// event), each once, which the stored rows of several pages (or events)
// cannot add up either. With a page or page group filter both count only
// page_view events (PAGE_VIEWS), as raw days count visitors and visits from
// pageviews.
//
// - Answers are kept in totals_range_visitors, by connector, range and
//   question (a hash of the filter and metric sent).
// - Fresh: an answer whose every day was final when read (older than GA4's
//   48 hours of changes: the same rule as totals_day_state.final) is kept for
//   good; any other answer is used only while it was read after the daily
//   job (sync_state ga4_daily, every recent day) and after the latest write
//   of each of its days that could still change then (totals_days.read_at:
//   the daily job, and the today job's yesterday and today in the
//   property's time zone, every 15 minutes): freshAnswer.
// - The sync asks the presets the app and the MCP offer ahead, after each
//   daily job, and the presets that hold yesterday or today after each today
//   job (askRangeVisitorsAhead). Other ranges and filters are asked when
//   someone reads them, with a short timeout (ga4RangeVisitors).
// - Chart steps (ga4RangeVisitors().steps): every day, ISO week or month of a
//   chart in one report with GA4's time dimension (date, isoYearIsoWeek,
//   yearMonth), the edge steps cut to the range's days as GA4 cuts them. Each
//   step is kept as the answer for its days, so it is the same row a range
//   of those days would keep.
// - Quota: range asks stop while half or less of any GA4 token budget of the
//   property is left (daily, hourly, hourly per Google project), so they can
//   never use the half the sync needs; the sync's own client stops at 10%.
// - When GA4 cannot answer (timeout, no key, refused key, quota, a filter GA4
//   cannot express, a question GA4 does not accept: HTTP 400), the caller
//   gets the reason and keeps the range from the stored days. An answer kept
//   earlier that is no longer fresh never stands in: GA4 may have changed
//   those days since, so it is not exact any more. Nothing here throws.
// - Except a page group's long ranges (LONG_RANGE_DAYS or more) and its ISO
//   week and month chart steps: an answer counted within LONG_KEPT_MS stands
//   in, as GA4's count at that time (`countedAt`), when today's data has
//   moved on since: the same question (the group's rules, its key) and the
//   same days (a new project day is a new range, never this answer).
// - A read waits at most its time limit; its ask goes on in the background
//   (RANGE_BACKGROUND_MS) and keeps GA4's answer for the next read.
// - Exact hours: when the project's days are
//   not the property's, an ask carries the exact instants (`window`). GA4 is
//   asked for the property's whole days that hold them, with the hours and
//   minutes outside left out by a dimension filter: notExpression(orGroup of
//   inListFilter on dateHour, for whole hours, and on dateHourMinute, for the
//   minutes of an hour cut by the window). inListFilter, not betweenFilter:
//   GA4 documents betweenFilter for numbers only. The window is part of the
//   question's hash, so each window keeps its own answer. Chart steps with
//   windows are asked one question per step, 5 to a batchRunReports request,
//   at most STEP_WINDOWS_MAX steps a read (the rest keep their range).

export type { AheadRange } from "./ga4-range-visitors/ahead.ts";
export {
  aheadRanges,
  askRangeVisitorsAhead,
  hourDays,
  staleSitePeriods,
  storedExactly,
} from "./ga4-range-visitors/ahead.ts";
export type {
  RangeFilter,
  RangeVisitorsAnswer,
  RangeVisitorsAsk,
  StepKind,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./ga4-range-visitors/ask.ts";
export {
  GA4_REGEX_MAX_CHARS,
  GA4_REGEX_MAX_EXPRESSIONS,
  GA4_REGEX_MAX_TOTAL_CHARS,
  GROUP_TOO_LARGE,
  groupOnly,
  LEFT_OUT_MS,
  LONG_KEPT_MS,
  LONG_RANGE_DAYS,
  lowBudget,
  NOT_ISO_WEEKS,
  RANGE_AHEAD_MAX,
  RANGE_BACKGROUND_MS,
  RANGE_BUDGET_SHARE,
  RANGE_TIMEOUT_MS,
  STEP_WINDOWS_MAX,
} from "./ga4-range-visitors/ask.ts";
export { hourFilter, windowed } from "./ga4-range-visitors/exact-hours.ts";
export { GA4_FILTER_DIMENSIONS, PAGE_VIEWS, regexSize } from "./ga4-range-visitors/filter.ts";
export type { Kept } from "./ga4-range-visitors/kept.ts";
export {
  freshAnswer,
  keep,
  keptAnswer,
  OPEN_DAYS,
  settledRange,
} from "./ga4-range-visitors/kept.ts";
export { pageKeyPattern, regexParts, spellings } from "./ga4-range-visitors/page-pattern.ts";
export type { RangeQuestion } from "./ga4-range-visitors/question.ts";
export { rangeQuestion } from "./ga4-range-visitors/question.ts";
export type { RangeVisitorsOptions } from "./ga4-range-visitors/read.ts";
export { ga4RangeVisitors } from "./ga4-range-visitors/read.ts";
export type { Span } from "./ga4-range-visitors/steps.ts";
export {
  keepSteps,
  keptAnswers,
  keptReads,
  STEP_DIMENSIONS,
  stepSpan,
  stepStart,
} from "./ga4-range-visitors/steps.ts";
