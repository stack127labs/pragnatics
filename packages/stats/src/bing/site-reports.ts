// Bing's latest sitemaps, site issues and backlinks.
import { type SQL, sql } from "drizzle-orm";
import { BING_NOTES, type BingQuery, type Db } from "./question.ts";
import { resolve } from "./resolve.ts";

type SitemapRow = {
  url: string;
  day: string;
  type: string | null;
  status: string | null;
  urlCount: number | null;
  submittedAt: string | null;
  lastCrawledAt: string | null;
  size: number | null;
  compressed: boolean | null;
  gone: boolean;
};

/** Bing's type for a sitemap index ("Sitemap Index"). */
export const isIndexSitemap = (type: string | null) => !!type && /index/i.test(type);

/**
 * Sitemaps as Bing lists them now, then the removed ones (gone, with the day
 * they went), each with its URL count at the range's start (or when
 * Pragnatics first saw it, if later) and the growth since. An index
 * sitemap's count is its sitemaps' counts together: totals.urls leaves index
 * sitemaps out so nothing is counted twice. Size 0 means Bing did not say
 * (null).
 */
export async function bingSitemaps(db: Db, q: BingQuery) {
  const { connector, from, to, meta, limit } = await resolve(
    db,
    q,
    [BING_NOTES.snapshots, BING_NOTES.sitemaps],
    { crawl: true },
  );
  const columns = sql`url, day::text, type, status, url_count as "urlCount",
    submitted_at as "submittedAt", last_crawled_at as "lastCrawledAt",
    nullif(size, 0)::float8 as size, compressed, gone`;
  const rows = await db.execute<SitemapRow>(sql`
    select ${columns} from bing_sitemaps where connector_id = ${connector.id} order by url, day`);
  const byUrl = new Map<string, SitemapRow[]>();
  for (const row of rows) byUrl.set(row.url, [...(byUrl.get(row.url) ?? []), row]);
  const sitemaps = [...byUrl.values()].map((history) => {
    const newest = history.at(-1) as SitemapRow;
    const listed = history.filter((h) => !h.gone);
    const known = listed.at(-1) ?? newest;
    const start = listed.filter((h) => h.day <= from).at(-1) ?? listed[0];
    const growth =
      known.urlCount !== null && start?.urlCount != null ? known.urlCount - start.urlCount : null;
    return {
      ...known,
      submittedAt: known.submittedAt ? new Date(known.submittedAt).toISOString() : null,
      lastCrawledAt: known.lastCrawledAt ? new Date(known.lastCrawledAt).toISOString() : null,
      day: newest.day,
      isIndex: isIndexSitemap(known.type),
      gone: newest.gone,
      goneOn: newest.gone ? newest.day : null,
      /** First seen by Pragnatics. */
      firstSeen: history[0]?.day ?? newest.day,
      startDay: start?.day ?? null,
      startCount: start?.urlCount ?? null,
      growth,
    };
  });
  sitemaps.sort((a, b) => Number(a.gone) - Number(b.gone) || (a.url < b.url ? -1 : 1));
  const now = sitemaps.filter((s) => !s.gone);
  const sum = (list: typeof now) => list.reduce((n, s) => n + (s.urlCount ?? 0), 0);
  const changes = await db.execute(sql`
    select ${columns} from bing_sitemaps
    where connector_id = ${connector.id} and day between ${from} and ${to}
    order by day desc, url limit ${limit}`);
  return {
    meta,
    totals: {
      sitemaps: now.length,
      /** URLs in the sitemaps that are not an index. */
      urls: sum(now.filter((s) => !s.isIndex)),
      /** URLs counted through index sitemaps (the same URLs again). */
      indexUrls: sum(now.filter((s) => s.isIndex)),
      notSuccess: now.filter((s) => s.status !== null && s.status !== "Success").length,
      removed: sitemaps.length - now.length,
    },
    sitemaps,
    changes: [...changes],
  };
}

/** The lists Bing can have problems in (crawl settings are settings, not problems). */
const ISSUE_KINDS = [
  "crawl_issue",
  "blocked_url",
  "deep_link_block",
  "query_parameter",
  "connected_page",
] as const;

export async function bingIssues(db: Db, q: BingQuery) {
  const { connector, from, to, meta, limit } = await resolve(db, q, [
    BING_NOTES.snapshots,
    "Each row is kept as Bing gives it (data). Kinds: crawl_issue, blocked_url, deep_link_block, query_parameter, connected_page and crawl_settings. counts and empty leave crawl_settings out; crawlSettings has it.",
  ]);
  const latest = sql`(select distinct on (kind, item) kind, item, day::text, data, gone
    from bing_site_issues where connector_id = ${connector.id}
    order by kind, item, day desc) s where not gone`;
  const current = await db.execute(sql`select * from ${latest} order by kind, item limit ${limit}`);
  const kinds = await db.execute<{ kind: string; n: number }>(
    sql`select kind, count(*)::int as n from ${latest} group by kind`,
  );
  const [settings] = await db.execute<{ data: unknown }>(
    sql`select data from ${latest} and kind = 'crawl_settings' limit 1`,
  );
  const changes = await db.execute(sql`
    select kind, item, day::text, data, gone from bing_site_issues
    where connector_id = ${connector.id} and day between ${from} and ${to}
    order by day desc, kind, item limit ${limit}`);
  const counts = Object.fromEntries(
    ISSUE_KINDS.map((k) => [k, kinds.find((r) => r.kind === k)?.n ?? 0]),
  ) as Record<(typeof ISSUE_KINDS)[number], number>;
  return {
    meta,
    /** Rows Bing lists now in each problem list. */
    counts,
    /** No problem list has a row: say "None listed", not 0 problems found. */
    empty: Object.values(counts).every((n) => n === 0),
    /** Bing's crawl settings as Bing gives them (crawl rate per hour, crawl boost), or null. */
    crawlSettings: settings?.data ?? null,
    issues: [...current],
    changes: [...changes],
  };
}

/** Links Bing lists now (not gone), optionally for one page. */
export async function latestBacklinks(
  db: Db,
  /** The connectors read (connector_id test). */
  own: SQL,
  page: string | undefined,
  limit: number,
  offset: number,
) {
  return [
    ...(await db.execute<{
      page: string;
      pageKey: string;
      sourceUrl: string;
      anchorText: string | null;
      since: string;
    }>(sql`
      select page, page_key as "pageKey", source_url as "sourceUrl", anchor_text as "anchorText",
        day::text as since
      from (select distinct on (page, source_url) * from bing_backlinks
        where ${own}
          ${page === undefined ? sql`` : sql`and (page = ${page} or page_key = ${page})`}
        order by page, source_url, day desc) b
      where not gone order by page, source_url limit ${limit} offset ${offset}`)),
  ];
}

export async function bingBacklinks(db: Db, q: BingQuery & { page?: string }) {
  const { connector, meta, limit, offset } = await resolve(db, q, [
    BING_NOTES.snapshots,
    "Backlinks are read once a week for the pages with the most links. since is the day Pragnatics first saw the link (or its current anchor text).",
  ]);
  const [count] = await db.execute<{ total: number }>(sql`
    select count(*)::int as total from (select distinct on (page, source_url) gone
      from bing_backlinks where connector_id = ${connector.id}
        ${q.page === undefined ? sql`` : sql`and (page = ${q.page} or page_key = ${q.page})`}
      order by page, source_url, day desc) b where not gone`);
  const total = count?.total ?? 0;
  return {
    meta,
    /** Links Bing lists now; empty: none (Bing's API gave none, which is not "no links"). */
    total,
    empty: total === 0,
    backlinks: await latestBacklinks(
      db,
      sql`connector_id = ${connector.id}`,
      q.page,
      limit,
      offset,
    ),
  };
}
