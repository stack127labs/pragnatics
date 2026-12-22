// The shared cards of the page group page and the Page report
// (docs/api.md, "Cards"): one answer shape for a group (`{ group }`),
// for one page (`{ page }`) and for the whole website (`{ site: true }`, the
// website's section pages: no filter, each source's own site numbers).
//
// - glance: the Quick glance numbers. Each one comes wholly from one source,
//   named with it, and its compared number from that same source. Visitors,
//   pageviews, bounce rate and visit duration come from one website
//   analytics connector: the one asked for (`source`), else the primary.
//   Never another tool's numbers in its place: a number it can't give for
//   this scope (GA4 has no bounce rate or visit duration for page rows), or
//   days it has no data for, stay unknown. Two analytics sources are never
//   added (they count the same people). Search clicks add
//   Google and Bing (allowed: different people's clicks); the average
//   position is Google's, else Bing's, never a mix. Revenue adds ad networks
//   in one currency only.
// - links: internal links from the site reader's own reads (site_links).
// - backlinks: Bing's backlinks for a group or the site (a page's are in the
//   page report).
// - groups: the groups list's cards, one answer for every group on a page.

export type { AnalyticsAnswer } from "./cards/analytics.ts";
export { ANALYTICS_METRICS, analyticsValues } from "./cards/analytics.ts";
export type { GroupBacklinks, SiteBacklinks } from "./cards/backlinks.ts";
export { groupBacklinks, siteBacklinks } from "./cards/backlinks.ts";
export { glance } from "./cards/glance.ts";
export type { GroupCard, GroupCards } from "./cards/group-cards.ts";
export { GROUP_CARDS, GROUP_CARDS_GA4_MS, groupCards, seriesStep } from "./cards/group-cards.ts";
export type { GroupLinks, LinksCoverage, PageLinks, SiteLinks } from "./cards/links.ts";
export { groupLinks, LINKS_LISTED, linksCoverage, pageLinks, siteLinks } from "./cards/links.ts";
export type { ProjectConnector } from "./cards/sources.ts";
export { analyticsSourceOf, projectConnectors, serviceLabel } from "./cards/sources.ts";
export type {
  CardDays,
  CardQuery,
  CardScope,
  CardSource,
  CardValue,
  Glance,
  MoneyValue,
  SearchClicks,
} from "./cards/values.ts";
