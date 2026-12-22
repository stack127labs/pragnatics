// A website analytics connector's page (/p/SLUG/connectors/ID, Umami and GA4):
// the API's answers, their queries, and the small pure helpers the page uses
// (kept here so they can be tested without React). Every number comes from
// Pragnatics' own copy through its API; the page never calls Umami or Google.
//
//   GET /api/projects/ID/capabilities
//   GET /api/projects/ID/groups (whether the Pages card has a Groups tab)
//   GET /api/projects/ID/stats/overview|over-time|top?connector=ID&range=…&compare=…&filter=…
//
// Contract: docs/api.md, "Stats", "Raw days and totals days" and
// "What each connector can show".

import {
  type AnalyticsSearch,
  type CompareKey,
  FILTER_KEYS,
  type FilterKey,
  isToolCompare,
  type RangeKey,
  type StepKey,
  type ToolCompare,
} from "./analytics-search.ts";

export type {
  CapabilitiesAnswer,
  ConnectorCapabilities,
  CopyState,
  MetricKey,
  OverTimeAnswer,
  OverTimePoint,
  OverviewAnswer,
  Seam,
  StatsMeta,
  StatsNumbers,
  TopAnswer,
  TopRow,
} from "./analytics/answers.ts";
export { countedTip } from "./analytics/answers.ts";
export type { Compare, CompareTool } from "./analytics/compare.ts";
export {
  analyticsTools,
  compareOf,
  compareOff,
  compareOptions,
  compareTools,
  compareWith,
  sourceChange,
  sourceOf,
  toolCompare,
  toolIdOf,
} from "./analytics/compare.ts";
export type { HourGrid } from "./analytics/hours.ts";
export {
  daysZoneNote,
  heatLevel,
  hourGrid,
  hourLong,
  hourShort,
  WEEKDAYS,
  wallNow,
} from "./analytics/hours.ts";
export { copyNote, leftOutDetail, leftOutNote, PREPARING, timeLeft } from "./analytics/notes.ts";
export type { Better, Tone } from "./analytics/numbers.ts";
export {
  changeText,
  changeTone,
  compactNumber,
  duration,
  fullNumber,
  toneFor,
  visitorsText,
  visitsText,
} from "./analytics/numbers.ts";
export type { PageFilter, StatsRoute } from "./analytics/query.ts";
export {
  addFilters,
  addValue,
  capabilitiesQuery,
  filtersOf,
  setFilter,
  statsParams,
  statsQuery,
  withFilters,
  withoutEmpty,
} from "./analytics/query.ts";
export type { Change, StepOption } from "./analytics/range.ts";
export {
  customError,
  daysIn,
  PRESET,
  pickStep,
  rangeDays,
  rangeOf,
  stepOptions,
  withChoice,
} from "./analytics/range.ts";
export { axisLabel, daysSpan, localParts, pointTitle } from "./analytics/time-labels.ts";
export type { ListColumn } from "./analytics/top-lists.ts";
export {
  COLUMN_LABEL,
  canBreakdown,
  countryName,
  flag,
  listColumn,
  rowName,
  shareText,
} from "./analytics/top-lists.ts";
export type { GroupsAnswer } from "./page-groups.ts";
// Shared with the Page groups screens (lib/page-groups.ts).
export { groupsQuery } from "./page-groups.ts";
export type { AnalyticsSearch, CompareKey, FilterKey, RangeKey, StepKey, ToolCompare };
export { FILTER_KEYS, isToolCompare };
