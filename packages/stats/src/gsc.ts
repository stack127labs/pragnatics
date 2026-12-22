// Google Search Console answers, read only from Pragnatics' own Search Console
// tables (never from Google while someone is reading).
//
// Every answer says what Google leaves out: rare (hidden) queries, the
// 50,000-row cap, days still being processed, and that dates are Pacific
// Time. Positions are averaged weighted by impressions, never as an average
// of averages. Pages are matched with the project's primary analytics connector
// by page key, so visits show next to clicks.
//
// Ranges: presets end at Search Console's newest day, fresh days included
// (as Search Console's own Performance report does), see delayedRange. Fresh
// days are listed in meta.freshDays and flagged in the days series.
//
// Filters: Google's stored breakdowns are one dimension each (pages,
// countries, devices), so one dimension can be filtered at a time. A page
// group is a set of pages, so `page` and `group` are both the page dimension
// and go together. Totals take any one dimension; pages, over-time (days) and
// queries take page and group; countries take country; devices take device.
// Anything else is a GscFilterUnavailable (HTTP 400 with a code).

export type { GscBreakdownName, GscBreakdownQuery } from "./gsc/breakdowns.ts";
export { gscAppearance, gscBranded, gscCountries, gscDevices } from "./gsc/breakdowns.ts";
export type { GscFilterField, GscFilterFieldInfo } from "./gsc/filter-fields.ts";
export {
  GSC_FILTER_FIELDS,
  GscFilterUnavailable,
  gscFieldState,
  gscFilterFields,
} from "./gsc/filter-fields.ts";
export type { GscAttention, GscIndexStatus, GscInspectionState } from "./gsc/index-status.ts";
export {
  GSC_ATTENTION,
  GSC_INDEX_STATUSES,
  gscAttention,
  gscIndexStatus,
  gscPageKeyStatuses,
} from "./gsc/index-status.ts";
export type { GscInspectionQuery } from "./gsc/inspection.ts";
export { GSC_INSPECTION_SORTS, gscInspectionSummary, gscUrlInspection } from "./gsc/inspection.ts";
export type { GscPagesQuery } from "./gsc/pages.ts";
export { GSC_PAGE_SORTS, gscPageQueries, gscPages } from "./gsc/pages.ts";
export { gscQueries, gscQueryPages } from "./gsc/queries.ts";
export type { GscMeta, GscPeriod, GscQuery } from "./gsc/question.ts";
export { GSC_NOTES, GSC_PAGE_NOTES, GSC_SEARCH_TYPES } from "./gsc/question.ts";
export { gscSitemaps } from "./gsc/sitemaps.ts";
export type { GscDayPoint, GscNumbers } from "./gsc/totals.ts";
export { gscOverTime, gscTotals, withOffset } from "./gsc/totals.ts";
