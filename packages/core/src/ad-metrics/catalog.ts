// The full catalog joined together: every metric, the key lists, the stored value shape and the catalog version.

import type { AdMetricDef } from "./definition.ts";
import { DERIVED } from "./derived.ts";
import { STORED } from "./stored.ts";
import { LATEST, WEIGHTED } from "./weighted.ts";

/** Keys stored in the jsonb column (stored counts and money, and networks' own values). */
export type AdStoredKey =
  | keyof typeof STORED
  | keyof typeof WEIGHTED
  | keyof typeof LATEST
  | "cpm"
  | "cpc"
  | "viewability"
  | "measurability"
  | "impressions_per_pageview";

/** Every metric, in the order answers list them. */
export const AD_METRICS: Record<string, AdMetricDef> = {
  ...DERIVED,
  ...STORED,
  ...WEIGHTED,
  ...LATEST,
};
export type AdMetricKey =
  | keyof typeof DERIVED
  | keyof typeof STORED
  | keyof typeof WEIGHTED
  | keyof typeof LATEST;
export const AD_METRIC_KEYS = Object.keys(AD_METRICS) as AdMetricKey[];

/** Keys a client may store in a row's metrics (stored counts and networks' own values). */
export const AD_STORED_KEYS: readonly string[] = [
  ...Object.keys(STORED),
  ...Object.entries(DERIVED)
    .filter(([, d]) => "own" in d && d.own)
    .map(([k]) => k),
  ...Object.keys(WEIGHTED),
  ...Object.keys(LATEST),
];

/** A row's extra metrics: counts as numbers, money and decimals as exact decimal text. */
export type AdMetricValues = Partial<Record<AdStoredKey, number | string>>;

/**
 * The version of what the clients read. Raised when a client reads a new
 * metric: the sync then reads each connector's stored days again once
 * (ad_day_state.metrics_version for totals, pages_metrics_version for
 * pages), paced like the first copy.
 */
export const AD_METRICS_VERSION = 2;

/**
 * Reads of a day whose metrics came incomplete (an optional group failed),
 * per catalog version, before the sync leaves it as it is.
 */
export const AD_METRIC_TRIES = 5;
