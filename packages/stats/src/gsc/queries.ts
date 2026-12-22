// Search queries: the top queries list, with or without a page filter, and one query's pages.
import { type SQL, sql } from "drizzle-orm";
import type { StatsStores } from "../stats.ts";
import { type Db, GSC_NOTES, type GscQuery } from "./question.ts";
import { filterSql, type Resolved, resolve } from "./resolve.ts";
import { hiddenNote, type Numbers, POSITION, rangeTotals, SUMS, shaped } from "./sums.ts";

/**
 * Queries with SUMS and the days each has rows on, over `table`'s rows that
 * `where` picks, sorted and paged; with `all`, the sums of every query too
 * (on each row; none past the last page). Ranked by the sums alone first:
 * one hash aggregate per query, which Postgres splits across its workers.
 * count(distinct date) over every row sorts them all (millions of query and
 * page pairs on a large site) and can't: it is counted after, for the shown
 * queries only.
 */
async function rankedQueries(
  db: Db,
  table: string,
  where: SQL,
  page: { limit: number; offset: number },
) {
  const t = sql.raw(table);
  const top = await db.execute<
    Numbers & { query: string; allClicks: number; allImpressions: number }
  >(sql`
    select query, ${SUMS},
      (sum(sum(clicks)) over ())::int as "allClicks",
      (sum(sum(impressions)) over ())::int as "allImpressions"
    from ${t} where ${where}
    group by query order by clicks desc, impressions desc, query
    limit ${page.limit} offset ${page.offset}`);
  const days = top.length
    ? await db.execute<{ query: string; days: number }>(sql`
      select query, count(distinct date)::int as days from ${t}
      where ${where} and query in (${sql.join(
        top.map((x) => sql`${x.query}`),
        sql`, `,
      )})
      group by query`)
    : [];
  const daysOf = new Map(days.map((x) => [x.query, x.days]));
  const all = top[0] ? { clicks: top[0].allClicks, impressions: top[0].allImpressions } : null;
  return {
    all,
    rows: top.map(({ allClicks: _c, allImpressions: _i, ...x }) => ({
      ...x,
      days: daysOf.get(x.query) ?? 0,
    })),
  };
}

// ---------------------------------------------------------------------------
// Queries and pages
// ---------------------------------------------------------------------------

/**
 * Search queries, most clicks first. With a page or group filter: the query
 * and page pairs of the matching pages (gsc_query_pages), with totals from the
 * matching pages' own rows and inQueries, how much of them the pairs hold.
 */
export async function gscQueries(db: Db, q: GscQuery) {
  const r = await resolve(db, q, [GSC_NOTES.topRows, GSC_NOTES.position], {
    combine: true,
    filters: ["page", "group"],
    what: "Queries",
  });
  if (r.field) return filteredQueries(db, r);
  const { totals, hidden, unknown } = await rangeTotals(db, r);
  r.meta.notes.splice(1, 0, hiddenNote(totals, hidden, unknown));
  const { rows } = await rankedQueries(
    db,
    "gsc_queries",
    sql`${r.where()} and date between ${r.from} and ${r.to}`,
    r,
  );
  if (r.combined) {
    // A site's capped day leaves its rare queries out: their sums across the
    // sites (and so the order) can be short.
    const [capped] = await db.execute<{ n: number }>(sql`
      select count(distinct connector_id)::int as n from gsc_day_state where ${r.where()}
        and date between ${r.from} and ${r.to} and 'query' = any(row_cap)`);
    if (capped?.n)
      r.meta.notes.push(
        `${capped.n} of the sites reached Google's row limit for queries on a day in this range: a query rare on such a site can be missing from its sum there, so this combined ranking may be incomplete.`,
      );
  }
  return { meta: r.meta, totals, hidden, unknown, queries: rows.map(shaped) };
}

/** gscQueries with a page or group filter: the matching pages' query and page pairs. */
async function filteredQueries(db: Db, r: Resolved) {
  const matching = (table: string) => sql`${r.where()} and date between ${r.from} and ${r.to}
    and ${filterSql(r, table)}`;
  const empty = r.empty(r.range) || !r.newestDay;
  const [pages] = empty
    ? []
    : await db.execute<Numbers>(sql`select coalesce(sum(clicks), 0)::int as clicks,
        coalesce(sum(impressions), 0)::int as impressions, ${POSITION} as position
      from gsc_pages where ${matching("gsc_pages")}`);
  // The pairs' sums come with the ranking (one read of millions of pairs),
  // except past the last page.
  const ranked = empty
    ? null
    : await rankedQueries(db, "gsc_query_pages", matching("gsc_query_pages"), r);
  const [pairs] = empty
    ? []
    : ranked?.all || !r.offset
      ? [ranked?.all ?? { clicks: 0, impressions: 0 }]
      : await db.execute<{ clicks: number; impressions: number }>(sql`
      select coalesce(sum(clicks), 0)::int as clicks, coalesce(sum(impressions), 0)::int as impressions
      from gsc_query_pages where ${matching("gsc_query_pages")}`);
  const rows = ranked?.rows ?? [];
  const [capped] = empty
    ? []
    : await db.execute<{ n: number }>(sql`
      select count(*)::int as n from gsc_day_state where ${r.where()}
        and date between ${r.from} and ${r.to}
        and ('query_page' = any(row_cap) or 'page' = any(row_cap))`);
  r.meta.notes.splice(1, 0, GSC_NOTES.groupQueries, GSC_NOTES.byPage);
  if (capped?.n)
    r.meta.notes.push(
      `On ${capped.n} day(s) in this range Google's row limit cut the page or query and page rows, so some of the matching pages' numbers or queries are missing.`,
    );
  const totals = pages ? { ...shaped(pages), atLeast: (capped?.n ?? 0) > 0 } : null;
  return {
    meta: r.meta,
    totals,
    hidden: null,
    unknown: null,
    /** How much of totals the query and page pairs hold (the rest: hidden queries and the row limit). */
    inQueries: pairs ?? null,
    queries: rows.map(shaped),
  };
}

/** One search query: its totals, its days, and the pages it led to. */
export async function gscQueryPages(s: StatsStores, q: GscQuery & { query: string }) {
  const r = await resolve(s.db, q, [GSC_NOTES.pairs, GSC_NOTES.position], { combine: true });
  const days = await s.db.execute<Numbers & { date: string }>(sql`
    select date::text, ${SUMS} from gsc_queries
    where ${r.where()} and query = ${q.query} and date between ${r.from} and ${r.to}
    group by date order by date`);
  const clicks = days.reduce((n, d) => n + d.clicks, 0);
  const impressions = days.reduce((n, d) => n + d.impressions, 0);
  const weighted = days.reduce((n, d) => n + (d.position ?? 0) * d.impressions, 0);
  const pages = await s.db.execute<Numbers & { page: string; pageKey: string; days: number }>(sql`
    select page, min(page_key) as "pageKey", ${SUMS}, count(distinct date)::int as days
    from gsc_query_pages
    where ${r.where()} and query = ${q.query} and date between ${r.from} and ${r.to}
    group by page order by clicks desc, impressions desc, page
    limit ${r.limit} offset ${r.offset}`);
  return {
    meta: r.meta,
    query: q.query,
    totals: shaped({ clicks, impressions, position: impressions ? weighted / impressions : null }),
    days: days.map(shaped),
    pages: pages.map(shaped),
  };
}
