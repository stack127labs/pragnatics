// Search Console pages with visits next to clicks, and one page's days and queries.

import { CountingCopyNotReady } from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import { analyticsConnector, ConnectorNotFound } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { addDays } from "../range.ts";
import type { StatsStores } from "../stats.ts";
import { holdsSearch, SEARCH_MAX } from "../top-order.ts";
import { GSC_NOTES, GSC_PAGE_NOTES, type GscQuery } from "./question.ts";
import { filterSql, pageMatch, resolve } from "./resolve.ts";
import { HOST, type Numbers, POSITION, SUMS, shaped } from "./sums.ts";

/**
 * Visits and pageviews per page key from the project's primary analytics
 * connector, over the same Pacific days. Null (with a note why) when the project
 * has no primary or its counting copy is not ready.
 */
async function visitsByKey(
  s: StatsStores,
  projectId: string,
  keys: string[],
  from: string,
  to: string,
): Promise<{ counts: Map<string, { visits: number; pageviews: number }> | null; note: string }> {
  if (!keys.length) return { counts: new Map(), note: GSC_NOTES.matching };
  let primary: { id: string; name: string; type: string };
  try {
    primary = await analyticsConnector(s.db, projectId);
  } catch (error) {
    if (error instanceof ConnectorNotFound)
      return {
        counts: null,
        note: "The project has no primary analytics connector, so pages have no visits next to clicks.",
      };
    throw error;
  }
  const [range] = await s.db.execute<{ start: string; end: string }>(sql`
    select (${from}::date::timestamp at time zone 'America/Los_Angeles')::text as start,
      ((${to}::date + 1)::timestamp at time zone 'America/Los_Angeles')::text as end`);
  const start = new Date(range?.start ?? `${from}T00:00:00Z`);
  const end = new Date(range?.end ?? `${addDays(to, 1)}T00:00:00Z`);
  try {
    const profile = await s.analytics.profile(primary.id);
    const keyList = sql.join(
      keys.map((k) => sql`${k}`),
      sql`, `,
    );
    if (profile.totals && !profile.raw.from) {
      // Totals days keep pages per day (the connector's days): visits and views over the same dates.
      const rows = await s.analytics.query<{ key: string; visits: number; pageviews: number }>(
        primary.id,
        sql`select page_key as key, sum(visits)::float8 as visits, sum(pageviews)::float8 as pageviews
          from totals_breakdowns
          where kind = 'page' and date between ${from}::date and ${to}::date and page_key in (${keyList})
          group by page_key`,
      );
      return {
        counts: new Map(rows.map((x) => [x.key, { visits: x.visits, pageviews: x.pageviews }])),
        note: `${GSC_NOTES.matchingTotals} Connector: "${primary.name}".`,
      };
    }
    const hideBots = filtersBots(primary);
    const rows = await s.analytics.query<{ key: string; visits: number; pageviews: number }>(
      primary.id,
      sql`select page_key as key, count(distinct visit_id)::float8 as visits,
          count(*)::float8 as pageviews
        from pageviews
        where viewed_at >= ${start.toISOString()}::timestamptz and viewed_at < ${end.toISOString()}::timestamptz
          ${hideBots ? sql`and not coalesce(is_bot, false)` : sql``}
          and page_key in (${keyList})
        group by page_key`,
      { ranges: [[start, end]] },
    );
    return {
      counts: new Map(rows.map((x) => [x.key, { visits: x.visits, pageviews: x.pageviews }])),
      note: `${GSC_NOTES.matching} Connector: "${primary.name}".`,
    };
  } catch (error) {
    if (error instanceof CountingCopyNotReady)
      return {
        counts: null,
        note: "The primary analytics connector's counting copy is not ready yet, so pages have no visits next to clicks.",
      };
    throw error;
  }
}

/** What gsc/pages can sort on. */
export const GSC_PAGE_SORTS = ["page", "clicks", "impressions", "ctr", "position"] as const;

export interface GscPagesQuery extends GscQuery {
  /** Keep pages whose page key contains this (any case). */
  search?: string;
  /** One of GSC_PAGE_SORTS (`value` means `page`). Default clicks. */
  sort?: string;
  /** Default asc for page, desc for numbers. */
  dir?: "asc" | "desc";
}

/**
 * Pages by Pragnatics page key (Google's URLs that share a key are counted
 * together), with visits. Page rows hold every search (hidden queries
 * included), so a page is complete unless Google's row limit cut it on a day
 * (atLeast). Search, sort and paging like bing/pages; page filters only.
 */
export async function gscPages(s: StatsStores, q: GscPagesQuery) {
  const r = await resolve(
    s.db,
    q,
    [GSC_NOTES.byPage, GSC_NOTES.pagesComplete, GSC_NOTES.topRows, GSC_NOTES.position],
    { filters: ["page", "group"], what: "Pages", combine: true },
  );
  r.meta.pageNotes.push(
    "Impressions are counted for each page shown, so pages add up to more than the site's impressions.",
    GSC_PAGE_NOTES.position,
  );
  const search = q.search?.trim() || undefined;
  if (search && search.length > SEARCH_MAX)
    throw new Error(`search can be at most ${SEARCH_MAX} characters`);
  const asked = q.sort?.trim() || "clicks";
  const sort = asked === "value" ? "page" : asked;
  if (!(GSC_PAGE_SORTS as readonly string[]).includes(sort))
    throw new Error(
      `gsc/pages can't sort by "${asked}". Sort by one of: ${GSC_PAGE_SORTS.join(", ")}`,
    );
  if (q.dir !== undefined && q.dir !== "asc" && q.dir !== "desc")
    throw new Error('dir must be "asc" or "desc"');
  const dir = q.dir ?? (sort === "page" ? "asc" : "desc");
  // A page is its page key; in a combined answer its host too (two sites'
  // /about are two pages).
  const group = r.combined ? sql`${HOST}, page_key` : sql`page_key`;
  const d = sql.raw(dir);
  const by: Record<string, SQL> = {
    // Each part in the direction asked: host, then page key.
    page: r.combined ? sql`${HOST} ${d}, page_key ${d}` : sql`page_key ${d}`,
    clicks: sql`sum(clicks)`,
    impressions: sql`sum(impressions)`,
    ctr: sql`sum(clicks)::float8 / nullif(sum(impressions), 0)`,
    position: sql`round((${POSITION})::numeric, 1)`,
  };
  // Days in the range where Google's page rows hit its row limit, per
  // connector: a page is atLeast when a connector it appears in had such a day
  // the page has no row on (another site's capped days say nothing about it).
  const capped = await s.db.execute<{ id: string; date: string }>(sql`
    select connector_id::text as id, date::text from gsc_day_state where ${r.where()}
      and date between ${r.from} and ${r.to} and 'page' = any(row_cap)`);
  const cappedOf = new Map<string, number>();
  for (const c of capped) cappedOf.set(c.id, (cappedOf.get(c.id) ?? 0) + 1);
  /** 1 when the page is missing from a capped day of a connector it appears in. */
  const onCapped = capped.length
    ? sql`(count(distinct (connector_id, date)) filter (where (connector_id, date) in (${sql.join(
        capped.map((c) => sql`(${c.id}::uuid, ${c.date}::date)`),
        sql`, `,
      )})) < ${sql.join(
        [...cappedOf].map(
          ([id, n]) =>
            sql`(case when bool_or(connector_id = ${id}::uuid) then ${n}::int else 0 end)`,
        ),
        sql` + `,
      )})::int`
    : sql`0`;
  const matching = sql`${r.where()} and date between ${r.from} and ${r.to}
    and ${filterSql(r, "gsc_pages")}
    ${search ? sql`and ${holdsSearch(sql`lower(page_key)`, search)}` : sql``}`;
  const rows = await s.db.execute<
    Numbers & {
      page: string;
      pageKey: string;
      host: string | null;
      urls: string[];
      days: number;
      capped: number;
    }
  >(sql`
    select (array_agg(page order by impressions desc, page))[1] as page, page_key as "pageKey",
      ${r.combined ? sql`${HOST}` : sql`null::text`} as host,
      (array_agg(distinct page))[1:5] as urls,
      ${SUMS}, count(distinct date)::int as days, ${onCapped} as capped
    from gsc_pages where ${matching}
    group by ${group}
    order by ${sort === "page" ? by.page : sql`${by[sort]} ${d} nulls last`}, sum(clicks) desc, sum(impressions) desc, ${group}
    limit ${r.limit + 1} offset ${r.offset}`);
  const [count] = await s.db.execute<{ total: number; atLeast: number }>(sql`
    select count(*)::int as total, count(*) filter (where n > 0)::int as "atLeast"
    from (select ${onCapped} as n from gsc_pages where ${matching} group by ${group}) p`);
  const shown = rows.slice(0, r.limit);
  const visits = await visitsByKey(
    s,
    q.projectId,
    shown.map((x) => x.pageKey),
    r.from,
    r.to,
  );
  r.meta.notes.push(visits.note);
  // Combined: a page key two sites share has no visits (page keys leave the host out).
  const shared = new Set<string>();
  if (r.combined && shown.length) {
    const keys = sql.join(
      [...new Set(shown.map((x) => x.pageKey))].map((k) => sql`${k}`),
      sql`, `,
    );
    for (const row of await s.db.execute<{ key: string }>(sql`
      select page_key as key from gsc_pages
      where ${r.where()} and date between ${r.from} and ${r.to} and page_key in (${keys})
      group by page_key having count(distinct ${HOST}) > 1`))
      shared.add(row.key);
  }
  if (r.combined)
    r.meta.notes.push(
      "Pages are told apart by host and page key (host is the page's host): two sites' pages with the same path are two rows. Visits are matched by page key, which has no host: a page key more than one site shows has visits null.",
    );
  return {
    meta: r.meta,
    /** Pages matching the filters and search, and how many of them are atLeast. */
    total: count?.total ?? 0,
    atLeastTotal: count?.atLeast ?? 0,
    pages: shown.map(({ capped: n, host, ...x }) => {
      const counts = shared.has(x.pageKey) ? null : visits.counts;
      return {
        ...shaped(x),
        ...(r.combined ? { host } : {}),
        atLeast: n > 0,
        visits: counts ? (counts.get(x.pageKey)?.visits ?? 0) : null,
        pageviews: counts ? (counts.get(x.pageKey)?.pageviews ?? 0) : null,
      };
    }),
    more: rows.length > r.limit,
  };
}

/** One page: its totals, its days, visits next to clicks, and its search queries. */
export async function gscPageQueries(s: StatsStores, q: GscQuery & { page: string }) {
  const r = await resolve(s.db, q, [GSC_NOTES.pairs, GSC_NOTES.byPage, GSC_NOTES.position], {
    combine: true,
  });
  const [page] = await s.db.execute<
    Numbers & { pageKey: string | null; urls: string[] | null }
  >(sql`
    select min(page_key) as "pageKey", array_agg(distinct page) as urls,
      coalesce(sum(clicks), 0)::int as clicks, coalesce(sum(impressions), 0)::int as impressions,
      ${POSITION} as position
    from gsc_pages where ${r.where()} and ${pageMatch(q.page)} and date between ${r.from} and ${r.to}`);
  const queries = await s.db.execute<Numbers & { query: string; days: number }>(sql`
    select query, ${SUMS}, count(distinct date)::int as days from gsc_query_pages
    where ${r.where()} and ${pageMatch(q.page)} and date between ${r.from} and ${r.to}
    group by query order by clicks desc, impressions desc, query
    limit ${r.limit} offset ${r.offset}`);
  const key = page?.pageKey ?? (q.page.startsWith("/") ? q.page : null);
  // Combined: a page key on more than one site's URLs has no visits (page keys have no host).
  const hostOf = (u: string) => {
    try {
      return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return u;
    }
  };
  const sites = new Set((page?.urls ?? []).map(hostOf));
  const visits =
    key && sites.size <= 1
      ? await visitsByKey(s, q.projectId, [key], r.from, r.to)
      : {
          counts: null,
          note: key
            ? "This page key is on more than one site's URLs (urls): visits are matched by page key, which has no host, so they are null."
            : GSC_NOTES.matching,
        };
  r.meta.notes.push(visits.note);
  const totals = shaped({
    clicks: page?.clicks ?? 0,
    impressions: page?.impressions ?? 0,
    position: page?.position ?? null,
  });
  const days = await s.db.execute<Numbers & { date: string }>(sql`
    select date::text, ${SUMS} from gsc_pages
    where ${r.where()} and ${pageMatch(q.page)} and date between ${r.from} and ${r.to}
    group by date order by date`);
  return {
    meta: r.meta,
    page: q.page,
    pageKey: key,
    urls: page?.urls ?? [],
    totals: {
      ...totals,
      visits: visits.counts && key ? (visits.counts.get(key)?.visits ?? 0) : null,
      pageviews: visits.counts && key ? (visits.counts.get(key)?.pageviews ?? 0) : null,
    },
    days: days.map(shaped),
    queries: queries.map(shaped),
  };
}
