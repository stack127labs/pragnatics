// The website analytics connector page's plain rules (routes/analytics/):
// which cards and tabs it has, which number each list shows, the Full list's
// columns and how its sort goes to the API, the filter chips, and the Quick
// glance tiles. No React here, so it is easy to test.

export type { CardDef, CardId, ListTab } from "./analytics-page/cards.ts";
export { cardDefs, FIELD_LABEL, tabUnavailable } from "./analytics-page/cards.ts";
export type { FieldContext, FieldGroup, FieldGroupId } from "./analytics-page/filters.ts";
export {
  applyFilterChanges,
  FIELD_GROUPS,
  FIELD_WHAT,
  fieldState,
  fieldsNote,
  filterValueName,
  groupOf,
  inKeyOrder,
  pickerScope,
} from "./analytics-page/filters.ts";
export {
  apiSort,
  defaultHidden,
  fullColumns,
  rowValues,
  SHOWN_COLUMNS,
} from "./analytics-page/full-list.ts";
export {
  glanceEmptyText,
  glanceKeys,
  glanceMetrics,
  groupDaysNote,
  groupTooLarge,
  isGlanceKey,
  NO_EARLIER_DATA,
  noEarlierNote,
  PER_PAGE_HINT,
  rangeStepsNote,
  visitorsEstimated,
  visitsEstimated,
  wholeDaysNote,
} from "./analytics-page/glance.ts";
export { earlierLabel, periodLine, rangeChange, rangeValue } from "./analytics-page/range.ts";
export type { ListBasis, ListValue, RowFilter } from "./analytics-page/rows.ts";
export {
  filterFieldsOf,
  filterLabel,
  filterValueOf,
  listableShare,
  listMetric,
  listName,
  listParams,
  listShareTotal,
  metricOrder,
  openingTab,
  pageHref,
  rowFilter,
  VALUE_LABEL,
} from "./analytics-page/rows.ts";
export type { FieldState } from "./filters.ts";
export { nextPageState } from "./full-list.ts";
