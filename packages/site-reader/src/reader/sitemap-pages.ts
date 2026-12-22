// Recording the pages sitemap files list, and the files each page is in.

import { type Database, holdPageRules } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { cleanIn, type SitemapPrune } from "./groups.ts";
import type { Db, Settings } from "./types.ts";

/** A page in a sitemap file: its URL, the file and the index files that led to it, and its last-changed date. */
export type SitemapPage = { url: string; sitemaps: string[]; lastmod: Date | null };

/**
 * Records sitemap pages, whose keys were built with `settings`. `replace` (a
 * full read): the files of this read replace a page's files from earlier
 * reads. `add` (one file read for a rule): the file is added to the page's
 * files and nothing is taken away; pages leave the list only after a full
 * read. Throws PageRulesChanged, saving nothing, when the project's page
 * rules are no longer `settings`.
 */
export async function saveSitemapPages(
  db: Db,
  projectId: string,
  settings: Settings,
  seenAt: string,
  pages: Map<string, SitemapPage>,
  mode: "replace" | "add" | "add-paused",
  preserve?: readonly string[],
) {
  const rows = [...pages.entries()];
  const keep = preserve?.length
    ? sql`array(select jsonb_array_elements_text(${JSON.stringify([...new Set(preserve)])}::jsonb))`
    : null;
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    for (let i = 0; i < rows.length; i += 1000) {
      await tx.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, sitemap_seen_at, lastmod, in_sitemap)
      select ${projectId}, x.page_key, x.url, array(select jsonb_array_elements_text(x.sitemaps)),
        ${seenAt}::timestamptz, x.lastmod, true
      from jsonb_to_recordset(${JSON.stringify(
        rows.slice(i, i + 1000).map(([page_key, p]) => ({
          page_key,
          url: p.url,
          sitemaps: p.sitemaps,
          lastmod: p.lastmod?.toISOString() ?? null,
        })),
      )}::jsonb) as x(page_key text, url text, sitemaps jsonb, lastmod timestamptz)
      on conflict (project_id, page_key) do update set url = excluded.url, lastmod = excluded.lastmod,
        in_sitemap = true,
        ${
          mode === "replace"
            ? keep
              ? sql`sitemap_seen_at = excluded.sitemap_seen_at,
        -- A page can be in several sitemap files: keep every file from this read,
        -- plus any deferred slow-refresh file (> 24h) not re-read in this cycle.
        sitemaps = case when site_pages.sitemap_seen_at = excluded.sitemap_seen_at
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else (select array_agg(distinct f) from (
            select f from unnest(excluded.sitemaps) f
            union all
            select f from unnest(site_pages.sitemaps) f where f = any(${keep})
          ) u) end`
              : sql`sitemap_seen_at = excluded.sitemap_seen_at,
        -- A page can be in several sitemap files: keep every file from this read.
        sitemaps = case when site_pages.sitemap_seen_at = excluded.sitemap_seen_at
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else excluded.sitemaps end`
            : mode === "add-paused"
              ? sql`-- During an in-progress multi-day read: keep an existing page's seen_at so the
        -- resuming daily read still replaces stale pre-read sitemaps (if not seen yet) and
        -- still merges Day-1 sitemaps (if already seen at progress.started).
        sitemap_seen_at = case when site_pages.in_sitemap
          then coalesce(site_pages.sitemap_seen_at, excluded.sitemap_seen_at)
          else excluded.sitemap_seen_at end,
        sitemaps = case when site_pages.in_sitemap
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else excluded.sitemaps end`
              : sql`sitemap_seen_at = greatest(site_pages.sitemap_seen_at, excluded.sitemap_seen_at),
        sitemaps = case when site_pages.in_sitemap
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else excluded.sitemaps end`
        }`);
    }
  });
}

/** Adds index files to the files of every page recorded from `file` (or a file below it). */
export async function addSitemapParents(
  db: Db,
  projectId: string,
  file: string,
  parents: string[],
) {
  await db.execute(sql`
    update site_pages set sitemaps = (select array_agg(distinct f) from unnest(sitemaps
      || array(select jsonb_array_elements_text(${JSON.stringify(parents)}::jsonb))) f)
    where project_id = ${projectId} and in_sitemap and ${file} = any(sitemaps)
      and not sitemaps @> array(select jsonb_array_elements_text(${JSON.stringify(parents)}::jsonb))`);
}

/**
 * After a daily read that went to the end but wasn't complete (so pages it
 * didn't list stay on the list): a file that lets groups drop pages
 * (cleanIn: read cleanly, or not reached and listed nowhere now) is no
 * longer one of the files of the pages it didn't list. So a group that
 * dropped such a page doesn't take it again through that file
 * (applyGroups); the page stays on the list until a complete read. Files
 * are matched in one spelling, so one an older read stored in another is
 * dropped too.
 */
export async function dropStaleFiles(
  db: Pick<Database, "execute">,
  projectId: string,
  prune: SitemapPrune,
) {
  const clean = cleanIn(prune);
  const stale = sql`project_id = ${projectId} and in_sitemap
    and (sitemap_seen_at is null or sitemap_seen_at < ${prune.since}::timestamptz)`;
  const files = await db.execute<{ f: string }>(sql`
    select distinct f from site_pages, unnest(sitemaps) f where ${stale}`);
  const drop = files.map((r) => r.f).filter(clean);
  if (!drop.length) return;
  const list = sql`array(select jsonb_array_elements_text(${JSON.stringify(drop)}::jsonb))`;
  await db.execute(sql`
    update site_pages set sitemaps = array(select f from unnest(sitemaps) f where not f = any(${list}))
    where ${stale} and sitemaps && ${list}`);
}
