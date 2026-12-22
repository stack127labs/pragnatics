// Bing pages: the top pages list and one page's weeks and terms.
import { type SQL, sql } from "drizzle-orm";
import { holdsSearch } from "../top-order.ts";
import { ctr, round } from "./numbers.ts";
import { BING_NOTES, type BingQuery, type Db, SEARCH_MAX } from "./question.ts";
import { HOST, pageGroup, resolve } from "./resolve.ts";
import { latestBacklinks } from "./site-reports.ts";
import { inWeeks } from "./weeks.ts";

// ---------------------------------------------------------------------------
// Pages (top 100 per week; one page also gets "at least" weeks from its terms)
// ---------------------------------------------------------------------------

/** Per page and week: Bing's top 100 row, or else the page's terms summed (at least). */
const pageWeeks = (own: SQL, weeks: SQL, page: string) => sql`
  select page, page_key, week, clicks, impressions, position, false as at_least
  from bing_pages
  where ${own} and ${weeks} and (page = ${page} or page_key = ${page})
  union all
  select page, min(page_key), week, sum(clicks), sum(impressions),
    sum(position * impressions) / nullif(sum(impressions) filter (where position is not null), 0),
    true
  from bing_page_terms t
  where ${own} and ${weeks} and (page = ${page} or page_key = ${page})
    and not exists (select 1 from bing_pages p where p.connector_id = t.connector_id
      and p.week = t.week and p.page = t.page)
  group by page, week`;

/** What bing/pages can sort on. */
export const BING_PAGE_SORTS = ["page", "clicks", "impressions", "ctr", "position"] as const;

export interface BingPagesQuery extends BingQuery {
  /** Keep pages whose page key contains this (any case). */
  search?: string;
  /** One of BING_PAGE_SORTS (`value` means `page`). Default clicks. */
  sort?: string;
  /** Default asc for page, desc for numbers. */
  dir?: "asc" | "desc";
}

/**
 * Pages in Bing's weekly top 100, summed over the counted weeks: only Bing's
 * own page rows. atLeast: true when the page was outside the top 100 in some
 * of those weeks. Search, sort and paging like stats/top.
 */
export async function bingPages(db: Db, q: BingPagesQuery) {
  const { own, combined, weeks, where, meta, limit, offset } = await resolve(
    db,
    q,
    [BING_NOTES.top100, BING_NOTES.atLeast, BING_NOTES.weeks, BING_NOTES.position],
    { filters: true, combine: true },
  );
  const group = pageGroup(combined);
  if (combined)
    meta.notes.splice(
      -1,
      0,
      "Pages are told apart by host and page key (host is the page's host): two sites' pages with the same path are two rows.",
    );
  const search = q.search?.trim() || undefined;
  if (search && search.length > SEARCH_MAX)
    throw new Error(`search can be at most ${SEARCH_MAX} characters`);
  const asked = q.sort?.trim() || "clicks";
  const sort = asked === "value" ? "page" : asked;
  if (!(BING_PAGE_SORTS as readonly string[]).includes(sort))
    throw new Error(
      `bing/pages can't sort by "${asked}". Sort by one of: ${BING_PAGE_SORTS.join(", ")}`,
    );
  if (q.dir !== undefined && q.dir !== "asc" && q.dir !== "desc")
    throw new Error('dir must be "asc" or "desc"');
  const dir = q.dir ?? (sort === "page" ? "asc" : "desc");
  const d = sql.raw(dir);
  const by: Record<string, SQL> = {
    // Each part in the direction asked: host, then page key.
    page: combined ? sql`${HOST} ${d}, page_key ${d}` : sql`page_key ${d}`,
    clicks: sql`sum(clicks)`,
    impressions: sql`sum(impressions)`,
    ctr: sql`sum(clicks)::float8 / nullif(sum(impressions), 0)`,
    position: sql`round((sum(position * impressions)
      / nullif(sum(impressions) filter (where position is not null), 0))::numeric, 1)`,
  };
  const matching = sql`${own()} and ${inWeeks(weeks)} and ${where}
    ${search ? sql`and ${holdsSearch(sql`lower(page_key)`, search)}` : sql``}`;
  const rows = await db.execute<{
    page: string;
    pageKey: string;
    host: string | null;
    clicks: number;
    impressions: number;
    position: number | null;
    weeks: number;
  }>(sql`
    select min(page) as page, page_key as "pageKey",
      ${combined ? sql`${HOST}` : sql`null::text`} as host, sum(clicks)::int as clicks,
      sum(impressions)::int as impressions,
      sum(position * impressions) / nullif(sum(impressions) filter (where position is not null), 0)
        as position,
      count(distinct week)::int as weeks
    from bing_pages where ${matching}
    group by ${group}
    order by ${sort === "page" ? by.page : sql`${by[sort]} ${d} nulls last`}, sum(clicks) desc, sum(impressions) desc, ${group}
    limit ${limit + 1} offset ${offset}`);
  const [count] = await db.execute<{ total: number; atLeast: number }>(sql`
    select count(*)::int as total, count(*) filter (where n < ${weeks.count})::int as "atLeast"
    from (select count(distinct week) as n from bing_pages where ${matching} group by ${group}) p`);
  return {
    meta,
    /** Pages matching the filters and search, and how many of them are atLeast. */
    total: count?.total ?? 0,
    atLeastTotal: count?.atLeast ?? 0,
    pages: rows.slice(0, limit).map(({ host, ...r }) => ({
      ...r,
      ...(combined ? { host } : {}),
      ctr: ctr(r.clicks, r.impressions),
      position: round(r.position),
      atLeast: r.weeks < weeks.count,
    })),
    more: rows.length > limit,
  };
}

/** One page (its URL or Pragnatics page key): weeks, search terms, page info and backlinks. */
export async function bingPage(db: Db, q: BingQuery & { page: string }) {
  const {
    own,
    weeks: counted,
    meta,
    limit,
  } = await resolve(
    db,
    q,
    [
      BING_NOTES.termSums,
      BING_NOTES.termsForPages,
      BING_NOTES.weeks,
      BING_NOTES.position,
      BING_NOTES.snapshots,
    ],
    { combine: true },
  );
  const weeks = await db.execute<{
    page: string;
    week: string;
    clicks: number;
    impressions: number;
    position: number | null;
    atLeast: boolean;
  }>(sql`
    select page, week::text, clicks::int, impressions::int, position, at_least as "atLeast"
    from (${pageWeeks(own(), inWeeks(counted), q.page)}) w order by week, page`);
  const terms = await db.execute<{
    term: string;
    clicks: number;
    impressions: number;
    position: number | null;
    weeks: number;
  }>(sql`
    select term, sum(clicks)::int as clicks, sum(impressions)::int as impressions,
      sum(position * impressions) / nullif(sum(impressions) filter (where position is not null), 0)
        as position,
      count(distinct week)::int as weeks
    from bing_page_terms
    where ${own()} and (page = ${q.page} or page_key = ${q.page})
      and ${inWeeks(counted)}
    group by term order by clicks desc, impressions desc, term limit ${limit}`);
  const info = await db.execute(sql`
    select page, day::text, discovered_at as "discoveredAt", last_crawled_at as "lastCrawledAt",
      http_status as "httpStatus", document_size as "documentSize", links_in as "linksIn"
    from bing_url_info
    where ${own()} and (page = ${q.page} or page_key = ${q.page})
    order by day desc limit 100`);
  const backlinks = await latestBacklinks(db, own(), q.page, limit, 0);
  return {
    meta,
    page: q.page,
    weeks: weeks.map((w) => ({ ...w, position: round(w.position) })),
    terms: terms.map((t) => ({ ...t, position: round(t.position) })),
    /** Bing's page info, newest first: one row per day it changed. */
    info: [...info],
    backlinks,
  };
}
