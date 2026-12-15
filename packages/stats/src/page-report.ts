// The page report: everything Pragnatics already stores about one page of a project, from
// one address or path (docs/api.md, "Page report"). The page key is built with the
// project's page rules, as every stored row's is, so the page meets its rows in every
// source: the site reader (site_pages), Search Console's URL inspection, Bing's page info,
// crawl issues and backlinks, and page groups (listed pages and rules, the shared test).
// Numbers per page (traffic, search, revenue) are the existing answers filtered to the page:
// pageNumbers puts their headline numbers together for the MCP.

import { CountingCopyNotReady } from "@pragnatics/analytics";
import { buildPageKey, normalizeHost, pageKeyOf } from "@pragnatics/core";
import {
  type Database,
  groupTakes,
  isAd,
  isAnalytics,
  type PageRules,
  projectPageRules,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { adsPage } from "./ads.ts";
import { bingPage } from "./bing.ts";
import { gscIndexStatus, gscPageQueries } from "./gsc.ts";
import type { Preset } from "./range.ts";
import { overview, type StatsStores, top } from "./stats.ts";
import { holdsSearch, SEARCH_MAX } from "./top-order.ts";

type Db = Pick<Database, "execute" | "select">;

/** Longest address or path the report takes. */
export const PAGE_INPUT_MAX = 2000;

/** Labels after the last dot that are file types, not top-level domains: `index.html/x` is a path. */
const FILE_TYPES = new Set([
  "html",
  "htm",
  "php",
  "asp",
  "aspx",
  "jsp",
  "xml",
  "json",
  "txt",
  "pdf",
  "js",
  "css",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "md",
]);

/** How an address, an address without scheme or a path was read. */
export interface ResolvedPage {
  input: string;
  pageKey: string | null;
  /** A full address for the page; null for a path when the project has no hostname. */
  url: string | null;
  onSite: boolean;
  reason?: string;
  /** The input was a path (no hostname given). */
  path: boolean;
}

/**
 * Reads a page address with the project's page rules: a full URL
 * (`https://www.example.com/Blog/?utm_source=x`), one without its scheme
 * (`example.com/blog`), or a path (`/blog`, `blog`). The page key is buildPageKey's, so
 * http and https, www., a trailing slash, letter case and query parameters are what the
 * rules say. A hostname that isn't one of the project's gives onSite: false with a reason.
 */
export function resolvePageInput(rules: PageRules, given: string): ResolvedPage {
  const input = given.trim();
  if (!input) throw new Error("Send url: a page address like https://example.com/blog, or a path");
  if (input.length > PAGE_INPUT_MAX)
    throw new Error(`url can be at most ${PAGE_INPUT_MAX} characters`);
  const hostnames = rules.hostnames.map(normalizeHost).filter(Boolean);
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(input)?.[1]?.toLowerCase();
  let full: string | null = null;
  if (scheme === "http" || scheme === "https") full = input;
  else if (input.startsWith("//")) full = `https:${input}`;
  else if (!input.startsWith("/")) {
    // `example.com/blog` or `blog/post`: a hostname when the first part reads as one.
    const first = /^[^/?#]*/.exec(input)?.[0] ?? "";
    const host = normalizeHost(first);
    const labels = host.split(".");
    const tld = labels.at(-1) ?? "";
    const hostLike =
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?$/i.test(first) &&
      (hostnames.includes(host) || (/^[a-z]{2,63}$/i.test(tld) && !FILE_TYPES.has(tld)));
    if (hostLike) full = `https://${input}`;
    else if (scheme && !/^[a-z0-9-]+\.[a-z0-9-]/i.test(input))
      throw new Error(
        "Send url as a page address (https://example.com/blog) or a path (/blog), not another kind of link",
      );
  }
  if (full === null) {
    const path = input.startsWith("/") ? input : `/${input}`;
    const key = buildPageKey({ path }, rules).pageKey;
    const host = rules.hostnames[0];
    return {
      input,
      pageKey: key,
      url: host ? safeUrl(`https://${normalizeHost(host)}${path.split("#")[0]}`) : null,
      onSite: true,
      path: true,
    };
  }
  let u: URL;
  try {
    u = new URL(full);
  } catch {
    throw new Error(`Not a page address: ${input.slice(0, 200)}`);
  }
  u.username = "";
  u.password = "";
  u.hash = "";
  const built = buildPageKey({ hostname: u.hostname, path: u.pathname, query: u.search }, rules);
  if (!built.matched)
    return {
      input,
      pageKey: null,
      url: u.toString(),
      onSite: false,
      reason: `${normalizeHost(u.hostname)} isn't one of this project's sites (${rules.hostnames.join(", ")}), so Pragnatics has nothing about this page. Check the address, or add the domain in Project settings, under Page addresses.`,
      path: false,
    };
  return { input, pageKey: built.pageKey, url: u.toString(), onSite: true, path: false };
}

const safeUrl = (text: string) => {
  try {
    return new URL(text).toString();
  } catch {
    return null;
  }
};

const iso = (v: string | Date | null | undefined) => (v ? new Date(v).toISOString() : null);

/** The address of a page key on the site: its main hostname, or the hostname in the key. */
function keyUrl(rules: PageRules, key: string): string | null {
  if (key.startsWith("/")) {
    const host = rules.hostnames[0];
    return host ? safeUrl(`https://${normalizeHost(host)}${key}`) : null;
  }
  return /^[^\s/?#@]+\.[^\s/?#@]+\//.test(key) ? safeUrl(`https://${key}`) : null;
}

async function projectRow(db: Db, projectId: string) {
  const [row] = await db
    .select({ id: schema.projects.id, type: schema.projects.type })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  if (!row) throw new Error(`No project with ID ${projectId}`);
  return row;
}

/** The project's connectors by type. */
async function connectorIds(db: Db, projectId: string) {
  const rows = await db.execute<{ id: string; type: string }>(sql`
    select c.id::text as id, c.type from project_connectors pc
    join connectors c on c.id = pc.connector_id
    where pc.project_id = ${projectId} order by pc.created_at, c.created_at`);
  const of = (test: (t: string) => boolean) => rows.filter((r) => test(r.type)).map((r) => r.id);
  return {
    analytics: of(isAnalytics),
    gsc: of((t) => t === "gsc"),
    bing: of((t) => t === "bing"),
    ads: of(isAd),
  };
}

const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );

export interface PageReport {
  input: string;
  pageKey: string | null;
  url: string | null;
  onSite: boolean;
  reason?: string;
  /**
   * The project has no domains (its page rules have no hostnames): any address is read by its
   * path alone, so Pragnatics can't tell whether it is on the site, and the live check can't run.
   */
  noDomains: boolean;
  groups: { id: string; name: string }[];
  sources: { analytics: boolean; gsc: boolean; bing: boolean; ads: boolean; siteReader: boolean };
  siteReader: {
    inSitemap: boolean;
    sitemaps: string[];
    lastReadAt: string | null;
    status: number | null;
    redirectTo: string | null;
    redirectsHere: string[];
    breadcrumbs: string[] | null;
    /** Failed reads in a row (down, timed out); `status` is then the last good one. */
    readFailures: number;
  } | null;
  google: {
    indexed: boolean | null;
    verdict: string | null;
    coverage: string | null;
    lastCrawl: string | null;
    googleCanonical: string | null;
    userCanonical: string | null;
    robots: string | null;
    inspectedAt: string | null;
  } | null;
  bing: {
    indexed: boolean | null;
    status: "in_results" | "crawled" | "discovered" | null;
    lastCrawl: string | null;
    crawlErrors: number | null;
    discoveredAt: string | null;
  } | null;
  backlinks:
    | {
        source: "bing";
        total: number;
        /** Distinct linking sites; `sites` lists at most MAX_LISTED of them. */
        siteCount: number;
        sites: { domain: string; links: number }[];
      }
    | { unavailable: string }
    | null;
}

/** Most pages that redirect here, and most linking sites, listed. */
const MAX_LISTED = 20;
/** Bing crawl issues read at most per connector to find the page's. */
const MAX_CRAWL_ISSUES = 10_000;
/** Bing search rows this recent (the weekly top 100, or the page's search terms) say the page is in Bing's results (12 weeks). */
const BING_RESULTS_DAYS = 84;

/** The page groups a page key is in: listed, or matched by an include rule, and by no exclude rule. */
export async function pageGroupsOf(db: Db, projectId: string, pageKey: string) {
  const [groups, rules, listed] = await Promise.all([
    db.execute<{ id: string; name: string }>(sql`
      select id::text as id, name from page_groups where project_id = ${projectId} order by name, id`),
    db.execute<{ groupId: string; kind: string; value: string }>(sql`
      select r.group_id::text as "groupId", r.kind, r.value from page_group_rules r
      join page_groups g on g.id = r.group_id where g.project_id = ${projectId}`),
    db.execute<{ groupId: string }>(sql`
      select distinct l.group_id::text as "groupId" from page_group_pages l
      join page_groups g on g.id = l.group_id
      where g.project_id = ${projectId} and l.page_key = ${pageKey}`),
  ]);
  const isListed = new Set(listed.map((l) => l.groupId));
  return groups
    .filter((g) =>
      groupTakes(
        { listed: () => isListed.has(g.id), rules: rules.filter((r) => r.groupId === g.id) },
        pageKey,
      ),
    )
    .map((g) => ({ id: g.id, name: g.name }));
}

const STATUS_RANK = ["indexed", "redirect", "not_indexed", "unknown", "other"];

async function googleSection(
  db: Db,
  ids: string[],
  pageKey: string,
  url: string | null,
): Promise<PageReport["google"]> {
  const rows = await db.execute<{
    page: string;
    day: string;
    verdict: string | null;
    coverageState: string | null;
    robotsTxtState: string | null;
    lastCrawlAt: string | null;
    googleCanonical: string | null;
    userCanonical: string | null;
  }>(sql`
    select distinct on (connector_id, page) page, day::text as day, verdict,
      coverage_state as "coverageState", robots_txt_state as "robotsTxtState",
      last_crawl_at as "lastCrawlAt", google_canonical as "googleCanonical",
      user_canonical as "userCanonical"
    from gsc_url_inspection where connector_id in (${idList(ids)}) and page_key = ${pageKey}
    order by connector_id, page, day desc`);
  // The URL asked first, then the best answer (one page key can have several URLs), then the newest.
  const rank = (r: (typeof rows)[number]) => STATUS_RANK.indexOf(gscIndexStatus(r));
  const best = [...rows].sort(
    (a, b) =>
      Number(b.page === url) - Number(a.page === url) ||
      rank(a) - rank(b) ||
      (a.day < b.day ? 1 : a.day > b.day ? -1 : 0),
  )[0];
  if (!best)
    return {
      indexed: null,
      verdict: null,
      coverage: null,
      lastCrawl: null,
      googleCanonical: null,
      userCanonical: null,
      robots: null,
      inspectedAt: null,
    };
  const status = gscIndexStatus(best);
  return {
    indexed: status === "indexed" ? true : status === "other" ? null : false,
    verdict: best.verdict,
    coverage: best.coverageState,
    lastCrawl: iso(best.lastCrawlAt),
    googleCanonical: best.googleCanonical,
    userCanonical: best.userCanonical,
    robots: best.robotsTxtState,
    inspectedAt: best.day,
  };
}

async function bingSection(
  db: Db,
  ids: string[],
  rules: PageRules,
  pageKey: string,
): Promise<PageReport["bing"]> {
  const own = sql`connector_id in (${idList(ids)})`;
  const [[info], [results], issues] = await Promise.all([
    db.execute<{
      discoveredAt: string | null;
      lastCrawledAt: string | null;
    }>(sql`
      select discovered_at as "discoveredAt", last_crawled_at as "lastCrawledAt"
      from (select distinct on (connector_id, page) * from bing_url_info
        where ${own} and page_key = ${pageKey} order by connector_id, page, day desc) i
      order by last_crawled_at desc nulls last, day desc limit 1`),
    db.execute<{ any: boolean }>(sql`
      select (exists (select 1 from bing_pages where ${own} and page_key = ${pageKey}
          and week >= current_date - ${BING_RESULTS_DAYS}::int and impressions > 0)
        or exists (select 1 from bing_page_terms where ${own} and page_key = ${pageKey}
          and week >= current_date - ${BING_RESULTS_DAYS}::int and impressions > 0)) as any`),
    db.execute<{ item: string }>(sql`
      select item from (select distinct on (connector_id, item) item, gone from bing_site_issues
        where ${own} and kind = 'crawl_issue' order by connector_id, item, day desc) s
      where not gone limit ${MAX_CRAWL_ISSUES}`),
  ]);
  const crawlErrors = issues.filter((i) => pageKeyOf(i.item, rules) === pageKey).length;
  const inResults = results?.any === true;
  return {
    indexed: inResults ? true : null,
    status: inResults ? "in_results" : info?.lastCrawledAt ? "crawled" : info ? "discovered" : null,
    lastCrawl: iso(info?.lastCrawledAt),
    crawlErrors,
    discoveredAt: iso(info?.discoveredAt),
  };
}

async function backlinksSection(
  db: Db,
  ids: string[],
  pageKey: string,
): Promise<PageReport["backlinks"]> {
  const own = sql`connector_id in (${idList(ids)})`;
  const [[any], links] = await Promise.all([
    db.execute<{ any: boolean }>(
      sql`select exists (select 1 from bing_backlinks where ${own}) as any`,
    ),
    db.execute<{ sourceUrl: string }>(sql`
      select source_url as "sourceUrl" from (
        select distinct on (connector_id, page, source_url) source_url, gone from bing_backlinks
        where ${own} and page_key = ${pageKey} order by connector_id, page, source_url, day desc
      ) b where not gone`),
  ]);
  if (!any?.any)
    return {
      unavailable: "Bing hasn't reported any backlinks for this site yet.",
    };
  const byDomain = new Map<string, number>();
  for (const { sourceUrl } of links) {
    let domain = sourceUrl;
    try {
      domain = normalizeHost(new URL(sourceUrl).hostname);
    } catch {}
    byDomain.set(domain, (byDomain.get(domain) ?? 0) + 1);
  }
  return {
    source: "bing",
    total: links.length,
    siteCount: byDomain.size,
    sites: [...byDomain]
      .map(([domain, n]) => ({ domain, links: n }))
      .sort((a, b) => b.links - a.links || (a.domain < b.domain ? -1 : 1))
      .slice(0, MAX_LISTED),
  };
}

/**
 * Everything stored about one page (an address, an address without scheme, or a path):
 * its page key, the groups it is in, and what the site reader, Search Console, Bing and
 * Bing's backlinks say. A section is null when its source isn't connected (or the page
 * isn't on the site).
 */
export async function pageReport(
  stores: Pick<StatsStores, "db">,
  q: { projectId: string; url: string },
): Promise<PageReport> {
  const { db } = stores;
  await projectRow(db, q.projectId);
  const rules = await projectPageRules(db, q.projectId);
  const resolved = resolvePageInput(rules, q.url);
  const ids = await connectorIds(db, q.projectId);
  const [reader] = await db.execute<{ any: boolean }>(sql`
    select (exists (select 1 from site_reader_state where project_id = ${q.projectId})
      or exists (select 1 from site_pages where project_id = ${q.projectId})) as any`);
  const sources = {
    analytics: ids.analytics.length > 0,
    gsc: ids.gsc.length > 0,
    bing: ids.bing.length > 0,
    ads: ids.ads.length > 0,
    siteReader: reader?.any === true,
  };
  const head = {
    input: resolved.input,
    pageKey: resolved.pageKey,
    url: resolved.url,
    onSite: resolved.onSite,
    ...(resolved.reason ? { reason: resolved.reason } : {}),
    noDomains: !rules.hostnames.some((h) => normalizeHost(h)),
  };
  const key = resolved.pageKey;
  if (!resolved.onSite || key === null)
    return {
      ...head,
      groups: [],
      sources,
      siteReader: null,
      google: null,
      bing: null,
      backlinks: null,
    };
  const [groups, [page], redirects, google, bing, backlinks] = await Promise.all([
    pageGroupsOf(db, q.projectId, key),
    db.execute<{
      url: string;
      inSitemap: boolean;
      sitemaps: string[];
      readAt: string | null;
      status: number | null;
      redirectTo: string | null;
      breadcrumbs: string[] | null;
      readFailures: number;
    }>(sql`
      select url, in_sitemap as "inSitemap", sitemaps, read_at as "readAt", status,
        redirect_to as "redirectTo", breadcrumbs, read_failures as "readFailures"
      from site_pages where project_id = ${q.projectId} and page_key = ${key}`),
    db.execute<{ pageKey: string }>(sql`
      select page_key as "pageKey" from site_pages
      where project_id = ${q.projectId} and redirect_to = ${key}
      order by page_key limit ${MAX_LISTED}`),
    sources.gsc ? googleSection(db, ids.gsc, key, resolved.url) : null,
    sources.bing ? bingSection(db, ids.bing, rules, key) : null,
    sources.bing ? backlinksSection(db, ids.bing, key) : null,
  ]);
  return {
    ...head,
    // A path names no scheme or hostname: the address the site reader read is the real one.
    url: resolved.path && page?.url ? page.url : resolved.url,
    groups,
    sources,
    siteReader: sources.siteReader
      ? {
          inSitemap: page?.inSitemap ?? false,
          sitemaps: page?.sitemaps ?? [],
          lastReadAt: iso(page?.readAt),
          status: page?.status ?? null,
          redirectTo: page?.redirectTo ?? null,
          redirectsHere: redirects.map((r) => r.pageKey),
          breadcrumbs: page?.breadcrumbs ?? null,
          readFailures: Number(page?.readFailures ?? 0),
        }
      : null,
    google,
    bing,
    backlinks,
  };
}

// ---------------------------------------------------------------------------
// Suggestions for the search box.

/** Default and most suggestions. */
export const SUGGEST_LIMIT = { default: 8, max: 25 };

/**
 * Pages for the search box: the project's most viewed pages in the last 30 days whose
 * page key holds the text (any case; an address is read as its page key first), from
 * the primary analytics connector's top pages (any connector type), then pages the site
 * reader knows (sitemaps, redirects) that hold it, even without views. `views` is null
 * when the project has no analytics answer (no connector, or its copy isn't ready).
 */
export async function pageSuggestions(
  stores: StatsStores,
  q: { projectId: string; q?: string; limit?: number; now?: Date },
) {
  const { db } = stores;
  await projectRow(db, q.projectId);
  const limit = Math.min(
    Math.max(Math.trunc(q.limit ?? SUGGEST_LIMIT.default), 1),
    SUGGEST_LIMIT.max,
  );
  if (q.limit !== undefined && !Number.isFinite(q.limit)) throw new Error("limit must be a number");
  const rules = await projectPageRules(db, q.projectId);
  let text = (q.q ?? "").trim();
  if (text.length > PAGE_INPUT_MAX)
    throw new Error(`q can be at most ${PAGE_INPUT_MAX} characters`);
  // A pasted address is searched as its page key; a plain word as typed.
  if (/[/.]/.test(text)) {
    try {
      const r = resolvePageInput(rules, text);
      if (r.pageKey && (!r.path || text.startsWith("/"))) text = r.pageKey;
    } catch {}
  }
  if (text.length > SEARCH_MAX) text = text.slice(0, SEARCH_MAX);
  const search = text || undefined;
  const ids = await connectorIds(db, q.projectId);
  const viewed = ids.analytics.length
    ? top(stores, {
        projectId: q.projectId,
        by: "page",
        range: "last_30_days",
        search,
        limit,
        now: q.now,
      }).then(
        (list) => list.rows,
        (error: Error) => {
          // No answer from analytics (copy not ready, no primary): known pages still show.
          if (error.constructor === Error) throw error;
          return null;
        },
      )
    : Promise.resolve(null);
  const known = db.execute<{ pageKey: string; url: string }>(sql`
    select page_key as "pageKey", url from site_pages
    where project_id = ${q.projectId}
      ${search ? sql`and ${holdsSearch(sql`lower(page_key)`, search)}` : sql``}
    order by in_sitemap desc, length(page_key), page_key limit ${limit}`);
  const [rows, pages] = await Promise.all([viewed, known]);
  const urlOf = new Map(pages.map((p) => [p.pageKey, p.url]));
  const out: { pageKey: string; url: string | null; views: number | null }[] = [];
  for (const r of rows ?? []) {
    if (r.value === null || out.length >= limit) continue;
    out.push({ pageKey: r.value, url: null, views: r.pageviews ?? 0 });
  }
  for (const p of pages) {
    if (out.length >= limit) break;
    if (!out.some((o) => o.pageKey === p.pageKey))
      out.push({ pageKey: p.pageKey, url: p.url, views: rows ? 0 : null });
  }
  // Addresses for viewed pages the site reader knows, else built from the key.
  const missing = out.filter((o) => o.url === null && !urlOf.has(o.pageKey)).map((o) => o.pageKey);
  if (missing.length) {
    const found = await db.execute<{ pageKey: string; url: string }>(sql`
      select page_key as "pageKey", url from site_pages
      where project_id = ${q.projectId} and page_key in (${sql.join(
        missing.map((k) => sql`${k}`),
        sql`, `,
      )})`);
    for (const f of found) urlOf.set(f.pageKey, f.url);
  }
  return {
    pages: out.map((o) => ({
      pageKey: o.pageKey,
      url: o.url ?? urlOf.get(o.pageKey) ?? keyUrl(rules, o.pageKey),
      views: o.views,
    })),
  };
}

// ---------------------------------------------------------------------------
// Headline numbers per page (the MCP's page report).

export interface PageNumbersQuery {
  projectId: string;
  pageKey: string;
  /** Each source's preset (search and ad presets end at their newest day). Default last_30_days. */
  range?: Preset;
  from?: string;
  to?: string;
}

/**
 * Whether a page's Bing numbers over the counted weeks are "at least": some week was summed
 * from its search terms (outside the top 100), or some counted week has no row at all. The
 * web's page report uses the same rule (apps/web/src/lib/page-report.ts, bingSum).
 */
export function bingWeeksAtLeast(
  weeks: readonly { week: string; atLeast: boolean }[],
  weekCount: number,
): boolean {
  return weeks.some((w) => w.atLeast) || new Set(weeks.map((w) => w.week)).size < weekCount;
}

/** A section that couldn't be answered: why, in the stats layer's words. */
const why = (error: unknown) => {
  const e = error as Error & { code?: unknown };
  return { error: e.message, ...(typeof e.code === "string" ? { code: e.code } : {}) };
};

/** A known answer (a plain Error, or one with a code, as the API gives 4xx), else rethrown. */
const answered = (error: unknown) => {
  const e = error as Error & { code?: unknown };
  if (
    e?.constructor === Error ||
    error instanceof CountingCopyNotReady ||
    typeof e?.code === "string" ||
    /^No /.test(e?.message ?? "")
  )
    return why(error);
  throw error;
};

/**
 * The page's headline numbers for a range, from each connected source: visitors, visits
 * and pageviews (primary analytics connector), Google and Bing clicks, impressions and
 * position with the top search terms, and ad revenue. A source that isn't connected is
 * null; one that can't answer has `error`.
 */
export async function pageNumbers(stores: StatsStores, q: PageNumbersQuery) {
  const { db } = stores;
  const ids = await connectorIds(db, q.projectId);
  const range = q.range ?? (q.from ? undefined : "last_30_days");
  const span = { range, from: q.from, to: q.to ?? (q.from ? q.from : undefined) };
  const page = q.pageKey;
  const [analytics, google, bing, ads] = await Promise.all([
    ids.analytics.length
      ? overview(stores, {
          projectId: q.projectId,
          range: q.from ? { from: q.from, to: q.to ?? q.from } : range,
          filters: [{ field: "page", op: "is", values: [page] }],
        }).then(
          (o) => ({
            visitors: o.current.visitors,
            ...(o.current.visitorsAtLeast !== undefined
              ? {
                  visitorsAtLeast: o.current.visitorsAtLeast,
                  visitorsAtMost: o.current.visitorsAtMost,
                }
              : {}),
            visits: o.current.visits,
            pageviews: o.current.pageviews,
            bounceRate: o.current.bounceRate,
            avgVisitDuration: o.current.avgVisitDuration,
            from: o.meta.range.from,
            to: o.meta.range.to,
            connector: o.meta.connector,
          }),
          answered,
        )
      : null,
    ids.gsc.length
      ? gscPageQueries(stores, { projectId: q.projectId, page, ...span, limit: 5 }).then(
          (g) => ({
            clicks: g.totals.clicks,
            impressions: g.totals.impressions,
            ctr: g.totals.ctr,
            position: g.totals.position,
            from: g.meta.from,
            to: g.meta.to,
            topQueries: g.queries.map((x) => ({
              query: x.query,
              clicks: x.clicks,
              impressions: x.impressions,
              position: x.position,
            })),
          }),
          answered,
        )
      : null,
    ids.bing.length
      ? bingPage(db, { projectId: q.projectId, page, ...span, limit: 5 }).then((b) => {
          const clicks = b.weeks.reduce((n, w) => n + w.clicks, 0);
          const impressions = b.weeks.reduce((n, w) => n + w.impressions, 0);
          const weighted = b.weeks.filter((w) => w.position !== null && w.impressions > 0);
          const shown = weighted.reduce((n, w) => n + w.impressions, 0);
          return {
            clicks,
            impressions,
            position: shown
              ? Math.round(
                  (weighted.reduce((n, w) => n + (w.position as number) * w.impressions, 0) /
                    shown) *
                    10,
                ) / 10
              : null,
            atLeast: bingWeeksAtLeast(b.weeks, b.meta.weeks.count),
            weeks: b.meta.weeks,
            topTerms: b.terms.map((t) => ({
              term: t.term,
              clicks: t.clicks,
              impressions: t.impressions,
              position: t.position,
            })),
          };
        }, answered)
      : null,
    ids.ads.length
      ? adsPage(stores, { projectId: q.projectId, page, ...span }).then(
          (a) => ({
            currency: a.currency,
            revenue: a.totals?.revenue ?? null,
            rpm: a.totals?.rpm ?? null,
            pragnaticsRpm: a.totals?.pragnaticsRpm ?? null,
            from: a.meta.from,
            to: a.meta.to,
          }),
          answered,
        )
      : null,
  ]);
  return { analytics, google, bing, ads };
}
