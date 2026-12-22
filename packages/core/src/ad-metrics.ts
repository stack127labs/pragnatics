// The ad metric catalog: every number Pragnatics reads from the ad networks
// besides revenue, impressions, clicks and network pageviews (those have
// their own columns). One list for the clients, the sync, the answers, the
// API and the MCP.
//
// Stored metrics live in ad_daily.metrics and ad_pages.metrics (jsonb), keyed
// by these names: counts as JSON numbers, money and decimals as exact
// decimal text. A metric a network does not give is absent, never 0.
//
// How a metric adds up over days, pages and connectors (`combine`):
// - "sum": the stored values are added up (sessions, ad requests, …).
// - "single": a count that can't be added up (users: one user can come back
//   on another day): it has a value only for one connector's one day.
// - "derived": worked out from sums, num ÷ den × scale, counting only rows
//   that have both (den above 0), like RPM counts only days with pageviews
//   (CPM = revenue ÷ impressions × 1000). `own`: a network that gives only
//   its own value of it stores that value under the metric's key; a row with
//   the metric's real denominator (den) then counts exactly (value × den),
//   a row without it is only approximate (see below).
// - "weighted": only the network's own values exist: averaged, weighted by
//   the metric's real denominator (`weight`, e.g. clicks for a CPC) where
//   the row has it, which is exact.
// - "latest": a network's score for a page, never added up or averaged: the
//   value of the newest day in view.
// Exact and approximate are never mixed: a row without the metric's real
// denominator (or a metric whose denominator the network does not document)
// can only be averaged by a stand-in weight (`proxy`, the first the row has,
// else each row counts once). Answers give such a value only where no exact
// one exists, and mark it approximate (packages/stats/src/ads.ts).
// Percent values are stored 0–100 whatever the network sends (clients scale
// a documented 0–1 ratio). "unknown" values are the network's own number
// whose scale its docs do not give (a fraction or a percent): stored and
// shown as the network sends them. Money is in the row's currency.

export type { AdMetricKey, AdMetricValues, AdStoredKey } from "./ad-metrics/catalog.ts";
export {
  AD_METRIC_KEYS,
  AD_METRIC_TRIES,
  AD_METRICS,
  AD_METRICS_VERSION,
  AD_STORED_KEYS,
} from "./ad-metrics/catalog.ts";
export type { AdBaseMetric, AdMetricDef, AdMetricUnit } from "./ad-metrics/definition.ts";
export { AD_BASE_METRICS } from "./ad-metrics/definition.ts";
