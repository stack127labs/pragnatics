// Which pages a page group takes, defined
// once for every place that matches groups: the stats layer and the counting
// copy (DuckDB), the site reader (Postgres) and the GA4 translation. A page is
// in a group when it is listed (page_group_pages) or an include path rule
// matches it, and no exclude rule matches it. Exclude rules win over
// everything, listed pages included. The SQL here runs on both Postgres and
// DuckDB.

import { type SQL, sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import type { PAGE_GROUP_RULE_KINDS } from "./schema.ts";

export type PageGroupRuleKind = (typeof PAGE_GROUP_RULE_KINDS)[number];
/** Sitemap rule refresh interval bounds in hours: 1 hour to 30 days, default 24 hours (1 day). */
export const MIN_SITEMAP_REFRESH_HOURS = 1;
export const DEFAULT_SITEMAP_REFRESH_HOURS = 24;
export const MAX_SITEMAP_REFRESH_HOURS = 720;
/** The page key test a rule makes. `starts_with` matches whole path segments. */
export type PageKeyTest = "is" | "starts_with" | "ends_with" | "contains";

/** Path rules that add the pages they match. */
export const INCLUDE_RULE_KINDS = ["starts_with", "ends_with", "contains"] as const;
/** Rules that remove the pages they match, even listed ones. `exclude_exact` is one page key. */
export const EXCLUDE_RULE_KINDS = [
  "exclude_starts_with",
  "exclude_ends_with",
  "exclude_contains",
  "exclude_exact",
] as const;

/**
 * The test a rule kind makes on a page key, and whether it removes pages.
 * Null for `sitemap` (the site reader lists those pages) and unknown kinds.
 */
export function ruleTest(kind: string): { test: PageKeyTest; exclude: boolean } | null {
  switch (kind) {
    case "starts_with":
    case "ends_with":
    case "contains":
      return { test: kind, exclude: false };
    case "exclude_starts_with":
    case "exclude_ends_with":
    case "exclude_contains":
      return { test: kind.slice("exclude_".length) as PageKeyTest, exclude: true };
    case "exclude_exact":
      return { test: "is", exclude: true };
    default:
      return null;
  }
}

/** The same test as ruleMatchSql, in TypeScript. */
export function pageKeyMatches(test: PageKeyTest, value: string, pageKey: string): boolean {
  switch (test) {
    case "is":
      return pageKey === value;
    case "starts_with":
      return pageKey === value || pageKey.startsWith(`${value.replace(/\/+$/, "")}/`);
    case "ends_with":
      return pageKey.endsWith(value);
    case "contains":
      return pageKey.includes(value);
  }
}

/** Whether a rule (kind and value) matches a page key, include or exclude alike. */
export function ruleMatches(rule: { kind: string; value: string }, pageKey: string): boolean {
  const t = ruleTest(rule.kind);
  return !!t && pageKeyMatches(t.test, rule.value, pageKey);
}

/**
 * Whether a group with these listed pages and rules takes a page key: listed
 * or matched by an include rule, and matched by no exclude rule.
 */
export function groupTakes(
  group: { listed: (key: string) => boolean; rules: { kind: string; value: string }[] },
  pageKey: string,
): boolean {
  let included = group.listed(pageKey);
  for (const r of group.rules) {
    const t = ruleTest(r.kind);
    if (!t || !pageKeyMatches(t.test, r.value, pageKey)) continue;
    if (t.exclude) return false;
    included = true;
  }
  return included;
}

const quoted = (kinds: readonly string[]) => sql.raw(kinds.map((k) => `'${k}'`).join(", "));

/**
 * Whether the rule row `alias` (columns kind and value) matches a page key,
 * include or exclude alike. A sitemap rule never matches here.
 */
export function ruleMatchSql(pageKey: SQL, alias: string): SQL {
  const kind = sql.raw(`${alias}.kind`);
  const value = sql.raw(`${alias}.value`);
  return sql`(
    (${kind} in ('starts_with', 'exclude_starts_with') and (${pageKey} = ${value} or starts_with(${pageKey}, rtrim(${value}, '/') || '/')))
    or (${kind} in ('ends_with', 'exclude_ends_with') and right(${pageKey}, length(${value})) = ${value})
    or (${kind} in ('contains', 'exclude_contains') and strpos(${pageKey}, ${value}) > 0)
    or (${kind} = 'exclude_exact' and ${pageKey} = ${value}))`;
}

/**
 * ruleMatchSql for a rule read before the query: only its own kind's test,
 * with its value as a parameter. False for a kind that never matches here
 * (sitemap, unknown).
 */
export function ruleValueMatchSql(pageKey: SQL, rule: { kind: string; value: string }): SQL {
  const value = sql`${rule.value}::text`;
  switch (ruleTest(rule.kind)?.test) {
    case "is":
      return sql`(${pageKey} = ${value})`;
    case "starts_with":
      return sql`(${pageKey} = ${value} or starts_with(${pageKey}, rtrim(${value}, '/') || '/'))`;
    case "ends_with":
      return sql`(right(${pageKey}, length(${value})) = ${value})`;
    case "contains":
      return sql`(strpos(${pageKey}, ${value}) > 0)`;
    default:
      return sql`false`;
  }
}

/** SQL: the rule row `alias` is an include path rule. */
export const isIncludeRule = (alias: string) =>
  sql`${sql.raw(`${alias}.kind`)} in (${quoted(INCLUDE_RULE_KINDS)})`;
/** SQL: the rule row `alias` is an exclude rule. */
export const isExcludeRule = (alias: string) =>
  sql`${sql.raw(`${alias}.kind`)} in (${quoted(EXCLUDE_RULE_KINDS)})`;

/** Whether an exclude rule of the group (its ID expression) matches the page key. */
export function excludedSql(pageKey: SQL, groupId: SQL): SQL {
  return sql`exists (select 1 from page_group_rules pg_x where pg_x.group_id = ${groupId}
    and ${isExcludeRule("pg_x")} and ${ruleMatchSql(pageKey, "pg_x")})`;
}

/**
 * Whether a page key is in the group with this ID expression (`g.id`), from
 * the tables page_group_pages and page_group_rules (Postgres's, or the copies
 * passed to the counting copy).
 */
export function inGroupSql(pageKey: SQL, groupId: SQL): SQL {
  return sql`((exists (select 1 from page_group_pages pg_l where pg_l.group_id = ${groupId} and pg_l.page_key = ${pageKey})
    or exists (select 1 from page_group_rules pg_r where pg_r.group_id = ${groupId}
      and ${isIncludeRule("pg_r")} and ${ruleMatchSql(pageKey, "pg_r")}))
    and not ${excludedSql(pageKey, groupId)})`;
}

/**
 * SQL: the listed pages of any of these groups (their IDs, known) that none
 * of their own group's exclude rules match, as one set (column page_key).
 * Pages an include rule takes are not in it: the stats layer tests those
 * rules on each row's key (inGroupSet).
 */
export function groupMembersSql(groupIds: string[]): SQL {
  if (!groupIds.length) return sql`select null::text as page_key where false`;
  const ids = sql.join(
    groupIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  return sql`select gm_l.page_key from page_group_pages gm_l
    where gm_l.group_id in (${ids})
      and not ${excludedSql(sql.raw("gm_l.page_key"), sql.raw("gm_l.group_id"))}`;
}

/** Text that looks like a group ID (a UUID). Group names can't look like one. */
export const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The groups a filter's values name, the same way everywhere (the SQL below
 * is the same rule): a value that is the ID of one of the project's groups is
 * that group; any other value is the group with exactly that name. So a
 * group whose name is another group's ID never takes that ID's place. Groups
 * come back once each, in the order of the values that named them.
 */
export function resolveGroupRefs<G extends { id: string; name: string }>(
  groups: readonly G[],
  refs: readonly string[],
): G[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const byName = new Map(groups.map((g) => [g.name, g]));
  const out: G[] = [];
  for (const ref of refs) {
    const g = byId.get(ref) ?? byName.get(ref);
    if (g && !out.includes(g)) out.push(g);
  }
  return out;
}

/**
 * Whether the group `alias` (a page_groups row) is one the values name, as
 * resolveGroupRefs: its ID, or its exact name when no group of the project
 * has that value as its ID.
 */
export function groupRefSql(alias: string, refs: string[]): SQL {
  if (!refs.length) return sql`false`;
  const id = sql.raw(`cast(${alias}.id as varchar)`);
  const name = sql.raw(`${alias}.name`);
  const project = sql.raw(`${alias}.project_id`);
  const parts = [...new Set(refs)].map(
    (r) => sql`(${id} = ${r} or (${name} = ${r} and not exists (
      select 1 from page_groups pg_id where pg_id.project_id = ${project} and cast(pg_id.id as varchar) = ${r})))`,
  );
  return sql`(${sql.join(parts, sql` or `)})`;
}

/**
 * A sitemap file's full address as one spelling: no fragment, `.` and `..`
 * resolved, the scheme and host in lower case, characters outside ASCII
 * percent-encoded and every escape in upper case, as a browser sends it
 * (`https://SITE.com/a/../café.xml#x` and `https://site.com/caf%c3%a9.xml`
 * are `https://site.com/caf%C3%A9.xml`). Text that isn't a URL is left as it is.
 */
export function sitemapFileUrl(url: string) {
  try {
    const u = new URL(url);
    u.hash = "";
    return upperEscapes(u.toString());
  } catch {
    return url;
  }
}

/** `%c3%a9` is `%C3%A9`: one spelling of an escape. */
const upperEscapes = (text: string) => text.replace(/%[0-9a-f]{2}/gi, (e) => e.toUpperCase());

/**
 * A sitemap rule's file as one spelling, the way the site reader records
 * files: a full URL as sitemapFileUrl
 * spells it (`https://SITE.com/a/../news.xml#x` is
 * `https://site.com/news.xml`); a path without its first slash, `.` and
 * `..` resolved, and encoded like a full URL's path (`/a/./café.xml` is
 * `a/caf%C3%A9.xml`, as is `a/caf%c3%a9.xml`). Rules are stored this way,
 * and every place that matches a rule to recorded files spells the value
 * this way first, so a rule stored in another spelling (before this) still
 * matches.
 */
export function sitemapRuleValue(value: string) {
  const text = value.trim().replace(/#.*$/s, "");
  if (/^https?:\/\//i.test(text)) return sitemapFileUrl(text);
  const at = text.indexOf("?");
  const [path, query] = at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at)];
  const parts: string[] = [];
  for (const part of path.split("/"))
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  const clean = parts.join("/") + query;
  if (!clean) return value.trim().replace(/^\/+/, "") || value;
  // Encoded as the same path in a full URL is (the host is only a stand-in).
  const full = sitemapFileUrl(`http://h/${clean}`);
  return full.startsWith("http://h/") ? full.slice("http://h/".length) : clean;
}

/**
 * Whether a recorded sitemap file (a full URL) is the file a sitemap rule
 * names (its value spelled by sitemapRuleValue): the same URL, or for a
 * path, any file of the site whose address ends with it (`blog.xml` is
 * `https://site.com/sitemaps/blog.xml`).
 */
export const sitemapFileMatchSql = (file: SQL, value: SQL) =>
  sql`(${file} = ${value} or right(${file}, length(${value}) + 1) = '/' || ${value})`;

/**
 * Whether a recorded sitemap file is the file a sitemap rule names, with
 * both in one spelling (sitemapFileUrl, sitemapRuleValue): the same URL, or
 * for a path, any file of the site whose address ends with it. So a file
 * recorded in another spelling by an older read
 * (`https://site.com/nested/café.xml`) is still the file of `café.xml`.
 */
export function sitemapFileNamed(file: string, value: string) {
  const f = sitemapFileUrl(file);
  const v = sitemapRuleValue(value);
  return f === v || f.endsWith(`/${v}`);
}

/**
 * The recorded sitemap files (site_pages.sitemaps, as stored) each rule
 * value names (sitemapFileNamed). Files are matched here, not in SQL, so a
 * file stored in an older spelling still matches; queries then join pages to
 * these files as stored. Values come back as given.
 */
export async function sitemapFilesNamed(
  db: Pick<Database, "execute">,
  projectId: string,
  values: readonly string[],
): Promise<{ value: string; file: string }[]> {
  if (!values.length) return [];
  const files = await db.execute<{ f: string }>(sql`
    select distinct f from site_pages s, unnest(s.sitemaps) f
    where s.project_id = ${projectId} and s.in_sitemap`);
  // Each file and value spelled once (a site has few files, a project maybe many rules).
  const spelled = files.map(({ f }) => ({ f, url: sitemapFileUrl(f) }));
  const out: { value: string; file: string }[] = [];
  for (const value of new Set(values)) {
    const v = sitemapRuleValue(value);
    for (const { f, url } of spelled)
      if (url === v || url.endsWith(`/${v}`)) out.push({ value, file: f });
  }
  return out;
}
