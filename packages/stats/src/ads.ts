// Ad revenue answers, read only from Pragnatics' own ad tables (never from a
// network while someone is reading).
//
// One shape for every network (AdSense, Mediavine, Ezoic, Raptive, Google Ad
// Manager, MGID, Sovrn, Freestar): totals
// for a range, a series per day, top pages by revenue with RPM, and one
// page. A project can have several ad connectors: each answer gives every
// connector's own numbers, and a combined total only when they share one
// currency (currencies are never converted).
//
// Revenue is an exact decimal string in the network's currency. RPM is
// revenue per 1,000 of the network's own pageviews, counting only the revenue
// of connectors and days that report network pageviews (Ad Manager and Sovrn
// give none). Pragnatics RPM (all revenue) is
// revenue per 1,000 pageviews of the project's primary analytics connector
// for the same pages and days: close, not exact, because the network's days
// may be in another time zone than the site's.
//
// Ranges: presets end at the newest day any of the connectors has (as
// Bing's and Search Console's do: delayedRange), custom from/to as given.

export { AD_CONNECTOR_TYPES } from "./ads/networks.ts";
export type { AdsPageQuery, AdsPagesQuery } from "./ads/pages.ts";
export { adsPage, adsPages } from "./ads/pages.ts";
export type {
  AdsConnectorMeta,
  AdsDayPoint,
  AdsMeta,
  AdsMetricMeta,
  AdsNumbers,
  AdsPeriod,
  AdsPragnaticsRpm,
  AdsQuery,
} from "./ads/question.ts";
export { ADS_NOTES, ADS_PAGE_SORTS, AdsCurrencyMixed } from "./ads/question.ts";
export { firstViewDay, viewRuns } from "./ads/site-pageviews.ts";
export { adsOverTime, adsTotals } from "./ads/totals.ts";
