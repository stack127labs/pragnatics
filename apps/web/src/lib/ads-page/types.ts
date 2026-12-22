// The shapes of the ads API answers (packages/stats/src/ads.ts) and the ids of the Quick glance tiles.

// ---------------------------------------------------------------------------
// The API's answers (packages/stats/src/ads.ts)
// ---------------------------------------------------------------------------

export interface AdsNumbers {
  /** Exact decimal text in the answer's currency; null when the network gave no revenue. */
  revenue: string | null;
  impressions: number | null;
  clicks: number | null;
  /** The network's own pageviews. */
  networkPageviews: number | null;
  /** Revenue per 1,000 network pageviews. */
  rpm: number | null;
  /** The site's own pageviews (the primary analytics connector) for the same pages and days. */
  pageviews: number | null;
  /** Revenue per 1,000 of the site's pageviews. */
  pragnaticsRpm: number | null;
  /**
   * Every other number the networks give (meta.metrics says which): money
   * (sums and rates such as CPM) as exact decimal text, the rest as numbers.
   * A metric no row gives is absent. Missing on answers from before the metrics.
   */
  metrics?: Record<string, number | string>;
  /** Keys of `metrics` whose value is only an approximate average of the networks' own numbers. */
  approximate?: string[];
  /**
   * Page rows (a page group, one page): a network left pages out on a day in
   * the period, so revenue and counts are at least these ("≥").
   */
  atLeast?: boolean;
}

/**
 * How a metric is written: money in the answer's currency, percent 0–100, a
 * network's score, or "unknown": the network's own number, shown as it gives
 * it (its docs don't say whether it is a fraction or a percent).
 */
export type AdsMetricUnit =
  | "count"
  | "money"
  | "percent"
  | "ratio"
  | "seconds"
  | "score"
  | "unknown";

/** One metric an answer has values for (meta.metrics). */
export interface AdsMetricMeta {
  key: string;
  label: string;
  unit: AdsMetricUnit;
  /**
   * sum: added up; single: one connector's one day only (users); derived:
   * worked out from sums; weighted: the networks' own values averaged;
   * latest: a score, the newest day's.
   */
  combine: "sum" | "single" | "derived" | "weighted" | "latest";
  description: string;
  /** The connectors (IDs) in view that give it. */
  connectors: string[];
  /** Connectors (IDs) whose part is the network's own value, averaged. */
  averaged: string[];
  /** Connectors (IDs) whose rows count only approximately (no real denominator). */
  approximate?: string[];
  /** Per connector (ID): rows that count exactly and approximately. */
  rows?: Record<string, { exact: number; approximate: number }>;
}

export interface AdsDayPoint extends AdsNumbers {
  date: string;
  /** The network may still change this day. */
  fresh: boolean;
}

export interface AdsPeriod {
  start: string;
  /** The day after the last day. */
  end: string;
  noData: boolean;
  /** How many of its days the ad networks have data for. */
  days?: number;
  /** The compared period has data for a different number of days than the range. */
  partial?: boolean;
}

export interface AdsConnectorMeta {
  id: string;
  name: string;
  type: string;
  network: string;
  site: string;
  /** Null: none stored in the range, or more than one. */
  currency: string | null;
  timeZone: string | null;
  firstDay: string | null;
  newestDay: string | null;
  firstCopyDone: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface AdsMeta {
  pragnaticsRpm?: { available: boolean; reason: string | null };
  connectorType: "ads";
  connectors: AdsConnectorMeta[];
  /** The one currency of every connector, or null when they differ. */
  currency: string | null;
  from: string;
  to: string;
  preset: string | null;
  range: AdsPeriod;
  previous?: AdsPeriod;
  firstDay: string | null;
  newestDay: string | null;
  freshDays: string[];
  cappedDays: string[];
  pageviewsTimeZone: string;
  primary: { id: string; name: string } | null;
  copy: { firstCopyDone: boolean; copying: string[] };
  /** The metrics this answer has values for, besides the base numbers (AdsNumbers.metrics). */
  metrics?: AdsMetricMeta[];
  /** ads/totals with compare: meta.metrics of the compared period. */
  previousMetrics?: AdsMetricMeta[];
  /** Stored days in view not read again yet for new metrics: metrics leave them out for now. */
  metricsPendingDays?: number;
  /** Stored days in view whose metrics the network didn't send in full after several tries. */
  metricsIncompleteDays?: number;
  /** For scripts and AI apps. */
  notes: string[];
  /** The same facts in plain words for people. */
  pageNotes: string[];
}

export interface AdsConnectorTotals {
  id: string;
  name?: string;
  type?: string;
  currency: string | null;
  totals: AdsNumbers | null;
  previous?: AdsNumbers | null;
  /** The compared period's currency (null: none stored, or more than one). */
  previousCurrency?: string | null;
  /** This connector's own revenue in the range is in more than one currency (its totals and days are then null). */
  mixedCurrency?: boolean;
  days: AdsDayPoint[];
  /** This connector's compared days, with compare. */
  previousDays?: AdsDayPoint[];
}

export interface AdsTotalsAnswer {
  meta: AdsMeta;
  /** The combined currency: null in mixed currencies. */
  currency: string | null;
  totals: AdsNumbers | null;
  /** Null when the compared period has more than one currency (meta.notes says so). */
  previous?: AdsNumbers | null;
  /** The compared period's own currency: it can differ from the range's. */
  previousCurrency?: string | null;
  days: AdsDayPoint[];
  previousDays?: AdsDayPoint[];
  connectors: AdsConnectorTotals[];
}

export interface AdsPageRow extends AdsNumbers {
  /** The network's address with the most revenue. */
  page: string;
  /** Pragnatics' page key: what the page view asks for. */
  pageKey: string;
  /** Up to 5 of the network's addresses that share the key. */
  urls: string[];
  /** Days with a row. */
  days: number;
  /** A day in the range hit the page limit and this page has no row that day. */
  atLeast: boolean;
}

export interface AdsPagesAnswer {
  meta: AdsMeta;
  currency: string | null;
  total: number;
  more: boolean;
  pages: AdsPageRow[];
}

export interface AdsPageAnswer {
  meta: AdsMeta;
  currency: string | null;
  page: string;
  urls: string[];
  totals: AdsNumbers | null;
  days: AdsDayPoint[];
  connectors: { id: string; name: string; totals: AdsNumbers }[];
}

// ---------------------------------------------------------------------------
// Quick glance
// ---------------------------------------------------------------------------

export type AdsMetricId =
  | "revenue"
  | "rpm"
  | "pragnaticsRpm"
  | "networkPageviews"
  | "impressions"
  | "clicks";
