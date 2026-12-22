// Thin client for the Google Analytics Data API (v1beta) and, when it is
// turned on, the Admin API (v1beta). Read-only.
//
// Signs in with the same service account key as Search Console
// (../google/auth.ts). The access token travels in a header, never in a URL,
// and never reaches a log or an error.
//
// GA4 limits work by tokens per property (checked 2026-11-24: 200,000 a day,
// 40,000 an hour, 14,000 an hour per Google project; Analytics 360 ten times
// more) and server errors (10 an hour, then Google blocks the project for the
// property). So the client sends one request at a time, reads what is left
// after every answer (returnPropertyQuota), refuses further calls once 10% or
// less is left until the budget resets, and stops after 3 server errors with
// an hour's pause.

export type { Ga4Config } from "./client/config.ts";
export { GA4_LIMITS, ga4Config, ga4Key } from "./client/config.ts";
export type { Ga4ClientOptions } from "./client/ga4-client.ts";
export { GA4_ADMIN_API, GA4_DATA_API, GA4_SCOPES, Ga4Client } from "./client/ga4-client.ts";
export {
  GA4_MAX_SERVER_ERRORS,
  ga4Budget,
  ga4Error,
  nextHour,
  nextPacificMidnight,
} from "./client/quota.ts";
export type {
  Ga4PageOptions,
  Ga4Period,
  Ga4PeriodKind,
  Ga4ReportName,
  Ga4ReportOptions,
} from "./client/reports.ts";
export {
  GA4_EARLIEST_DAY,
  GA4_PERIOD_REPORTS,
  GA4_REPORTS,
  GA4_ROWS_PER_CALL,
  GA4_SPLIT_REGEX_MAX_CHARS,
  GA4_SPLIT_REGEX_MAX_EXPRESSIONS,
  ga4Dimensions,
  ga4HourPieces,
  ga4MinuteFilter,
  ga4PeriodReport,
  ga4SplitQueryFilter,
} from "./client/reports.ts";
