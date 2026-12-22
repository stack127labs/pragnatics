// Bing crawl numbers per day with their period totals, and the crawled pages list.
import { schema } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { addDays, type DateRange } from "../range.ts";
import { holdsSearch } from "../top-order.ts";
import { BING_NOTES, type BingQuery, type Db, SEARCH_MAX } from "./question.ts";
import { resolve } from "./resolve.ts";

// ---------------------------------------------------------------------------
// Crawl, sitemaps, site issues and backlinks
// ---------------------------------------------------------------------------

/** Crawl numbers that are that day's counts: averaged per day over the days Bing has. */
const DAY_COUNTS = ["crawled", "crawlErrors", "timeouts", "dnsFailures", "malware"] as const;
type DayCount = (typeof DAY_COUNTS)[number];
/** HTTP code counts (snapshots), in the order the card shows them. */
const HTTP_CODES = [
  ["2xx", "code2xx"],
  ["301", "code301"],
  ["302", "code302"],
  ["4xx", "code4xx"],
  ["5xx", "code5xx"],
  ["other", "otherCodes"],
] as const;

type CrawlDay = Omit<typeof schema.bingCrawlDaily.$inferSelect, "connectorId">;

export interface BingCrawlTotals {
  /** Days Bing has a crawl row for in the period. */
  days: number;
  /** Days in the period (between Bing's first and newest crawl day) Bing left out. */
  missingDays: string[];
  /** Per day: the sums ÷ days, rounded to 0.1. Compare these, not the sums, when days differ. */
  perDay: Record<DayCount, number>;
  sums: Record<DayCount, number>;
  /** A snapshot, never added up: the value on the period's newest crawl day. */
  blockedByRobots: number;
  /** The period's newest crawl day (the day blockedByRobots is from). */
  newestDay: string;
}

/** A snapshot measure over the range: its first and newest day's value and the change. */
export interface BingSnapshotChange {
  first: number;
  newest: number;
  change: number;
}

/** Days of a period between Bing's first and newest crawl day that have no row. */
function missingDays(rows: CrawlDay[], period: DateRange, first: string | null, newest: string) {
  const have = new Set(rows.map((r) => r.day));
  const out: string[] = [];
  const lo = first && first > period.start ? first : period.start;
  for (let d = lo; d < period.end && d <= newest; d = addDays(d, 1)) if (!have.has(d)) out.push(d);
  return out;
}

function crawlTotals(
  rows: CrawlDay[],
  period: DateRange,
  first: string | null,
  newest: string | null,
): BingCrawlTotals | null {
  const last = rows.at(-1);
  if (!last || !newest) return null;
  const sums = Object.fromEntries(
    DAY_COUNTS.map((k) => [k, rows.reduce((n, r) => n + r[k], 0)]),
  ) as Record<DayCount, number>;
  return {
    days: rows.length,
    missingDays: missingDays(rows, period, first, newest),
    perDay: Object.fromEntries(
      DAY_COUNTS.map((k) => [k, Math.round((sums[k] / rows.length) * 10) / 10]),
    ) as Record<DayCount, number>,
    sums,
    blockedByRobots: last.blockedByRobots,
    newestDay: last.day,
  };
}

async function crawlDays(db: Db, connectorId: string, period: DateRange): Promise<CrawlDay[]> {
  const rows = await db
    .select()
    .from(schema.bingCrawlDaily)
    .where(
      and(
        eq(schema.bingCrawlDaily.connectorId, connectorId),
        sql`${schema.bingCrawlDaily.day} >= ${period.start} and ${schema.bingCrawlDaily.day} < ${period.end}`,
      ),
    )
    .orderBy(schema.bingCrawlDaily.day);
  return rows.map(({ connectorId: _c, ...day }) => day);
}

/**
 * The Crawl tab's numbers: crawl rows per day (the charts), the per-day
 * averages of the day counts with the compared period's, and the snapshots
 * as of the range's newest crawl day: pages in the index and links in (with
 * the change since the range's first day) and the HTTP codes with shares.
 * Presets end at Bing's newest crawl day, one day fresher than its totals.
 */
export async function bingCrawl(db: Db, q: BingQuery) {
  const r = await resolve(
    db,
    q,
    [
      BING_NOTES.days,
      "Bing keeps 6 months of crawl numbers; Pragnatics keeps every day it has seen. Bing leaves out some days: totals.missingDays lists them.",
      BING_NOTES.httpCodes,
      BING_NOTES.crawlPerDay,
    ],
    { compare: true, crawl: true },
  );
  const first = r.meta.firstDay;
  const newest = r.meta.newestDay;
  const days = r.empty(r.range) ? [] : await crawlDays(db, r.connector.id, r.range);
  const was = r.prev && !r.empty(r.prev) ? await crawlDays(db, r.connector.id, r.prev) : null;
  const head = days[0];
  const tail = days.at(-1);
  const change = (k: "inIndex" | "linksIn"): BingSnapshotChange | null =>
    head && tail ? { first: head[k], newest: tail[k], change: tail[k] - head[k] } : null;
  const total = tail ? HTTP_CODES.reduce((n, [, k]) => n + tail[k], 0) : 0;
  return {
    meta: r.meta,
    totals: crawlTotals(days, r.range, first, newest),
    ...(r.prev ? { previous: was ? crawlTotals(was, r.prev, first, newest) : null } : {}),
    /** Pages in Bing's index and links in: the range's first and newest crawl day. */
    index:
      head && tail
        ? { from: head.day, to: tail.day, inIndex: change("inIndex"), linksIn: change("linksIn") }
        : null,
    /** HTTP codes Bing holds on the range's newest crawl day (a snapshot, never a sum). */
    http: tail
      ? {
          day: tail.day,
          total,
          codes: HTTP_CODES.map(([code, k]) => ({
            code,
            count: tail[k],
            share: total > 0 ? Math.round((tail[k] / total) * 10_000) / 10_000 : null,
          })),
        }
      : null,
    days,
    ...(r.prev ? { previousDays: was ?? [] } : {}),
  };
}

/** When the latest weekly job (search terms, page info, backlinks) finished. */
async function lastWeeklyCheck(db: Db, connectorId: string) {
  const [row] = await db.execute<{ at: string | null }>(sql`
    select max(finished_at)::text as at from sync_runs
    where connector_id = ${connectorId} and (stats->'bing'->>'weeklyFinished')::boolean`);
  return row?.at ? new Date(row.at).toISOString() : null;
}

/** What bing/crawl/pages can sort on. */
export const BING_CRAWL_PAGE_SORTS = ["links", "size", "found", "crawled", "page"] as const;

export interface BingCrawlPagesQuery extends BingQuery {
  /** Keep pages whose page key contains this (any case). */
  search?: string;
  /** links (links in, default), size, found (discovered), crawled (last crawled) or page. */
  sort?: string;
  /** Default desc for links, size and found; asc for crawled (oldest first) and page. */
  dir?: "asc" | "desc";
}

/**
 * Pages Bing knows (GetUrlInfo, read weekly for the top pages): Bing's
 * newest answer for each page Pragnatics has checked. Not a range: `since`
 * is the day that answer was first seen (a row is kept only when it
 * changed). HTTP status 0 means Bing did not say, so it is null.
 */
export async function bingCrawlPages(db: Db, q: BingCrawlPagesQuery) {
  const { connector, whereOn, meta, limit, offset } = await resolve(
    db,
    q,
    [BING_NOTES.pageInfo, BING_NOTES.snapshots],
    { filters: true, crawl: true },
  );
  const search = q.search?.trim() || undefined;
  if (search && search.length > SEARCH_MAX)
    throw new Error(`search can be at most ${SEARCH_MAX} characters`);
  const sort = q.sort?.trim() || "links";
  if (!(BING_CRAWL_PAGE_SORTS as readonly string[]).includes(sort))
    throw new Error(
      `bing/crawl/pages can't sort by "${sort}". Sort by one of: ${BING_CRAWL_PAGE_SORTS.join(", ")}`,
    );
  if (q.dir !== undefined && q.dir !== "asc" && q.dir !== "desc")
    throw new Error('dir must be "asc" or "desc"');
  const dir = q.dir ?? (sort === "crawled" || sort === "page" ? "asc" : "desc");
  const by: Record<string, string> = {
    links: "links_in",
    size: "document_size",
    found: "discovered_at",
    crawled: "last_crawled_at",
    page: "page_key",
  };
  const latest = sql`(select distinct on (page) * from bing_url_info
    where connector_id = ${connector.id} order by page, day desc) i
    where ${whereOn(sql`i.page_key`)}
    ${search ? sql`and ${holdsSearch(sql`lower(page_key)`, search)}` : sql``}`;
  const rows = await db.execute<{
    page: string;
    pageKey: string;
    linksIn: number | null;
    documentSize: number | null;
    discoveredAt: string | null;
    lastCrawledAt: string | null;
    httpStatus: number | null;
    since: string;
  }>(sql`
    select page, page_key as "pageKey", links_in as "linksIn",
      document_size::float8 as "documentSize", discovered_at as "discoveredAt",
      last_crawled_at as "lastCrawledAt", nullif(http_status, 0) as "httpStatus", day::text as since
    from ${latest}
    order by ${sql.raw(by[sort] as string)} ${sql.raw(dir)} nulls last, page_key, page
    limit ${limit + 1} offset ${offset}`);
  const [count] = await db.execute<{ total: number }>(
    sql`select count(*)::int as total from ${latest}`,
  );
  return {
    meta,
    /** When the latest weekly job, which reads page info, finished. */
    lastCheckAt: await lastWeeklyCheck(db, connector.id),
    total: count?.total ?? 0,
    pages: rows.slice(0, limit).map((p) => ({
      ...p,
      discoveredAt: p.discoveredAt ? new Date(p.discoveredAt).toISOString() : null,
      lastCrawledAt: p.lastCrawledAt ? new Date(p.lastCrawledAt).toISOString() : null,
    })),
    more: rows.length > limit,
  };
}
