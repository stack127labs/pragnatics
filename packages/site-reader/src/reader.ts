// The site reader reads every website project's site: the sitemap once a
// day, and each new or changed page for its internal links and breadcrumbs.
// For projects with page groups from the site (breadcrumb levels or sitemap
// rules) it also fills those groups and checks where old URLs with traffic
// redirect to.
// It reads gently (one request per second or the site's Crawl-delay, however
// long), follows each hostname's robots.txt, and works in small steps that
// are safe to stop at any time: a big site is read over several runs and
// days, from where the last run stopped.
// It uses the page rules of the project's primary analytics connector, so its
// page keys match the stored pageviews.

export { keyFor, normalFileUrl, siteOrigin, urlForKey } from "./reader/addresses.ts";
export { GONE_READS, LISTS_ELSEWHERE } from "./reader/file-records.ts";
export type { SitemapPrune } from "./reader/groups.ts";
export { applyGroups, applyProjectGroups, PRUNE_SITEMAP_MEMBERS } from "./reader/groups.ts";
export type { PageLinkKeys } from "./reader/page-read.ts";
export { LINK_KEY_BYTES, linkKeys } from "./reader/page-read.ts";
export { readableSites, readSite } from "./reader/read-site.ts";
export type { SitemapFileResult, SitemapFilesResult } from "./reader/read-sitemap-files.ts";
export { FILE_READ_LIMITS, readSitemapFiles } from "./reader/read-sitemap-files.ts";
export { ruleFileUrl, ruleFileUrls } from "./reader/rule-files.ts";
export { currentProgress, SITEMAP_PROGRESS_VERSION } from "./reader/session.ts";
export { crawlDelayNote, siteStatus } from "./reader/status.ts";
export type { ReadOptions, ReadResult } from "./reader/types.ts";
