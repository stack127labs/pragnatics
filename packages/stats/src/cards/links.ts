// Internal links for a page, a group or the site, from the site reader's own reads.

import { projectPageRules } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { groupOf, inGroupPg } from "./scope.ts";
import type { Db } from "./values.ts";

// ---------------------------------------------------------------------------
// Internal links (site_links, saved by the site reader)
// ---------------------------------------------------------------------------

/** Linking pages listed for a page, and group pages listed without links in. */
export const LINKS_LISTED = 20;

/**
 * How much of the site the reader has read for links: pages in its sitemaps
 * whose links are saved, of all pages in its sitemaps. The site reader reads
 * every website project's pages (site-reader, readSite). `state`: `off` (it
 * can't: not a website, no domain in the page rules, or a finished sitemap
 * read found no pages), `reading` (the first full pass isn't done),
 * `partial` (every page read, but some pages' links couldn't all be kept:
 * `leftOut`), `done`.
 */
export interface LinksCoverage {
  state: "off" | "reading" | "partial" | "done";
  pages: number;
  read: number;
  /** Read pages with links the reader found but couldn't keep (a very long address, or too many). */
  leftOut: number;
  /** One plain sentence for the page; null when done. */
  note: string | null;
}

const leftOutNote = (n: number) =>
  `On ${n.toLocaleString("en-US")} ${n === 1 ? "page" : "pages"} Pragnatics couldn't keep every link (a very long address, or more than 5,000 links on one page), so some internal links are missing.`;

export async function linksCoverage(db: Db, projectId: string): Promise<LinksCoverage> {
  const [[row], rules] = await Promise.all([
    db.execute<{
      pages: number;
      read: number;
      leftOut: number;
      type: string | null;
      sitemapsRead: boolean;
    }>(sql`
      with sp as (
        select
          (count(*) filter (where in_sitemap))::int as pages,
          (count(*) filter (where in_sitemap and links_read_at is not null))::int as read,
          (count(*) filter (where links_read_at is not null and links_left_out > 0))::int as "leftOut"
        from site_pages where project_id = ${projectId}
      )
      select sp.pages, sp.read, sp."leftOut",
        (select type from projects where id = ${projectId}) as type,
        exists (select 1 from site_reader_state where project_id = ${projectId}
          and sitemaps_read_at is not null) as "sitemapsRead"
      from sp`),
    projectPageRules(db, projectId),
  ]);
  const pages = row?.pages ?? 0;
  const read = row?.read ?? 0;
  const leftOut = row?.leftOut ?? 0;
  const off = (note: string): LinksCoverage => ({ state: "off", pages, read, leftOut, note });
  if (row?.type !== "website") return off("Internal links are only for websites.");
  // The reader reads the site at the first hostname of the project's page rules (siteOrigin).
  if (!rules.hostnames.length)
    return off(
      "Pragnatics can't read this site's pages because the project has no domain set, so internal links aren't known.",
    );
  if (!pages && read === 0 && row.sitemapsRead)
    return off(
      "Pragnatics found no pages in this site's sitemap, so it can't read them for internal links.",
    );
  if (!pages)
    return {
      state: "reading",
      pages,
      read,
      leftOut,
      note: "Still reading your site: internal links show once its sitemap and pages are read.",
    };
  if (read < pages)
    return {
      state: "reading",
      pages,
      read,
      leftOut,
      note: `Still reading your site (${read.toLocaleString("en-US")} of ${pages.toLocaleString("en-US")} pages so far), so some internal links may be missing.`,
    };
  if (leftOut) return { state: "partial", pages, read, leftOut, note: leftOutNote(leftOut) };
  return { state: "done", pages, read, leftOut, note: null };
}

/** Links from pages that answered when last read (2xx) count; a page's links are as of its last read. */
const LIVE_FROM = sql`exists (select 1 from site_pages f where f.project_id = l.project_id
  and f.page_key = l.from_key and f.status between 200 and 299)`;

export interface PageLinks {
  scope: { page: string };
  coverage: LinksCoverage;
  /** Distinct pages of the site that link to this page; null while no page is read for links. */
  linkingPages: number | null;
  /** Up to LINKS_LISTED linking pages: the site's most linked-to pages first, then by key. */
  top: { pageKey: string; url: string | null }[];
  /** Pages this page links to (its own read), or null when it hasn't been read for links. */
  linksOut: number | null;
}

/** Internal links to one page. */
export async function pageLinks(
  db: Db,
  q: { projectId: string; page: string },
): Promise<PageLinks> {
  const coverage = await linksCoverage(db, q.projectId);
  if (coverage.state === "off" || coverage.read === 0)
    return { scope: { page: q.page }, coverage, linkingPages: null, top: [], linksOut: null };
  const [[counts], top] = await Promise.all([
    db.execute<{ linking: number; out: number | null }>(sql`
      select (select count(*)::int from site_links l where l.project_id = ${q.projectId}
          and l.to_key = ${q.page} and ${LIVE_FROM}) as linking,
        (select case when s.links_read_at is null then null else
          (select count(*)::int from site_links o where o.project_id = s.project_id and o.from_key = s.page_key) end
         from site_pages s where s.project_id = ${q.projectId} and s.page_key = ${q.page}) as out`),
    // Linking pages that are linked to most themselves first (the site's main pages), then by key.
    db.execute<{ pageKey: string; url: string | null }>(sql`
      select l.from_key as "pageKey", f.url,
        (select count(*) from site_links i where i.project_id = l.project_id and i.to_key = l.from_key) as weight
      from site_links l join site_pages f on f.project_id = l.project_id and f.page_key = l.from_key
      where l.project_id = ${q.projectId} and l.to_key = ${q.page} and f.status between 200 and 299
      order by weight desc, l.from_key limit ${LINKS_LISTED}`),
  ]);
  return {
    scope: { page: q.page },
    coverage,
    linkingPages: counts?.linking ?? 0,
    top: top.map((t) => ({ pageKey: t.pageKey, url: t.url })),
    linksOut: counts?.out ?? null,
  };
}

export interface GroupLinks {
  scope: { group: { id: string; name: string } };
  coverage: LinksCoverage;
  /** The group's pages the reader knows (site_pages, in a sitemap, answered 2xx). */
  pages: number;
  /** Of those, pages that at least one other page of the site links to. Null (and the rest) while no page is read for links. */
  withLinksIn: number | null;
  /** Pages no other page links to ("orphans"): count, and the first LINKS_LISTED by key. */
  orphans: { count: number; pages: { pageKey: string; url: string | null }[] } | null;
  /** Links from the group's pages to other group pages, and to the rest of the site. */
  linksWithin: number | null;
  linksToSite: number | null;
}

/**
 * Internal links of a group: its pages the site reader knows (in a sitemap
 * and answering), how many have links in from any page of the site, and
 * those with none. The group's pages are matched as every group answer does
 * (listed pages and rules: groupTakes in SQL, inGroupSql).
 */
export async function groupLinks(
  db: Db,
  q: { projectId: string; group: string },
): Promise<GroupLinks> {
  const g = await groupOf(db, q.projectId, q.group);
  return {
    scope: { group: g },
    ...(await linksOver(db, q.projectId, inGroupPg(sql.raw("s.page_key"), g.id))),
  };
}

export interface SiteLinks extends Omit<GroupLinks, "scope"> {
  scope: { site: true };
}

/**
 * Internal links of the whole website: every page in its sitemaps the site
 * reader knows (as groupLinks, without the group test). `linksWithin`: links
 * between those pages; `linksToSite`: links from them to the site's other
 * addresses (pages not in a sitemap, or not opening fine).
 */
export async function siteLinks(db: Db, q: { projectId: string }): Promise<SiteLinks> {
  return { scope: { site: true }, ...(await linksOver(db, q.projectId, sql`true`)) };
}

/** The links numbers of the sitemap pages `inScope` takes (a test on `s.page_key`). */
async function linksOver(
  db: Db,
  projectId: string,
  inScope: SQL,
): Promise<Omit<GroupLinks, "scope">> {
  const coverage = await linksCoverage(db, projectId);
  // The scope's pages in the sitemap that open fine, or aren't read yet
  // (status null): "of this group's N pages" counts them all.
  const members = sql`(select s.page_key, s.url, s.status from site_pages s
    where s.project_id = ${projectId} and s.in_sitemap
      and (s.status is null or s.status between 200 and 299)
      and ${inScope})`;
  // No page read for links: links in aren't known, so skip heavy site_links scans.
  if (coverage.state === "off" || coverage.read === 0) {
    const [countRow] = await db.execute<{ pages: number }>(
      sql`select count(*)::int as pages from ${members} m`,
    );
    return {
      coverage,
      pages: countRow?.pages ?? 0,
      withLinksIn: null,
      orphans: null,
      linksWithin: null,
      linksToSite: null,
    };
  }
  const [[row], orphans] = await Promise.all([
    db.execute<{
      pages: number;
      read: number;
      withIn: number;
      readWithIn: number;
      within: number;
      toSite: number;
    }>(sql`
      with m as materialized ${members},
      linked as (select distinct l.to_key from site_links l join m on m.page_key = l.to_key
        where l.project_id = ${projectId} and l.from_key <> l.to_key and ${LIVE_FROM}),
      out as (select l.to_key, (l.to_key in (select page_key from m)) as inside from site_links l
        join m on m.page_key = l.from_key where l.project_id = ${projectId})
      select (select count(*)::int from m) as pages,
        (select count(*)::int from m where status is not null) as "read",
        (select count(*)::int from linked) as "withIn",
        (select count(*)::int from linked join m on m.page_key = linked.to_key
          where m.status is not null) as "readWithIn",
        (select count(*)::int from out where inside) as within,
        (select count(*)::int from out where not inside) as "toSite"`),
    db.execute<{ pageKey: string; url: string }>(sql`
      with m as materialized ${members}
      select m.page_key as "pageKey", m.url from m
      where m.status is not null and not exists (select 1 from site_links l where l.project_id = ${projectId}
        and l.to_key = m.page_key and ${LIVE_FROM})
      order by m.page_key limit ${LINKS_LISTED}`),
  ]);
  const pages = row?.pages ?? 0;
  const withIn = row?.withIn ?? 0;
  return {
    coverage,
    pages,
    withLinksIn: withIn,
    // Orphans only among pages read: a page not read yet isn't known to be one.
    orphans: {
      count: (row?.read ?? 0) - (row?.readWithIn ?? 0),
      pages: orphans,
    },
    linksWithin: row?.within ?? 0,
    linksToSite: row?.toSite ?? 0,
  };
}
