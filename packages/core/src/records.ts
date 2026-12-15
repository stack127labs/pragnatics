// Pragnatics-shaped raw records that connectors produce. Connectors only translate
// the data of the service they read into these shapes; they never touch the database.
// Everything is keyed by the service's own IDs; `ingestBatch` resolves them to
// Pragnatics' internal IDs.

import type { schema } from "@pragnatics/db";

export type SourceCampaign = schema.SourceCampaign;

export interface VisitorRecord {
  sourceVisitorId: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** A full session record can resolve the legacy archive's pending flag. */
  legacyAttributesObserved?: boolean;
  /** The service exposed the raw technology and location fields, including nulls. */
  rawAttributesObserved?: boolean;
  device?: string | null;
  browser?: string | null;
  os?: string | null;
  screen?: string | null;
  language?: string | null;
  country?: string | null;
  region?: string | null;
  city?: string | null;
  /** True when the hit came from a known bot or crawler (Pragnatics' tag). */
  isBot?: boolean;
}

export interface VisitRecord {
  sourceVisitId: string;
  sourceVisitorId: string;
  startedAt: Date;
  endedAt: Date;
  /** True when the visit came from a known bot or crawler (Pragnatics' tag). */
  isBot?: boolean;
}

export interface PageviewRecord {
  sourcePageviewId: string;
  sourceVisitId: string;
  sourceVisitorId: string;
  viewedAt: Date;
  kind?: "pageview" | "link" | "pixel";
  sourceCampaign?: SourceCampaign;
  hostname?: string | null;
  urlPath: string;
  urlQuery?: string | null;
  pageTitle?: string | null;
  referrerDomain?: string | null;
  referrerPath?: string | null;
  /** True when the pageview came from a known bot or crawler (Pragnatics' tag). */
  isBot?: boolean;
}

export interface EventRecord {
  sourceEventId: string;
  sourceVisitId: string;
  sourceVisitorId: string;
  occurredAt: Date;
  name: string;
  engagementOnly?: boolean;
  /**
   * Visible time on the page this event belongs to, in ms (Pragnatics' tag's
   * engagement pings, which are engagement-only). Visit time counts it.
   */
  engagementMs?: number | null;
  /** True when the event came from a known bot or crawler (Pragnatics' tag). */
  isBot?: boolean;
  hostname?: string | null;
  urlPath?: string | null;
  /** The page's query string, as for pageviews (allowlisted parameters go into the page key). */
  urlQuery?: string | null;
  /** True when the service says this event has properties to fetch. */
  hasProperties: boolean;
  /** A key event (a conversion). Leave out when the service has no key events. */
  isKeyEvent?: boolean | null;
  /** Revenue, in `currency`. Leave out when the service has none. */
  revenue?: number | null;
  /** The currency of `revenue` (ISO 4217). Leave out when the service does not say. */
  currency?: string | null;
  /**
   * The event's properties, when the service gives them with the event (GA4's
   * BigQuery export). Written with the event, replacing what was stored, and
   * the event counts as processed. Leave out when properties are fetched
   * later (Umami).
   */
  properties?: EventPropertyRecord[];
}

export type PropertyValue =
  | { type: "text"; value: string }
  | { type: "number"; value: string }
  | { type: "boolean"; value: boolean }
  | { type: "date"; value: Date }
  | { type: "list"; value: string };

export interface EventPropertyRecord {
  key: string;
  value: PropertyValue;
}

/** A row from the service that could not be read. Set aside so it never blocks a sync. */
export interface RejectedRecord {
  kind: "pageview" | "event" | "properties";
  sourceId: string;
  reason: string;
  raw: unknown;
}

/** One window of raw data from a connector. */
export interface RawBatch {
  visitors: VisitorRecord[];
  visits: VisitRecord[];
  pageviews: PageviewRecord[];
  events: EventRecord[];
  /** Rows the connector could not read. */
  rejected?: RejectedRecord[];
}

export const emptyBatch = (): RawBatch => ({ visitors: [], visits: [], pageviews: [], events: [] });

/** Totals used to check an import against the service it came from. */
export interface Totals {
  pageviews: number;
  visits: number;
  visitors: number;
  bounces?: number;
  totaltime?: number;
}

export const CHECK_BREAKDOWNS = [
  "path",
  "referrer",
  "country",
  "device",
  "browser",
  "os",
  "event",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "utmContent",
  "utmTerm",
] as const;
export type CheckBreakdown = (typeof CHECK_BREAKDOWNS)[number];
export interface MetricValue {
  value: string;
  count: number;
}
