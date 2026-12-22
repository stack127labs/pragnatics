// Turning what was read into page-group pages, and taking out pages that left their group's sitemap.
import {
  type Database,
  excludedSql,
  isExcludeRule,
  isIncludeRule,
  lockPageRules,
  ruleMatches,
  ruleMatchSql,
  ruleTest,
  schema,
  sitemapFilesNamed,
  sitemapRuleValue,
  UUID_LIKE,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { normalFileUrl } from "./addresses.ts";
import type { Db } from "./types.ts";

/** applyGroups with the project's own breadcrumb levels. */
export async function applyProjectGroups(db: Db, projectId: string) {
  const [project] = await db
    .select({ levels: schema.projects.breadcrumbLevels })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  return applyGroups(
    db,
    projectId,
    (project?.levels ?? []).filter((l) => l >= 1),
  );
}

/**
 * Old URLs whose new page matches a group's include path rule, and no
 * exclude rule of that group, join the group (`redirect`). Matched here with
 * the same test as the SQL (ruleMatches in @pragnatics/db), so it scales with many
 * rules: `starts_with` rules are found by the new page's prefixes (`/a/b`
 * has ``, `/a` and `/a/b`), the other kinds are tried on every new page.
 */
async function addRedirectsByRule(db: Pick<Database, "execute">, projectId: string) {
  const rules = await db.execute<{ group_id: string; kind: string; value: string }>(sql`
    select r.group_id, r.kind, r.value from page_group_rules r
    join page_groups g on g.id = r.group_id and g.project_id = ${projectId}
    where ${isIncludeRule("r")} or ${isExcludeRule("r")}`);
  const include = rules.filter((r) => ruleTest(r.kind)?.exclude === false);
  if (!include.length) return 0;
  const excludes = new Map<string, { kind: string; value: string }[]>();
  for (const r of rules) {
    if (!ruleTest(r.kind)?.exclude) continue;
    let list = excludes.get(r.group_id);
    if (!list) {
      list = [];
      excludes.set(r.group_id, list);
    }
    list.push(r);
  }
  const byPrefix = new Map<string, typeof include>();
  const others: typeof include = [];
  for (const r of include)
    if (r.kind === "starts_with") {
      const at = r.value.replace(/\/+$/, "");
      let list = byPrefix.get(at);
      if (!list) {
        list = [];
        byPrefix.set(at, list);
      }
      list.push(r);
    } else others.push(r);
  const pages = await db.execute<{ page_key: string; redirect_to: string }>(sql`
    select page_key, redirect_to from site_pages
    where project_id = ${projectId} and redirect_to is not null`);
  const pairs = new Map<string, { group_id: string; page_key: string }>();
  for (const { page_key, redirect_to: to } of pages) {
    const prefixes = new Set([to.replace(/\/+$/, "")]);
    for (let i = to.indexOf("/"); i >= 0; i = to.indexOf("/", i + 1)) prefixes.add(to.slice(0, i));
    const candidates = [...[...prefixes].flatMap((p) => byPrefix.get(p) ?? []), ...others];
    for (const r of candidates) {
      if (pairs.has(`${r.group_id} ${page_key}`) || !ruleMatches(r, to)) continue;
      if ((excludes.get(r.group_id) ?? []).some((x) => ruleMatches(x, to))) continue;
      pairs.set(`${r.group_id} ${page_key}`, { group_id: r.group_id, page_key });
    }
  }
  const rows = [...pairs.values()];
  let added = 0;
  for (let i = 0; i < rows.length; i += 5000) {
    const inserted = await db.execute(sql`
      insert into page_group_pages (group_id, page_key, source)
      select x.group_id, x.page_key, 'redirect'
      from jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + 5000))}::jsonb) x(group_id uuid, page_key text)
      on conflict do nothing returning 1`);
    added += inserted.length;
  }
  return added;
}

/**
 * Whether a sitemap read takes pages a group's sitemap no longer lists out of
 * that group. On: a group built from a sitemap follows that sitemap, so a
 * page that leaves the sitemap leaves the group (with its past views), and
 * rejoins if it comes back. Each group on its own (SitemapPrune): only pages
 * that joined from the sitemap, and old URLs that joined through them; pages
 * added by hand, an import or a breadcrumb stay.
 */
export const PRUNE_SITEMAP_MEMBERS = true;

/**
 * What a daily sitemap read that went to the end lets groups drop.
 * `since`: when the read started (site_pages.sitemap_seen_at of the pages
 * it listed). `files`: each sitemap file it read, and whether it read
 * cleanly (readCleanly: in full, with every file below it, or gone for good).
 * `everyFile`: nothing was left unread on purpose (no limit, no file too
 * deep or on another site, every hostname's robots.txt read) and every file
 * read, read cleanly (one that failed may be an index that lists it), so a
 * file the read didn't reach is listed nowhere now.
 *
 * A group drops pages only when every file its sitemap rules name was read
 * cleanly in it (for a rule naming a bare file name, every file of that
 * name: the ones read, and the ones its pages came from, which with
 * `everyFile` may also be files no longer listed anywhere). A file below an
 * index that failed, was cut, left out at a limit, too deep, on another
 * site or not read makes the index partial, so it holds back only the
 * groups whose rules lead to it.
 */
export type SitemapPrune = { since: string; files: Map<string, boolean>; everyFile: boolean };

/**
 * Whether `prune`'s read lets groups drop what a file no longer lists: read
 * cleanly in it, or not reached with `everyFile` (listed nowhere now).
 * groupsToPrune and dropStaleFiles both judge files by this, so a page a
 * group drops is never taken back through a file it still has.
 */
export function cleanIn(prune: SitemapPrune) {
  const ok = new Map([...prune.files].map(([f, clean]) => [normalFileUrl(f), clean]));
  return (file: string) => ok.get(normalFileUrl(file)) ?? prune.everyFile;
}

/**
 * Turns what was read into group pages: pages in a group's sitemap, a group
 * for each breadcrumb name at the chosen levels, and old URLs into the groups
 * of the page they redirect to (up to three redirects in a row). Pages are
 * only added, except with `prune`.
 *
 * `only`: just these groups' sitemap pages, and old URLs into them (a
 * sitemap rule just saved, its file just read, or a manual reload), not the
 * whole project: with many groups on one big sitemap, the whole project is
 * millions of rows. Prunes only when `options.prune` is passed.
 *
 * `prune` (a daily read that went to the end, while PRUNE_SITEMAP_MEMBERS is
 * on): in each group whose sitemap files all read cleanly (SitemapPrune), a
 * page that joined from its sitemap (`sitemap`) that this read didn't find
 * in any of those files leaves the group; then an old URL that joined
 * through a page it redirects to (`redirect`, up to three redirects in a row)
 * leaves when that page is no longer in the group (listed, or taken by an
 * include rule). Pages that joined another way (by hand, an import, a
 * breadcrumb) stay.
 */
export async function applyGroups(
  db: Db,
  projectId: string,
  levels: number[],
  only?: { groups: string[] },
  options: GroupOptions = {},
) {
  if (only && !only.groups.length) return 0;
  // One transaction under the page rules (shared): never at the same time as
  // a re-count rebuilds the project's keys, so no key it moved is copied back.
  return db.transaction(async (tx) => {
    await lockPageRules(tx, [projectId], "shared");
    return addGroupPages(tx, projectId, levels, only, options);
  });
}

/** Why a query failed: the database's own message, not the query. */
export const queryError = (error: unknown) =>
  error instanceof Error && error.cause instanceof Error
    ? error.cause.message
    : String((error as Error)?.message ?? error);

/** applyGroups' options. `log`: where a prune that failed is told. */
type GroupOptions = { prune?: SitemapPrune | null; log?: (m: string) => void };

/**
 * The groups that may drop pages after `prune`'s read: every file their
 * sitemap rules name (read in it, or that their pages came from) lets them
 * (cleanIn). `filesOf`: each rule value's files on recorded pages.
 */
function groupsToPrune(
  rules: { group_id: string; value: string }[],
  filesOf: Map<string, string[]>,
  prune: SitemapPrune,
) {
  // Each file read and each value spelled once (sitemapFileNamed), as a
  // big site's read has many files and a project maybe many rules.
  const read = [...prune.files.keys()].map(normalFileUrl);
  const clean = cleanIn(prune);
  const cleanValue = new Map<string, boolean>();
  for (const value of new Set(rules.map((r) => r.value))) {
    const v = sitemapRuleValue(value);
    const named = read.filter((url) => url === v || url.endsWith(`/${v}`));
    const fromPages = filesOf.get(value) ?? [];
    cleanValue.set(
      value,
      (named.length > 0 || fromPages.length > 0) && named.every(clean) && fromPages.every(clean),
    );
  }
  const cleanGroup = new Map<string, boolean>();
  for (const { group_id, value } of rules)
    cleanGroup.set(group_id, (cleanGroup.get(group_id) ?? true) && cleanValue.get(value) === true);
  return [...cleanGroup].filter(([, ok]) => ok).map(([id]) => id);
}

/**
 * Takes out of `groups` (each read cleanly: groupsToPrune) the `sitemap`
 * pages none of the group's files (`matched`: its rules' files on recorded
 * pages) listed in the read that began at `since`, then the old URLs that
 * joined through them.
 */
async function pruneGroups(
  db: Pick<Database, "execute">,
  projectId: string,
  groups: string[],
  { matched, since }: { matched: { group_id: string; f: string }[]; since: string },
) {
  if (!groups.length) return;
  const ids = `{${groups.join(",")}}`;
  const pruned = new Set(groups);
  // A page stays while a file of its group's rules listed it in this read
  // (sitemap_seen_at: pages it didn't list keep an older one). Set-based,
  // like the insert above: the pages that stay (`keep`, joined to the
  // groups' files by hash) are built once, then the members not in it go
  // (an anti-join), so the time grows with pages and members, not members
  // times files. A group with no files left loses every sitemap page.
  await db.execute(sql`
    with m as materialized (
      select distinct * from jsonb_to_recordset(${JSON.stringify(
        matched.filter((x) => pruned.has(x.group_id)),
      )}::jsonb) m(group_id uuid, f text)
    ),
    keep as materialized (
      select m.group_id, s.page_key
      from site_pages s cross join lateral unnest(s.sitemaps) sf(f) join m on m.f = sf.f
      where s.project_id = ${projectId} and s.in_sitemap and s.sitemap_seen_at >= ${since}::timestamptz
    )
    delete from page_group_pages p
    where p.group_id = any(${ids}::uuid[]) and p.source = 'sitemap'
      and not exists (select 1 from keep k where k.group_id = p.group_id and k.page_key = p.page_key)`);
  // Old URLs whose new page left: they joined through it (up to three
  // redirects in a row, as they are added). One whose new page is still
  // in the group (listed some way, or taken by an include rule) stays,
  // as does one whose new page isn't known (added by hand as a redirect).
  for (let hop = 0; hop < 3; hop++) {
    const gone = await db.execute(sql`
      delete from page_group_pages p
      using site_pages s
      where p.source = 'redirect' and p.group_id = any(${ids}::uuid[])
        and s.project_id = ${projectId} and s.page_key = p.page_key and s.redirect_to is not null
        and not exists (select 1 from page_group_pages t
          where t.group_id = p.group_id and t.page_key = s.redirect_to)
        and not exists (select 1 from page_group_rules r
          where r.group_id = p.group_id and ${isIncludeRule("r")} and ${ruleMatchSql(sql.raw("s.redirect_to"), "r")})
      returning 1`);
    if (!gone.length) break;
  }
}

/** applyGroups' work, in its transaction (with the prune after a daily read). */
async function addGroupPages(
  db: Pick<Database, "execute" | "transaction">,
  projectId: string,
  levels: number[],
  only: { groups: string[] } | undefined,
  options: GroupOptions,
) {
  let added = 0;
  const count = async (query: ReturnType<typeof sql>) => {
    const rows = await db.execute(query);
    added += rows.length;
  };
  if (only && !only.groups.length) return 0;
  const scoped = only ? sql`and g.id = any(${`{${only.groups.join(",")}}`}::uuid[])` : sql``;
  const sitemapRules = await db.execute<{ group_id: string; value: string }>(sql`
    select r.group_id, r.value from page_group_rules r
    join page_groups g on g.id = r.group_id and g.project_id = ${projectId} ${scoped}
    where r.kind = 'sitemap'`);
  // Rules are matched to the files the site's pages are in (few) in one
  // spelling (sitemapFilesNamed), so a rule stored in another spelling
  // (`https://SITE.com/x.xml`) or a file recorded in one by an older read
  // (`café.xml` unencoded) still matches; then pages are joined to those
  // files as stored. Set-based, so it scales with rules.
  const named = await sitemapFilesNamed(
    db,
    projectId,
    sitemapRules.map((r) => r.value),
  );
  const filesOf = new Map<string, string[]>();
  for (const n of named) filesOf.set(n.value, [...(filesOf.get(n.value) ?? []), n.file]);
  const matched = sitemapRules.flatMap((r) =>
    (filesOf.get(r.value) ?? []).map((f) => ({ group_id: r.group_id, f })),
  );
  if (matched.length)
    await count(sql`
      with m as (
        select distinct * from jsonb_to_recordset(${JSON.stringify(matched)}::jsonb) m(group_id uuid, f text)
      )
      insert into page_group_pages (group_id, page_key, source)
      select distinct m.group_id, s.page_key, 'sitemap'
      from site_pages s cross join lateral unnest(s.sitemaps) sf(f) join m on m.f = sf.f
      where s.project_id = ${projectId} and s.in_sitemap
        -- Most are there already: looked up, not inserted again (much faster).
        and not exists (select 1 from page_group_pages p
          where p.group_id = m.group_id and p.page_key = s.page_key and p.source = 'sitemap')
      on conflict do nothing returning 1`);
  // A prune that fails is told and undone (a savepoint); the pages added stay.
  const prune = options.prune;
  if (prune)
    await db
      .transaction((sp) =>
        pruneGroups(sp, projectId, groupsToPrune(sitemapRules, filesOf, prune), {
          matched,
          since: prune.since,
        }),
      )
      .catch((error) =>
        options.log?.(
          `Site reader: could not take pages that left their sitemap out of groups (${queryError(error)})`,
        ),
      );
  if (only) {
    // Old URLs into these groups through the pages they moved to.
    for (let hop = 0; hop < 3; hop++) {
      const before = added;
      await count(sql`
        insert into page_group_pages (group_id, page_key, source)
        select distinct gp.group_id, s.page_key, 'redirect'
        from site_pages s
        join page_group_pages gp on gp.page_key = s.redirect_to
          and gp.group_id = any(${`{${only.groups.join(",")}}`}::uuid[])
        where s.project_id = ${projectId} and s.redirect_to is not null
          and not ${excludedSql(sql.raw("s.redirect_to"), sql.raw("gp.group_id"))}
        on conflict do nothing returning 1`);
      if (added === before) break;
    }
    return added;
  }
  for (const level of levels) {
    await db.execute(sql`
      insert into page_groups (project_id, name, breadcrumb_level)
      select distinct ${projectId}::uuid, left(trim(s.breadcrumbs[${level}]), 200), ${level}::int
      from site_pages s where s.project_id = ${projectId} and coalesce(trim(s.breadcrumbs[${level}]), '') <> ''
        -- A name can't look like a group ID (filters take IDs and names).
        and left(trim(s.breadcrumbs[${level}]), 200) !~* ${UUID_LIKE.source}
      on conflict (project_id, name) do nothing`);
    await count(sql`
      insert into page_group_pages (group_id, page_key, source)
      select g.id, s.page_key, 'breadcrumb'
      from site_pages s join page_groups g on g.project_id = ${projectId}
        and g.name = left(trim(s.breadcrumbs[${level}]), 200)
      where s.project_id = ${projectId} and coalesce(trim(s.breadcrumbs[${level}]), '') <> ''
      on conflict do nothing returning 1`);
  }
  // Old URLs whose new page matches a group's path rule join that group, unless
  // an exclude rule of the group removes the new page (@pragnatics/db page-groups.ts).
  added += await addRedirectsByRule(db, projectId);
  for (let hop = 0; hop < 3; hop++) {
    const before = added;
    await count(sql`
      insert into page_group_pages (group_id, page_key, source)
      select distinct gp.group_id, s.page_key, 'redirect'
      from site_pages s
      join page_group_pages gp on gp.page_key = s.redirect_to
      join page_groups g on g.id = gp.group_id and g.project_id = ${projectId}
      where s.project_id = ${projectId} and s.redirect_to is not null
        and not ${excludedSql(sql.raw("s.redirect_to"), sql.raw("gp.group_id"))}
      on conflict do nothing returning 1`);
    if (added === before) break;
  }
  return added;
}
