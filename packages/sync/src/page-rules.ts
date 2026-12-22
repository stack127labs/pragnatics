// Page rules: how a site's addresses become page keys. They belong to the connectors (rows are
// stored with them), and a project shows and changes them as one set for all
// its website connectors, so pages from Umami, GA4, Search Console, Bing and
// ad networks keep matching.
//
// - changeProjectPageRules: checks a change and saves it on every connector of
//   the project, asking each one for a re-count.
// - recountPageKeys: builds every stored page key of a connector again from
//   what the service gave (the raw URL, path and query; GA4's stored page; a
//   Search Console, Bing or ad network URL), one table and month at a time,
//   in batches, so it can stop at any batch and continue in the next run;
//   then the page group lists and rules and site pages of its projects.
// - runPageKeyRecounts: the worker's (and CLI's) turn: each waiting re-count,
//   under the connector's sync lock, with empty hostnames filled from the
//   service first (asked again later when the service can't be reached).

export { hostnameRetryWait, sourceHostnames, storedHosts } from "./page-rules/hostnames.ts";
export type { RecountState } from "./page-rules/project-settings.ts";
export {
  changeProjectPageRules,
  dayRange,
  linkedRuleConnectors,
  plainDay,
  projectPageSettings,
} from "./page-rules/project-settings.ts";
export { recountPageKeys } from "./page-rules/recount.ts";
export {
  forgetOldSitemapReads,
  rebuildProjectKeys,
  rebuildProjectRules,
} from "./page-rules/recount-project.ts";
export { keptQueryPattern } from "./page-rules/recount-rows.ts";
export type { RecountStatus } from "./page-rules/recount-runs.ts";
export { recountWaiting, runPageKeyRecounts } from "./page-rules/recount-runs.ts";
export {
  RECOUNT_BATCH,
  RECOUNT_GRACE_MS,
  RECOUNT_MIN_BATCH,
  recountBatchSize,
} from "./page-rules/recount-steps.ts";
export type { PageRuleKey } from "./page-rules/rules.ts";
export {
  addHosts,
  checkPageRules,
  describePageRule,
  hostnameOf,
  PAGE_RULE_KEYS,
  PAGE_RULE_LIST_MAX,
  pageRuleDifferences,
  sameRules,
  siteHost,
} from "./page-rules/rules.ts";
