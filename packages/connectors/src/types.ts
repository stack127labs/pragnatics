import type {
  CheckBreakdown,
  EventPropertyRecord,
  RawBatch,
  RejectedRecord,
  Totals,
} from "@pragnatics/core";
import { PragnaticsError } from "@pragnatics/core";
import type { MetricScope } from "./metric-partition.ts";

/**
 * The service a connector reads (Umami, GA4, Search Console, Bing, GitHub, an ad network)
 * answered in a shape this version of Pragnatics does not understand (for example
 * after that service updated). It will not fix itself, so it fails at once.
 */
export class ServiceFormatError extends PragnaticsError {
  constructor(message: string) {
    super(message);
    this.name = "ServiceFormatError";
  }
}

const SERVICE_NAMES: Record<string, string> = {
  umami: "Umami",
  ga4: "GA4",
  gsc: "Search Console",
  bing: "Bing",
  github: "GitHub",
  pragnatics: "Pragnatics",
  adsense: "AdSense",
  mediavine: "Mediavine",
  ezoic: "Ezoic",
  raptive: "Raptive",
  gam: "Ad Manager",
  mgid: "MGID",
  sovrn: "Sovrn",
  freestar: "Freestar",
};

/**
 * The name of the service a connector type reads, for messages people see
 * ("Umami refused the key"). Unknown types get "the connector".
 */
export function serviceName(type: string): string {
  return SERVICE_NAMES[type] ?? "the connector";
}

const SERVICE_TITLES: Record<string, string> = {
  umami: "Umami",
  ga4: "Google Analytics 4",
  gsc: "Google Search Console",
  bing: "Bing Webmaster Tools",
  github: "GitHub",
  pragnatics: "Pragnatics",
  adsense: "Google AdSense",
  mediavine: "Mediavine",
  ezoic: "Ezoic",
  raptive: "Raptive",
  gam: "Google Ad Manager",
  mgid: "MGID",
  sovrn: "Sovrn",
  freestar: "Freestar",
};

/**
 * The service's full name, for setup messages in the app and the API
 * ("Google Search Console refused this key"). Unknown types get "the connector".
 */
export function serviceTitle(type: string): string {
  return SERVICE_TITLES[type] ?? "the connector";
}

/** Shared limits for every call a connector makes. */
export interface ConnectorContext {
  /** Stop work and fail once this time has passed. */
  signal?: AbortSignal;
  /** Reports transient HTTP trouble even when a retry succeeds. */
  onRetry?: (retryAfter: number | null) => void;
  recoverCampaigns?: boolean;
  /** Charge a new automatic campaign lookup before sending it. */
  reserveCampaignRequest?: (days: readonly string[]) => Promise<void>;
  windowWork?: {
    load<T>(key: string): Promise<T | undefined>;
    save(key: string, value: unknown, forgetPrefix?: string): Promise<void>;
  };
}

/**
 * What every analytics connector must do. Connectors only read from the
 * service they connect to and translate into Pragnatics' records. They never touch the database.
 */
export interface AnalyticsConnector {
  readonly type: string;
  readonly requestCount?: number;
  readonly cooldownRemainingMs?: number;

  /** Refuses service versions whose raw API lacks fields required by Pragnatics. */
  assertSupported?(ctx?: ConnectorContext): Promise<void>;

  /** Earliest time the service has data for, or null when it has none. */
  dataStart(ctx?: ConnectorContext): Promise<Date | null>;

  /** All raw data in the window [from, to). Splits the window itself when needed. */
  readWindow(
    from: Date,
    to: Date,
    ctx?: ConnectorContext,
  ): Promise<RawBatch & { requests: number }>;

  /**
   * Properties of one event, by the service's event ID. Properties that cannot
   * be read are returned in `rejected` instead of failing the event.
   */
  readEventProperties(
    sourceEventId: string,
    ctx?: ConnectorContext,
  ): Promise<{ properties: EventPropertyRecord[]; rejected: RejectedRecord[] }>;

  /** The service's breakdowns, read in bounded pages for an exact comparison. */
  readonly checkBreakdowns?: readonly CheckBreakdown[];
  readBreakdown?(
    metric: CheckBreakdown,
    from: Date,
    to: Date,
    scope: MetricScope,
    ctx?: ConnectorContext,
  ): Promise<{ value: string; count: number }[]>;

  readTotals(from: Date, to: Date, ctx?: ConnectorContext): Promise<Totals>;
}

/** Hard budget for extra work to map clipped campaign tags back to events. */
export const CAMPAIGN_WINDOW_REQUESTS = 40;
export const CAMPAIGN_DAY_REQUESTS = 80;
export const CAMPAIGN_ROLLING_REQUESTS = 120;

export class CampaignBudgetExceeded extends PragnaticsError {
  constructor(reason: string) {
    super(reason);
    this.name = "CampaignBudgetExceeded";
  }
}
