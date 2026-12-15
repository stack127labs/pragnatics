// The website's Crawling and index answer (`GET …/cards/indexing`,
// docs/api.md "Cards"): what the search engines and Pragnatics' own
// site reader know of every page in the site's sitemaps, counted as the page
// group dashboard's health counts a group's pages (groups.ts groupHealth),
// and the pages that need attention. Read from Postgres alone (no counting
// copy): sitemap pages are the site reader's, and the engines' answers are
// stored per page key.

import { projectPageRules, schema } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { type BingWeeks, bingSearchRange } from "./bing.ts";
import type { GroupRange } from "./group-days.ts";
import { GSC_INDEX_STATUSES, type GscIndexStatus, gscPageKeyStatuses } from "./gsc.ts";
import { askedRange } from "./mixed.ts";
import { projectWeekStartOf } from "./range.ts";
import type { StatsStores } from "./stats.ts";

type Db = StatsStores["db"];
const { projects } = schema;

/** Why a page needs attention, worst first (the list's order). */
export const SITE_PROBLEMS = {
  error: "Error",
  not_found: "Not found",
  blocked: "Blocked by robots.txt",
  not_indexed: "Not indexed by Google",
  unknown: "Unknown to Google",
  redirect: "Redirects",
} as const;
export type SiteProblem = keyof typeof SITE_PROBLEMS;

const PROBLEM_KEYS = Object.keys(SITE_PROBLEMS) as SiteProblem[];
const STATUS_KEYS = Object.keys(GSC_INDEX_STATUSES) as GscIndexStatus[];

/**
 * The bars' parts a page list can be asked for (`part`): each lists exactly
 * the pages its bar counts. `bing.crawled` is the middle bar, crawled and not
 * in results, so the three Bing parts add up to every page.
 */
export const SITE_HEALTH_PARTS = [
  "site.ok",
  "site.redirects",
  "site.not_found",
  "site.errors",
  "site.blocked",
  "site.not_read",
  "google.indexed",
  "google.redirect",
  "google.not_indexed",
  "google.unknown",
  "google.other",
  "google.not_inspected",
  "bing.in_results",
  "bing.crawled",
  "bing.neither",
] as const;
export type SiteHealthPart = (typeof SITE_HEALTH_PARTS)[number];

/** A sitemap page in a list: its problems, the site reader's status and Google's. */
export interface SiteHealthPage {
  pageKey: string;
  url: string;
  problems: SiteProblem[];
  /** The site reader's last status (-1 blocked by robots.txt), null before any read. */
  status: number | null;
  /** The site reader's last read failed (down, timed out): counted in `errors`. */
  failedRead: boolean;
  google: GscIndexStatus | null;
}

/**
 * The site reader's answer for one page as one of the `site` parts, so the
 * parts never overlap and always add up to every page. A failed last read is
 * an error whatever status was kept from before; then not read, blocked,
 * redirects (3xx or led elsewhere), not found (404, 410), ok (2xx), and any
 * other answer an error. Shared with the group health (groups.ts), whose bars
 * must match. Takes SQL expressions (Postgres or DuckDB) for the page's last
 * status, whether it led elsewhere (boolean) and its failed reads in a row.
 */
export const sitePartSql = (c: { status: string; moved: string; failures: string }) => `(case
    when ${c.failures} > 0 then 'errors'
    when ${c.status} is null then 'not_read'
    when ${c.status} = -1 then 'blocked'
    when (${c.status} between 300 and 399) or (${c.moved}) then 'redirects'
    when ${c.status} in (404, 410) then 'not_found'
    when ${c.status} between 200 and 299 then 'ok'
    else 'errors'
  end)`;

export interface SiteHealth {
  scope: { site: true };
  /**
   * The range's days (`end` the day after the last): Bing's weeks only. With
   * Bing, its UTC search days as bing/totals resolves them (presets end at
   * Bing's newest day, "All time" starts at its first); else the project's.
   */
  range: { start: string; end: string };
  /**
   * Pages in the site's sitemaps, as the site reader last read them. With
   * none, `reason` says why in one plain sentence.
   */
  pages: { total: number; sitemapsReadAt: string | null; reason?: string };
  /** Null without Search Console. Counts of sitemap pages by Google's newest answer. */
  google: {
    indexed: number;
    notIndexed: number;
    notInspected: number;
    /** Sitemap pages Google has an answer for (indexed + notIndexed). */
    inspected: number;
    byStatus: Record<GscIndexStatus, number>;
    asOf: string | null;
  } | null;
  /** Null without Bing. `inResults` and `crawled` overlap; `neither` is the rest. */
  bing: {
    inResults: number;
    crawled: number;
    neither: number;
    weeks: BingWeeks;
    /** Bing's own count of the site's pages in its index, on its newest crawl day. */
    inIndex: { count: number; day: string } | null;
  } | null;
  /** The site reader's last read of each sitemap page; null before any is read. */
  site: {
    ok: number;
    redirects: number;
    notFound: number;
    errors: number;
    blocked: number;
    notRead: number;
  } | null;
  /** Sitemap pages with at least one problem, worst first. */
  attention: {
    total: number;
    byProblem: Record<SiteProblem, number>;
    pages: SiteHealthPage[];
    more: boolean;
  };
  /** With `part`: the pages that bar part counts (`total` is the bar's count), paged. */
  list?: {
    part: SiteHealthPart;
    total: number;
    pages: SiteHealthPage[];
    more: boolean;
  };
  notes: string[];
}

/** The project's connectors of one type, oldest first. */
async function connectorIds(db: Db, projectId: string, type: "gsc" | "bing") {
  const rows = await db.execute<{ id: string }>(sql`
    select c.id::text as id from project_connectors pc join connectors c on c.id = pc.connector_id
    where pc.project_id = ${projectId} and c.type = ${type}
    order by pc.created_at, c.id`);
  return rows.map((r) => r.id);
}

const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

export async function siteHealth(
  s: Pick<StatsStores, "db">,
  projectId: string,
  options: {
    range?: GroupRange;
    limit?: number;
    offset?: number;
    part?: SiteHealthPart;
    now?: Date;
  } = {},
): Promise<SiteHealth> {
  const { db } = s;
  const part = options.part;
  if (part !== undefined && !SITE_HEALTH_PARTS.includes(part))
    throw new Error(`Unknown part ${part}: use one of ${SITE_HEALTH_PARTS.join(", ")}`);
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!project) throw new Error(`No project with ID ${projectId}`);
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  const notes: string[] = [];

  // Google: each inspected page key's best status (every Search Console connector).
  const gscIds = await connectorIds(db, projectId, "gsc");
  const statuses = gscIds.length ? await gscPageKeyStatuses(db, gscIds) : [];
  // Bing: its weeks in the range, pages in its weekly top pages, pages with a crawl date.
  const bingIds = await connectorIds(db, projectId, "bing");
  // Only Bing's numbers have a range: with Bing it is resolved on Bing's
  // search days, as its own pages do (presets end at Bing's newest day, "All
  // time" starts at its first), so "in results" counts the weeks they count.
  // Its weeks are the ones bing/totals counts too (the newest week every
  // Bing connector has read).
  const asked = options.range ?? "last_30_days";
  const bing = bingIds.length
    ? await bingSearchRange(db, {
        projectId,
        ...(typeof asked === "string" ? { range: asked } : { from: asked.from, to: asked.to }),
        now: options.now,
      })
    : null;
  const range =
    bing?.range ??
    askedRange(
      { projectId, range: asked, now: options.now },
      project.timeZone,
      undefined,
      await projectWeekStartOf(db, projectId),
    ).range;
  const weeks: (BingWeeks & { first: string | null; last: string | null }) | null =
    bing?.weeks ?? null;
  let inIndex: { count: number; day: string } | null = null;
  if (bingIds.length) {
    // Each Bing site's newest count, added up (one connector per site: they never overlap).
    const newest = await db.execute<{ count: number; day: string }>(sql`
      select distinct on (connector_id) in_index as count, day::text as day from bing_crawl_daily
      where connector_id in (${idList(bingIds)}) and in_index is not null
      order by connector_id, day desc`);
    if (newest.length)
      inIndex = {
        count: newest.reduce((n, r) => n + Number(r.count), 0),
        day: newest.map((r) => r.day).sort()[0] as string,
      };
  }
  const bingOn = bingIds.length > 0;
  const inResultsSql =
    bingOn && weeks?.first && weeks.last
      ? sql`(select distinct page_key from bing_pages where connector_id in (${idList(bingIds)})
          and week between ${weeks.first}::date and ${weeks.last}::date and impressions > 0)`
      : sql`(select null::text as page_key where false)`;
  const crawledSql = bingOn
    ? sql`(select distinct page_key from (
        select distinct on (connector_id, page) page_key, last_crawled_at from bing_url_info
        where connector_id in (${idList(bingIds)}) order by connector_id, page, day desc) i
        where last_crawled_at is not null)`
    : sql`(select null::text as page_key where false)`;
  if (bingOn && !weeks?.count)
    notes.push(
      "The range holds no whole Bing week (Friday to Thursday), so bing.inResults is 0: pick a longer range.",
    );

  // Every sitemap page with its site reader answer, Google's status and Bing's word.
  const pagesCte = sql`
    with gs as (
      select * from jsonb_to_recordset(${JSON.stringify(
        statuses.map((x) => ({ k: x.pageKey, st: x.status, d: x.day })),
      )}::jsonb) as g(k text, st text, d text)
    ),
    p as materialized (
      select s.page_key, s.url, s.status, (s.redirect_to is not null) as moved,
        s.read_failures as failures, gs.st as google,
        gs.d as google_day,
        (s.page_key in ${inResultsSql}) as in_results,
        (s.page_key in ${crawledSql}) as crawled
      from site_pages s left join gs on gs.k = s.page_key
      where s.project_id = ${projectId} and s.in_sitemap
    ),
    ps as (select p.*, ${sql.raw(sitePartSql({ status: "status", moved: "moved", failures: "failures" }))} as site_part from p),
    q as (
      select ps.*, array_remove(array[
        case when site_part = 'errors' then 'error' end,
        case when site_part = 'not_found' then 'not_found' end,
        case when site_part = 'blocked' then 'blocked' end,
        case when google = 'not_indexed' then 'not_indexed' end,
        case when google = 'unknown' then 'unknown' end,
        case when site_part = 'redirects' then 'redirect' end
      ], null) as problems
      from ps
    )`;
  // The asked part's pages, exactly as its bar counts them.
  const partWhere = part ? partSql(part) : null;
  const [row] = await db.execute<Record<string, number | string | null>>(sql`
    ${pagesCte}
    select count(*)::int as total,
      ${sql.join(
        STATUS_KEYS.map(
          (st) => sql`(count(*) filter (where google = ${st}))::int as ${sql.raw(`"g_${st}"`)}`,
        ),
        sql`, `,
      )},
      max(google_day) as "asOf",
      (count(*) filter (where in_results))::int as "inResults",
      (count(*) filter (where crawled))::int as crawled,
      (count(*) filter (where in_results or crawled))::int as "bingKnown",
      (count(*) filter (where site_part = 'ok'))::int as "siteOk",
      (count(*) filter (where site_part = 'redirects'))::int as "siteRedirect",
      (count(*) filter (where site_part = 'not_found'))::int as "siteGone",
      (count(*) filter (where site_part = 'errors'))::int as "siteError",
      (count(*) filter (where site_part = 'blocked'))::int as "siteBlocked",
      (count(*) filter (where site_part <> 'not_read'))::int as "siteRead",
      ${partWhere ? sql`(count(*) filter (where ${partWhere}))::int` : sql`null::int`} as "listTotal",
      (count(*) filter (where cardinality(problems) > 0))::int as "attention",
      ${sql.join(
        PROBLEM_KEYS.map(
          (k) => sql`(count(*) filter (where ${k} = any(problems)))::int as ${sql.raw(`"a_${k}"`)}`,
        ),
        sql`, `,
      )}
    from q`);
  const rank = sql.raw(
    `(case problems[1] ${PROBLEM_KEYS.map((k, i) => `when '${k}' then ${i}`).join(" ")} end)`,
  );
  const pageColumns = sql`page_key as "pageKey", url, problems, status,
    (failures > 0) as "failedRead", google`;
  const listed = await db.execute<SiteHealthPage & Record<string, unknown>>(sql`
    ${pagesCte}
    select ${pageColumns} from q where cardinality(problems) > 0
    order by ${rank}, page_key limit ${limit + 1} offset ${offset}`);
  // Worst problem first; pages with none (rank null) last, by page key.
  const partListed = partWhere
    ? await db.execute<SiteHealthPage & Record<string, unknown>>(sql`
    ${pagesCte}
    select ${pageColumns} from q where ${partWhere}
    order by ${rank} nulls last, page_key limit ${limit + 1} offset ${offset}`)
    : [];
  const [state] = await db.execute<{ at: string | null }>(sql`
    select sitemaps_read_at::text as at from site_reader_state where project_id = ${projectId}`);

  const n = (k: string) => Number(row?.[k] ?? 0);
  const total = n("total");
  const sitemapsReadAt = state?.at ? new Date(state.at).toISOString() : null;
  // No sitemap pages: why, in the words the links card uses (cards.ts linksCoverage).
  const reason = total
    ? undefined
    : !(await projectPageRules(db, projectId)).hostnames.length
      ? "Pragnatics reads the site's sitemaps once the project has a domain."
      : sitemapsReadAt
        ? "Pragnatics found no pages in this site's sitemaps."
        : "Pragnatics hasn't read this site's sitemaps yet.";
  const byStatus = Object.fromEntries(STATUS_KEYS.map((st) => [st, n(`g_${st}`)])) as Record<
    GscIndexStatus,
    number
  >;
  const inspected = STATUS_KEYS.reduce((sum, st) => sum + byStatus[st], 0);
  if (gscIds.length)
    notes.push(
      "google counts sitemap pages by page key, from Search Console's URL inspection (Google's newest answer per URL; Pragnatics inspects some pages each week, not every page): indexed when any of Google's URLs for it is indexed, notIndexed when inspected and none is, notInspected without an inspection.",
    );
  if (bingOn)
    notes.push(
      "Bing has no index status per page. bing.inResults: sitemap pages in Bing's weekly top 100 pages with impressions in the whole weeks of the range; bing.crawled: pages with a last crawl date in Bing's page info (read weekly for the top pages only); bing.neither: the rest. bing.inIndex is Bing's own count for the whole site on its newest crawl day.",
    );
  const read = n("siteRead");
  const page = (r: SiteHealthPage): SiteHealthPage => ({
    pageKey: r.pageKey,
    url: r.url,
    problems: r.problems,
    status: r.status == null ? null : Number(r.status),
    failedRead: r.failedRead === true,
    google: r.google ?? null,
  });
  // A part of a source the project doesn't have (no bar) lists no pages.
  const partShown =
    part &&
    (part.startsWith("site.") ? read > 0 : part.startsWith("google.") ? gscIds.length > 0 : bingOn);
  return {
    scope: { site: true },
    range: { start: range.start, end: range.end },
    pages: { total, sitemapsReadAt, ...(reason ? { reason } : {}) },
    google: gscIds.length
      ? {
          indexed: byStatus.indexed,
          notIndexed: inspected - byStatus.indexed,
          notInspected: total - inspected,
          inspected,
          byStatus,
          asOf: (row?.asOf as string | null) ?? null,
        }
      : null,
    bing: bingOn
      ? {
          inResults: n("inResults"),
          crawled: n("crawled"),
          neither: total - n("bingKnown"),
          weeks: {
            from: weeks?.from ?? null,
            to: weeks?.to ?? null,
            count: weeks?.count ?? 0,
          },
          inIndex,
        }
      : null,
    site:
      read > 0
        ? {
            ok: n("siteOk"),
            redirects: n("siteRedirect"),
            notFound: n("siteGone"),
            errors: n("siteError"),
            blocked: n("siteBlocked"),
            notRead: total - read,
          }
        : null,
    attention: {
      total: n("attention"),
      byProblem: Object.fromEntries(PROBLEM_KEYS.map((k) => [k, n(`a_${k}`)])) as Record<
        SiteProblem,
        number
      >,
      pages: listed.slice(0, limit).map(page),
      more: listed.length > limit,
    },
    ...(part
      ? {
          list: partShown
            ? {
                part,
                total: n("listTotal"),
                pages: partListed.slice(0, limit).map(page),
                more: partListed.length > limit,
              }
            : { part, total: 0, pages: [], more: false },
        }
      : {}),
    notes,
  };
}

/** The pages one bar part counts, over `q` (each part as its bar counts it). */
function partSql(part: SiteHealthPart) {
  const [source, name] = part.split(".") as [string, string];
  if (source === "site") return sql`site_part = ${name}`;
  if (source === "google")
    return name === "not_inspected" ? sql`google is null` : sql`google = ${name}`;
  if (name === "in_results") return sql`in_results`;
  if (name === "crawled") return sql`crawled and not in_results`;
  return sql`not in_results and not crawled`;
}
