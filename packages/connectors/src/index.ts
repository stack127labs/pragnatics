// Pragnatics connectors: read data from an outside service (Umami, GA4, Search
// Console, Bing, GitHub, ad networks) and translate it into Pragnatics' own records. Nothing
// outside this package knows how a service answers, and
// connectors never touch the database.

import { PragnaticsError } from "@pragnatics/core";
import { isAdType } from "./ads/networks.ts";
import { type AnalyticsConnector, serviceTitle } from "./types.ts";
import type { UmamiAuth } from "./umami/client.ts";
import { type UmamiConfig, UmamiConnector } from "./umami/connector.ts";

export {
  AD_FINAL,
  AD_NETWORKS,
  type AdClientOptions,
  type AdFinal,
  type AdSettings,
  adSettings,
  adSiteId,
  createAdClient,
  isAdType,
} from "./ads/networks.ts";
export {
  AD_PAGE_LIMIT,
  AD_TYPES,
  type AdClient,
  type AdDay,
  type AdMetricsOutcome,
  type AdNetworkInfo,
  type AdPage,
  type AdReject,
  type AdSite,
  type AdType,
  addDay,
  chunks,
  decimal,
  eachDay,
  isoCurrency,
  pageLimitOf,
  type ReportLock,
} from "./ads/types.ts";
export {
  ADSENSE_API,
  ADSENSE_INFO,
  ADSENSE_MAX_ROWS,
  ADSENSE_SCOPES,
  type AdsenseAccount,
  AdsenseClient,
  type AdsenseConfig,
  adsenseConfig,
  adsenseError,
  adsenseRefreshToken,
  readReport,
} from "./adsense/client.ts";
export {
  BING_API,
  BING_LIMITS,
  BingClient,
  type BingClientOptions,
  type BingConfig,
  bingApiKey,
  bingConfig,
  PacedGate,
} from "./bing/client.ts";
export {
  BING_ISSUE_METHODS,
  type BingCrawlDay,
  type BingDay,
  type BingIssue,
  type BingIssueListKind,
  type BingPositionRow,
  type BingReject,
  type BingSite,
  type BingSitemap,
  type BingUrlInfo,
  type BingWeekRow,
  bingDate,
  stableJson,
  type Translated,
} from "./bing/translate.ts";
export {
  EZOIC_API,
  EZOIC_COLUMNS,
  EZOIC_INFO,
  EzoicClient,
  type EzoicConfig,
  ezoicConfig,
  readColumns,
  readDomains,
} from "./ezoic/client.ts";
export {
  FREESTAR_API,
  FREESTAR_INFO,
  FreestarClient,
  type FreestarConfig,
  freestarConfig,
} from "./freestar/client.ts";
export {
  BIGQUERY_API,
  BIGQUERY_MAX_BYTES,
  BIGQUERY_PAGE_ROWS,
  BIGQUERY_SCOPES,
  BigQueryAccessError,
  BigQueryClient,
  type BigQueryClientOptions,
  type BigQueryLink,
  type BigQueryPage,
  BigQueryTooBig,
  checkBigQuery,
  dayQuery,
  dayTable,
  exportDataset,
  lacksBatchFields,
  parseRows,
} from "./ga4/bigquery.ts";
export {
  GA4_BOOKKEEPING_PARAMS,
  GA4_REVENUE_EVENTS,
  GA4_VISIT_EVENTS,
  type Ga4ExportRow,
  type Ga4KeyEvent,
  type Ga4Skipped,
  translateExportRows,
  visitKey,
} from "./ga4/bigquery-translate.ts";
export {
  GA4_ADMIN_API,
  GA4_DATA_API,
  GA4_EARLIEST_DAY,
  GA4_LIMITS,
  GA4_MAX_SERVER_ERRORS,
  GA4_PERIOD_REPORTS,
  GA4_REPORTS,
  GA4_ROWS_PER_CALL,
  GA4_SCOPES,
  GA4_SPLIT_REGEX_MAX_CHARS,
  GA4_SPLIT_REGEX_MAX_EXPRESSIONS,
  Ga4Client,
  type Ga4ClientOptions,
  type Ga4Config,
  type Ga4PageOptions,
  type Ga4Period,
  type Ga4PeriodKind,
  type Ga4ReportName,
  type Ga4ReportOptions,
  ga4Budget,
  ga4Config,
  ga4Dimensions,
  ga4Error,
  ga4HourPieces,
  ga4Key,
  ga4MinuteFilter,
  ga4PeriodReport,
  ga4SplitQueryFilter,
  nextHour,
  nextPacificMidnight,
} from "./ga4/client.ts";
export { countryCode } from "./ga4/countries.ts";
export {
  type Ga4Property,
  type Ga4PropertySummary,
  type Ga4Quota,
  type Ga4Reject,
  type Ga4Report,
  type Ga4Row,
  ga4Date,
  THRESHOLDING_NOTE,
} from "./ga4/translate.ts";
export {
  GAM_API,
  GAM_INFO,
  GAM_REPORT_NAME,
  GamClient,
  type GamConfig,
  gamConfig,
  gamReportName,
} from "./gam/client.ts";
export {
  GITHUB_API,
  GITHUB_PAGE_SIZE,
  GithubClient,
  type GithubClientOptions,
  type GithubConfig,
  githubConfig,
  githubRepoName,
  githubToken,
  resetGithubBudgets,
  tokenExpiry,
} from "./github/client.ts";
export type {
  GithubAsset,
  GithubCodeFrequencyWeek,
  GithubCommit,
  GithubContributor,
  GithubDiscussion,
  GithubFork,
  GithubIssue,
  GithubPopularRow,
  GithubReject,
  GithubRelease,
  GithubRepo,
  GithubRun,
  GithubStar,
  GithubStarPage,
  GithubTrafficDay,
} from "./github/translate.ts";
export {
  GOOGLE_TOKEN_URL,
  GoogleAuth,
  type GoogleAuthOptions,
  parseServiceAccount,
  type ServiceAccountKey,
  signedAssertion,
} from "./google/auth.ts";
export {
  consentUrl,
  exchangeCode,
  GOOGLE_CONSENT_URL,
  GOOGLE_OAUTH_ENV,
  type GoogleOAuthClient,
  type GoogleOAuthOptions,
  GoogleUserAuth,
  googleOAuthClient,
  NO_OAUTH_CLIENT,
  oauthState,
  pkce,
} from "./google/oauth.ts";
export {
  GSC_API,
  GSC_BREAKDOWNS,
  GSC_LIMITS,
  GSC_ROWS_PER_CALL,
  GSC_ROWS_PER_DAY,
  GSC_SCOPES,
  GSC_SITE_HINT,
  GSC_TYPES,
  type GscBreakdown,
  GscClient,
  type GscClientOptions,
  type GscConfig,
  type GscDayRows,
  type GscType,
  gscAllows,
  gscConfig,
  gscError,
  gscKey,
  notGroupable,
} from "./gsc/client.ts";
export type {
  GscAnswer,
  GscDimension,
  GscInspection,
  GscReject,
  GscRow,
  GscSite,
  GscSitemap,
} from "./gsc/translate.ts";
export { BlockedAddress, checkedFetch, HttpError, NotJsonAnswer, retryAfterMs } from "./http.ts";
export {
  MEDIAVINE_API,
  MEDIAVINE_INFO,
  MediavineClient,
  type MediavineConfig,
  mediavineConfig,
} from "./mediavine/client.ts";
export {
  MAX_DAY_METRIC_REQUESTS,
  MAX_METRIC_REQUESTS,
  METRIC_PAGE_SIZE,
  type MetricScope,
  scopeContains,
  splitMetricScope,
} from "./metric-partition.ts";
export { MGID_API, MGID_INFO, MgidClient, type MgidConfig, mgidConfig } from "./mgid/client.ts";
export {
  RAPTIVE_API,
  RAPTIVE_INFO,
  RaptiveClient,
  type RaptiveConfig,
  raptiveConfig,
} from "./raptive/client.ts";
export {
  SOVRN_API,
  SOVRN_INFO,
  SovrnClient,
  type SovrnConfig,
  sovrnConfig,
} from "./sovrn/client.ts";
export {
  type AnalyticsConnector,
  CAMPAIGN_DAY_REQUESTS,
  CAMPAIGN_ROLLING_REQUESTS,
  CampaignBudgetExceeded,
  type ConnectorContext,
  ServiceFormatError,
  serviceName,
  serviceTitle,
} from "./types.ts";
export {
  isUmamiCloud,
  UMAMI_CLOUD_API,
  type UmamiAuth,
  UmamiClient,
  type UmamiWebsite,
} from "./umami/client.ts";
export {
  MAX_WINDOW_ROWS,
  type UmamiConfig,
  UmamiConnector,
  WindowTooLargeError,
} from "./umami/connector.ts";
export { translateEventData, translateEvents } from "./umami/translate.ts";

export const CONNECTOR_TYPES = [
  "umami",
  "bing",
  "gsc",
  "github",
  "ga4",
  "adsense",
  "mediavine",
  "ezoic",
  "raptive",
  "gam",
  "mgid",
  "sovrn",
  "freestar",
] as const;
export type ConnectorType = (typeof CONNECTOR_TYPES)[number];

/**
 * Builds a connector from its stored settings and decrypted secret.
 * `secret` is the decrypted JSON of one of its keys (`connector_credentials`).
 */
export function createConnector(
  type: string,
  config: Record<string, unknown>,
  secret: string | null,
): AnalyticsConnector {
  switch (type) {
    case "umami": {
      const c = config as Partial<UmamiConfig>;
      if (!c.baseUrl || !c.websiteId)
        throw new PragnaticsError("Umami connector needs baseUrl and websiteId");
      if (!secret) throw new PragnaticsError("Umami connector has no saved credentials");
      const auth = JSON.parse(secret) as UmamiAuth;
      return new UmamiConnector(
        {
          baseUrl: c.baseUrl,
          websiteId: c.websiteId,
          importEvents: c.importEvents ?? true,
          // Given by someone who isn't an admin: a public address only, checked on every connection.
          publicOnly: c.publicOnly === true,
        },
        auth,
      );
    }
    case "bing":
      // Bing is not an analytics connector: it has its own sync (packages/sync/src/bing.ts).
      throw new PragnaticsError(
        "Bing connectors sync with their own job: use pnpm cli sync --connector ID. Re-import and history copy are for Umami.",
      );
    case "gsc":
      // Search Console is not an analytics connector: it has its own sync (packages/sync/src/gsc.ts).
      throw new PragnaticsError(
        "Search Console connectors sync with their own job: use pnpm cli sync --connector ID. Re-import and history copy are for Umami.",
      );
    case "ga4":
      // GA4 stores GA4's own daily numbers with its own sync (packages/sync/src/ga4.ts).
      throw new PragnaticsError(
        "GA4 connectors sync with their own job: use pnpm cli sync --connector ID. Re-import and history copy are for Umami.",
      );
    case "github":
      // GitHub is not an analytics connector: it has its own sync (packages/sync/src/github.ts).
      throw new PragnaticsError(
        "GitHub connectors sync with their own job: use pnpm cli sync --connector ID. Re-import and history copy are for Umami.",
      );
    default:
      // Ad networks are not analytics connectors: they have their own sync (packages/sync/src/ads.ts).
      if (isAdType(type))
        throw new PragnaticsError(
          `${serviceTitle(type)} connectors sync with their own job: use pnpm cli sync --connector ID. Re-import and history copy are for Umami.`,
        );
      throw new PragnaticsError(`Unknown connector type "${type}"`);
  }
}
