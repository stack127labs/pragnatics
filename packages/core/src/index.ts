// Pragnatics core: business logic shared by the API, MCP, CLI, worker and clients.

export const PRAGNATICS_VERSION = "0.1.0-alpha.0";

export type ReleaseChannel = "alpha" | "beta" | "stable";
export const RELEASE_CHANNEL: ReleaseChannel = "alpha";

export {
  AD_BASE_METRICS,
  AD_METRIC_KEYS,
  AD_METRIC_TRIES,
  AD_METRICS,
  AD_METRICS_VERSION,
  AD_STORED_KEYS,
  type AdBaseMetric,
  type AdMetricDef,
  type AdMetricKey,
  type AdMetricUnit,
  type AdMetricValues,
  type AdStoredKey,
} from "./ad-metrics.ts";
export { buildVersion } from "./build.ts";
export { minorDigits } from "./currency.ts";
export { compareDayMetrics, deferredCampaigns } from "./day-metrics.ts";
export { PragnaticsError } from "./errors.ts";
export {
  countPendingPropertyEvents,
  type IngestCounts,
  type IngestTarget,
  ingestBatch,
  ingestEventProperties,
  pendingPropertyEvents,
} from "./ingest.ts";
export { privateAddress, privateCheckedLookup, type Resolve, systemResolve } from "./net.ts";
export {
  adPageKey,
  buildPageKey,
  canonicalPath,
  caseVariants,
  DEFAULT_PAGE_KEY_SETTINGS,
  keptParamNames,
  normalizeHost,
  type PageKeyResult,
  type PageKeySettings,
  pageKeyOf,
  pathRuleValue,
  searchSpellings,
  storedPageKey,
} from "./page-key.ts";
export {
  ProjectSettingInvalid,
  projectRawKeepMonths,
  projectSlugBase,
  projectTimeZone,
  projectWeekStart,
  RAW_KEEP_MONTHS,
  romanise,
} from "./projects.ts";
export * from "./records.ts";
export { decryptSecret, encryptSecret } from "./secrets.ts";
export * from "./tag/index.ts";
export { canonicalTimeZone, sameTimeZone, timeZoneSpellings } from "./time-zone.ts";
export { backfillVisitSummaries, refreshVisitSummaries } from "./visit-summary.ts";
