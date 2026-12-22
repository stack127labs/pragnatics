// URL inspection: the summary of index statuses and the list of inspected pages.
import { sql } from "drizzle-orm";
import {
  GSC_ATTENTION,
  GSC_INDEX_STATUSES,
  type GscAttention,
  type GscIndexStatus,
  type GscInspectionState,
  gscAttention,
  gscIndexStatus,
  latestSql,
} from "./index-status.ts";
import { type Db, GSC_NOTES, type GscQuery } from "./question.ts";
import { iso, pageMatch, resolve } from "./resolve.ts";

/** When the latest weekly job (URL inspection) finished. */
async function lastInspection(db: Db, connectorId: string) {
  const [row] = await db.execute<{ at: string | null }>(sql`
    select max(finished_at)::text as at from sync_runs
    where connector_id = ${connectorId} and (stats->'gsc'->>'weeklyFinished')::boolean`);
  return iso(row?.at ?? null);
}

const INSPECTION_COLUMNS = sql`page, page_key as "pageKey", day::text, verdict,
  coverage_state as "coverageState", indexing_state as "indexingState",
  robots_txt_state as "robotsTxtState", page_fetch_state as "pageFetchState",
  last_crawl_at as "lastCrawlAt", google_canonical as "googleCanonical",
  user_canonical as "userCanonical", crawled_as as "crawledAs",
  referring_urls as "referringUrls", sitemaps`;

type InspectionRow = GscInspectionState & {
  page: string;
  pageKey: string;
  day: string;
  indexingState: string | null;
  lastCrawlAt: string | null;
  crawledAs: string | null;
  referringUrls: string[] | null;
  sitemaps: string[] | null;
};

const INSPECTION_NOTE =
  "Pragnatics inspects the pages with the most impressions once a week (a connector setting, 100 by default), so other pages have no row. Each page shows Google's newest answer: day is the UTC day Pragnatics first saw that answer (a row is kept only when it changed), so asOf is the newest of those days and lastCheckAt is when the latest weekly check finished.";

/** A page row as answered, with its plain status, groups and days since its last crawl. */
function inspected(row: InspectionRow, now: Date) {
  const lastCrawlAt = iso(row.lastCrawlAt);
  return {
    ...row,
    lastCrawlAt,
    status: gscIndexStatus(row) as GscIndexStatus,
    attention: gscAttention(row),
    daysSinceCrawl: lastCrawlAt
      ? Math.max(0, Math.floor((now.getTime() - Date.parse(lastCrawlAt)) / 86_400_000))
      : null,
  };
}

/**
 * The Index status and Pages needing attention cards: Google's newest answer
 * per inspected URL, counted by plain status (with Google's coverage states
 * as reasons) and by attention group. Not a range.
 */
export async function gscInspectionSummary(db: Db, q: GscQuery) {
  const r = await resolve(db, q, [GSC_NOTES.snapshots, INSPECTION_NOTE, GSC_NOTES.statuses]);
  // Counted in the database: one row per status and coverage state.
  const [counts, lastCheckAt] = await Promise.all([
    db.execute<{
      status: GscIndexStatus;
      coverageState: string | null;
      n: number;
      canonical: number;
      fetch: number;
      asOf: string | null;
    }>(sql`
      select status, coverage_state as "coverageState", count(*)::int as n,
        (count(*) filter (where in_canonical))::int as "canonical",
        (count(*) filter (where in_fetch))::int as "fetch", max(day)::text as "asOf"
      from (${latestSql(r.connector.id)}) x group by 1, 2`),
    lastInspection(db, r.connector.id),
  ]);
  const total = counts.reduce((n, c) => n + c.n, 0);
  const statuses = (Object.keys(GSC_INDEX_STATUSES) as GscIndexStatus[]).map((status) => {
    const these = counts.filter((c) => c.status === status);
    const count = these.reduce((n, c) => n + c.n, 0);
    const reasons = new Map<string, number>();
    for (const c of these) {
      const reason = c.coverageState ?? "Google gave no state";
      reasons.set(reason, (reasons.get(reason) ?? 0) + c.n);
    }
    return {
      status,
      label: GSC_INDEX_STATUSES[status],
      count,
      share: total ? Math.round((count / total) * 10_000) / 10_000 : null,
      reasons: [...reasons]
        .map(([coverageState, count]) => ({ coverageState, count }))
        .sort((a, b) => b.count - a.count || (a.coverageState < b.coverageState ? -1 : 1)),
    };
  });
  const groupCount = (group: GscAttention) =>
    counts.reduce(
      (n, c) =>
        n +
        (group === "canonical"
          ? c.canonical
          : group === "fetch"
            ? c.fetch
            : c.status === group
              ? c.n
              : 0),
      0,
    );
  return {
    meta: r.meta,
    /** The newest day Google's answer changed for any page, and when the latest check finished. */
    asOf: counts.reduce<string | null>((d, c) => (d && (!c.asOf || d > c.asOf) ? d : c.asOf), null),
    lastCheckAt,
    /** Inspected URLs (each URL Google lists counts once; one page key can have several). */
    total,
    statuses,
    attention: (Object.keys(GSC_ATTENTION) as GscAttention[]).map((group) => ({
      group,
      label: GSC_ATTENTION[group],
      count: groupCount(group),
    })),
  };
}

/** What gsc/inspection can sort on. */
export const GSC_INSPECTION_SORTS = ["status", "page", "last_crawl"] as const;

export interface GscInspectionQuery extends GscQuery {
  /** One page's history (URL or page key) instead of the list. */
  page?: string;
  /** Only pages with this plain status. */
  status?: string;
  /** Only pages in this attention group. */
  group?: string;
  /** status (default: not indexed first), page, or last_crawl (oldest first, never crawled first). */
  sort?: string;
  dir?: "asc" | "desc";
}

/**
 * Google's index status per page: the newest answer for each inspected URL
 * (filtered by plain status or attention group, sorted, paged), or one
 * page's history.
 */
export async function gscUrlInspection(db: Db, q: GscInspectionQuery) {
  const r = await resolve(db, q, [GSC_NOTES.snapshots, INSPECTION_NOTE, GSC_NOTES.statuses]);
  if (q.page) {
    const history = await db.execute(sql`
      select ${INSPECTION_COLUMNS} from gsc_url_inspection
      where connector_id = ${r.connector.id} and ${pageMatch(q.page)}
      order by day desc limit ${r.limit}`);
    return { meta: r.meta, pages: [...history] };
  }
  if (q.status !== undefined && !(q.status in GSC_INDEX_STATUSES))
    throw new Error(`status must be one of ${Object.keys(GSC_INDEX_STATUSES).join(", ")}`);
  if (q.group !== undefined && !(q.group in GSC_ATTENTION))
    throw new Error(`group must be one of ${Object.keys(GSC_ATTENTION).join(", ")}`);
  const sort = q.sort?.trim() || "status";
  if (!(GSC_INSPECTION_SORTS as readonly string[]).includes(sort))
    throw new Error(
      `gsc/inspection can't sort by "${sort}". Sort by one of: ${GSC_INSPECTION_SORTS.join(", ")}`,
    );
  if (q.dir !== undefined && q.dir !== "asc" && q.dir !== "desc")
    throw new Error('dir must be "asc" or "desc"');
  const desc = q.dir === "desc";
  const dir = sql.raw(desc ? "desc" : "asc");
  // Filtered, sorted and paged in the database. Problems first: not indexed,
  // unknown, other, redirect, then indexed; ties by page in JavaScript's
  // order (`<`, UTF-16 code units). That is the page's UTF-8 bytes, with the
  // lead bytes of U+E000–U+FFFF (0xEE, 0xEF) moved after those of U+10000 and
  // up (0xF0–0xF4), as UTF-16 puts those first (surrogates come before
  // 0xE000): the bytes read as Latin-1 characters, 0xEE and 0xEF made 0xF5
  // and 0xF6, in "C" (code point) order. Neither byte is ever another
  // character's continuation byte.
  const where = [
    q.status ? sql`status = ${q.status}` : sql`true`,
    q.group === "canonical"
      ? sql`in_canonical`
      : q.group === "fetch"
        ? sql`in_fetch`
        : q.group
          ? sql`status = ${q.group}`
          : sql`true`,
  ];
  const byPage = sql`translate(convert_from(convert_to(page, 'UTF8'), 'LATIN1'),
    ${"\u00ee\u00ef"}, ${"\u00f5\u00f6"}) collate "C"`;
  const order =
    sort === "page"
      ? sql`${byPage} ${dir}`
      : sort === "last_crawl"
        ? // Never crawled is the oldest.
          sql`(last_crawl_at is not null) ${dir}, last_crawl_at ${dir}, ${byPage}`
        : sql`array_position(array['not_indexed', 'unknown', 'other', 'redirect', 'indexed'], status) ${dir}, ${byPage}`;
  const latest = latestSql(r.connector.id);
  const now = q.now ?? new Date();
  const [rows, [counted], lastCheckAt] = await Promise.all([
    db.execute<InspectionRow>(sql`
      select ${INSPECTION_COLUMNS} from (${latest}) x where ${sql.join(where, sql` and `)}
      order by ${order} limit ${r.limit + 1} offset ${r.offset}`),
    db.execute<{ total: number; asOf: string | null }>(sql`
      select (count(*) filter (where ${sql.join(where, sql` and `)}))::int as total,
        max(day)::text as "asOf" from (${latest}) x`),
    lastInspection(db, r.connector.id),
  ]);
  return {
    meta: r.meta,
    asOf: counted?.asOf ?? null,
    lastCheckAt,
    /** Pages matching status and group. */
    total: counted?.total ?? 0,
    pages: rows.slice(0, r.limit).map((row) => inspected(row, now)),
    more: rows.length > r.limit,
  };
}
