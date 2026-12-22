// The kinds of group rules, the ways a page can be added, the per-call limits and what a group summary holds.
import { EXCLUDE_RULE_KINDS, INCLUDE_RULE_KINDS, type PageGroupRuleKind } from "@pragnatics/db";

export type PathRuleKind = (typeof INCLUDE_RULE_KINDS)[number];
export const PATH_RULE_KINDS: PathRuleKind[] = [...INCLUDE_RULE_KINDS];
export type ExcludeRuleKind = (typeof EXCLUDE_RULE_KINDS)[number];
export const EXCLUDE_KINDS: ExcludeRuleKind[] = [...EXCLUDE_RULE_KINDS];
/**
 * Path rules; `sitemap`: every page in a sitemap file (a full URL, or its file
 * name like `blog.xml`); or exclude rules, which remove the pages they match
 * even when listed (`exclude_exact` is one page, given as a URL or path).
 */
export type RuleKind = PageGroupRuleKind;
export const RULE_KINDS: RuleKind[] = [...PATH_RULE_KINDS, "sitemap", ...EXCLUDE_KINDS];
/** Ways a page can be added from outside: by hand, or by the site's own scripts. */
export type AddMethod = "manual" | "import";

/** At most this many pages in one add or remove call. */
export const MAX_PAGES_PER_CALL = 10_000;
/**
 * At most this many pages in one preview: more than an add call, so the web
 * app counts a long pasted list in one preview (its duplicates and rule
 * overlaps counted once) instead of adding up parts.
 */
export const MAX_PREVIEW_PAGES = 50_000;

export interface GroupSummary {
  /** Stable across renames: filters and links use it (group=ID; an exact name also works). */
  id: string;
  name: string;
  rules: { kind: string; value: string; refreshHours?: number }[];
  /** Listed pages by how they got in. */
  pages: Record<string, number>;
  /** Made by the site reader from breadcrumbs at this level. */
  breadcrumbLevel: number | null;
}
