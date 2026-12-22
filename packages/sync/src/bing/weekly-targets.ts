// Picks what a week's job reads: the ranked pages (with their Bing URLs), the top terms, the top term and page pairs, and the backlink targets.

import { normalizeHost, type PageKeySettings } from "@pragnatics/core";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import {
  bingPageTerms,
  bingTerms,
  type Ctx,
  DAY,
  MAX_LINK_COUNT_CALLS,
  PAGEVIEW_DAYS,
  RANK_WEEKS,
  TOP_TERMS,
} from "./context.ts";
import { addDays, byConnector } from "./writes.ts";

/** SQL: a page key that is a page (`/path`, or `docs.example.com/path` on another hostname). */
const pageKeyLike = (column: ReturnType<typeof sql.raw>) =>
  sql`(${column} like '/%' or ${column} ~ '^[^/?#\s]+\.[^/?#\s]+/')`;

/**
 * The URL of a page key on a Bing site (`https://www.example.com/`): a path is
 * on the site's main hostname (Bing's own when the page rules merge
 * hostnames or have none), a key with a hostname on that hostname. Null when
 * the page is not on the Bing site (its hostname, or a subdomain of it).
 */
export function bingPageUrl(
  pageKey: string,
  rules: PageKeySettings,
  siteUrl: string,
): string | null {
  let site: URL;
  try {
    site = new URL(siteUrl);
  } catch {
    return null;
  }
  const siteHost = normalizeHost(site.hostname);
  const hosts = rules.hostnames.map(normalizeHost).filter(Boolean);
  let host: string;
  let path: string;
  if (pageKey.startsWith("/")) {
    const merged = hosts.length === 0 || (rules.mergeHostnames !== false && hosts.length > 1);
    host = merged ? site.hostname : (hosts[0] as string);
    path = pageKey;
  } else {
    const slash = pageKey.indexOf("/");
    if (slash <= 0) return null;
    host = pageKey.slice(0, slash);
    path = pageKey.slice(slash);
  }
  const bare = normalizeHost(host);
  if (bare !== siteHost && !bare.endsWith(`.${siteHost}`)) return null;
  // The Bing site's own spelling of its hostname (with or without www.).
  if (bare === siteHost) host = site.hostname;
  return `${site.protocol}//${host}${site.port ? `:${site.port}` : ""}${path}`;
}

/**
 * Pages for the weekly job: by Bing impressions over the last 12 weeks in
 * Pragnatics' own copy (the weekly top 100, or a page's terms summed when it was
 * outside it), then by Pragnatics' own pageviews over the last 28 days, so pages
 * with visits but no Bing numbers yet get a turn.
 */
export async function rankedPages(ctx: Ctx, week: string): Promise<string[]> {
  if (ctx.config.pageLimit === 0) return [];
  const since = addDays(week, -(RANK_WEEKS * 7 - 1));
  const visitsFrom = new Date(ctx.now().getTime() - PAGEVIEW_DAYS * DAY);
  const rows = await ctx.db.execute<{ page: string | null; page_key: string }>(sql`
    with bing as (
      select page, page_key, sum(impressions)::float8 as impressions from (
        select page, page_key, impressions from bing_pages
        where connector_id = ${ctx.connectorId} and week between ${since} and ${week}
        union all
        select page, page_key, sum(impressions) from bing_page_terms t
        where connector_id = ${ctx.connectorId} and week between ${since} and ${week}
          and not exists (select 1 from bing_pages p where p.connector_id = t.connector_id
            and p.week = t.week and p.page = t.page)
        group by page, page_key, week
      ) w group by page, page_key
    ),
    by_key as (
      select distinct on (page_key) page_key, page, impressions from bing
      order by page_key, impressions desc, page
    ),
    -- Pageviews and site pages of the projects that use this Bing site, from
    -- each project's primary analytics connector (raw pageviews, or stored page totals).
    linked as (
      select project_id from project_connectors where connector_id = ${ctx.connectorId}
    ),
    primaries as (
      select l.connector_id,
        (c.type = 'pragnatics' and coalesce(c.config ->> 'filterBots', 'true') <> 'false') as filter_bots
      from project_connectors l
      join connectors c on c.id = l.connector_id
      where l.is_primary and l.project_id in (select project_id from linked)
    ),
    visits as (
      select page_key, sum(views)::float8 as views from (
        select pv.page_key, count(*)::float8 as views from pageviews pv
        join primaries pr on pr.connector_id = pv.connector_id
        where (not pr.filter_bots or not pv.is_bot)
          and pv.viewed_at >= ${visitsFrom.toISOString()}::timestamptz and ${pageKeyLike(sql.raw("pv.page_key"))}
        group by pv.page_key
        union all
        select page_key, sum(pageviews)::float8 from totals_breakdowns
        where connector_id in (select connector_id from primaries) and kind = 'page'
          and date >= ${visitsFrom.toISOString().slice(0, 10)}::date and ${pageKeyLike(sql.raw("page_key"))}
        group by page_key
      ) seen group by page_key
    )
    select coalesce(b.page, (select s.url from site_pages s
        where s.project_id in (select project_id from linked)
          and s.page_key = coalesce(b.page_key, v.page_key) order by s.url limit 1)) as page,
      coalesce(b.page_key, v.page_key) as page_key
    from by_key b
    full join visits v on v.page_key = b.page_key
    order by coalesce(b.impressions, 0) desc, coalesce(v.views, 0) desc, 1
    limit ${ctx.config.pageLimit}`);
  // Pages with visits only: their URL from the key (a key with a hostname
  // is on that hostname), kept only when on the Bing site.
  const pages = rows
    .map((r) => r.page ?? bingPageUrl(r.page_key, ctx.pageKeys, ctx.config.siteUrl))
    .filter((p): p is string => p !== null);
  return [...new Set(pages)];
}

/** That week's top 100 search terms. */
export async function topTerms(ctx: Ctx, week: string): Promise<string[]> {
  const rows = await ctx.db
    .select({ term: bingTerms.term })
    .from(bingTerms)
    .where(and(byConnector(ctx, bingTerms), eq(bingTerms.week, week)))
    .orderBy(desc(bingTerms.impressions), desc(bingTerms.clicks), bingTerms.term)
    .limit(TOP_TERMS);
  return rows.map((r) => r.term);
}

/** The term and page pairs with the most impressions over the last 12 weeks. */
export async function topPairs(ctx: Ctx, week: string): Promise<[string, string][]> {
  if (ctx.config.pairLimit === 0) return [];
  const since = addDays(week, -(RANK_WEEKS * 7 - 1));
  const rows = await ctx.db
    .select({ page: bingPageTerms.page, term: bingPageTerms.term })
    .from(bingPageTerms)
    .where(
      and(
        byConnector(ctx, bingPageTerms),
        gte(bingPageTerms.week, since),
        lte(bingPageTerms.week, week),
      ),
    )
    .groupBy(bingPageTerms.page, bingPageTerms.term)
    .orderBy(desc(sql`sum(${bingPageTerms.impressions})`), bingPageTerms.page, bingPageTerms.term)
    .limit(ctx.config.pairLimit);
  return rows.map((r) => [r.page, r.term]);
}

/** Pages with links from other sites, most linked first, up to the page limit. */
export async function linkTargets(ctx: Ctx): Promise<string[]> {
  if (ctx.config.pageLimit === 0) return [];
  const found = new Map<string, number>();
  for (let page = 0; page < MAX_LINK_COUNT_CALLS && found.size < ctx.config.pageLimit; page++) {
    const answer = await ctx.client.linkCounts(ctx.config.siteUrl, page, ctx.signal);
    for (const link of answer.links)
      found.set(link.page, Math.max(found.get(link.page) ?? 0, link.count));
    if (page + 1 >= answer.totalPages) break;
  }
  return [...found]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, ctx.config.pageLimit)
    .map(([page]) => page);
}
