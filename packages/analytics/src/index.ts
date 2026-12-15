// The counting copy: Parquet files that DuckDB counts in well under a second,
// kept in step with Postgres.

export { type DuckSettings, duckSettings } from "./duck.ts";
export { checkCopyFolder } from "./folder-check.ts";
export { analyticsDir, LAYOUT_VERSION, TABLES, TOTALS_NUMBERS } from "./layout.ts";
export { type CopyProfile, computeProfile, type TotalsNumber } from "./profile.ts";
export {
  AnalyticsEngine,
  CountingCopyNotReady,
  type ExtraTable,
  type QueryOptions,
} from "./reader.ts";
export {
  analyticsReady,
  analyticsWaiting,
  dropChunkedParts,
  markAllAnalytics,
  type RefreshOptions,
  type RefreshResult,
  refreshAllAnalytics,
  refreshAnalytics,
} from "./writer.ts";
