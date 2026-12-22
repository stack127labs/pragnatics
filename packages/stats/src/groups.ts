// Page groups: named sets of pages, like "Blog". Filled by path rules (checked
// when counting, so they apply to all history), by hand, by the site's own
// scripts through the CLI or API, and by the site reader (sitemaps and
// breadcrumbs). Groups belong to the
// project; their page keys follow the page rules of the project's primary
// analytics connector, so they match the stored pageviews.

export { groupHealth, HEALTH_SOURCES } from "./groups/health.ts";
export type {
  AddMethod,
  ExcludeRuleKind,
  GroupSummary,
  PathRuleKind,
  RuleKind,
} from "./groups/kinds.ts";
export {
  EXCLUDE_KINDS,
  MAX_PAGES_PER_CALL,
  MAX_PREVIEW_PAGES,
  PATH_RULE_KINDS,
  RULE_KINDS,
} from "./groups/kinds.ts";
export type { ListedSource } from "./groups/listed-pages.ts";
export { addPages, removeListed, removePages } from "./groups/listed-pages.ts";
export { groupIdOf } from "./groups/lookup.ts";
export {
  createGroup,
  deleteGroup,
  listGroups,
  renameGroup,
  setBreadcrumbLevels,
} from "./groups/manage.ts";
export type { GroupPage } from "./groups/members.ts";
export { groupNumbers, groupPageviews } from "./groups/numbers.ts";
export { pageKeyForms, pageKeysFor } from "./groups/page-keys.ts";
export { groupPages } from "./groups/pages.ts";
export type { SitemapFileState } from "./groups/preview.ts";
export { previewGroup } from "./groups/preview.ts";
export { groupReach } from "./groups/reach.ts";
export { addRule, removeRule, validateSitemapRule } from "./groups/rules.ts";
