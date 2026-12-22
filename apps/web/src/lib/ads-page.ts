// An ad network connector's page rules (routes/ads/), kept apart so they can
// be tested: money as people read it, the address to the API's query, which
// connectors the page shows (this one, or every ad connector together), the
// Quick glance tiles and their series, the Pages table's cells, the "no
// data" line and the notes.
//
// Revenue comes as exact decimal text in the network's currency ("1234.5678"
// USD) and is never converted: it is written with Intl.NumberFormat from that
// text, so no rounding error of a float can change a cent. RPM is revenue per
// 1,000 of the network's own pageviews; Pragnatics RPM per 1,000 of the
// site's own pageviews (the project's primary analytics connector). Days are
// each network's own days. Connectors in different currencies are never added
// up: the combined view is offered only when they share one.

export type { AdsGlanceInput } from "./ads-page/glance.ts";
export { ADS_METRICS, adsMetrics, impressionsLabel, lateDays, lateOf } from "./ads-page/glance.ts";
export {
  APPROXIMATE_HINT,
  averagedHint,
  isAveraged,
  metricNumber,
  metricText,
  metricTitle,
  UNKNOWN_HINT,
} from "./ads-page/metric-text.ts";
export { money, moneyAxis, moneyNumber } from "./ads-page/money.ts";
export type { MoreGroup, MoreMetric } from "./ads-page/more-numbers.ts";
export { MORE_GROUPS, mergeMetrics, moreMetrics, pageRowCells } from "./ads-page/more-numbers.ts";
export {
  adsPeriodTip,
  comesLate,
  currencyMixedText,
  footNotes,
  freshNote,
  incompleteNote,
  mixedText,
  newestText,
  noDataText,
  pendingNote,
  rangeMixedText,
} from "./ads-page/notes.ts";
export type { PageColumn } from "./ads-page/page-columns.ts";
export {
  COLUMNS_KEY,
  columnsKeyOf,
  defaultPageColumns,
  FIXED_COLUMN,
  pageColumnOptions,
  readPageColumns,
  savedPageColumns,
  savePageColumns,
  shownPageColumns,
  togglePageColumn,
} from "./ads-page/page-columns.ts";
export {
  AT_LEAST_PAGES,
  cellsOf,
  PAGE_SIZE,
  pageCells,
  pagerText,
  pagesNote,
  partCells,
  perDayOnlyNote,
  perDayOnlyText,
  typesOf,
} from "./ads-page/pages-table.ts";
export type {
  AdsConnectorMeta,
  AdsConnectorTotals,
  AdsDayPoint,
  AdsMeta,
  AdsMetricId,
  AdsMetricMeta,
  AdsMetricUnit,
  AdsNumbers,
  AdsPageAnswer,
  AdsPageRow,
  AdsPagesAnswer,
  AdsPeriod,
  AdsTotalsAnswer,
} from "./ads-page/types.ts";
export type { AdsView } from "./ads-page/view.ts";
export {
  ADS_PRESETS,
  ALL,
  adsFilters,
  adsParams,
  combinedBlocked,
  forConnector,
  pageOf,
  tileIds,
  viewOf,
  viewOptions,
  withAll,
  withPage,
} from "./ads-page/view.ts";

export { lastOf, periodLine as adsPeriodLine } from "./search-numbers.ts";
