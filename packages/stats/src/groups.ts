// Page groups: named sets of pages, like "Blog". Filled by path rules (checked
// when counting, so they apply to all history), by hand, by the site's own
// scripts through the CLI or API, and by the site reader (sitemaps and
// breadcrumbs). Groups belong to the
// project; their page keys follow the page rules of the project's primary
// analytics connector, so they match the stored pageviews.

import { CountingCopyNotReady, type ExtraTable } from "@pragnatics/analytics";
import { buildPageKey, filtersBots, pathRuleValue } from "@pragnatics/core";
import {
  type AnalyticsConnectorRow,
  analyticsConnector,
  ConnectorNotFound,
  type Database,
  DEFAULT_SITEMAP_REFRESH_HOURS,
  EXCLUDE_RULE_KINDS,
  excludedSql,
  INCLUDE_RULE_KINDS,
  inGroupSql,
  isIncludeRule,
  lockPageRules,
  MAX_SITEMAP_REFRESH_HOURS,
  MIN_SITEMAP_REFRESH_HOURS,
  type PageGroupRuleKind,
  type PageRules,
  projectPageRules,
  resolveGroupRefs,
  ruleMatches,
  ruleMatchSql,
  ruleTest,
  schema,
  sitemapFilesNamed,
  sitemapRuleValue,
  UUID_LIKE,
} from "@pragnatics/db";
import { and, eq, inArray, or, type SQL, sql } from "drizzle-orm";
import { type BingWeeks, coveredWeeks } from "./bing.ts";
import { notOtherRow, OTHER_PAGE_KEY } from "./filters.ts";
import {
  type GroupDays,
  type GroupRange,
  groupDays,
  groupEntryVisits,
  inRawDays,
  otherDays,
  otherDaysNotes,
  viewedPagesSql,
} from "./group-days.ts";
import { groupTables, PREVIEW_GROUP_ID, type PreviewGroup } from "./group-tables.ts";
import { GSC_INDEX_STATUSES, gscPageKeyStatuses } from "./gsc.ts";
import { askedRange } from "./mixed.ts";
import { projectWeekStartOf } from "./range.ts";
import { sitePartSql } from "./site-health.ts";
import { type Meta, overview, type StatsStores, top } from "./stats.ts";
import { holdsSearch, lowerText, textKey } from "./top-order.ts";

const { pageGroups, pageGroupRules, pageGroupPages, projects } = schema;
type Db = Pick<
  Database,
  "execute" | "select" | "selectDistinct" | "insert" | "delete" | "update" | "transaction"
>;
/** Enough to read groups. */
type ReadDb = Pick<Database, "execute" | "select">;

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

async function project(db: ReadDb, projectId: string) {
  const [row] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!row) throw new Error(`No project with ID ${projectId}`);
  return row;
}

/** The project's page rules (those of its primary analytics connector). */
async function pageRules(db: ReadDb, projectId: string): Promise<PageRules> {
  await project(db, projectId);
  return projectPageRules(db, projectId);
}

/** A transaction of Db. */
type WriteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Writes page keys or rule values built with the project's page rules, in
 * one transaction that holds them (lockPageRules, shared) and reads them
 * there: a change of the rules, or a re-count rebuilding the project's keys,
 * waits for it, so nothing built with old rules is saved after they change.
 */
function writeWithRules<T>(
  db: Db,
  projectId: string,
  write: (tx: WriteTx, rules: PageRules) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await lockPageRules(tx, [projectId], "shared");
    return write(tx, await pageRules(tx, projectId));
  });
}

const NO_HOSTNAMES =
  "This project has no domains set yet, so Pragnatics doesn't know which site to read. Add a domain in Project settings first.";

/** A group by its ID or exact name, as filters read it (resolveGroupRefs). */
async function group(db: ReadDb, projectId: string, ref: string) {
  const rows = await db
    .select()
    .from(pageGroups)
    .where(
      and(
        eq(pageGroups.projectId, projectId),
        or(eq(pageGroups.name, ref), sql`${pageGroups.id}::text = ${ref}`),
      ),
    );
  const [row] = resolveGroupRefs(rows, [ref]);
  if (!row) throw new Error(`No page group with the ID or name "${ref}"`);
  return row;
}

/** A group's ID, from its ID or exact name (as filters and the API take it). */
export async function groupIdOf(db: ReadDb, projectId: string, ref: string) {
  return (await group(db, projectId, ref)).id;
}

function checkName(name: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 200) throw new Error("A group name needs 1 to 200 characters");
  // Filters take a group's ID or name: a name that looks like an ID could be read as another group.
  if (UUID_LIKE.test(trimmed))
    throw new Error("A group name can't look like a group ID; pick another name");
  return trimmed;
}

const safeDecode = (text: string) => {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
};

/**
 * Page keys for a URL or path, using the connector's page rules.
 * The first is the page as written. Stored pageviews keep the path the way
 * the browser sent it, which is sometimes percent-encoded (`/caf%C3%A9`) and
 * sometimes not (`/café`), so the other forms are returned too.
 */
export function pageKeyForms(settings: PageRules, page: string): string[] {
  const text = page.trim();
  if (!text) throw new Error("A page can't be empty");
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(text);
  if (!absolute && !text.startsWith("/")) throw new Error(`Not a page URL or path: ${text}`);
  const host = absolute ? (absolute[1] ?? "").replace(/^[^@]*@/, "") : null;
  const path = (absolute ? absolute[2] || "/" : text.split(/[?#]/)[0]) ?? "/";
  const query = absolute ? (absolute[3] ?? null) : (/\?([^#]*)/.exec(text)?.[1] ?? null);
  const decoded = safeDecode(path);
  const forms = [path, decoded, encodeURI(decoded)];
  return [
    ...new Set(
      forms.map(
        (p) => buildPageKey({ hostname: host, path: p, query: query || null }, settings).pageKey,
      ),
    ),
  ];
}

/** The main page key for each page (as written), without repeats. */
export function pageKeysFor(settings: PageRules, pages: string[]) {
  return [...new Set(pages.map((page) => pageKeyForms(settings, page)[0] as string))];
}

export async function listGroups(db: Db, projectId: string): Promise<GroupSummary[]> {
  await project(db, projectId);
  const rows = await db.execute<{
    id: string;
    name: string;
    breadcrumb_level: number | null;
    rules: { kind: string; value: string; refreshHours?: number }[];
    pages: Record<string, number>;
  }>(sql`
    select g.id::text as id, g.name, g.breadcrumb_level,
      coalesce((select jsonb_agg(
        case when r.refresh_hours is not null
          then jsonb_build_object('kind', r.kind, 'value', r.value, 'refreshHours', r.refresh_hours)
          else jsonb_build_object('kind', r.kind, 'value', r.value) end
        order by r.kind, r.value)
        from (${shownRulesSql(sql.raw("g.id"))}) r), '[]'::jsonb) as rules,
      coalesce((select jsonb_object_agg(source, n) from (
        select source, count(*)::int as n from page_group_pages p where p.group_id = g.id group by source) s),
        '{}'::jsonb) as pages
    from page_groups g where g.project_id = ${projectId} order by g.name`);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    rules: r.rules,
    pages: r.pages,
    breadcrumbLevel: r.breadcrumb_level,
  }));
}

export async function createGroup(db: Db, projectId: string, name: string) {
  await project(db, projectId);
  const clean = checkName(name);
  const [row] = await db
    .insert(pageGroups)
    .values({ projectId, name: clean })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new Error(`A page group named "${clean}" already exists`);
  return { id: row.id, name: row.name };
}

export async function deleteGroup(db: Db, projectId: string, name: string) {
  const g = await group(db, projectId, name);
  await db.delete(pageGroups).where(eq(pageGroups.id, g.id));
}

export async function renameGroup(db: Db, projectId: string, name: string, newName: string) {
  const g = await group(db, projectId, name);
  const clean = checkName(newName);
  const taken = await db
    .select({ id: pageGroups.id })
    .from(pageGroups)
    .where(and(eq(pageGroups.projectId, projectId), eq(pageGroups.name, clean)));
  if (taken.some((t) => t.id !== g.id))
    throw new Error(`A page group named "${clean}" already exists`);
  await db.update(pageGroups).set({ name: clean }).where(eq(pageGroups.id, g.id));
}

/**
 * SQL: a group's rules as people see them, once each. An `exclude_exact`
 * rule is stored as one row per spelling of its page key (cleanRule), all
 * with the same `page`, which is the rule as shown; preview and remove take
 * it back (previewGroup, removeRule).
 */
const shownRulesSql = (groupId: ReturnType<typeof sql.raw>) => sql`
  select distinct kind, coalesce(page, value) as value, refresh_hours from page_group_rules
  where group_id = ${groupId}`;

/**
 * A rule's values as stored. Path rules are written like page keys
 * (pathRuleValue), so a `starts_with` rule of `/Blog/` becomes `/blog` when
 * the page rules lowercase paths, and `/caf%C3%A9/` becomes `/café`.
 * `exclude_exact` takes a page URL or path and stores every form of its page
 * key (pageKeyForms), as stored pageviews may hold any of them; the first is
 * the page as written, the rule's `page`.
 */
function cleanRule(p: PageRules, kind: RuleKind, value: string): string[] {
  if (!RULE_KINDS.includes(kind)) throw new Error(`Unknown rule: ${kind}`);
  const clean = value.trim();
  if (!clean) throw new Error("A rule needs some text to match");
  if (clean.length > 2000) throw new Error("A rule can be at most 2,000 characters");
  if (kind === "sitemap") {
    if (!p.hostnames.length) throw new Error(NO_HOSTNAMES);
    if (/\s/.test(clean)) throw new Error("A sitemap URL or path can't contain spaces");
    if (clean.startsWith("//"))
      throw new Error("Include https:// in a full sitemap URL, or start a path with /");
    if (/^[a-z][a-z0-9+.-]*:/i.test(clean) && !/^https?:\/\//i.test(clean))
      throw new Error(
        "A sitemap URL must start with http:// or https://, or be a path like /sitemap.xml",
      );
    if (/^https?:\/\//i.test(clean)) {
      let parsed: URL;
      try {
        parsed = new URL(clean);
      } catch {
        throw new Error("Enter a valid sitemap URL (for example https://example.com/sitemap.xml)");
      }
      if (!parsed.hostname)
        throw new Error("Enter a valid sitemap URL (for example https://example.com/sitemap.xml)");
      if (!parsed.pathname || parsed.pathname === "/")
        throw new Error(
          "Include the sitemap file path (for example https://example.com/sitemap.xml)",
        );
    }
    const stored = sitemapRuleValue(clean);
    if (!stored || stored === "/")
      throw new Error("Include the sitemap file path (for example /sitemap.xml)");
    // A path like /sitemaps/blog.xml (as GET …/sitemaps lists it) matches by
    // its end, like a file name: sitemaps/blog.xml.
    return [stored];
  }
  if (kind === "exclude_exact") return pageKeyForms(p, clean);
  // Written like page keys: `/caf%C3%A9/` is `/café`, as stored pages are.
  return [pathRuleValue(kind, clean, p)];
}

/** Validates a sitemap file URL or path for a project and returns its normalized rule value. */
export async function validateSitemapRule(
  db: ReadDb,
  projectId: string,
  value: string,
): Promise<string> {
  const p = await pageRules(db, projectId);
  return cleanRule(p, "sitemap", value)[0] as string;
}

/** Validates an optional sitemap refresh interval (1..720 hours; null or 24h stores null = default). */
function cleanRefreshHours(kind: RuleKind, refreshHours?: number | null): number | null {
  if (refreshHours === undefined || refreshHours === null) return null;
  if (kind !== "sitemap") throw new Error("Only sitemap rules can set an update interval");
  if (
    !Number.isInteger(refreshHours) ||
    refreshHours < MIN_SITEMAP_REFRESH_HOURS ||
    refreshHours > MAX_SITEMAP_REFRESH_HOURS
  )
    throw new Error(
      `Sitemap update interval must be a whole number of hours between ${MIN_SITEMAP_REFRESH_HOURS} and ${MAX_SITEMAP_REFRESH_HOURS} (30 days)`,
    );
  return refreshHours === DEFAULT_SITEMAP_REFRESH_HOURS ? null : refreshHours;
}

/**
 * Adds a rule (path, sitemap or exclude). Adding one that is there is safe:
 * an `exclude_exact` page whose every form a saved rule already stores (like
 * `/caf%C3%A9` after `/café`) is that rule, and a `sitemap` rule that is
 * already there updates its `refreshHours`. Answers the rule as listGroups
 * shows it.
 */
export async function addRule(
  db: Db,
  projectId: string,
  name: string,
  kind: RuleKind,
  value: string,
  refreshHours?: number | null,
) {
  if (!RULE_KINDS.includes(kind)) throw new Error(`Unknown rule: ${kind}`);
  const storedRefresh = cleanRefreshHours(kind, refreshHours);
  // Written with the page rules as they are when it commits (writeWithRules).
  return writeWithRules(db, projectId, async (tx, p) => {
    const g = await group(tx, projectId, name);
    const stored = new Map<string, Set<string>>();
    if (kind === "exclude_exact")
      for (const r of await exactRows(tx, g.id))
        stored.set(r.page, (stored.get(r.page) ?? new Set()).add(r.value));
    // A saved rule as listGroups shows it (`other.com/café` is not a URL).
    if (stored.has(value.trim())) return { kind, value: value.trim() };
    const values = cleanRule(p, kind, value);
    let page: string | null = null;
    if (kind === "exclude_exact") {
      page = values[0] as string;
      for (const [shown, forms] of stored)
        if (values.every((v) => forms.has(v))) return { kind, value: shown };
    }
    if (kind === "sitemap") {
      const storedValue = values[0] as string;
      const existing = await tx.execute<{ id: string }>(sql`
        select id from page_group_rules
        where group_id = ${g.id} and kind = 'sitemap' and page is null and value = ${storedValue}`);
      if (!existing[0] && /^https?:\/\//i.test(storedValue)) {
        const parsed = new URL(storedValue);
        const norm = (h: string) =>
          h
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, "")
            .replace(/\/.*$/, "")
            .replace(/:\d+$/, "")
            .replace(/\.+$/, "")
            .replace(/^www\./, "");
        const target = norm(parsed.hostname);
        const onProject = p.hostnames.some((h) => norm(h) === target);
        if (!onProject) {
          // Allow CDN/external origins already seen via robots.txt, Search Console or Bing for this project.
          const originOf = (u: URL) =>
            `${u.protocol}//${u.hostname.toLowerCase().replace(/\.+$/, "")}${u.port ? `:${u.port}` : ""}`;
          const targetOrigin = originOf(parsed);
          const known = await tx.execute<{ url: string }>(sql`
            select url from site_sitemap_files where project_id = ${projectId}
            union all
            select url from (
              select distinct on (g.connector_id, g.path) g.path as url, g.gone
              from gsc_sitemaps g
              join project_connectors pc on pc.connector_id = g.connector_id and pc.project_id = ${projectId}
              order by g.connector_id, g.path, g.day desc
            ) latest_gsc where not gone
            union all
            select b.url from bing_sitemaps b
            join project_connectors pc on pc.connector_id = b.connector_id and pc.project_id = ${projectId}`);
          const allowed = known.some((r) => {
            try {
              return originOf(new URL(r.url)) === targetOrigin;
            } catch {
              return false;
            }
          });
          if (!allowed)
            throw new Error(
              `${parsed.hostname} is not one of this project's domains. Use a sitemap on this project's domain, or add ${parsed.hostname} in Project settings.`,
            );
        }
      }
      if (existing[0]) {
        await tx
          .update(pageGroupRules)
          .set({ refreshHours: storedRefresh })
          .where(eq(pageGroupRules.id, existing[0].id));
      } else {
        await tx
          .insert(pageGroupRules)
          .values({
            groupId: g.id,
            kind,
            value: storedValue,
            page: null,
            refreshHours: storedRefresh,
          })
          .onConflictDoNothing();
      }
      return {
        kind,
        value: storedValue,
        ...(storedRefresh !== null ? { refreshHours: storedRefresh } : {}),
      };
    }
    await tx
      .insert(pageGroupRules)
      .values(values.map((v) => ({ groupId: g.id, kind, value: v, page })))
      .onConflictDoNothing();
    return { kind, value: page ?? (values[0] as string) };
  });
}

/** A group's `exclude_exact` rows: their page (the rule) and spelling. */
async function exactRows(db: ReadDb, groupId: string) {
  return db.execute<{ page: string; value: string }>(sql`
    select coalesce(page, value) as page, value from page_group_rules
    where group_id = ${groupId} and kind = 'exclude_exact'`);
}

/**
 * Removes a rule, given its value as stored, as shown or as it was added.
 * An `exclude_exact` rule goes with every stored form of its page: the rule
 * shown with that value (its `page`), else the rules with that spelling.
 */
export async function removeRule(
  db: Db,
  projectId: string,
  name: string,
  kind: string,
  value: string,
) {
  const g = await group(db, projectId, name);
  const values = [value];
  if (RULE_KINDS.includes(kind as RuleKind))
    try {
      values.push(...cleanRule(await pageRules(db, projectId), kind as RuleKind, value));
    } catch {}
  let match = inArray(pageGroupRules.value, [...new Set(values)]);
  if (kind === "exclude_exact") {
    // The rule shown (or added) with this value, else the rules storing it.
    const shown = new Set([value.trim(), values[1]]);
    const asked = new Set(values);
    const rows = await exactRows(db, g.id);
    let pages = rows.filter((r) => shown.has(r.page));
    if (!pages.length) pages = rows.filter((r) => asked.has(r.value));
    if (!pages.length) throw new Error(`Group "${g.name}" has no ${kind} rule "${value}"`);
    const page = sql`coalesce(${pageGroupRules.page}, ${pageGroupRules.value})`;
    match = inArray(page, [...new Set(pages.map((r) => r.page))]);
  }
  const removed = await db
    .delete(pageGroupRules)
    .where(and(eq(pageGroupRules.groupId, g.id), eq(pageGroupRules.kind, kind as RuleKind), match))
    .returning();
  if (removed.length === 0) throw new Error(`Group "${g.name}" has no ${kind} rule "${value}"`);
}

function checkCount(pages: string[]) {
  if (pages.length === 0) throw new Error("Give at least one page");
  if (pages.length > MAX_PAGES_PER_CALL)
    throw new Error(`At most ${MAX_PAGES_PER_CALL} pages at a time; send the rest in another call`);
}

/** At most this many examples of lines that are not pages. */
const INVALID_EXAMPLES = 20;

/**
 * Adds pages (URLs or paths, one per line from a pasted list or file).
 * Already listed pages are left as they are. Blank lines are skipped; lines
 * that are not a page URL or path are counted and skipped, with examples.
 */
export async function addPages(
  db: Db,
  projectId: string,
  name: string,
  pages: string[],
  how: AddMethod = "manual",
) {
  checkCount(pages);
  if (how !== "manual" && how !== "import") throw new Error('source is "manual" or "import"');
  // Written with the page rules as they are when it commits (writeWithRules).
  return writeWithRules(db, projectId, (tx, p) => addPagesWith(tx, p, projectId, name, pages, how));
}

async function addPagesWith(
  db: WriteTx,
  p: PageRules,
  projectId: string,
  name: string,
  pages: string[],
  how: AddMethod,
) {
  const g = await group(db, projectId, name);
  const good: string[] = [];
  const invalid: string[] = [];
  for (const line of pages) {
    if (!line.trim()) continue;
    try {
      pageKeyForms(p, line);
      good.push(line);
    } catch {
      invalid.push(line.trim().slice(0, 300));
    }
  }
  const keys = pageKeysFor(p, good);
  const there = new Set<string>();
  for (let i = 0; i < keys.length; i += 1000) {
    const rows = await db
      .selectDistinct({ pageKey: pageGroupPages.pageKey })
      .from(pageGroupPages)
      .where(
        and(
          eq(pageGroupPages.groupId, g.id),
          inArray(pageGroupPages.pageKey, keys.slice(i, i + 1000)),
        ),
      );
    for (const r of rows) there.add(r.pageKey);
  }
  const all = [...new Set(good.flatMap((page) => pageKeyForms(p, page)))];
  for (let i = 0; i < all.length; i += 1000)
    await db
      .insert(pageGroupPages)
      .values(all.slice(i, i + 1000).map((pageKey) => ({ groupId: g.id, pageKey, source: how })))
      .onConflictDoNothing();
  const added = keys.filter((k) => !there.has(k)).length;
  return {
    added,
    alreadyThere: keys.length - added,
    pages: keys.length,
    invalid: { count: invalid.length, examples: invalid.slice(0, INVALID_EXAMPLES) },
  };
}

/**
 * Breadcrumb levels the site reader turns into groups: with `Home > Docs > Setup`,
 * level 2 makes the group "Docs" and level 3 "Setup". An empty list turns it off.
 */
export async function setBreadcrumbLevels(db: Db, projectId: string, levels: number[]) {
  const p = await pageRules(db, projectId);
  const clean = [...new Set(levels)].sort((a, b) => a - b);
  if (clean.some((l) => !Number.isInteger(l) || l < 1 || l > 10))
    throw new Error("Breadcrumb levels are whole numbers from 1 to 10");
  if (clean.length && !p.hostnames.length) throw new Error(NO_HOSTNAMES);
  await db.update(projects).set({ breadcrumbLevels: clean }).where(eq(projects.id, projectId));
  return clean;
}

/** How a page got into a group (listed pages). */
export type ListedSource = (typeof schema.PAGE_GROUP_SOURCES)[number];
const isSource = (s: unknown): s is ListedSource =>
  typeof s === "string" && (schema.PAGE_GROUP_SOURCES as readonly string[]).includes(s);
const checkSource = (s: unknown): ListedSource => {
  if (!isSource(s)) throw new Error(`source is one of ${schema.PAGE_GROUP_SOURCES.join(", ")}`);
  return s;
};

/**
 * Removes pages from a group, however they got in, or with `source` only the
 * way they got in that way (a page also sent by the site's scripts stays). Path
 * rules still match.
 */
export async function removePages(
  db: Db,
  projectId: string,
  name: string,
  pages: string[],
  source?: string,
) {
  checkCount(pages);
  const from = source === undefined ? undefined : checkSource(source);
  const p = await pageRules(db, projectId);
  const g = await group(db, projectId, name);
  const forms = [...(await removalKeys(db, p, g.id, pages)).values()];
  const main = new Set(forms.map((f) => f[0] as string));
  const keys = [...new Set(forms.flat())];
  let removed = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const rows = await db
      .delete(pageGroupPages)
      .where(
        and(
          eq(pageGroupPages.groupId, g.id),
          inArray(pageGroupPages.pageKey, keys.slice(i, i + 1000)),
          from ? eq(pageGroupPages.source, from) : undefined,
        ),
      )
      .returning();
    removed += rows.filter((r) => main.has(r.pageKey)).length;
  }
  return { removed };
}

/**
 * The page keys to take off a group for each page given: a URL or path in
 * every spelling (pageKeyForms), or a page key the group lists, as it is
 * (the pages list shows keys, and another host's are like `other.com/a`,
 * which is not a URL), with its other spellings. The first key is the main one.
 */
async function removalKeys(db: ReadDb, p: PageRules, groupId: string, pages: string[]) {
  const forms = new Map<string, string[]>();
  const keys: string[] = [];
  for (const page of pages) {
    try {
      forms.set(page, pageKeyForms(p, page));
    } catch {
      keys.push(page.trim());
    }
  }
  if (!keys.length) return forms;
  const listed = new Set<string>();
  for (let i = 0; i < keys.length; i += 1000) {
    const rows = await db
      .select({ key: pageGroupPages.pageKey })
      .from(pageGroupPages)
      .where(
        and(
          eq(pageGroupPages.groupId, groupId),
          inArray(pageGroupPages.pageKey, keys.slice(i, i + 1000)),
        ),
      );
    for (const r of rows) listed.add(r.key);
  }
  for (const page of pages) {
    if (forms.has(page)) continue;
    const key = page.trim();
    if (!listed.has(key))
      throw new Error(`Not a page URL or path, or a page the group lists: ${key}`);
    forms.set(page, [key, ...otherSpellings(p, key)]);
  }
  return forms;
}

/** A listed key of another host (`other.com/café`): its other spellings, when it reads as one. */
function otherSpellings(p: PageRules, key: string): string[] {
  try {
    const forms = pageKeyForms(p, `https://${key}`);
    return forms[0] === key ? forms.slice(1) : [];
  } catch {
    return [];
  }
}

/** Takes every page listed one way (`manual`, `import`…) off a group's list: `{removed}` page keys. */
export async function removeListed(db: Db, projectId: string, name: string, source: string) {
  const from = checkSource(source);
  const g = await group(db, projectId, name);
  const rows = await db
    .delete(pageGroupPages)
    .where(and(eq(pageGroupPages.groupId, g.id), eq(pageGroupPages.source, from)))
    .returning();
  return { removed: rows.length };
}

/** A page in a group: how it got in (`manual`… or `rule: starts_with /blog`). */
export interface GroupPage {
  page: string;
  how: string[];
  /** In the last 30 days, from the counted connector; null without one. */
  pageviews?: number | null;
}

const ruleHow = (r: { kind: string; value: string }) => `rule: ${r.kind} ${r.value}`;

/** The ways a page got in, as shown: its ways sorted, exclude rules last. */
function howOf(ways: string[]) {
  const out = ways.filter((w) => w.startsWith("rule: exclude_")).sort();
  const kept = ways.filter((w) => !w.startsWith("rule: exclude_")).sort();
  return [...kept, ...out];
}

/**
 * How a page with traffic got into a group, from its listed ways and the
 * group's rules, as members counts it: null when the group doesn't take it
 * (neither listed nor matched by an include rule, or matched by an exclude rule).
 */
function seenHow(
  listed: string[] | undefined,
  rules: { kind: string; value: string }[],
  key: string,
): string[] | null {
  const matching = rules.filter((r) => ruleMatches(r, key));
  if (!listed && !matching.some((r) => ruleTest(r.kind)?.exclude === false)) return null;
  const ways = [...new Set([...(listed ?? []), ...matching.map(ruleHow)])];
  return ways.some((w) => w.startsWith("rule: exclude_")) ? null : howOf(ways);
}

const LISTED_COLUMNS = { page_key: "VARCHAR", way: "VARCHAR" } as const;

/**
 * Listed pages (`select page_key, way`, Postgres) for the counting copy: each
 * way's page keys as one value joined by line breaks (groupTables does the
 * same), so 500,000 listed pages never become 500,000 rows here.
 */
async function listedTable(db: ReadDb, rows: SQL): Promise<ExtraTable> {
  const joined = await db.execute<{ way: string; page_key: string; breaks: number }>(sql`
    select way, string_agg(page_key, E'\n') as page_key,
      count(*) filter (where strpos(page_key, E'\n') > 0)::int as breaks
    from (select distinct page_key, way from (${rows}) r) l group by way`);
  if (!joined.some((j) => j.breaks > 0))
    return {
      columns: LISTED_COLUMNS,
      rows: joined.map(({ way, page_key }) => ({ way, page_key })),
      split: "page_key",
    };
  const all = await db.execute<{ way: string; page_key: string }>(sql`
    select distinct page_key, way from (${rows}) r`);
  return { columns: LISTED_COLUMNS, rows: all };
}

/** A saved group's listed pages, for the counting copy (listedTable). */
const savedListed = (db: ReadDb, groupId: string) =>
  listedTable(
    db,
    sql`select page_key, source as way from page_group_pages where group_id = ${groupId}`,
  );

/** A group's pages, counted and paged in the counting copy. */
interface Members {
  /** Pages the group takes that match the ask's source and search. */
  total: number;
  /** Those pages, sorted by page key and paged. */
  pages: { page: string; how: string[] }[];
  /** Pages exclude rules remove: how many, and the first few by page key. */
  excluded: { count: number; sample: { page: string; how: string[] }[] };
}

/**
 * The CTEs every count of a group's pages starts with (members, groupHealth):
 * `member` holds each page the group's listed pages or include rules take,
 * with its ways (`ways`), whether a way keeps it (`kept`) and whether an
 * exclude rule removes it (`removed`). Run with memberTables.
 */
function memberCtes(
  rules: { kind: string; value: string }[],
  from: AnalyticsConnectorRow | null,
): SQL {
  const hideBots = filtersBots(from);
  const seen =
    from && rules.some((r) => ruleTest(r.kind)?.exclude === false)
      ? sql`select distinct page_key from pageviews${hideBots ? sql` where not coalesce(is_bot, false)` : sql``}
        union select distinct page_key from totals_breakdowns where kind in ('page', 'page_month') and page_key is not null and page_key <> ${OTHER_PAGE_KEY}`
      : sql`select null::varchar as page_key where false`;
  return sql`
    with listed as (select distinct page_key, way from group_listed),
    seen as (${seen}),
    inc as (select distinct s.page_key from seen s join group_rules r
      on ${isIncludeRule("r")} and ${ruleMatchSql(sql.raw("s.page_key"), "r")}),
    ways as (
      select page_key, way from listed
      union
      select k.page_key, 'rule: ' || r.kind || ' ' || r.value as way
      from (select page_key from listed union select page_key from inc) k
      join group_rules r on ${ruleMatchSql(sql.raw("k.page_key"), "r")}),
    member as materialized (
      select page_key, list(way) as ways,
        bool_or(not starts_with(way, 'rule: exclude_')) as kept,
        bool_or(starts_with(way, 'rule: exclude_')) as removed
      from ways group by page_key)`;
}

/** The tables memberCtes reads: the listed pages and the rules that test page keys. */
const memberTables = (listed: ExtraTable, rules: { kind: string; value: string }[]) =>
  ({
    group_listed: listed,
    group_rules: { columns: { kind: "VARCHAR", value: "VARCHAR" }, rows: rules },
  }) as const;

/**
 * Every page a group takes, with how each got in, and the pages its exclude
 * rules remove (with the rule that removed them): counted, filtered, sorted
 * and paged in the counting copy, so only the shown pages are read. Rule-
 * matched pages are those with traffic, from the connector's counting copy
 * (pageviews and stored pages); listed pages are always there. Matching is
 * the shared definition (@pragnatics/db page-groups.ts). Pages sort by page key in
 * JavaScript's order (textKey), as they always have.
 */
async function members(
  s: Pick<StatsStores, "analytics">,
  listed: ExtraTable,
  allRules: { kind: string; value: string }[],
  from: AnalyticsConnectorRow | null,
  ask: {
    limit: number;
    offset: number;
    source?: string | null;
    search?: string;
    /** Only pages with no pageview in these days (needs `from`): viewedPagesSql. */
    noViews?: SQL;
  },
): Promise<Members> {
  const rules = allRules.filter((r) => ruleTest(r.kind));
  const keep = [
    ...(ask.source ? [sql`list_contains(ways, ${ask.source})`] : []),
    ...(ask.search ? [holdsSearch(lowerText(sql.raw("page_key")), ask.search)] : []),
    ...(ask.noViews && from ? [sql`page_key not in (select page_key from viewed)`] : []),
  ];
  const sortKey = textKey(sql.raw("page_key"));
  const query = sql`
    ${memberCtes(rules, from)},
    ${ask.noViews && from ? sql`viewed as materialized (${ask.noViews}),` : sql``}
    shown as materialized (
      select page_key, ways from member where kept and not removed
      ${keep.length ? sql`and ${sql.join(keep, sql` and `)}` : sql``}),
    excluded as materialized (select page_key, ways from member where kept and removed)
    select 'total' as part, null::varchar as page_key, null::varchar as ways,
      (select count(*) from shown) as n
    union all
    select 'excluded', null, null, (select count(*) from excluded)
    union all
    select * from (select 'page', page_key, to_json(ways)::varchar, 0 from shown
      order by ${sortKey} limit ${ask.limit} offset ${ask.offset})
    union all
    select * from (select 'example', page_key, to_json(ways)::varchar, 0 from excluded
      order by ${sortKey} limit ${EXCLUDED_EXAMPLES})`;
  const tables = memberTables(listed, rules);
  const rows = await (from
    ? s.analytics.query<MemberRow>(from.id, query, { tables })
    : s.analytics.queryTables<MemberRow>(query, tables));
  const count = (part: string) => Number(rows.find((r) => r.part === part)?.n ?? 0);
  const list = (part: string) =>
    sortRows(
      rows
        .filter((r) => r.part === part)
        .map((r) => ({ page: r.page_key as string, how: howOf(JSON.parse(r.ways as string)) })),
    );
  return {
    total: count("total"),
    pages: list("page"),
    excluded: { count: count("excluded"), sample: list("example") },
  };
}

type MemberRow = { part: string; page_key: string | null; ways: string | null; n: number };

/** Rows by page key, in JavaScript's order. */
const sortRows = <T extends { page: string }>(rows: T[]) =>
  rows.sort((a, b) => (a.page < b.page ? -1 : a.page > b.page ? 1 : 0));

/**
 * members, or, while the connector's counting copy is still being built,
 * the listed pages only, with no connector to count in and a note saying why.
 */
async function membersOrListed(
  s: Pick<StatsStores, "analytics">,
  listed: ExtraTable,
  rules: { kind: string; value: string }[],
  from: AnalyticsConnectorRow | null,
  ask: Parameters<typeof members>[4],
) {
  try {
    // Fails at once while the copy is being built, even with no rules to match.
    return { ...(await members(s, listed, rules, from, ask)), from, note: null };
  } catch (error) {
    if (!(error instanceof CountingCopyNotReady)) throw error;
    return { ...(await members(s, listed, rules, null, ask)), from: null, note: error.message };
  }
}

/** The saved group's rules. */
const savedRules = (db: ReadDb, groupId: string) =>
  db.execute<{ kind: string; value: string }>(sql`
    select distinct kind, value from page_group_rules where group_id = ${groupId} order by kind, value`);

/** The connector pages are counted in: the asked one, else the primary; null with no analytics connector. */
async function countedConnector(db: ReadDb, projectId: string, connector?: string) {
  try {
    return await analyticsConnector(db, projectId, connector);
  } catch (error) {
    if (error instanceof ConnectorNotFound && !connector) return null;
    throw error;
  }
}

const NO_ANALYTICS =
  "This project has no website traffic source (the Pragnatics tag, Umami or Google Analytics), so pageviews and the pages the rules match aren't known.";

/** Pageviews in the last 30 days of exactly these page keys. */
async function pagePageviews(
  s: StatsStores,
  projectId: string,
  connector: AnalyticsConnectorRow,
  keys: string[],
  now?: Date,
) {
  if (!keys.length) return new Map<string, number | null>();
  const list = await top(s, {
    projectId,
    now,
    connector: connector.id,
    range: "last_30_days",
    by: "page",
    values: keys,
    limit: keys.length,
  });
  return new Map(list.rows.map((r) => [r.value as string, r.pageviews]));
}

/** What the answers about a group's pages say about the counted days. */
function pagesMeta(
  connector: AnalyticsConnectorRow | null,
  m: Meta | null,
  notes: string[],
  /** Pages without views: the instants are the days these read (groupDays). */
  days?: GroupDays | null,
) {
  const counted = days?.counted;
  return {
    connector: connector ? { connectorId: connector.id, name: connector.name } : null,
    range:
      m?.range && counted
        ? { ...m.range, from: counted.from.toISOString(), to: counted.to.toISOString() }
        : (m?.range ?? null),
    copy: m?.copy ?? null,
    notes: [...(m?.notes ?? []), ...notes],
  };
}

/** The stores the page numbers are counted with: never a live ask to the connector. */
const counting = (s: StatsStores): StatsStores => ({ db: s.db, analytics: s.analytics });

/**
 * The pages in a group and how each got in: listed pages, plus pages with
 * traffic that an include rule matches, in the asked website analytics
 * connector (connector ID or name), else the project's primary. Pages an
 * exclude rule matches are not in `pages`: `excluded` counts them. Pages are
 * sorted by page key and paged; each has its pageviews in the last 30 days.
 */
export async function groupPages(
  s: StatsStores,
  projectId: string,
  name: string,
  options: {
    limit?: number;
    offset?: number;
    connector?: string;
    /** Only pages listed this way (`manual`, `import`…). */
    source?: string;
    /** Only pages whose key has this text (any case). */
    search?: string;
    /** Only pages with no pageview in `range` (pageviews are then that range's). */
    noViews?: boolean;
    /** With noViews: the days (default last_30_days). */
    range?: GroupRange;
    now?: Date;
  } = {},
) {
  const { db } = s;
  const { now } = options;
  const g = await group(db, projectId, name);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 1000);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
  const source = options.source ? checkSource(options.source) : null;
  const search = options.search?.trim().toLowerCase() ?? "";
  const rules = await savedRules(db, g.id);
  const asked = await countedConnector(db, projectId, options.connector);
  const range = options.noViews ? (options.range ?? "last_30_days") : "last_30_days";
  // Pages without views: the days asked, as the stats answers split them.
  let days: GroupDays | null = null;
  let daysNote: string | null = null;
  if (options.noViews && asked)
    try {
      days = await groupDays(s, projectId, asked, range, now);
    } catch (error) {
      if (!(error instanceof CountingCopyNotReady)) throw error;
      daysNote = error.message;
    }
  const { total, pages, excluded, from, note } = await membersOrListed(
    s,
    await savedListed(db, g.id),
    rules,
    options.noViews && !days ? null : asked,
    {
      limit,
      offset,
      source,
      search,
      ...(days ? { noViews: viewedPagesSql(days, filtersBots(asked)) } : {}),
    },
  );
  const shown = pages.map((p) => p.page);
  const stores = counting(s);
  const [views, sum] = from
    ? await Promise.all([
        days
          ? new Map<string, number | null>()
          : pagePageviews(stores, projectId, from, shown, now),
        overview(stores, {
          projectId,
          now,
          connector: from.id,
          range,
          filters: [{ field: "group", values: [g.id] }],
        }),
      ])
    : [new Map<string, number | null>(), null];
  const notes = from
    ? [
        ...(days?.notes ?? []),
        ...(days ? otherDaysNotes(await otherDays(stores, from.id, days, "page")) : []),
      ]
    : [
        daysNote ?? note ?? NO_ANALYTICS,
        ...(options.noViews
          ? [
              "Pageviews are not known, so pages without views can't be told apart: these are the group's listed pages.",
            ]
          : []),
      ];
  return {
    group: { id: g.id, name: g.name },
    total,
    pageviews: sum?.current.pageviews ?? null,
    pages: pages.map(({ page, how }) => ({
      page,
      how,
      pageviews: from ? (views.get(page) ?? 0) : null,
    })),
    more: total > offset + limit,
    excluded,
    meta: pagesMeta(from, sum?.meta ?? null, notes, days),
  };
}

/** At most this many excluded pages are shown. */
const EXCLUDED_EXAMPLES = 20;

/** At most this many pages in a preview's sample. */
const PREVIEW_SAMPLE = 50;
/** At most this many rules in a preview. */
const MAX_PREVIEW_RULES = 200;

/**
 * Which pages a group would take, before it is saved: rules (path, exclude
 * or sitemap) and listed pages (URLs or paths), counted like a saved group.
 * Answers the matched pages, their pageviews in the last 30 days, a sample
 * of the busiest pages with how each got in, and the pages exclude rules
 * remove. Read only.
 */
export async function previewGroup(
  s: StatsStores,
  projectId: string,
  input: {
    rules: { kind: string; value: string }[];
    pages?: string[];
    /** A saved group (ID or name): its listed pages are in the preview too, as when saved. */
    group?: string;
    /**
     * With `group`: listed pages to count as taken off, as if removed first: a
     * whole way (`{source: "manual"}`) or some of its pages (`{source, pages}`).
     */
    unlist?: { source: string; pages?: string[] }[];
    connector?: string;
    /**
     * Reads sitemap rules' files the site reader hasn't read lately, and says
     * how far each got (the API's on-demand reads, @pragnatics/site-reader
     * SitemapReads). Without it, sitemap rules count what was read before.
     */
    readSitemaps?: (files: string[]) => Promise<SitemapFileState[]>;
    /** For tests. */
    now?: Date;
  },
) {
  const { db } = s;
  const p = await pageRules(db, projectId);
  if (!Array.isArray(input.rules)) throw new Error('Send "rules" as a list of {kind, value}');
  if (input.rules.length > MAX_PREVIEW_RULES)
    throw new Error(`At most ${MAX_PREVIEW_RULES} rules in a preview`);
  if ((input.pages?.length ?? 0) > MAX_PREVIEW_PAGES)
    throw new Error(`At most ${MAX_PREVIEW_PAGES} pages in a preview`);
  const saved = input.group === undefined ? null : await group(db, projectId, input.group);
  // A saved exclude_exact rule, as GET …/groups shows it (its page): the
  // spellings it stores. A new one: every form of its page, as saving it
  // stores them all.
  const spellings = new Map<string, string[]>();
  for (const r of saved ? await exactRows(db, saved.id) : [])
    spellings.set(r.page, [...(spellings.get(r.page) ?? []), r.value]);
  const rules = input.rules.flatMap((r) => {
    if (!r || typeof r.kind !== "string" || typeof r.value !== "string")
      throw new Error('Send each rule as {"kind": "...", "value": "..."}');
    const stored = r.kind === "exclude_exact" ? spellings.get(r.value.trim()) : undefined;
    return (stored ?? cleanRule(p, r.kind as RuleKind, r.value)).map((value) => ({
      kind: r.kind,
      value,
    }));
  });
  // Listed pages: the saved group's, as stored (less the ones taken off),
  // the sitemap rules' pages and the ones sent, all read in Postgres (a
  // group can list 500,000 pages). Every form of a sent page is listed, as
  // adding it stores them all (pageKeyForms).
  const unlist = input.unlist ?? [];
  if (!Array.isArray(unlist)) throw new Error('Send "unlist" as a list of {source, pages}');
  if (unlist.length && !saved) throw new Error('"unlist" needs "group"');
  // Whole ways taken off, and (page key, way) pairs taken off.
  const offWays: string[] = [];
  const offPages: { k: string; w: string }[] = [];
  let unlisted = 0;
  for (const u of unlist) {
    checkSource(u?.source);
    if (u.pages === undefined) continue;
    if (!Array.isArray(u.pages) || u.pages.some((x) => typeof x !== "string"))
      throw new Error(
        'Send "unlist" pages as a list of URLs or paths, or page keys the group lists',
      );
    unlisted += u.pages.length;
  }
  if (unlisted > MAX_PAGES_PER_CALL)
    throw new Error(`At most ${MAX_PAGES_PER_CALL} pages to take off in a preview`);
  for (const u of unlist) {
    if (u.pages === undefined) {
      offWays.push(u.source);
      continue;
    }
    // Pages as removing them reads them: URLs, paths, or the group's listed keys.
    const forms = await removalKeys(db, p, (saved as { id: string }).id, u.pages);
    for (const key of [...forms.values()].flat()) offPages.push({ k: key, w: u.source });
  }
  const sent = new Set<string>();
  const invalid: string[] = [];
  for (const page of input.pages ?? []) {
    if (typeof page !== "string") throw new Error('Send "pages" as a list of URLs or paths');
    if (!page.trim()) continue;
    try {
      for (const key of pageKeyForms(p, page)) sent.add(key);
    } catch {
      invalid.push(page.trim().slice(0, 300));
    }
  }
  const notes: string[] = [];
  const sitemaps = [...new Set(rules.filter((r) => r.kind === "sitemap").map((r) => r.value))];
  // Files not read lately are read first (up to a short wait).
  const files = sitemaps.length && input.readSitemaps ? await input.readSitemaps(sitemaps) : null;
  // Each note once (files not read because too many were asked for share one).
  for (const f of files ?? []) if (f.note && !notes.includes(f.note)) notes.push(f.note);
  // What the site reader has read from those sitemap files (matched in one
  // spelling, also files an older read stored in another).
  const named = sitemaps.length ? await sitemapFilesNamed(db, projectId, sitemaps) : [];
  const parts: SQL[] = [];
  if (saved)
    parts.push(sql`select page_key, source as way from page_group_pages
      where group_id = ${saved.id}
        and source not in (select jsonb_array_elements_text(${JSON.stringify(offWays)}::jsonb))
        and not exists (select 1 from jsonb_to_recordset(${JSON.stringify(offPages)}::jsonb) o(k text, w text)
          where o.k = page_key and o.w = source)`);
  const fromSitemaps = named.length
    ? sql`select distinct s.page_key, 'rule: sitemap ' || n.value as way
      from site_pages s cross join lateral unnest(s.sitemaps) sf(f)
      join jsonb_to_recordset(${JSON.stringify(named)}::jsonb) n(value text, file text) on n.file = sf.f
      where s.project_id = ${projectId} and s.in_sitemap`
    : null;
  if (fromSitemaps) parts.push(fromSitemaps);
  if (sent.size)
    parts.push(sql`select k as page_key, 'listed' as way
      from jsonb_array_elements_text(${JSON.stringify([...sent])}::jsonb) k`);
  const listedRows = parts.length
    ? sql.join(parts, sql` union all `)
    : sql`select null::text as page_key, null::text as way where false`;
  const [listed, sitemapPages] = await Promise.all([
    listedTable(db, listedRows),
    fromSitemaps
      ? db.execute<{ found: boolean }>(sql`select exists (${fromSitemaps}) as found`)
      : Promise.resolve([{ found: false }]),
  ]);
  if (sitemaps.length && !sitemapPages[0]?.found && !files)
    notes.push("Pragnatics hasn't read these sitemap files yet, so they add no pages so far.");
  const asked = await countedConnector(db, projectId, input.connector);
  // The first pages by page key: enough to fill the sample after the busiest.
  const {
    total: size,
    pages,
    excluded,
    from,
    note,
  } = await membersOrListed(s, listed, rules, asked, {
    limit: PREVIEW_SAMPLE * 2,
    offset: 0,
  });
  const preview: PreviewGroup = {
    listed,
    rules: rules.filter((r) => r.kind !== "sitemap"),
  };
  const stores = counting(s);
  const ask = {
    projectId,
    now: input.now,
    connector: from?.id,
    range: "last_30_days" as const,
    filters: [{ field: "group" as const, values: [PREVIEW_GROUP_ID] }],
    previewGroup: preview,
  };
  const [total, busiest] =
    from && size
      ? await Promise.all([
          overview(stores, ask),
          top(stores, { ...ask, by: "page", sort: "pageviews", limit: PREVIEW_SAMPLE }),
        ])
      : [null, null];
  // How the busiest pages got in: their listed ways, read for them alone.
  const busy = (busiest?.rows ?? []).map((r) => r.value as string);
  const ways = new Map<string, string[]>();
  if (busy.length)
    for (const r of await db.execute<{ page_key: string; ways: string[] }>(sql`
      select page_key, array_agg(distinct way) as ways from (${listedRows}) l
      where page_key in (select jsonb_array_elements_text(${JSON.stringify(busy)}::jsonb))
      group by page_key`))
      ways.set(r.page_key, r.ways);
  const sample: GroupPage[] = [];
  for (const r of busiest?.rows ?? []) {
    const page = r.value as string;
    const how = seenHow(ways.get(page), rules, page);
    if (how) sample.push({ page, how, pageviews: r.pageviews });
  }
  const inSample = new Set(sample.map((x) => x.page));
  for (const { page, how } of pages) {
    if (sample.length >= PREVIEW_SAMPLE) break;
    if (!inSample.has(page)) sample.push({ page, how, pageviews: from ? 0 : null });
  }
  if (!from) notes.push(note ?? NO_ANALYTICS);
  return {
    pages: size,
    pageviews: from ? (total?.current.pageviews ?? 0) : null,
    sample,
    excluded,
    invalid: { count: invalid.length, examples: invalid.slice(0, INVALID_EXAMPLES) },
    ...(files ? { sitemaps: files } : {}),
    meta: pagesMeta(from, total?.meta ?? null, notes),
  };
}

/** What a preview knows about one sitemap rule's file (@pragnatics/site-reader SitemapReads). */
export interface SitemapFileState {
  file: string;
  state: "read" | "reading" | "busy" | "failed";
  pages: number;
  note: string | null;
}

/**
 * Each group's page count (listed pages and pages with traffic its rules
 * match, without excluded ones) and pageviews in the last 30 days: one
 * counting copy query for each number, for all groups at once.
 */
export async function groupNumbers(
  s: StatsStores,
  projectId: string,
  connector?: string,
  now?: Date,
  options: { skipPageviews?: boolean } = {},
) {
  const numbers = new Map<string, { pages: number; pageviews30d: number | null }>();
  const from = await countedConnector(s.db, projectId, connector);
  if (!from) return { numbers, meta: pagesMeta(null, null, [NO_ANALYTICS]) };
  // Every group's tables, read once for both questions (millions of listed
  // pages in a project with many big groups).
  const tables = groupTables(s.db, projectId);
  tables.catch(() => {});
  const hideBots = filtersBots(from);
  const [counts, byGroup, resolvedTables] = await Promise.all([
    tables.then((t) =>
      s.analytics.query<{ id: string; pages: number }>(
        from.id,
        sql`
        with seen as (select distinct page_key from pageviews${hideBots ? sql` where not coalesce(is_bot, false)` : sql``}
          union select distinct page_key from totals_breakdowns where kind in ('page', 'page_month') and page_key is not null and page_key <> ${OTHER_PAGE_KEY}),
        -- As groupPages counts: pages with traffic the group takes, and its own
        -- listed pages (never another group's) that no exclude rule removes.
        taken as (
          select g.id, s.page_key from page_groups g
          join seen s on ${inGroupSql(sql.raw("s.page_key"), sql.raw("g.id"))}
          union
          select gp.group_id as id, gp.page_key from page_group_pages gp
          where not ${excludedSql(sql.raw("gp.page_key"), sql.raw("gp.group_id"))})
        select id, count(*)::int as pages from taken group by id`,
        { tables: t },
      ),
    ),
    options.skipPageviews
      ? Promise.resolve(null)
      : groupPageviews({ ...counting(s), sharedGroups: tables }, projectId, from.id, now),
    tables,
  ]);
  const pages = new Map(counts.map((c) => [c.id, c.pages]));
  const views = new Map((byGroup?.rows ?? []).map((r) => [r.value as string, r.pageviews]));
  for (const row of resolvedTables.page_groups?.rows ?? []) {
    const id = String(row.id);
    numbers.set(id, {
      pages: pages.get(id) ?? 0,
      pageviews30d: byGroup ? (views.get(id) ?? 0) : null,
    });
  }
  return { numbers, meta: pagesMeta(from, byGroup?.meta ?? null, []) };
}

/**
 * Every group's pageviews in the last 30 days, as the top list by group
 * answers them, paged through, so a project with more groups than one page
 * of the list (1,000) still gets each group's own number.
 */
export async function groupPageviews(
  s: StatsStores,
  projectId: string,
  connector: string,
  now?: Date,
  pageSize = 1000,
) {
  const ask = {
    projectId,
    now,
    connector,
    range: "last_30_days" as const,
    by: "group" as const,
    limit: pageSize,
    sort: "value",
    dir: "asc" as const,
  };
  const first = await top(s, ask);
  const rows = [...first.rows];
  for (let offset = pageSize; rows.length === offset; offset += pageSize)
    rows.push(...(await top(s, { ...ask, offset })).rows);
  return { rows, meta: first.meta };
}

/** The health card's sources: every way a listed page can get in, and `rule`. */
export const HEALTH_SOURCES = [...schema.PAGE_GROUP_SOURCES, "rule"] as const;

/** The project's connectors of one type, oldest first. */
async function connectorIdsOf(db: ReadDb, projectId: string, type: "gsc" | "bing") {
  const rows = await db.execute<{ id: string }>(sql`
    select c.id::text as id from project_connectors pc join connectors c on c.id = pc.connector_id
    where pc.project_id = ${projectId} and c.type = ${type}
    order by pc.created_at, c.id`);
  return rows.map((r) => r.id);
}

const KEY_COLUMNS = { page_key: "VARCHAR" } as const;
const keyTable = (keys: string[]): ExtraTable => ({
  columns: KEY_COLUMNS,
  rows: [...new Set(keys)].map((page_key) => ({ page_key })),
});

/**
 * A group's health for the dashboard (docs/api.md, Page groups): its
 * pages by how they got in, how many had views in the range, Google's index
 * status from URL inspection, and what Bing's stored data shows of them.
 * Every count is of the same pages as groupPages (`pages.total`), matched by
 * page key, in one counting copy query.
 */
export async function groupHealth(
  s: StatsStores,
  projectId: string,
  name: string,
  options: { range?: GroupRange; connector?: string; now?: Date } = {},
) {
  const { db } = s;
  const g = await group(db, projectId, name);
  const rules = (await savedRules(db, g.id)).filter((r) => ruleTest(r.kind));
  const listed = await savedListed(db, g.id);
  const asked = await countedConnector(db, projectId, options.connector);
  const notes: string[] = [];
  let days: GroupDays | null = null;
  if (asked)
    try {
      days = await groupDays(s, projectId, asked, options.range, options.now);
    } catch (error) {
      if (!(error instanceof CountingCopyNotReady)) throw error;
      notes.push(error.message);
    }
  else notes.push(NO_ANALYTICS);
  const from = days ? asked : null;
  // The asked days, also without a counting copy (for Bing's weeks).
  const range = days?.range ?? (await askedDays(db, projectId, options.range, options.now));
  if (days) notes.push(...days.notes);
  if (days && from) notes.push(...otherDaysNotes(await otherDays(s, from.id, days, "page")));

  // Google: each inspected page key's best status (every Search Console connector).
  const gscIds = await connectorIdsOf(db, projectId, "gsc");
  const statuses = gscIds.length ? await gscPageKeyStatuses(db, gscIds) : [];
  // Bing: pages in its weekly top 100 in the range's whole weeks, and pages with a last crawl.
  const bingIds = await connectorIdsOf(db, projectId, "bing");
  let bingWeeks: BingWeeks | null = null;
  let inResults: string[] = [];
  let crawled: string[] = [];
  if (bingIds.length) {
    const ids = sql.join(
      bingIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const [w] = await db.execute<{ first: string | null; newest: string | null }>(sql`
      select min(week)::text as first, max(week)::text as newest from bing_pages
      where connector_id in (${ids})`);
    const weeks = coveredWeeks(range, w?.newest ?? null, w?.first ?? null);
    bingWeeks = { from: weeks.from, to: weeks.to, count: weeks.count };
    if (weeks.first && weeks.last)
      inResults = (
        await db.execute<{ k: string }>(sql`
        select distinct page_key as k from bing_pages where connector_id in (${ids})
          and week between ${weeks.first} and ${weeks.last} and impressions > 0`)
      ).map((r) => r.k);
    else
      notes.push(
        "The range holds no whole Bing week (Friday to Thursday), so bing.inResults is 0: pick a longer range.",
      );
    crawled = (
      await db.execute<{ k: string }>(sql`
      select distinct page_key as k from (
        select distinct on (connector_id, page) page_key, last_crawled_at from bing_url_info
        where connector_id in (${ids}) order by connector_id, page, day desc) i
      where last_crawled_at is not null`)
    ).map((r) => r.k);
  }

  // The site reader's last read of each page: its status, where it redirects
  // and its failed reads in a row (a failed read keeps the old status).
  const siteRows = await db.execute<{
    k: string;
    status: number | null;
    redirect: boolean;
    failures: number;
  }>(sql`
    select page_key as k, status, (redirect_to is not null) as redirect,
      read_failures as failures from site_pages
    where project_id = ${projectId} and (read_at is not null or read_failures > 0)`);
  // Each page's site part as the Crawling and index page counts it (site-health.ts):
  // a page the reader has no row for is not read.
  const sitePart = sql.raw(
    sitePartSql({
      status: "sr.status",
      moved: "coalesce(sr.redirect, 0) = 1",
      failures: "coalesce(sr.failures, 0)",
    }),
  );
  const counts = (source: string) =>
    sql`count(*) filter (where list_contains(k.ways, ${source}))::int`;
  const query = sql`
    ${memberCtes(rules, from)},
    kept as materialized (select page_key, ways from member where kept and not removed),
    ${from && days ? sql`viewed as materialized (${viewedPagesSql(days, filtersBots(from))}),` : sql``}
    ruled as (select distinct page_key from ways
      where starts_with(way, 'rule: ') and not starts_with(way, 'rule: exclude_'))
    select count(*)::int as total,
      ${sql.join(
        schema.PAGE_GROUP_SOURCES.map((src) => sql`${counts(src)} as ${sql.raw(`"${src}"`)}`),
        sql`, `,
      )},
      (count(*) filter (where k.page_key in (select page_key from ruled)))::int as rule,
      ${from && days ? sql`(count(*) filter (where k.page_key in (select page_key from viewed)))::int` : sql`null::int`} as "withViews",
      ${sql.join(
        STATUS_KEYS.map(
          (st) => sql`(count(*) filter (where gs.status = ${st}))::int as ${sql.raw(`"g_${st}"`)}`,
        ),
        sql`, `,
      )},
      max(gs.day) as "asOf",
      (count(*) filter (where k.page_key in (select page_key from bing_results)))::int as "inResults",
      (count(*) filter (where k.page_key in (select page_key from bing_crawled)))::int as crawled,
      (count(*) filter (where k.page_key in (select page_key from bing_results)
        or k.page_key in (select page_key from bing_crawled)))::int as "bingKnown",
      (count(*) filter (where ${sitePart} = 'ok'))::int as "siteOk",
      (count(*) filter (where ${sitePart} = 'redirects'))::int as "siteRedirect",
      (count(*) filter (where ${sitePart} = 'not_found'))::int as "siteGone",
      (count(*) filter (where ${sitePart} = 'errors'))::int as "siteError",
      (count(*) filter (where ${sitePart} = 'blocked'))::int as "siteBlocked",
      (count(*) filter (where ${sitePart} = 'not_read'))::int as "siteNotRead"
    from kept k left join gsc_status gs on gs.page_key = k.page_key
    left join site_read sr on sr.page_key = k.page_key`;
  const tables = {
    ...memberTables(listed, rules),
    gsc_status: {
      columns: { page_key: "VARCHAR", status: "VARCHAR", day: "VARCHAR" },
      rows: statuses.map((x) => ({ page_key: x.pageKey, status: x.status, day: x.day })),
    },
    bing_results: keyTable(inResults),
    bing_crawled: keyTable(crawled),
    site_read: {
      columns: { page_key: "VARCHAR", status: "BIGINT", redirect: "BIGINT", failures: "BIGINT" },
      rows: siteRows.map((x) => ({
        page_key: x.k,
        status: x.status == null ? null : Number(x.status),
        redirect: x.redirect ? 1 : 0,
        failures: Number(x.failures),
      })),
    },
  } as const;
  type Row = Record<string, number | string | null>;
  const [row] = await (from
    ? // Every day: rule-matched pages are pages with traffic at any time.
      s.analytics.query<Row>(from.id, query, { tables })
    : s.analytics.queryTables<Row>(query, tables));
  const n = (k: string) => Number(row?.[k] ?? 0);
  const total = n("total");
  const withViews = row?.withViews == null ? null : Number(row.withViews);
  const byStatus = Object.fromEntries(STATUS_KEYS.map((st) => [st, n(`g_${st}`)])) as Record<
    (typeof STATUS_KEYS)[number],
    number
  >;
  const inspected = STATUS_KEYS.reduce((sum, st) => sum + byStatus[st], 0);
  if (gscIds.length)
    notes.push(
      "google counts each page once by page key, from Search Console's URL inspection (Google's newest answer per URL; Pragnatics inspects the pages it checks weekly, not every page): indexed when any of Google's URLs for it is indexed, notIndexed when inspected and none is, notInspected without an inspection.",
    );
  if (siteRows.length)
    notes.push(
      "site is Pragnatics' own read of each page (its sitemap pages, and old addresses with traffic), as last read: ok answered 2xx, redirects answered 3xx or led elsewhere, notFound 404 or 410, errors any other answer or a last read that failed (the site was down or slow), blocked robots.txt asks Pragnatics not to read it, notRead not read yet.",
    );
  if (bingIds.length)
    notes.push(
      "Bing has no index status per page. bing.inResults: the group's pages in Bing's weekly top 100 pages with impressions in the whole weeks of the range (bing.weeks); bing.crawled: pages with a last crawl date in Bing's page info (read weekly for the top pages only; not a range); bing.neither: the rest. inResults and crawled overlap.",
    );
  return {
    group: { id: g.id, name: g.name },
    range,
    pages: {
      total,
      bySource: Object.fromEntries(HEALTH_SOURCES.map((src) => [src, n(src)])) as Record<
        (typeof HEALTH_SOURCES)[number],
        number
      >,
    },
    views: withViews === null ? null : { withViews, withoutViews: total - withViews },
    google: gscIds.length
      ? {
          indexed: byStatus.indexed,
          notIndexed: inspected - byStatus.indexed,
          notInspected: total - inspected,
          byStatus,
          asOf: (row?.asOf as string | null) ?? null,
        }
      : null,
    bing: bingIds.length
      ? {
          inResults: n("inResults"),
          crawled: n("crawled"),
          neither: total - n("bingKnown"),
          weeks: bingWeeks,
        }
      : null,
    // Pragnatics' own site reader: each page's answer when it was last read.
    site: siteRows.length
      ? {
          ok: n("siteOk"),
          redirects: n("siteRedirect"),
          notFound: n("siteGone"),
          errors: n("siteError"),
          blocked: n("siteBlocked"),
          notRead: n("siteNotRead"),
        }
      : null,
    meta: {
      connector: from ? { connectorId: from.id, name: from.name } : null,
      range: days ? { start: range.start, end: range.end } : null,
      copy: null,
      notes,
    },
  };
}

const STATUS_KEYS = Object.keys(GSC_INDEX_STATUSES) as (keyof typeof GSC_INDEX_STATUSES)[];

/** The asked days in the project's time zone, without a counting copy. */
async function askedDays(db: ReadDb, projectId: string, range: GroupRange | undefined, now?: Date) {
  const { timeZone } = await project(db, projectId);
  return askedRange(
    { projectId, range: range ?? "last_30_days", now },
    timeZone,
    undefined,
    await projectWeekStartOf(db, projectId),
  ).range;
}

/**
 * How visits reach a group in a range: visits with a pageview of one of its
 * pages (`visits`, as stats/overview with the group filter counts them),
 * those whose entry page is in the group (`startedInGroup`) and those that
 * entered elsewhere (`cameFromOther`). Exact on raw days. Totals days keep
 * no visit paths: `visits` and `cameFromOther` are null for a range with
 * them, and `startedInGroup` adds their entry page rows (each visit has one
 * entry page) when the connector stores them, else it is null too.
 */
export async function groupReach(
  s: StatsStores,
  projectId: string,
  name: string,
  options: { range?: GroupRange; connector?: string; now?: Date } = {},
) {
  const { db } = s;
  const g = await group(db, projectId, name);
  const asked = await countedConnector(db, projectId, options.connector);
  const empty = (range: { start: string; end: string }, note: string, notReady = false) => ({
    group: { id: g.id, name: g.name },
    range,
    visits: null,
    startedInGroup: null,
    cameFromOther: null,
    exact: false,
    // The counting copy is still being built: nothing is known yet (not "no visits").
    ...(notReady ? { notReady: true } : {}),
    meta: { connector: null, range: null, counted: null, copy: null, notes: [note] },
  });
  if (!asked)
    return empty(await askedDays(db, projectId, options.range, options.now), NO_ANALYTICS);
  let days: GroupDays;
  try {
    days = await groupDays(s, projectId, asked, options.range, options.now);
  } catch (error) {
    if (!(error instanceof CountingCopyNotReady)) throw error;
    return empty(await askedDays(db, projectId, options.range, options.now), error.message, true);
  }
  const notes = [...days.notes];
  let startedAtLeast = false;
  const tables = await groupTables(db, projectId, undefined, [g.id]);
  // An (other) row is in no group (filters.ts, OTHER_PAGE_KEY).
  const inGroup = (col: string) =>
    sql`(${notOtherRow(sql.raw(col))} and ${inGroupSql(sql.raw(col), sql`${g.id}`)})`;
  let visits = 0;
  let started: number | null = 0;
  if (days.raw.length) {
    const hideBots = filtersBots(asked);
    const [row] = await s.analytics.query<{ visits: number; started: number }>(
      asked.id,
      sql`
      with v as (select distinct p.visit_id from pageviews p
        where ${inRawDays(days, sql`p.viewed_at`)}${hideBots ? sql` and not coalesce(p.is_bot, false)` : sql``} and ${inGroup("p.page_key")})
      select count(*)::int as visits,
        (count(*) filter (where vi.entry_page_key is not null and ${inGroup("vi.entry_page_key")}))::int as started
      from v left join visits vi on vi.id = v.visit_id`,
      { tables, ranges: days.raw.map((r) => [r.start, r.end] as [Date, Date]) },
    );
    visits = Number(row?.visits ?? 0);
    started = Number(row?.started ?? 0);
  }
  if (days.totals.length) {
    const profile = await s.analytics.profile(asked.id);
    const entries = profile.totals?.kinds.entry_page?.includes("visits") ?? false;
    const list = days.totals.map((t) => `${t.from} to ${t.to}`).join(", ");
    if (entries && started !== null) {
      const atLeast: string[] = [];
      for (const t of days.totals) {
        const part = await groupEntryVisits(s, asked.id, t, inGroup, { tables });
        started += part.visits;
        atLeast.push(...part.atLeastDays);
      }
      notes.push(
        `${list} are totals days (no visit paths are kept): visits and cameFromOther are null; startedInGroup adds those days' entry page rows of the group's pages.`,
      );
      startedAtLeast = atLeast.length > 0;
      if (atLeast.length)
        notes.push(
          `On ${atLeast.length} day(s) (${atLeast.slice(0, 5).join(", ")}${atLeast.length > 5 ? ", …" : ""}) only the most visited entry pages were kept one by one and the rest in one (other) row, which is in no group: startedInGroup is at least.`,
        );
    } else {
      started = null;
      notes.push(
        `${list} are totals days (no visit paths are kept) and the connector stores no entry pages with visits for them: visits, startedInGroup and cameFromOther are null.`,
      );
    }
  }
  // Raw days only: visit paths are known. Hours left out (groupDays' notes)
  // keep the numbers of the rest, but they are not the whole range's.
  const paths = days.totals.length === 0;
  const exact = paths && !days.partial;
  return {
    group: { id: g.id, name: g.name },
    range: days.range,
    visits: paths ? visits : null,
    startedInGroup: started,
    cameFromOther: paths && started !== null ? visits - started : null,
    exact,
    // Some entry pages were pooled in an (other) row: startedInGroup is at least.
    ...(startedAtLeast ? { startedAtLeast: true } : {}),
    meta: {
      connector: { connectorId: asked.id, name: asked.name },
      range: { start: days.range.start, end: days.range.end },
      // The instants the numbers read, first to last (ISO, [from, to)): a
      // totals day is read whole, so they can start or end at another hour
      // than the range's days.
      counted: days.counted
        ? { from: days.counted.from.toISOString(), to: days.counted.to.toISOString() }
        : null,
      copy: null,
      notes: [
        "visits: visits with a pageview of one of the group's pages in the range; startedInGroup: those whose entry page (the visit's first page) is in the group; cameFromOther: those that entered on another page.",
        ...notes,
      ],
    },
  };
}
