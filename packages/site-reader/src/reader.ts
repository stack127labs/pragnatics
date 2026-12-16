// The site reader reads every website project's site: the sitemap once a
// day, and each new or changed page for its internal links and breadcrumbs.
// For projects with page groups from the site (breadcrumb levels or sitemap
// rules) it also fills those groups and checks where old URLs with traffic
// redirect to.
// It reads gently (one request per second or the site's Crawl-delay, however
// long), follows each hostname's robots.txt, and works in small steps that
// are safe to stop at any time: a big site is read over several runs and
// days, from where the last run stopped.
// It uses the page rules of the project's primary analytics connector, so its
// page keys match the stored pageviews.

import { buildPageKey } from "@pragnatics/core";
import {
  type Database,
  DEFAULT_SITEMAP_REFRESH_HOURS,
  excludedSql,
  holdPageRules,
  isExcludeRule,
  isIncludeRule,
  lockPageRules,
  type PageRules,
  PageRulesChanged,
  pageRulesKey,
  projectPageRules,
  ruleMatches,
  ruleMatchSql,
  ruleTest,
  schema,
  sitemapFileNamed,
  sitemapFilesNamed,
  sitemapFileUrl,
  sitemapRuleValue,
  UUID_LIKE,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { type Fetched, type Fetcher, failureKind, politeFetcher } from "./fetcher.ts";
import {
  allowed,
  MAX_PAGE_LINKS,
  parseBreadcrumbs,
  parseLinks,
  parseRobots,
  parseSitemap,
  type Robots,
} from "./parse.ts";

type Db = Pick<Database, "execute" | "select" | "transaction">;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SITEMAP_EVERY_MS = DAY;
/**
 * Sitemap files read a day. A site with more is read over several days, on
 * from the saved queue: nothing is left out, it only takes longer.
 */
const SITEMAP_FILES_A_DAY = 1000;
/** Index levels followed below the first files (the protocol allows one; deeper is rare). */
const SITEMAP_DEPTH = 10;
/** Pages read from one sitemap file: 10 times the protocol's 50,000, for memory's sake. */
const MAX_SITEMAP_URLS = 500_000;
/**
 * Sitemap files waiting in the saved queue at most: one full index of the
 * protocol (50,000). An index listing more is read on from where it stopped
 * once the queued files are read.
 */
const MAX_QUEUED_FILES = 50_000;
/** The protocol's limit for one sitemap file (uncompressed). */
const MAX_SITEMAP_BYTES = 50_000_000;
const MAX_PAGE_BYTES = 3_000_000;
/** Requests in a row that fail before a run stops: the site is probably down. */
const MAX_FAILURES_IN_A_ROW = 5;
/** How long a hostname's robots.txt is kept before it is read again. */
const ROBOTS_FOR_MS = DAY;
/** Old URLs with traffic looked up at a time (most visited first). */
const OLD_URL_BATCH = 500;

export interface ReadResult {
  status: "done" | "more" | "skipped" | "stopped";
  /** Why it skipped or stopped. */
  reason?: string;
  sitemapPages: number | null;
  pagesRead: number;
  oldUrlsChecked: number;
  groupPagesAdded: number;
  /** A quiet note for the app, such as the site's long Crawl-delay (crawlDelayNote). */
  note?: string;
  /**
   * The sitemap read reached its daily limit of files and goes on after this
   * time, from its saved queue (status `more`: files are still to read).
   */
  pausedUntil?: string;
}

export interface ReadOptions {
  deadline: Date;
  /**
   * Where the site is served. Default `https://` (or `http://` when the
   * site answers only there) and the first hostname of the page rules.
   * Local testing only: every request for the project's hostnames (sitemap
   * URLs in full, index files' entries) goes here, path and query kept, so a
   * test never reaches the real site.
   */
  origin?: string;
  /**
   * Local testing only: requests for these origins (`https://example.com`)
   * go to the given origin instead (`http://127.0.0.1:4000`), path and
   * query kept. Lets a test serve several hostnames, a sitemap host
   * elsewhere, or a site whose https doesn't answer.
   */
  routes?: Record<string, string>;
  fetcher?: Fetcher;
  log?: (message: string) => void;
  now?: () => Date;
  /** Limits of the daily sitemap read (tests only). */
  sitemapLimits?: Partial<WalkLimits>;
}

type Settings = PageRules;

/**
 * The page key for an absolute URL, or null when it's on another site. The
 * path and query go to the page-key builder as the URL spells them (`/café`
 * or `/caf%C3%A9`), so the builder makes the one spelling pageviews get.
 */
export function keyFor(url: string, settings: Settings) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const raw = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*([^?#]*)(?:\?([^#]*))?/i.exec(url.trim());
  const path = raw?.[1] || parsed.pathname;
  const query = raw ? raw[2] || null : parsed.search.slice(1) || null;
  const result = buildPageKey({ hostname: parsed.hostname, path, query }, settings);
  return result.matched ? result.pageKey : null;
}

/**
 * The URL to read for a page key: a key starting with `/` is on the site's
 * first hostname (`origin`); a key that starts with a hostname
 * (`docs.example.com/help`) is on that hostname, when it is one of the
 * site's. Null for a key on another site.
 */
export function urlForKey(pageKey: string, rules: Settings, origin: string) {
  if (pageKey.startsWith("/")) return `${origin}${pageKey}`;
  const at = pageKey.search(/[/?]/);
  const host = (at < 0 ? pageKey : pageKey.slice(0, at)).toLowerCase();
  if (!host || !rules.hostnames.some((h) => bareHost(h) === bareHost(host))) return null;
  const rest = at < 0 ? "/" : pageKey.slice(at);
  return `https://${host}${rest.startsWith("/") ? rest : `/${rest}`}`;
}

/** The quiet note for a site that asks for a long wait between requests, or null. */
export function crawlDelayNote(seconds: number | null | undefined) {
  if (!seconds || seconds <= 1) return null;
  const wait =
    seconds < 120
      ? `${Math.round(seconds)}-second`
      : seconds < 7200
        ? `${Math.round(seconds / 60)}-minute`
        : `${Math.round(seconds / 3600)}-hour`;
  return `This site asks for a ${wait} wait between requests, so pages are read slowly.`;
}

/**
 * The projects whose site the reader reads: every website project whose page
 * rules (from its primary analytics connector) name a hostname. By name.
 */
export async function readableSites(db: Db) {
  const projects = await db.execute<{ id: string; name: string }>(sql`
    select id, name from projects where type = 'website' order by name, id`);
  const sites: { id: string; name: string }[] = [];
  for (const p of projects) if (siteOrigin(await projectPageRules(db, p.id))) sites.push(p);
  return sites;
}

/** Reads one project's site until the deadline. Safe to stop at any time and to run again. */
export async function readSite(
  db: Db,
  projectId: string,
  options: ReadOptions,
): Promise<ReadResult> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const result: ReadResult = {
    status: "done",
    sitemapPages: null,
    pagesRead: 0,
    oldUrlsChecked: 0,
    groupPagesAdded: 0,
  };
  const [project] = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  if (!project) throw new Error(`No project with ID ${projectId}`);
  const rules = await projectPageRules(db, projectId);
  const [{ sitemapRules = 0 } = {}] = await db.execute<{ sitemapRules: number }>(sql`
    select count(*)::int as "sitemapRules" from page_group_rules r join page_groups g on g.id = r.group_id
    where g.project_id = ${projectId} and r.kind = 'sitemap'`);
  if (project.type !== "website")
    return { ...result, status: "skipped", reason: "Only website projects have a site to read" };
  const levels = project.breadcrumbLevels.filter((l) => l >= 1);
  // Page groups from the site (breadcrumb levels or sitemap rules): only then
  // are old URLs checked and groups filled. Every website project's pages are
  // read for internal links.
  const forGroups = levels.length > 0 || sitemapRules > 0;
  if (!options.origin && !siteOrigin(rules))
    return {
      ...result,
      status: "skipped",
      reason:
        "The project's page rules have no hostnames (they come from its primary analytics connector)",
    };

  // Claim the project so two runs never read at once. The claim expires by itself.
  if (!(await claim(db, projectId, options.deadline, now)))
    return { ...result, status: "skipped", reason: "Another run is reading this site" };

  const [state] = await db
    .select()
    .from(schema.siteReaderState)
    .where(eq(schema.siteReaderState.projectId, projectId));
  const site = session(db, projectId, rules, state, options, now);
  const { get, timeLeft } = site;
  let stopped: string | null = null;
  /**
   * A sitemap read done this run: groups whose sitemap files all read
   * cleanly drop pages those files no longer list.
   */
  let prune: SitemapPrune | null = null;

  try {
    // The first hostname's robots.txt first: it decides http or https, and a
    // site whose rules can't be read isn't read at all.
    const origin = await site.start();
    // Sitemap files the site points to elsewhere (its robots.txt files,
    // Search Console, Bing) may be read; their pages still count only on
    // the site's own hostnames.
    site.allowSitemapsFrom(await connectorSitemaps(db, projectId));

    // Progress from an older reader (no version) lacks what was left unread
    // (files on another site, limits), so it can't prove a read complete:
    // the read starts over from robots.txt, with a new start time.
    let saved = currentProgress(state?.sitemapProgress);
    if (state?.sitemapProgress && !saved)
      log("Site reader: sitemap progress from an older version; the sitemap read starts over");
    if (saved?.rules !== undefined && saved.rules !== pageRulesKey(rules)) {
      // Made with other page rules: its pages and files were judged by them.
      // (Progress saved before it kept them is cleared by the re-count.)
      log("Site reader: the page rules changed since the sitemap read began; it starts over");
      saved = null;
    }
    const paused = saved?.pausedUntil ? now().getTime() < Date.parse(saved.pausedUntil) : false;
    if (paused) result.pausedUntil = saved?.pausedUntil;
    const due = saved
      ? !paused
      : Boolean(state?.sitemapProgress) ||
        !state?.sitemapsReadAt ||
        now().getTime() - state.sitemapsReadAt.getTime() >= SITEMAP_EVERY_MS;
    if (due) {
      // A read that goes on: the places elsewhere its robots.txt files
      // allowed for sitemap files (kept with it, and read again from each
      // hostname's robots.txt), so files queued from there are still read.
      if (saved) {
        site.allowSources(saved.sources);
        await site.allowFromHosts();
      }
      let progress = saved;
      if (!progress) {
        const queue = await site.startFiles();
        const { later, deferred } = await scheduledRuleFiles(db, projectId, origin, site, now());
        progress = {
          version: SITEMAP_PROGRESS_VERSION,
          started: now().toISOString(),
          rules: pageRulesKey(rules),
          queue,
          seen: [],
          failed: false,
          // Then the files sitemap rules name that robots.txt doesn't lead to.
          later,
          ...(deferred.length ? { deferred } : {}),
        };
      }
      // A hostname whose robots.txt couldn't be read: its sitemaps aren't
      // known, so this read can't take pages off the list.
      if (!saved && site.hostsDown()) progress.incomplete = true;
      const read = await readSitemaps(db, projectId, rules, origin, progress, site, {
        log,
        now,
        limits: options.sitemapLimits,
      });
      result.sitemapPages = read.pages;
      prune = read.prune;
      if (progress.pausedUntil) {
        result.pausedUntil = progress.pausedUntil;
        log(
          `Site reader: read ${progress.dayFiles} sitemap files today; the read goes on after ${progress.pausedUntil}`,
        );
      }
      if (read.stopped) throw new StopReading(read.stopped);
    } else if (timeLeft()) {
      // Between daily reads (or while a multi-day read is paused at the daily
      // cap): re-read any sitemap rules with a faster refresh (< 24h) that are
      // due. Capped to FAST_REFRESH_MAX_FILES per run; skips pruning while a
      // multi-day read is in progress so nothing interferes with it.
      const fast = await readDueSitemapRules(db, projectId, rules, origin, site, {
        log,
        now,
        limits: options.sitemapLimits,
        activeProgress: saved,
      });
      if (fast) {
        result.sitemapPages = fast.pages;
        prune = fast.prune;
        if (fast.stopped) throw new StopReading(fast.stopped);
      }
    }

    // Pages to read for internal links and breadcrumbs: new ones first, then
    // changed ones, failed reads due again, and pages without a last-changed
    // date about every 30 days.
    while (timeLeft()) {
      const batch = await db.execute<{ page_key: string; url: string }>(sql`
        select page_key, url from site_pages
        where project_id = ${projectId} and in_sitemap and ${dueForReading(now())}
        order by read_at is not null, read_failures > 0, lastmod desc nulls last, page_key limit 50`);
      if (batch.length === 0) break;
      let read = 0;
      for (const page of batch) {
        if (!timeLeft() || !(await readPage(db, projectId, rules, page, get, now))) break;
        result.pagesRead++;
        read++;
      }
      if (read < batch.length) break;
    }

    // Old URLs with traffic (in the primary analytics connector: its
    // pageviews, or its daily page totals for sources without single
    // pageviews, such as GA4) that aren't in the sitemap: where do they
    // redirect? Failed reads are tried again later, like sitemap pages.
    while (forGroups && rules.connectorId && timeLeft()) {
      const batch = await oldUrls(db, projectId, rules, rules.connectorId, now());
      if (batch.length === 0) break;
      let read = 0;
      for (const page_key of batch) {
        if (!timeLeft()) break;
        const url = urlForKey(page_key, rules, origin);
        if (url) {
          if (
            !(await readPage(db, projectId, rules, { page_key, url }, get, now, rules.connectorId))
          )
            break;
          result.oldUrlsChecked++;
        } else await skipOldUrl(db, projectId, rules, rules.connectorId, page_key, now);
        read++;
      }
      if (read < batch.length) break;
    }
    // The 5th failed request in a row was the last one asked: it is recorded, and the run stops.
    const stop = site.stopReason();
    if (stop) throw new StopReading(stop);
    // Sitemap files still to read, after the daily limit: more to do, tomorrow.
    if (!timeLeft() || result.pausedUntil) result.status = "more";
  } catch (error) {
    if (error instanceof OutOfTime) result.status = "more";
    // The page rules changed during the read: nothing built with the old
    // ones was saved, and the next read starts with the new ones.
    else if (error instanceof StopReading || error instanceof PageRulesChanged) {
      // Keys read with the old page rules: nothing leaves a group on them.
      if (error instanceof PageRulesChanged) prune = null;
      result.status = "stopped";
      result.reason = error.message;
      stopped = error.message;
    } else throw error;
  } finally {
    if (forGroups)
      result.groupPagesAdded = await applyGroups(db, projectId, levels, undefined, {
        prune: PRUNE_SITEMAP_MEMBERS ? prune : null,
        log,
      }).catch((error) => {
        log(`Site reader: could not add group pages (${queryError(error)})`);
        return 0;
      });
    await site.close(stopped);
  }
  const note = crawlDelayNote(site.crawlDelay());
  if (note) result.note = note;
  log(
    `Site reader: ${result.sitemapPages === null ? "" : `${result.sitemapPages} sitemap pages, `}${result.pagesRead} pages read, ${result.oldUrlsChecked} old URLs checked, ${result.groupPagesAdded} group pages added`,
  );
  return result;
}

/** Failed reads are tried again a day, 3 days, then every week after the last try. */
const retryAfter = sql`(case least(read_failures, 3) when 1 then interval '1 day'
  when 2 then interval '3 days' else interval '7 days' end)`;

/**
 * Whether a page is due to be read at `at`: never read; changed since its
 * last read (its sitemap's last-changed date); a failed read whose wait is
 * over; read before links were kept (links_read_at is null: read once more,
 * the first full pass for internal links); or no last-changed date and read
 * 27 to 33 days ago (spread by page, so a big site's pages don't all come due
 * on one day).
 */
function dueForReading(at: Date) {
  const time = at.toISOString();
  return sql`(read_at is null
    or (read_failures = 0 and links_read_at is null)
    or (read_failures = 0 and lastmod is not null and lastmod > read_at)
    or (read_failures > 0 and read_at + ${retryAfter} <= ${time}::timestamptz)
    or (read_failures = 0 and lastmod is null and read_at + interval '27 days'
      + (abs(hashtext(page_key)) % 145) * interval '1 hour' <= ${time}::timestamptz))`;
}

/**
 * Old URLs to check: page keys with traffic in the primary analytics
 * connector (single pageviews, or daily page totals), most visited first,
 * on the site's hostnames, not in the sitemap and not checked yet (or a
 * failed check that is due again).
 */
async function oldUrls(db: Db, projectId: string, rules: Settings, connectorId: string, at: Date) {
  const hosts = [
    ...new Set(rules.hostnames.flatMap((h) => [bareHost(h), `www.${bareHost(h)}`])),
  ].filter((h) => h !== "www.");
  const rows = await db.execute<{ page_key: string }>(sql`
    with traffic as (
      select page_key, count(*)::float8 as n from pageviews
      where connector_id = ${connectorId} group by page_key
      union all
      select page_key, sum(coalesce(pageviews, visits, 1))::float8 from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'page' and page_key is not null group by page_key
    )
    select t.page_key from traffic t
    where (left(t.page_key, 1) = '/'
        or regexp_replace(lower(split_part(split_part(t.page_key, '/', 1), '?', 1)), ':[0-9]+$', '')
          in (select jsonb_array_elements_text(${JSON.stringify(hosts)}::jsonb)))
      and not exists (select 1 from site_pages s where s.project_id = ${projectId} and s.page_key = t.page_key
        and (s.in_sitemap or s.read_failures = 0 or s.read_at + ${retryAfter} > ${at.toISOString()}::timestamptz))
    group by t.page_key order by sum(t.n) desc, t.page_key limit ${OLD_URL_BATCH}`);
  return rows.map((r) => r.page_key);
}

/**
 * Whether the connector still has traffic on this page key (pageviews, or
 * daily page totals), as oldUrls found it. Old URLs are written only while
 * it does, so a key a re-count moved meanwhile is never stored again.
 */
function hasTraffic(connectorId: string, pageKey: string) {
  return sql`(exists (select 1 from pageviews where connector_id = ${connectorId} and page_key = ${pageKey})
    or exists (select 1 from totals_breakdowns
      where connector_id = ${connectorId} and kind = 'page' and page_key = ${pageKey}))`;
}

/** An old URL the reader can't make an address for: recorded, so it isn't looked at again. */
async function skipOldUrl(
  db: Db,
  projectId: string,
  settings: Settings,
  connectorId: string,
  pageKey: string,
  now: () => Date,
) {
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    await tx.execute(sql`
      insert into site_pages (project_id, page_key, url, read_at)
      select ${projectId}, ${pageKey}, ${pageKey}, ${now().toISOString()}::timestamptz
      where ${hasTraffic(connectorId, pageKey)}
      on conflict (project_id, page_key) do update set read_at = excluded.read_at, read_failures = 0`);
  });
}

/** Sitemap files the project's Search Console and Bing connectors know (not gone). */
async function connectorSitemaps(db: Db, projectId: string) {
  const rows = await db.execute<{ url: string }>(sql`
    select url from (
      select distinct on (s.connector_id, s.path) s.path as url, s.gone
      from gsc_sitemaps s join project_connectors pc on pc.connector_id = s.connector_id and pc.project_id = ${projectId}
      order by s.connector_id, s.path, s.day desc
    ) g where not g.gone
    union
    select url from (
      select distinct on (b.connector_id, b.url) b.url, b.gone
      from bing_sitemaps b join project_connectors pc on pc.connector_id = b.connector_id and pc.project_id = ${projectId}
      order by b.connector_id, b.url, b.day desc
    ) b where not b.gone`);
  return rows.map((r) => r.url);
}

class StopReading extends Error {}
/** The site's wait before the next request goes past the deadline: the run stops here and goes on later. */
class OutOfTime extends Error {}

/** A request not sent because the site's wait goes past the deadline. */
const NOT_NOW = -2;

const bareHost = (host: string) =>
  host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "")
    .replace(/^www\./, "");

/** A URL's hostname and port, in one spelling (lower case, no final dot: `example.com.` is `example.com`). */
const hostKey = (u: URL) =>
  `${u.hostname.toLowerCase().replace(/\.+$/, "")}${u.port ? `:${u.port}` : ""}`;
/** A URL's scheme, hostname and port, in one spelling (hostKey). */
const originKey = (u: URL) => `${u.protocol}//${hostKey(u)}`;

/**
 * A hostname Pragnatics never reads sitemap files from when the site points
 * elsewhere: local names and IP addresses (private networks, the machine itself).
 */
const privateHost = (name: string) => {
  const host = name.replace(/\.+$/, "");
  return (
    /^(?:localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i.test(host) ||
    /^\[.*\]$/.test(host) ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    !host.includes(".")
  );
};

/** What a read asks for: a page of the site, or a sitemap file (which may be elsewhere, when the site points there). */
type Kind = "page" | "sitemap";

type Get = (url: string, follow: boolean, maxBytes: number, kind?: Kind) => Promise<Fetched | null>;

/** Where a project's site is served: `https://` and the first hostname of its page rules. */
export function siteOrigin(rules: Settings) {
  const host = rules.hostnames[0];
  return host ? `https://${host.replace(/^https?:\/\//, "").replace(/\/+$/, "")}` : null;
}

/**
 * Claims a project's site until the deadline (and 5 minutes more, in case a
 * run dies), so two runs never read one site at once. False when another run
 * holds it. The claim expires by itself.
 */
async function claim(db: Db, projectId: string, deadline: Date, now: () => Date) {
  const holdMs = Math.max(0, deadline.getTime() - now().getTime()) + 5 * 60_000;
  const claimed = await db.execute(sql`
    insert into site_reader_state (project_id, claimed_until) values (${projectId}, now() + ${`${holdMs} milliseconds`}::interval)
    on conflict (project_id) do update set claimed_until = excluded.claimed_until, updated_at = now()
    where site_reader_state.claimed_until is null or site_reader_state.claimed_until < now()
    returning project_id`);
  return claimed.length > 0;
}

type State = typeof schema.siteReaderState.$inferSelect;
type RobotsCache = NonNullable<State["robots"]>;
type HostInfo = { scheme: "https:" | "http:"; robots: Robots };

/**
 * The reader's way to the site: only the project's own hostnames (and
 * sitemap files the site points to elsewhere), every request paced by the
 * fetcher (the longest Crawl-delay of the site's hostnames, kept across
 * runs), each hostname's own robots.txt checked before each request (read
 * over https, else plain http, and kept a day), redirects followed one hop
 * at a time, and a stop after 5 failed requests in a row.
 */
function session(
  db: Db,
  projectId: string,
  rules: Settings,
  state: State | undefined,
  options: Pick<ReadOptions, "deadline" | "origin" | "routes" | "fetcher">,
  now: () => Date,
) {
  const fetcher = options.fetcher ?? politeFetcher();
  const deadline = options.deadline.getTime();
  // The site's wait holds across runs: the last run's last request and Crawl-delay.
  if (state?.crawlDelay) fetcher.setGap(state.crawlDelay);
  if (state?.lastRequestAt) fetcher.resume?.(state.lastRequestAt.getTime());
  /** Time left, and the site's wait before the next request ends before the deadline. */
  const timeLeft = () => now().getTime() + (fetcher.wait?.() ?? 0) < deadline;
  /** Time left for work without a request (reading a file already fetched). */
  const beforeDeadline = () => now().getTime() < deadline;

  let failures = 0;
  let lastError: string | null = null;
  /** How the last failed request failed (failureKind). */
  let lastFailure: ReturnType<typeof failureKind> | null = null;
  /** Set by the 5th failed request in a row: the next request stops the run. */
  let stopReason: string | null = null;
  /** The longest Crawl-delay of the hostnames read this run (null: none asked, or none read yet). */
  let crawlDelay: number | null = null;
  let hostsRead = 0;
  // Only the project's own hostnames are ever requested (and sitemap files
  // the site points to elsewhere), so a sitemap or a redirect can't send the
  // reader to another site. Private addresses are refused by the fetcher
  // when it connects.
  const siteHosts = new Set(rules.hostnames.map(bareHost));
  /**
   * Places elsewhere (scheme, hostname and port) that the site's robots.txt
   * files or its search connectors point to for sitemap files.
   */
  const sitemapOrigins = new Set<string>();
  const override = options.origin ? new URL(options.origin).origin : null;
  const routes = new Map(
    Object.entries(options.routes ?? {}).map(([from, to]) => [
      new URL(from).origin,
      new URL(to).origin,
    ]),
  );
  /** Where tests and local setups serve sites on purpose: the only private addresses ever read. */
  const local = new Set([...(override ? [override] : []), ...routes.values()]);
  /** The address actually requested: tests serve the site elsewhere (options.origin, options.routes). */
  const routed = (url: string) => {
    try {
      const u = new URL(url);
      const to = routes.get(u.origin);
      if (to) return `${to}${u.pathname}${u.search}`;
      if (!override || u.origin === override || !siteHosts.has(bareHost(u.host))) return url;
      return `${override}${u.pathname}${u.search}`;
    } catch {
      return url;
    }
  };
  const isLocal = (url: string) => {
    try {
      return local.has(new URL(url).origin);
    } catch {
      return false;
    }
  };
  const parse = (url: string) => {
    try {
      const u = new URL(url);
      return u.protocol === "https:" || u.protocol === "http:" ? u : null;
    } catch {
      return null;
    }
  };
  const isSite = (u: URL) => siteHosts.has(bareHost(u.host)) || u.origin === override;
  const ownSite = (url: string) => {
    const u = parse(url);
    return Boolean(u && isSite(u));
  };
  /** A sitemap file the reader may read: on the site, or where the site points for its sitemaps. */
  const sitemapAllowed = (url: string) => {
    const u = parse(url);
    return Boolean(u && (isSite(u) || sitemapOrigins.has(originKey(u))));
  };
  const allowedFor = (u: URL, kind: Kind) =>
    isSite(u) || (kind === "sitemap" && sitemapOrigins.has(originKey(u)));

  // Each hostname's robots.txt: from the last day's reads, else read when first needed.
  const cache: RobotsCache = { ...(state?.robots ?? {}) };
  const hosts = new Map<string, HostInfo | null>();
  /** Why a hostname's robots.txt couldn't be read this run. */
  const down = new Map<string, string>();

  /**
   * One request, no redirects followed. Null when it got no answer. The 5th
   * failure in a row is returned (so it is recorded) and stops the run at
   * the next request.
   */
  const request = async (url: string, maxBytes: number): Promise<Fetched | null> => {
    if (stopReason) throw new StopReading(stopReason);
    if (!timeLeft()) throw new OutOfTime("out of time");
    const target = routed(url);
    try {
      const response = await fetcher.get(target, {
        follow: false,
        maxBytes,
        allowPrivate: isLocal(target),
      });
      if (response.status >= 500 || response.status === 429) {
        failures++;
        if (failures >= MAX_FAILURES_IN_A_ROW)
          stopReason = `${failures} requests in a row failed; last: HTTP ${response.status} for ${url}`;
      } else failures = 0;
      return response;
    } catch (error) {
      lastFailure = failureKind(error);
      lastError = `${url}: ${(error as Error).message}`;
      // A private address is never asked: not a sign the site is down.
      if (lastFailure !== "blocked") failures++;
      if (failures >= MAX_FAILURES_IN_A_ROW)
        stopReason = `${failures} requests in a row failed; last: ${lastError}`;
      return null;
    }
  };
  /**
   * A hostname's robots.txt is known: the wait is the longest any of the
   * site's hostnames read so far asks for (they may share a server), and
   * follows a site that shortens or drops it.
   */
  const useGap = (seconds: number | null) => {
    hostsRead++;
    if (seconds && seconds > (crawlDelay ?? 0)) crawlDelay = seconds;
    fetcher.setGap(crawlDelay ?? 0);
  };

  type RobotsRead =
    | { kind: "ok"; status: number; body: string | null }
    /** https doesn't answer at all (refused, reset, no answer before a secure connection). */
    | { kind: "unavailable"; why: string }
    /** It can't be read: the hostname isn't read this run. */
    | { kind: "down"; why: string };
  const failedWhy = () => lastError?.replace(/^.*?: /, "") ?? "no response";
  /**
   * Reads one robots.txt, following up to 5 redirects to wherever they go
   * (RFC 9309; each hop paced and its address checked when connecting). Its
   * rules apply to the hostname first asked.
   */
  const readRobots = async (start: string): Promise<RobotsRead> => {
    let current = start;
    for (let hop = 0; ; hop++) {
      const response = await request(current, 500_000);
      if (!response)
        return hop === 0 && lastFailure === "unavailable"
          ? { kind: "unavailable", why: failedWhy() }
          : { kind: "down", why: failedWhy() };
      if (response.status >= 300 && response.status < 400) {
        if (!response.location)
          return { kind: "down", why: `robots.txt redirects (HTTP ${response.status}) nowhere` };
        if (hop >= 5) return { kind: "down", why: "robots.txt redirects more than 5 times" };
        let next: URL | null = null;
        try {
          next = parse(new URL(response.location, current).toString());
        } catch {
          // A Location that isn't an address (http://[ ...): not a web address either.
        }
        if (!next)
          return {
            kind: "down",
            why: `robots.txt redirects to ${response.location}, not a web address`,
          };
        current = next.toString();
        continue;
      }
      if (response.status >= 500 || response.status === 429)
        return { kind: "down", why: `HTTP ${response.status}` };
      return { kind: "ok", status: response.status, body: response.body };
    }
  };

  /**
   * A hostname's robots.txt: over https first, then plain http only when
   * https doesn't answer at all (never after a certificate problem). A
   * missing one (4xx) allows everything; one that answers with a server
   * error, can't be reached, or redirects in a loop or to a place that
   * can't be read leaves the hostname unread this run (null), so Pragnatics
   * never reads a hostname whose rules it doesn't know.
   */
  const hostInfo = async (u: URL): Promise<HostInfo | null> => {
    const key = hostKey(u);
    const known = hosts.get(key);
    if (known !== undefined) return known;
    const kept = cache[key];
    if (kept && now().getTime() - Date.parse(kept.readAt) < ROBOTS_FOR_MS) {
      const info = { scheme: kept.scheme, robots: kept };
      hosts.set(key, info);
      useGap(kept.crawlDelay);
      return info;
    }
    let why = "no response";
    // A place a test or local setup serves on purpose is read as given.
    const schemes =
      isLocal(u.toString()) && (u.protocol === "http:" || u.protocol === "https:")
        ? [u.protocol as "http:" | "https:"]
        : (["https:", "http:"] as const);
    for (const scheme of schemes) {
      const read = await readRobots(`${scheme}//${key}/robots.txt`);
      if (read.kind === "unavailable") {
        why = read.why;
        continue;
      }
      if (read.kind === "down") {
        why = read.why;
        break;
      }
      // https didn't answer but http did: that is how the site is served, not a problem.
      if (scheme === "http:") lastError = null;
      const robots = parseRobots(read.status === 200 ? (read.body ?? "") : "");
      const info: HostInfo = { scheme, robots };
      hosts.set(key, info);
      cache[key] = { scheme, ...robots, readAt: now().toISOString() };
      useGap(robots.crawlDelay);
      return info;
    }
    hosts.set(key, null);
    down.set(key, why);
    return null;
  };

  /** Whether a URL may be requested now: on an allowed hostname, its robots.txt read and allowing it. */
  const check = async (url: string, kind: Kind) => {
    const u = parse(url);
    if (!u || !allowedFor(u, kind)) return "outside" as const;
    const info = await hostInfo(u);
    if (!info) return "down" as const;
    return allowed(info.robots, `${u.pathname}${u.search}`)
      ? ("ok" as const)
      : ("blocked" as const);
  };
  /** The address to request: plain http for a hostname that answers only there. */
  const scheme = (url: string) => {
    const u = parse(url);
    if (u?.protocol === "https:" && hosts.get(hostKey(u))?.scheme === "http:") {
      u.protocol = "http:";
      return u.toString();
    }
    return url;
  };

  /**
   * One address, following up to 5 redirects within the site when `follow`
   * is set. A redirect elsewhere, or to a path robots.txt blocks, stops
   * there and reports where it pointed. Every hop is paced like any request.
   * Status -1: robots.txt asks Pragnatics not to read it. Status -2
   * (NOT_NOW): the site's wait goes past the deadline, so nothing was asked.
   */
  const get: Get = async (url, follow, maxBytes, kind = "page") => {
    try {
      const first = await check(url, kind);
      if (first === "outside" || first === "down") return null;
      if (first === "blocked") return { status: -1, location: null, finalUrl: url, body: null };
      let current = url;
      for (let hop = 0; ; hop++) {
        const response = await request(scheme(current), maxBytes);
        if (!response) return null;
        const isRedirect = response.status >= 300 && response.status < 400 && response.location;
        if (!isRedirect) return { ...response, finalUrl: current };
        let next: string;
        try {
          next = new URL(response.location ?? "", current).toString();
        } catch {
          return { ...response, location: null, finalUrl: current };
        }
        if (!follow || hop >= 5 || !timeLeft() || (await check(next, kind)) !== "ok")
          return { ...response, location: next, finalUrl: current };
        current = next;
      }
    } catch (error) {
      if (error instanceof OutOfTime)
        return { status: NOT_NOW, location: null, finalUrl: url, body: null };
      throw error;
    }
  };

  /** The site's hostnames, one of each (`www.` and the bare name are one), the first one first. */
  const siteOrigins = () => {
    const seen = new Set<string>();
    const origins: string[] = [];
    for (const h of rules.hostnames) {
      const bare = bareHost(h);
      if (!bare || seen.has(bare)) continue;
      seen.add(bare);
      origins.push(`https://${h.replace(/^https?:\/\//, "").replace(/\/.*$/, "")}`);
    }
    if (options.origin) origins[0] = override as string;
    return origins;
  };
  let origin = siteOrigins()[0] ?? "";

  const self = {
    get,
    ownSite,
    sitemapAllowed,
    timeLeft,
    beforeDeadline,
    lastError: () => lastError,
    /** Why the run must stop (5 failed requests in a row), or null. */
    stopReason: () => stopReason,
    /** The site's Crawl-delay: this run's hostnames once one is read, else the last run's. */
    crawlDelay: () => (hostsRead ? crawlDelay : (state?.crawlDelay ?? null)),
    /** Whether a hostname's robots.txt couldn't be read this run. */
    hostsDown: () => down.size > 0,
    /**
     * The first hostname's robots.txt first: it says whether the site
     * answers over https or plain http. One that can't be read (a timeout,
     * a server error, a certificate problem) stops the run. Returns the
     * site's origin.
     */
    async start() {
      const u = parse(origin);
      if (!u) throw new StopReading(`${origin} is not a web address`);
      const info = await hostInfo(u);
      if (!info)
        throw new StopReading(
          `robots.txt could not be read (${down.get(hostKey(u)) ?? lastError ?? "no response"})`,
        );
      for (const kept of hosts.values()) if (kept) self.allowSitemapsFrom(kept.robots.sitemaps);
      if (info.scheme === "http:" && !options.origin) origin = `http://${u.host}`;
      return origin;
    },
    /**
     * These sitemap files are the site's own (listed by its robots.txt or its
     * search connectors): their place (scheme, hostname and port) may be
     * read for sitemap files.
     */
    allowSitemapsFrom(urls: string[]) {
      for (const url of urls) {
        const u = parse(url);
        if (u && !isSite(u) && !privateHost(u.hostname)) sitemapOrigins.add(originKey(u));
      }
    },
    /** Places elsewhere allowed for sitemap files (allowSitemapsFrom), as origins, to keep with a read that goes on. */
    sitemapSources: () => [...sitemapOrigins],
    /** Places elsewhere a read that goes on was allowed (sitemapSources). */
    allowSources(sources: string[] | undefined) {
      for (const source of sources ?? []) {
        const u = parse(source);
        if (u && !isSite(u) && !privateHost(u.hostname)) sitemapOrigins.add(originKey(u));
      }
    },
    /**
     * Reads (or takes from the last day's) robots.txt of each of the site's
     * hostnames, so sitemap files they point to elsewhere may be read: a read
     * that goes on, or a file read on demand, may reach them through an
     * index. Returns each hostname's origin and robots.txt (null: unread).
     */
    async allowFromHosts() {
      const found: { at: URL; info: HostInfo | null }[] = [];
      for (const at of siteOrigins()) {
        const u = parse(at);
        if (!u) continue;
        const info = await hostInfo(u);
        if (info) self.allowSitemapsFrom(info.robots.sitemaps);
        found.push({ at: u, info });
      }
      return found;
    },
    /**
     * Where a full read starts: each hostname's robots.txt sitemaps, or its
     * `/sitemap.xml` when its robots.txt names none (a guess, on every
     * hostname: a 404 there means it has none, not a failed read).
     */
    async startFiles(): Promise<Progress["queue"]> {
      const queue: Progress["queue"] = [];
      const queued = new Set<string>();
      const add = (url: string, guess: boolean) => {
        const normal = normalFileUrl(url);
        if (queued.has(normal)) return;
        queued.add(normal);
        queue.push({ url: normal, depth: 0, ...(guess ? { guess } : {}) });
      };
      for (const [i, { at, info }] of (await self.allowFromHosts()).entries()) {
        if (!info) continue;
        const base = i === 0 ? origin : `${info.scheme}//${at.host}`;
        if (info.robots.sitemaps.length) for (const s of info.robots.sitemaps) add(s, false);
        else add(`${base}/sitemap.xml`, true);
      }
      return queue;
    },
    /** The sitemap files the robots.txt files read so far list. */
    robotsSitemaps: () => [...hosts.values()].flatMap((h) => h?.robots.sitemaps ?? []),
    /**
     * Saves what the next runs need: robots.txt files, the wait, the last
     * request, and the last problem (`stopped`, else the last failed
     * request; undefined leaves it as it is).
     */
    async close(stopped: string | null | undefined) {
      const last = fetcher.lastAt?.();
      // Only robots.txt files still fresh are kept.
      for (const [host, kept] of Object.entries(cache))
        if (now().getTime() - Date.parse(kept.readAt) >= ROBOTS_FOR_MS) delete cache[host];
      const error = stopped === undefined ? sql`last_error` : sql`${stopped ?? lastError}`;
      await db.execute(sql`
        update site_reader_state set claimed_until = null, last_error = ${error},
          crawl_delay = ${hostsRead ? crawlDelay : (state?.crawlDelay ?? null)}, robots = ${JSON.stringify(cache)}::jsonb,
          last_request_at = coalesce(${last ? new Date(last).toISOString() : null}::timestamptz, last_request_at),
          updated_at = now()
        where project_id = ${projectId}`);
    },
  };
  return self;
}

type Progress = NonNullable<typeof schema.siteReaderState.$inferSelect.sitemapProgress>;

/**
 * The version of saved sitemap progress. 2: it keeps what was left unread
 * (`incomplete`), how each file went (`files`), the index files above each
 * queued file (`parents`) and rules' files still to read (`later`).
 */
export const SITEMAP_PROGRESS_VERSION = 2;

/**
 * Saved progress this reader can go on from, or null. Progress of an older
 * reader (no version, or another one) can't say whether something was left
 * unread, so it is never taken as a read that can complete.
 */
export function currentProgress(progress: Progress | null | undefined): Progress | null {
  return progress?.version === SITEMAP_PROGRESS_VERSION ? progress : null;
}
/** A page in a sitemap file: its URL, the file and the index files that led to it, and its last-changed date. */
type SitemapPage = { url: string; sitemaps: string[]; lastmod: Date | null };

/**
 * A sitemap file's address as one spelling (sitemapFileUrl in @pragnatics/db): no
 * fragment, the host in lower case, `.` and `..` resolved, escapes in upper
 * case (`https://SITE.com/a/../café.xml#x` is `https://site.com/caf%C3%A9.xml`).
 * Text that isn't a URL is left as it is.
 */
export const normalFileUrl = sitemapFileUrl;

/**
 * A sitemap rule's value as the URL to read (normalFileUrl): a full URL as
 * is, else a path on the site. A bare file name (`blog.xml`) is a file of
 * the site whose address ends with it, as the daily read matches it: the
 * first of `known` (files the reader has read, then the ones robots.txt
 * lists), else at the site's root.
 */
export function ruleFileUrl(value: string, origin: string, known: string[]) {
  const clean = sitemapRuleValue(value);
  if (/^https?:\/\//i.test(clean)) return normalFileUrl(clean);
  if (!clean.includes("/")) {
    const found = known.find((u) => u.endsWith(`/${clean}`));
    if (found) return normalFileUrl(found);
  }
  return normalFileUrl(`${origin}/${clean}`);
}

/**
 * The URL each sitemap rule value is read at, as readSitemapFiles works it
 * out from the files the reader knows (a bare file name only robots.txt
 * lists, and no read has met yet, is read at robots.txt's address but
 * keyed here at the site's root). Null when the project has no hostnames.
 */
export async function ruleFileUrls(
  db: Db,
  projectId: string,
  values: string[],
  origin?: string,
): Promise<Map<string, string> | null> {
  const site = origin ?? siteOrigin(await projectPageRules(db, projectId));
  if (!site) return null;
  const bare = values.some((v) => !sitemapRuleValue(v).includes("/"));
  const known = bare ? (await knownFiles(db, projectId)).map((k) => k.url) : [];
  return new Map(values.map((v) => [v, ruleFileUrl(v, site, known)]));
}

/**
 * Sitemap files the reader knows: the ones it has read that listed pages
 * (site_sitemap_files), then the ones it has recorded pages from (site_pages,
 * from before files were kept), then ones read with no pages, then files
 * whose last read failed (`failed`). So a file with no pages never comes
 * before one that lists pages.
 */
async function knownFiles(db: Db, projectId: string) {
  const rows = await db.execute<{ f: string; rank: number }>(sql`
    select f, min(rank) as rank from (
      select url as f, case when status = 'failed' then 3 when pages > 0 then 0 else 2 end as rank
      from site_sitemap_files where project_id = ${projectId}
      union all
      select distinct f, 1 from site_pages s, unnest(s.sitemaps) f where s.project_id = ${projectId}
    ) x group by f order by min(rank), f limit 5000`);
  // In one spelling: an older read may have recorded a file in another
  // (`café.xml` unencoded), which a bare file name must still find.
  const known = new Map<string, boolean>();
  for (const r of rows) {
    const url = normalFileUrl(r.f);
    if (!known.has(url)) known.set(url, Number(r.rank) === 3);
  }
  return [...known].map(([url, failed]) => ({ url, failed }));
}

/** Each sitemap rule value (normalized) and its shortest refresh interval in hours (default 24). */
async function ruleSchedules(db: Db, projectId: string) {
  const rules = await db.execute<{ value: string; refresh_hours: number | null }>(sql`
    select r.value, min(coalesce(r.refresh_hours, ${DEFAULT_SITEMAP_REFRESH_HOURS}))::int as refresh_hours
    from page_group_rules r join page_groups g on g.id = r.group_id
    where g.project_id = ${projectId} and r.kind = 'sitemap'
    group by r.value order by r.value`);
  const byValue = new Map<string, number>();
  for (const r of rules) {
    const value = sitemapRuleValue(r.value);
    const hours = r.refresh_hours ?? DEFAULT_SITEMAP_REFRESH_HOURS;
    const prev = byValue.get(value);
    if (prev === undefined || hours < prev) byValue.set(value, hours);
  }
  return [...byValue].map(([value, refreshHours]) => ({ value, refreshHours }));
}

/** Last attempt and last clean read timestamps (ms) of every recorded sitemap file of the project. */
async function fileTimestamps(db: Db, projectId: string) {
  const rows = await db.execute<{
    url: string;
    last_attempt_at: string | null;
    last_ok_at: string | null;
  }>(sql`
    select url, last_attempt_at, last_ok_at from site_sitemap_files
    where project_id = ${projectId}`);
  return new Map(
    rows.map((r) => [
      normalFileUrl(r.url),
      {
        lastAttemptAt: r.last_attempt_at ? Date.parse(r.last_attempt_at) : null,
        lastOkAt: r.last_ok_at ? Date.parse(r.last_ok_at) : null,
      },
    ]),
  );
}

/**
 * Splits sitemap rules for the daily read into `later` (due now) and `deferred`
 * (rules with refresh_hours > 24 already read cleanly within their window).
 */
async function scheduledRuleFiles(
  db: Db,
  projectId: string,
  origin: string,
  site: Session,
  at: Date,
): Promise<{ later: string[]; deferred: string[] }> {
  const schedules = await ruleSchedules(db, projectId);
  const slow = schedules.filter((s) => s.refreshHours > DEFAULT_SITEMAP_REFRESH_HOURS);
  const timestamps = slow.length ? await fileTimestamps(db, projectId) : new Map();
  const knownForSlow = slow.some((s) => !s.value.includes("/"))
    ? [
        ...(await knownFiles(db, projectId)).map((k) => k.url),
        ...site.robotsSitemaps().map(normalFileUrl),
      ]
    : [];
  const later: string[] = [];
  const deferred: string[] = [];
  for (const s of schedules) {
    if (s.refreshHours > DEFAULT_SITEMAP_REFRESH_HOURS) {
      const url = ruleFileUrl(s.value, origin, knownForSlow);
      const ts = timestamps.get(url);
      if (ts?.lastOkAt && at.getTime() - ts.lastOkAt < s.refreshHours * HOUR) {
        deferred.push(url);
        continue;
      }
    }
    later.push(s.value);
  }
  return { later, deferred };
}

/**
 * How one sitemap file's read went (site_sitemap_files). `gone`: the file
 * answered 404 or 410, or listed no pages after listing some (a daily read
 * only): full daily reads in a row that found it so, this one included.
 */
type FileRecord = {
  status: "ok" | "partial" | "failed";
  pages: number;
  error: string | null;
  gone?: number;
  /**
   * A bare-name rule's guess at the site's root that failed (5xx, no
   * answer): it holds back only the groups whose rules led to it, not the
   * whole read.
   */
  guess?: boolean;
};

/**
 * Full daily reads in a row a sitemap file must answer 404 or 410, or list no
 * pages after listing some, before it counts as gone (or empty) for good:
 * the groups whose rules lead to it then drop the pages it listed. A 5xx, a
 * timeout or no answer never counts, and any other answer starts the count
 * again. Until then the file is a failed read, and those groups keep their
 * pages.
 */
export const GONE_READS = 3;

/**
 * A file's gone count goes up at most once in this time, so reads asked for
 * again the same day (a re-count clears sitemaps_read_at, or a read whose
 * state couldn't be saved runs again) count as one day.
 */
const GONE_EVERY_MS = 20 * HOUR;

/** Whether a file's read lets its groups drop pages it no longer lists: read in full, or gone for good. */
const readCleanly = (r: FileRecord | undefined) =>
  r?.status === "ok" || (r?.status === "failed" && (r.gone ?? 0) >= GONE_READS);

/** Limits of one walk through sitemap files. */
type WalkLimits = {
  /** Sitemap files read. */
  files: number;
  /** Index levels followed below the first files. */
  depth: number;
  /** Pages recorded in all. */
  urls: number;
  /** Pages read from one file. */
  perFile: number;
  /**
   * Sitemap files waiting in the queue at most (MAX_QUEUED_FILES). An index
   * listing more is read on from where it stopped once they are read.
   */
  queued?: number;
};

/** Why an index whose files aren't all read yet (a read that goes on in the next run) is partial. */
const NOT_YET = "not all its sitemap files are read yet";
/** Why an index that lists a file on another site is partial. */
export const LISTS_ELSEWHERE = "it lists a sitemap file on another site, which isn't read";

/**
 * These index files still have files to read: partial (unless they are
 * already partial or failed for another reason).
 */
function markPending(records: Map<string, FileRecord>, pending: Iterable<string>) {
  for (const url of pending) {
    const r = records.get(url);
    if (r?.status === "ok") Object.assign(r, { status: "partial", error: NOT_YET });
  }
}

/**
 * What the walks of one read share: the files read (each fetched once,
 * however many indexes or rules lead to it) and how each went.
 */
type Walked = { seen: Set<string>; records: Map<string, FileRecord> };

/**
 * Saves how each file's read went. A file read in full gets last_ok_at, so
 * it is fresh for a day. `final` (the end of a daily read, when it ended):
 * each file's gone_reads is set from this read (0 unless it was gone), and
 * gone_at when the count went up. Otherwise a file that answered (`ok` or
 * `partial`, also in a read on demand) starts its count again, and a failed
 * read leaves it as it is.
 */
async function saveFileRecords(
  db: Pick<Database, "execute">,
  projectId: string,
  records: Map<string, FileRecord>,
  final: Date | null = null,
  when: Date | null = final,
) {
  // Longer addresses don't fit the key; such a file is read again when asked.
  const rows = [...records].filter(([url]) => url.length <= 2_000);
  const at = final?.toISOString() ?? null;
  const stampAt = when?.toISOString() ?? null;
  const stamp = stampAt ? sql`${stampAt}::timestamptz` : sql`now()`;
  for (let i = 0; i < rows.length; i += 1000)
    await db.execute(sql`
      insert into site_sitemap_files (project_id, url, status, pages, error, last_attempt_at, last_ok_at, gone_reads, gone_at)
      select ${projectId}, x.url, x.status, x.pages, x.error, ${stamp}, case when x.status = 'ok' then ${stamp} end,
        ${final ? sql`coalesce(x.gone, 0)` : sql`0`},
        case when ${final ? sql`coalesce(x.gone, 0) > 0` : sql`false`} then ${at}::timestamptz end
      from jsonb_to_recordset(${JSON.stringify(
        rows.slice(i, i + 1000).map(([url, r]) => ({ url, ...r })),
      )}::jsonb) as x(url text, status text, pages int, error text, gone int)
      on conflict (project_id, url) do update set status = excluded.status, pages = excluded.pages,
        error = excluded.error, last_attempt_at = excluded.last_attempt_at,
        last_ok_at = coalesce(excluded.last_ok_at, site_sitemap_files.last_ok_at),
        ${
          final
            ? sql`gone_reads = excluded.gone_reads,
        gone_at = case when excluded.gone_reads = 0 then null
          when excluded.gone_reads > site_sitemap_files.gone_reads then excluded.gone_at
          else site_sitemap_files.gone_at end`
            : sql`gone_reads = case when excluded.status = 'failed' then site_sitemap_files.gone_reads else 0 end,
        gone_at = case when excluded.status = 'failed' then site_sitemap_files.gone_at end`
        }`);
}

/**
 * Files a read on demand found answering (`ok` or `partial`) no longer count
 * as gone in a daily read under way either: their count leaves its saved
 * progress (`files`). Else that read's last save would put back the count
 * this read set back to 0 (saveFileRecords), and its groups would drop the
 * pages of a file that answers. The daily read still has the file as
 * failed, so its groups are held back this time.
 */
async function answeredSince(
  db: Pick<Database, "execute">,
  projectId: string,
  records: Map<string, FileRecord>,
) {
  const urls = [...records].filter(([, r]) => r.status !== "failed").map(([url]) => url);
  if (!urls.length) return;
  const list = sql`array(select jsonb_array_elements_text(${JSON.stringify(urls)}::jsonb))`;
  const counted = sql`k = any(${list}) and v ? 'gone'`;
  await db.execute(sql`
    update site_reader_state set sitemap_progress = jsonb_set(sitemap_progress, '{files}', (
      select jsonb_object_agg(k, case when ${counted} then (v - 'gone') || case
          when (v->>'gone')::int >= ${GONE_READS}
          then jsonb_build_object('error', ${"it counted as gone, but a read on demand found it since"}::text)
          else '{}'::jsonb end
        else v end)
      from jsonb_each(sitemap_progress->'files') e(k, v)))
    where project_id = ${projectId} and jsonb_typeof(sitemap_progress->'files') = 'object'
      and exists (select 1 from jsonb_each(sitemap_progress->'files') e(k, v) where ${counted})`);
}

/** What a walk through sitemap files is given, beside its progress. */
type WalkInput = {
  settings: Settings;
  /** Whether a sitemap file may be read: on the site, or where the site points for its sitemaps. */
  allowed: (url: string) => boolean;
  get: Get;
  /** Why the last request failed ("url: why"), for a file that got no answer. */
  lastError?: () => string | null;
  timeLeft: () => boolean;
  /** Time left for work without a request (handling a file already fetched). */
  beforeDeadline?: () => boolean;
  log: (m: string) => void;
  limits: WalkLimits;
  /**
   * `pause` (the daily read): at the files limit the walk stops for the day
   * and goes on from its queue later; nothing is left out. `cut` (a read on
   * demand): the files limit leaves the rest unread.
   */
  atLimit: "pause" | "cut";
  save: (pages: Map<string, SitemapPage>) => Promise<void>;
  /**
   * A file already read (or one of its files) was reached again from other
   * index files: these are added to its pages' files.
   */
  addParents: (file: string, parents: string[]) => Promise<void>;
  /** Whether a file listed pages before (its last read, or pages still on the list from it). */
  hadPages: (url: string) => Promise<boolean>;
  /**
   * Full daily reads in a row that found a file gone, this one included
   * (goneReads). Given by the daily read only: a file gone (404, 410, no
   * pages after some) is counted in its record, and at GONE_READS it no
   * longer holds back the files above it.
   */
  goneReads?: (url: string) => Promise<number>;
  /**
   * The files to read for a value in `later` (none when this walk already
   * read it). `guess`: a 404 or 410 there means there is no such file, not
   * a failed read (unless it listed pages before).
   */
  laterFiles?: (value: string, seen: Set<string>) => { url: string; guess?: boolean }[];
  walked?: Walked;
};

/**
 * Walks sitemap files from the queue (following sitemap indexes) until done,
 * out of time or at a limit, handing each file's pages to `save`. A page
 * keeps the file it is in and the index files that led there, so a rule on
 * an index file takes the pages of its files. When the queue is empty, the
 * files in `later` are read too (sitemap rules' files that robots.txt
 * doesn't lead to). `progress` is updated, so a walk can go on in the next
 * run (or the next day, at the daily limit). `walked` keeps how each file
 * went: an index is `ok` only when every file below it was read too.
 *
 * A file that listed pages before and now reads as 0 entries (a broken
 * file, a page of errors) is a failed read: its pages stay on the list.
 * With `goneReads` (the daily read), such a file or one that answers 404 or
 * 410 is counted as gone; gone on GONE_READS full reads in a row, it is still
 * a failed read (the project's read isn't complete) but the index files
 * above it aren't held back by it.
 */
async function walkSitemaps(progress: Progress, input: WalkInput) {
  const { settings, get, timeLeft, log, limits, save, addParents } = input;
  const beforeDeadline = input.beforeDeadline ?? (() => true);
  const laterFiles = input.laterFiles ?? (() => []);
  const { seen, records } = input.walked ?? { seen: new Set(progress.seen), records: new Map() };
  const onSite = input.allowed;
  const maxQueued = limits.queued ?? MAX_QUEUED_FILES;
  /** Files read for the limit: this walk's, and in a daily read today's earlier runs' too. */
  let counted = input.atLimit === "pause" ? (progress.dayFiles ?? 0) : progress.seen.length;
  let urls = 0;
  /** Why the walk stopped short, if it did. */
  let cut: "files" | "urls" | null = null;
  /** Whether an index listed files deeper than the depth limit (left unread). */
  let deep = false;
  /** Whether an index listed a file on another site (never requested). */
  let elsewhere = false;
  /** The daily limit is reached: the walk goes on another day. */
  let paused = false;
  /** Why the run stops (5 failed requests in a row), if it does. */
  let stopped: string | null = null;
  const merged = (a: string[] | undefined, b: string[]) => [...new Set([...(a ?? []), ...b])];

  // The queue, looked up by file and by the index files above each file,
  // so a big index's files are queued in time that grows with their number.
  type Entry = Progress["queue"][number];
  const byUrl = new Map<string, Entry>();
  const below = new Map<string, Set<Entry>>();
  const index = (e: Entry) => {
    if (!byUrl.has(e.url)) byUrl.set(e.url, e);
    for (const p of e.parents ?? []) {
      const set = below.get(p) ?? new Set<Entry>();
      below.set(p, set);
      set.add(e);
    }
  };
  const unindex = (e: Entry) => {
    if (byUrl.get(e.url) === e) byUrl.delete(e.url);
    for (const p of e.parents ?? []) below.get(p)?.delete(e);
  };
  const addParentsTo = (e: Entry, parents: string[]) => {
    if (parents.every((p) => e.parents?.includes(p))) return;
    unindex(e);
    e.parents = merged(e.parents, parents);
    index(e);
  };
  const reindex = () => {
    byUrl.clear();
    below.clear();
    for (const e of progress.queue) index(e);
  };
  const take = () => {
    const e = progress.queue.shift();
    if (e) unindex(e);
    return e;
  };
  reindex();

  /** These files (index files above a file) weren't read in full after all. */
  const short = (files: string[], why: string) => {
    for (const url of files) {
      const r = records.get(url);
      if (r?.status === "ok") Object.assign(r, { status: "partial", error: why });
    }
  };
  /**
   * A file listed by more than one index keeps every index that led to it:
   * queued files (it, and files below it) take the new ones, and pages
   * already recorded from it get them too, without reading it again.
   */
  const reachedAgain = async (url: string, parents: string[]) => {
    if (!parents.length) return;
    const queued = byUrl.get(url);
    if (queued) addParentsTo(queued, parents);
    for (const e of [...(below.get(url) ?? [])]) addParentsTo(e, parents);
    await addParents(url, parents);
    if (!onSite(url)) short(parents, LISTS_ELSEWHERE);
    const r = records.get(url);
    if (!r) return;
    for (const p of parents) {
      const above = records.get(p);
      if (above) above.pages += r.pages;
    }
    if (r.status !== "ok") {
      if (!r.guess) progress.failed = true;
      if (!readCleanly(r)) short(parents, "some of its sitemap files couldn't be read");
    }
  };
  /** Files read and pages recorded, and why the first file couldn't be read (single reads). */
  const done = { files: 0, pages: 0, firstFailure: null as string | null };
  const fail = (url: string, parents: string[], why: string, guess = false) => {
    if (!guess) progress.failed = true;
    if (done.files === 0 && !done.firstFailure) done.firstFailure = why;
    records.set(url, { status: "failed", pages: 0, error: why, ...(guess ? { guess } : {}) });
    short(parents, "some of its sitemap files couldn't be read");
    log(`Site reader: could not read sitemap ${url} (${why})`);
  };
  /**
   * The file is gone (404, 410) or lists no pages after listing some: a
   * failed read. In a daily read it is counted; gone on GONE_READS full
   * reads in a row, it no longer holds back the index files above it.
   */
  const gone = async (url: string, parents: string[], why: string, what = why) => {
    const count = input.goneReads ? await input.goneReads(url) : 0;
    if (count < GONE_READS) {
      fail(url, parents, why);
      if (count) (records.get(url) as FileRecord).gone = count;
      return;
    }
    progress.failed = true;
    if (done.files === 0 && !done.firstFailure) done.firstFailure = why;
    records.set(url, {
      status: "failed",
      pages: 0,
      error: `${what} on ${count} full reads in a row, so it counts as gone: its pages leave their sitemap groups`,
      gone: count,
    });
    log(`Site reader: sitemap ${url} counts as gone (${what} on ${count} full reads in a row)`);
  };
  /** Entries handled between checks of the deadline. */
  const CHECK_EVERY = 1000;

  while (timeLeft()) {
    if (!progress.queue.length && progress.later?.length) {
      // One read a file, however many values lead to it: a guess only when
      // every value that leads to it guesses.
      const extra = new Map<string, Entry>();
      for (const f of progress.later.flatMap((value) => laterFiles(value, seen))) {
        const had = extra.get(f.url);
        if (had && !f.guess) delete had.guess;
        else if (!had)
          extra.set(f.url, {
            url: f.url,
            depth: 0,
            ...(f.guess ? { guess: "rule" as const } : {}),
          });
      }
      progress.queue = [...extra.values()];
      progress.later = [];
      reindex();
    }
    const next = progress.queue[0];
    if (!next) break;
    const parents = next.parents ?? [];
    if (seen.has(next.url)) {
      take();
      await reachedAgain(next.url, parents);
      continue;
    }
    if (counted >= limits.files && onSite(next.url)) {
      if (input.atLimit === "pause") {
        // Read on from here another day.
        paused = true;
        break;
      }
      take();
      seen.add(next.url);
      log(`Site reader: stopped after ${limits.files} sitemap files`);
      short([next.url, ...parents], `only its first ${limits.files} sitemap files are read`);
      for (const e of progress.queue) short(e.parents ?? [], "not all its sitemap files are read");
      progress.queue = [];
      progress.later = [];
      reindex();
      cut = "files";
      progress.incomplete = true;
      break;
    }
    if (!onSite(next.url)) {
      take();
      seen.add(next.url);
      log(`Site reader: skipped sitemap ${next.url}, which is on another site`);
      elsewhere = true;
      progress.incomplete = true;
      short(parents, LISTS_ELSEWHERE);
      continue;
    }
    let response: Fetched | null;
    try {
      response = await get(next.url, true, MAX_SITEMAP_BYTES, "sitemap");
    } catch (error) {
      // 5 failed requests in a row: this file stays first in the queue.
      if (!(error instanceof StopReading)) throw error;
      stopped = error.message;
      break;
    }
    // The site's wait goes past the deadline: this file is read in the next run.
    if (response?.status === NOT_NOW) break;
    take();
    seen.add(next.url);
    counted++;
    if (input.atLimit === "pause") progress.dayFiles = counted;
    /** Entries handled in an earlier run (a file read on from where it stopped). */
    const offset = next.offset ?? 0;
    // A guess (a hostname's /sitemap.xml, a bare-name rule's file at the
    // root) that never listed pages: an answer that isn't a sitemap with
    // entries (404, 410, a page of HTML, an empty file) means there is no
    // such file, not a failed read. A rule's guess that fails (5xx, no
    // answer) holds back only the groups whose rules led to it.
    const guessed = Boolean(next.guess) && !(await input.hadPages(next.url));
    const ruleGuess = guessed && next.guess === "rule";
    const noFile = () =>
      log(`Site reader: ${next.url} isn't a sitemap file, so there is none there`);
    if (response?.status === -1) {
      fail(next.url, parents, "robots.txt asks Pragnatics not to read it", ruleGuess);
      continue;
    }
    if (guessed && (response?.status === 404 || response?.status === 410)) {
      noFile();
      continue;
    }
    if (response?.status === 404 || response?.status === 410) {
      await gone(next.url, parents, `HTTP ${response.status}`);
      continue;
    }
    if (guessed && response?.status === 200 && !response.body) {
      noFile();
      continue;
    }
    if (!response?.body || response.status !== 200) {
      fail(
        next.url,
        parents,
        response
          ? `HTTP ${response.status}`
          : (input.lastError?.()?.replace(/^.*?: /, "") ?? "no response"),
        ruleGuess,
      );
      continue;
    }
    let parsed: ReturnType<typeof parseSitemap>;
    try {
      parsed = parseSitemap(response.body);
    } catch (error) {
      if (guessed) noFile();
      else fail(next.url, parents, (error as Error).message);
      continue;
    }
    if (guessed && !parsed.entries.length) {
      noFile();
      continue;
    }
    // A web page where a sitemap that listed pages was (a firewall or
    // "checking your browser" page, a login page): the site didn't serve the
    // sitemap, so it is a failed read, never a sign the file is gone.
    if (!parsed.entries.length && notSitemap(response.body) && (await input.hadPages(next.url))) {
      fail(
        next.url,
        parents,
        "it answered a web page, not a sitemap, and listed pages before, so its pages are kept until it reads right",
      );
      continue;
    }
    if (!parsed.entries.length && (await input.hadPages(next.url))) {
      await gone(
        next.url,
        parents,
        "it lists no pages now but listed pages before, so its pages are kept until it reads right",
        "it listed no pages",
      );
      continue;
    }
    if (!offset) {
      done.files++;
      records.set(next.url, { status: "ok", pages: 0, error: null });
    } else if (!records.has(next.url))
      records.set(next.url, { status: "ok", pages: 0, error: null });
    const files = [next.url, ...parents];
    const pages = new Map<string, SitemapPage>();
    if (parsed.entries.length > limits.perFile) {
      progress.incomplete = true;
      short(files, `only the first ${limits.perFile} entries of a sitemap file are read`);
    }
    const entries = parsed.entries.slice(0, limits.perFile);
    /**
     * Where this file's entries stop for now: out of time (read on from
     * here in the next run) or a full queue (read on once its files are read).
     */
    let stopAt: { at: number; why: "time" | "queue" } | null = null;
    for (let i = offset; i < entries.length; i++) {
      if ((i - offset) % CHECK_EVERY === CHECK_EVERY - 1 && !beforeDeadline()) {
        stopAt = { at: i, why: "time" };
        break;
      }
      const entry = entries[i] as (typeof entries)[number];
      if (parsed.kind === "index") {
        if (next.depth >= limits.depth) {
          deep = true;
          progress.incomplete = true;
          short(files, `only sitemap files up to ${limits.depth} levels below it are read`);
          continue;
        }
        const url = normalFileUrl(entry.loc);
        // Listed by another index too: one read, with both indexes.
        const queued = byUrl.get(url);
        if (queued) addParentsTo(queued, files);
        else {
          if (progress.queue.length >= maxQueued) {
            stopAt = { at: i, why: "queue" };
            break;
          }
          const e: Entry = { url, depth: next.depth + 1, parents: files };
          progress.queue.push(e);
          index(e);
        }
        continue;
      }
      if (urls >= limits.urls) {
        cut = "urls";
        break;
      }
      // Only pages on the site's own hostnames count, wherever the file is.
      const key = keyFor(entry.loc, settings);
      if (key && !pages.has(key)) {
        pages.set(key, { url: entry.loc, sitemaps: files, lastmod: entry.lastmod });
        urls++;
      }
    }
    await save(pages);
    done.pages += pages.size;
    for (const url of files) {
      const r = records.get(url);
      if (r) r.pages += pages.size;
    }
    if (stopAt) {
      // Not read in full yet: read again later, on from this entry. Out of
      // time, it is read first in the next run; with a full queue, after the
      // files already queued.
      seen.delete(next.url);
      const again: Entry = { ...next, offset: stopAt.at };
      if (stopAt.why === "time") progress.queue.unshift(again);
      else progress.queue.push(again);
      index(again);
      if (stopAt.why === "time") break;
      log(
        `Site reader: ${maxQueued} sitemap files are queued; the rest of ${next.url} is read once they are`,
      );
      continue;
    }
    if (cut === "urls") {
      log(`Site reader: stopped after ${limits.urls} sitemap pages`);
      short(files, `only its first ${limits.urls} pages are read`);
      for (const e of progress.queue) short(e.parents ?? [], "not all its sitemap files are read");
      progress.queue = [];
      progress.later = [];
      reindex();
      progress.incomplete = true;
      break;
    }
  }
  progress.seen = [...seen];
  if (deep) log(`Site reader: left sitemap files more than ${limits.depth} levels deep unread`);
  return {
    ...done,
    cut,
    deep,
    elsewhere,
    paused,
    stopped,
    /**
     * Index files with files still to read (out of time): not read in full
     * yet. Left as they are in `walked`, so a read that goes on can finish them.
     */
    pending: new Set(
      progress.queue.flatMap((e) => [...(e.parents ?? []), ...(e.offset ? [e.url] : [])]),
    ),
    finished: progress.queue.length === 0 && !progress.later?.length,
  };
}

/**
 * Records sitemap pages, whose keys were built with `settings`. `replace` (a
 * full read): the files of this read replace a page's files from earlier
 * reads. `add` (one file read for a rule): the file is added to the page's
 * files and nothing is taken away; pages leave the list only after a full
 * read. Throws PageRulesChanged, saving nothing, when the project's page
 * rules are no longer `settings`.
 */
async function saveSitemapPages(
  db: Db,
  projectId: string,
  settings: Settings,
  seenAt: string,
  pages: Map<string, SitemapPage>,
  mode: "replace" | "add" | "add-paused",
  preserve?: readonly string[],
) {
  const rows = [...pages.entries()];
  const keep = preserve?.length
    ? sql`array(select jsonb_array_elements_text(${JSON.stringify([...new Set(preserve)])}::jsonb))`
    : null;
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    for (let i = 0; i < rows.length; i += 1000) {
      await tx.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, sitemap_seen_at, lastmod, in_sitemap)
      select ${projectId}, x.page_key, x.url, array(select jsonb_array_elements_text(x.sitemaps)),
        ${seenAt}::timestamptz, x.lastmod, true
      from jsonb_to_recordset(${JSON.stringify(
        rows.slice(i, i + 1000).map(([page_key, p]) => ({
          page_key,
          url: p.url,
          sitemaps: p.sitemaps,
          lastmod: p.lastmod?.toISOString() ?? null,
        })),
      )}::jsonb) as x(page_key text, url text, sitemaps jsonb, lastmod timestamptz)
      on conflict (project_id, page_key) do update set url = excluded.url, lastmod = excluded.lastmod,
        in_sitemap = true,
        ${
          mode === "replace"
            ? keep
              ? sql`sitemap_seen_at = excluded.sitemap_seen_at,
        -- A page can be in several sitemap files: keep every file from this read,
        -- plus any deferred slow-refresh file (> 24h) not re-read in this cycle.
        sitemaps = case when site_pages.sitemap_seen_at = excluded.sitemap_seen_at
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else (select array_agg(distinct f) from (
            select f from unnest(excluded.sitemaps) f
            union all
            select f from unnest(site_pages.sitemaps) f where f = any(${keep})
          ) u) end`
              : sql`sitemap_seen_at = excluded.sitemap_seen_at,
        -- A page can be in several sitemap files: keep every file from this read.
        sitemaps = case when site_pages.sitemap_seen_at = excluded.sitemap_seen_at
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else excluded.sitemaps end`
            : mode === "add-paused"
              ? sql`-- During an in-progress multi-day read: keep an existing page's seen_at so the
        -- resuming daily read still replaces stale pre-read sitemaps (if not seen yet) and
        -- still merges Day-1 sitemaps (if already seen at progress.started).
        sitemap_seen_at = case when site_pages.in_sitemap
          then coalesce(site_pages.sitemap_seen_at, excluded.sitemap_seen_at)
          else excluded.sitemap_seen_at end,
        sitemaps = case when site_pages.in_sitemap
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else excluded.sitemaps end`
              : sql`sitemap_seen_at = greatest(site_pages.sitemap_seen_at, excluded.sitemap_seen_at),
        sitemaps = case when site_pages.in_sitemap
          then (select array_agg(distinct f) from unnest(site_pages.sitemaps || excluded.sitemaps) f)
          else excluded.sitemaps end`
        }`);
    }
  });
}

/** Adds index files to the files of every page recorded from `file` (or a file below it). */
async function addSitemapParents(db: Db, projectId: string, file: string, parents: string[]) {
  await db.execute(sql`
    update site_pages set sitemaps = (select array_agg(distinct f) from unnest(sitemaps
      || array(select jsonb_array_elements_text(${JSON.stringify(parents)}::jsonb))) f)
    where project_id = ${projectId} and in_sitemap and ${file} = any(sitemaps)
      and not sitemaps @> array(select jsonb_array_elements_text(${JSON.stringify(parents)}::jsonb))`);
}

/** Whether a sitemap file listed pages before: its last read, or pages still on the list from it. */
async function hadPages(db: Db, projectId: string, url: string) {
  const [row] = await db.execute<{ had: boolean }>(sql`
    select exists (select 1 from site_sitemap_files where project_id = ${projectId} and url = ${url} and pages > 0)
      or exists (select 1 from site_pages where project_id = ${projectId} and in_sitemap and ${url} = any(sitemaps)) as had`);
  return Boolean(row?.had);
}

/**
 * After a daily read that went to the end but wasn't complete (so pages it
 * didn't list stay on the list): a file that lets groups drop pages
 * (cleanIn: read cleanly, or not reached and listed nowhere now) is no
 * longer one of the files of the pages it didn't list. So a group that
 * dropped such a page doesn't take it again through that file
 * (applyGroups); the page stays on the list until a complete read. Files
 * are matched in one spelling, so one an older read stored in another is
 * dropped too.
 */
async function dropStaleFiles(
  db: Pick<Database, "execute">,
  projectId: string,
  prune: SitemapPrune,
) {
  const clean = cleanIn(prune);
  const stale = sql`project_id = ${projectId} and in_sitemap
    and (sitemap_seen_at is null or sitemap_seen_at < ${prune.since}::timestamptz)`;
  const files = await db.execute<{ f: string }>(sql`
    select distinct f from site_pages, unnest(sitemaps) f where ${stale}`);
  const drop = files.map((r) => r.f).filter(clean);
  if (!drop.length) return;
  const list = sql`array(select jsonb_array_elements_text(${JSON.stringify(drop)}::jsonb))`;
  await db.execute(sql`
    update site_pages set sitemaps = array(select f from unnest(sitemaps) f where not f = any(${list}))
    where ${stale} and sitemaps && ${list}`);
}

/**
 * Full daily reads in a row that found the file gone, this one included:
 * site_sitemap_files.gone_reads plus this read, unless the count already
 * went up less than GONE_EVERY_MS ago (gone_at), so it counts once a day.
 */
async function goneReads(db: Db, projectId: string, url: string, now: Date) {
  const [row] = await db.execute<{ n: number; at: number | null }>(sql`
    select gone_reads as n, (extract(epoch from gone_at) * 1000)::float8 as at
    from site_sitemap_files where project_id = ${projectId} and url = ${url}`);
  const n = row?.n ?? 0;
  const recent = row?.at != null && now.getTime() - Number(row.at) < GONE_EVERY_MS;
  return n > 0 && recent ? n : n + 1;
}

type Session = ReturnType<typeof session>;

/**
 * Reads sitemaps (following sitemap indexes) until done, out of time or at
 * the daily limit of files, recording pages as it goes. Progress is saved,
 * so a big site's sitemaps are read over several runs and days, on from
 * the saved queue. Pages leave the list only after a complete read without
 * failures. Returns the pages recorded this run, whether the read is
 * complete, why the run must stop (5 failed requests in a row), if so, and
 * once the read is done (to the end), what lets groups drop pages
 * (SitemapPrune).
 */
async function readSitemaps(
  db: Db,
  projectId: string,
  settings: Settings,
  origin: string,
  progress: Progress,
  site: Session,
  options: { log: (m: string) => void; now: () => Date; limits?: Partial<WalkLimits> },
) {
  const { log, now } = options;
  // A new day of the daily limit.
  if (!progress.dayStarted || now().getTime() - Date.parse(progress.dayStarted) >= DAY) {
    progress.dayStarted = now().toISOString();
    progress.dayFiles = 0;
  }
  delete progress.pausedUntil;
  // How the files of earlier runs of this read went, so their indexes finish.
  const files: Walked = {
    seen: new Set(progress.seen),
    records: new Map(Object.entries(progress.files ?? {})),
  };
  // A bare file name this read didn't reach is read at every file of that
  // name the reader knows that hasn't failed (a file read before, one
  // robots.txt lists), else where a read on demand finds it (ruleFileUrl).
  // Unless the root is one of them, it is read at the root too, as a guess
  // (no sitemap there means there is none): a file read before may have
  // moved, and the one where it was may now answer 404. Then the group
  // follows the file at the root, and the old one counts as gone in time;
  // never the other way.
  const known = progress.later?.some((v) => !v.includes("/"))
    ? [
        ...(await knownFiles(db, projectId)),
        ...site.robotsSitemaps().map((u) => ({ url: normalFileUrl(u), failed: false })),
      ]
    : [];
  const knownUrls = known.map((k) => k.url);
  const walked = await walkSitemaps(progress, {
    settings,
    allowed: site.sitemapAllowed,
    get: site.get,
    lastError: site.lastError,
    timeLeft: site.timeLeft,
    beforeDeadline: site.beforeDeadline,
    log,
    limits: {
      files: SITEMAP_FILES_A_DAY,
      depth: SITEMAP_DEPTH,
      urls: Number.POSITIVE_INFINITY,
      perFile: MAX_SITEMAP_URLS,
      ...options.limits,
    },
    atLimit: "pause",
    save: (pages) =>
      saveSitemapPages(
        db,
        projectId,
        settings,
        progress.started,
        pages,
        "replace",
        progress.deferred?.map(normalFileUrl),
      ),
    addParents: (file, parents) => addSitemapParents(db, projectId, file, parents),
    hadPages: (url) => hadPages(db, projectId, url),
    goneReads: (url) => goneReads(db, projectId, url, now()),
    // A rule's file this read already reached (from robots.txt) isn't read
    // again; nor is another file of a bare name this read reached one of.
    laterFiles: (value, seen) => {
      if (value.includes("/")) {
        const url = ruleFileUrl(value, origin, []);
        return seen.has(url) ? [] : [{ url }];
      }
      for (const s of seen) if (s.endsWith(`/${value}`)) return [];
      const named = [
        ...new Set(known.filter((k) => !k.failed && k.url.endsWith(`/${value}`)).map((k) => k.url)),
      ];
      const urls = named.length ? named : [ruleFileUrl(value, origin, knownUrls)];
      const root = ruleFileUrl(value, origin, []);
      return [
        ...urls.map((url) => ({ url })),
        ...(urls.includes(root) ? [] : [{ url: root, guess: true }]),
      ];
    },
    walked: files,
  });
  if (walked.paused)
    progress.pausedUntil = new Date(Date.parse(progress.dayStarted) + DAY).toISOString();
  const done = walked.finished || walked.cut !== null;
  // Kept as read, so the next run finishes the indexes with files still to read.
  progress.files = Object.fromEntries(files.records);
  // Where the site points for sitemap files, so the next run may read files queued from there.
  progress.sources = site.sitemapSources();
  const saved = new Map([...files.records].map(([url, r]) => [url, { ...r }]));
  markPending(saved, walked.pending);
  // Pages leave the list only after a read of every file: none failed, none
  // left out at a limit or on another site, none still to read.
  const complete = walked.finished && !walked.cut && !progress.failed && !progress.incomplete;
  // Deferred slow-refresh files (> 24h) that robots.txt didn't reach keep their
  // pages untouched until their own interval elapses.
  const unreadDeferred = (progress.deferred ?? [])
    .map(normalFileUrl)
    .filter((u) => !files.seen.has(u));
  // A read to the end: each group whose files all read cleanly drops what
  // they no longer list. A file it didn't reach is listed nowhere now only
  // when nothing was left out on purpose and every file it read, read
  // cleanly (a file that failed may be an index listing it).
  const pruneFiles = new Map([...files.records].map(([url, r]) => [url, readCleanly(r)]));
  for (const url of unreadDeferred) pruneFiles.set(url, false);
  const prune: SitemapPrune | null = done
    ? {
        since: progress.started,
        files: pruneFiles,
        everyFile:
          unreadDeferred.length === 0 &&
          !progress.incomplete &&
          [...files.records.values()].every((r) => r.guess || readCleanly(r)),
      }
    : null;
  await db.transaction(async (tx) => {
    // A read with other page rules than the project's now saves no state, so
    // the read the re-count asked for (sitemaps_read_at null) still happens.
    await holdPageRules(tx, projectId, settings);
    // With the read's state, so a read that couldn't save it (and runs
    // again) doesn't count a file gone twice.
    await saveFileRecords(tx, projectId, saved, done ? now() : null, now());
    if (complete && unreadDeferred.length === 0) {
      await tx.execute(sql`
        update site_pages set in_sitemap = false
        where project_id = ${projectId} and in_sitemap
          and (sitemap_seen_at is null or sitemap_seen_at < ${progress.started}::timestamptz)`);
    } else if (complete && unreadDeferred.length > 0) {
      const keep = sql`array(select jsonb_array_elements_text(${JSON.stringify(unreadDeferred)}::jsonb))`;
      await tx.execute(sql`
        update site_pages set in_sitemap = false
        where project_id = ${projectId} and in_sitemap
          and not (sitemaps && ${keep})
          and (sitemap_seen_at is null or sitemap_seen_at < ${progress.started}::timestamptz)`);
      if (prune) await dropStaleFiles(tx, projectId, prune);
    } else if (prune) await dropStaleFiles(tx, projectId, prune);
    // Done (even with a broken file): the next read is a day later, so a
    // broken sitemap isn't fetched every few minutes.
    await tx.execute(sql`
      insert into site_reader_state (project_id, sitemaps_read_at, sitemap_progress)
      values (${projectId}, ${done ? now().toISOString() : null}::timestamptz, ${done ? null : JSON.stringify(progress)}::jsonb)
      on conflict (project_id) do update set
        sitemaps_read_at = coalesce(excluded.sitemaps_read_at, site_reader_state.sitemaps_read_at),
        sitemap_progress = excluded.sitemap_progress, updated_at = now()`);
  });
  return {
    pages: walked.pages,
    complete,
    stopped: walked.stopped,
    prune,
  };
}

/** Limits for reading one sitemap rule's file now (a preview, or a rule just saved). */
export const FILE_READ_LIMITS = {
  /** Sitemap files: the file and, for an index, its files. */
  files: 50,
  /** An index's files, and their files: no deeper. */
  depth: 2,
  /** Pages recorded in all. */
  urls: 50_000,
};

export interface SitemapFileResult {
  /** The rule's value, as asked. */
  file: string;
  /** The address read; null when it couldn't be worked out. */
  url: string | null;
  /**
   * `read`: read in full. `partial`: stopped at a limit or out of time.
   * `failed`: couldn't be read. `blocked`: robots.txt asks Pragnatics not to
   * read it. `elsewhere`: on another site, never requested.
   */
  status: "read" | "partial" | "failed" | "blocked" | "elsewhere";
  /** Pages recorded from it. */
  pages: number;
  /** Sitemap files read (more than 1 for an index). */
  files: number;
  /** Why it is partial or wasn't read. */
  reason?: string;
  /** True on a forced reload when removed pages couldn't be pruned yet (daily read in progress). */
  pruneSkipped?: boolean;
}

export interface SitemapFilesResult {
  /** `busy`: another run is reading the site. `skipped`: it can't be read (see `reason`). */
  status: "done" | "busy" | "skipped";
  reason?: string;
  files: SitemapFileResult[];
}

/** Max sitemap files fetched in a single fast-refresh (< 24h) pass so hourly indexes can't flood a site. */
const FAST_REFRESH_MAX_FILES = 50;

/**
 * Reads sitemap rules with a faster refresh interval (< 24h) that are due
 * between daily reads (or while a multi-day read is paused), updating their
 * pages and returning a partial prune (when no multi-day read is active) so
 * removed pages leave their groups too without affecting other sitemaps.
 */
async function readDueSitemapRules(
  db: Db,
  projectId: string,
  settings: Settings,
  origin: string,
  site: Session,
  options: {
    log: (m: string) => void;
    now: () => Date;
    limits?: Partial<WalkLimits>;
    activeProgress?: Progress | null;
  },
): Promise<{ pages: number; stopped: string | null; prune: SitemapPrune | null } | null> {
  const fast = (await ruleSchedules(db, projectId)).filter(
    (s) => s.refreshHours < DEFAULT_SITEMAP_REFRESH_HOURS,
  );
  if (!fast.length) return null;
  const { log, now, activeProgress } = options;
  if (activeProgress?.sources) site.allowSources(activeProgress.sources);
  try {
    await site.allowFromHosts();
  } catch (error) {
    if (!(error instanceof OutOfTime || error instanceof StopReading)) throw error;
  }
  const known = fast.some((s) => !s.value.includes("/"))
    ? [
        ...(await knownFiles(db, projectId)).map((k) => k.url),
        ...site.robotsSitemaps().map(normalFileUrl),
      ]
    : [];
  const timestamps = await fileTimestamps(db, projectId);
  const dueUrls: string[] = [];
  const seenUrl = new Set<string>();
  for (const s of fast) {
    const url = ruleFileUrl(s.value, origin, known);
    if (seenUrl.has(url) || !site.sitemapAllowed(url)) continue;
    const ts = timestamps.get(url);
    if (ts?.lastAttemptAt && now().getTime() - ts.lastAttemptAt < s.refreshHours * HOUR) continue;
    seenUrl.add(url);
    dueUrls.push(url);
  }
  if (!dueUrls.length) return null;

  const seenAt = activeProgress?.started ?? now().toISOString();
  const seenInActive = new Set((activeProgress?.seen ?? []).map(normalFileUrl));
  const activeDeferred = activeProgress?.deferred?.map(normalFileUrl);
  const walked: Walked = { seen: new Set(), records: new Map() };
  let totalPages = 0;
  let stopped: string | null = null;
  let filesLeft = Math.min(FAST_REFRESH_MAX_FILES, options.limits?.files ?? FAST_REFRESH_MAX_FILES);
  for (const url of dueUrls) {
    if (!site.timeLeft() || filesLeft <= 0) break;
    if (walked.seen.has(url)) continue;
    // If the active multi-day read already read this file before pausing, Day 2
    // won't read it again: use `replace` at `seenAt` (preserving deferred files)
    // so new entries in this file get `seenAt` and merge cleanly on Day 2.
    // Otherwise Day 2 will still read this file: use `add-paused` so untouched
    // pages keep their pre-read `seen_at` and Day 2 drops stale files.
    const mode = activeProgress ? (seenInActive.has(url) ? "replace" : "add-paused") : "add";
    const progress: Progress = {
      version: SITEMAP_PROGRESS_VERSION,
      started: seenAt,
      queue: [{ url, depth: 0 }],
      seen: [],
      failed: false,
    };
    const walk = await walkSitemaps(progress, {
      settings,
      allowed: site.sitemapAllowed,
      get: site.get,
      lastError: site.lastError,
      timeLeft: site.timeLeft,
      beforeDeadline: site.beforeDeadline,
      log,
      limits: {
        depth: SITEMAP_DEPTH,
        urls: Number.POSITIVE_INFINITY,
        perFile: MAX_SITEMAP_URLS,
        ...options.limits,
        files: filesLeft,
      },
      atLimit: "cut",
      save: async (pages) => {
        await saveSitemapPages(
          db,
          projectId,
          settings,
          seenAt,
          pages,
          mode,
          mode === "replace" ? activeDeferred : undefined,
        );
        totalPages += pages.size;
      },
      addParents: (file, parents) => addSitemapParents(db, projectId, file, parents),
      hadPages: (file) => hadPages(db, projectId, file),
      walked,
    });
    filesLeft -= walk.files;
    markPending(walked.records, walk.pending);
    if (walk.stopped) {
      stopped = walk.stopped;
      break;
    }
  }
  const pruneFiles = new Map([...walked.records].map(([url, r]) => [url, readCleanly(r)]));
  const hasClean = !activeProgress && [...pruneFiles.values()].some(Boolean);
  const prune: SitemapPrune | null = hasClean
    ? { since: seenAt, files: pruneFiles, everyFile: false }
    : null;
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    await saveFileRecords(tx, projectId, walked.records, null, now());
    await answeredSince(tx, projectId, walked.records);
    if (prune) await dropStaleFiles(tx, projectId, prune);
  });
  return { pages: totalPages, stopped, prune };
}

/**
 * Reads the sitemap files of sitemap rules now, for a preview or a rule just
 * saved, with the reader's own rules: only the project's hostnames,
 * robots.txt first, paced, size and time limits, and an index followed only
 * below the file (FILE_READ_LIMITS). Pages are recorded as the daily read
 * records them, then added to the groups, so saved groups count them at
 * once; nothing is taken away unless `prune` is set (manual reload). Holds the
 * site's claim, so it never runs with another read of the site.
 */
export async function readSitemapFiles(
  db: Db,
  projectId: string,
  files: string[],
  options: ReadOptions & {
    /** Pages recorded so far from a file, as the read goes. */
    onProgress?: (file: string, pages: number) => void;
    limits?: Partial<typeof FILE_READ_LIMITS>;
    /** Manual reload: drop pages removed from files that read cleanly (all or only named values). */
    prune?: boolean | readonly string[];
  },
): Promise<SitemapFilesResult> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const limits = { ...FILE_READ_LIMITS, ...options.limits };
  const results: SitemapFileResult[] = files.map((file) => ({
    file,
    url: null,
    status: "failed",
    pages: 0,
    files: 0,
  }));
  const rules = await projectPageRules(db, projectId);
  if (!options.origin && !siteOrigin(rules))
    return {
      status: "skipped",
      reason:
        "the project's page rules have no hostnames (they come from its primary analytics connector)",
      files: results,
    };
  if (!(await claim(db, projectId, options.deadline, now)))
    return { status: "busy", reason: "Another run is reading this site", files: results };
  const [state] = await db
    .select()
    .from(schema.siteReaderState)
    .where(eq(schema.siteReaderState.projectId, projectId));
  const site = session(db, projectId, rules, state, options, now);
  const { timeLeft } = site;
  /** Every file this read fetches, once, whichever rule's file led to it. */
  const walked: Walked = { seen: new Set(), records: new Map() };
  let recordsSaved = false;
  try {
    let origin: string;
    try {
      origin = await site.start();
    } catch (error) {
      if (error instanceof OutOfTime)
        return {
          status: "skipped",
          reason: "the site asks for a wait between requests that goes past the time left",
          files: results,
        };
      if (!(error instanceof StopReading)) throw error;
      return { status: "skipped", reason: error.message, files: results };
    }
    site.allowSitemapsFrom(await connectorSitemaps(db, projectId));
    // Every hostname's robots.txt (kept a day): a file it points to
    // elsewhere may be reached through the rule's index.
    try {
      await site.allowFromHosts();
    } catch (error) {
      if (!(error instanceof OutOfTime || error instanceof StopReading)) throw error;
    }
    const robotsFiles = site.robotsSitemaps();
    // Recorded as seen by a full read still going on, so it keeps these pages
    // (an older reader's progress is started over, so it isn't one).
    const activeProgress = currentProgress(state?.sitemapProgress);
    const pruneAll = options.prune === true;
    const pruneWanted = Array.isArray(options.prune)
      ? new Set(options.prune.map(sitemapRuleValue))
      : null;
    const isForced = (file: string) =>
      pruneAll || (pruneWanted ? pruneWanted.has(sitemapRuleValue(file)) : false);
    const canPrune = Boolean(
      (pruneAll || (pruneWanted && pruneWanted.size > 0)) && !activeProgress,
    );
    const seenAt = activeProgress?.started ?? now().toISOString();
    const seenInActive = new Set((activeProgress?.seen ?? []).map(normalFileUrl));
    const activeDeferred = activeProgress?.deferred?.map(normalFileUrl);
    const forcedWalked = new Set<string>();
    // A bare file name: a file read before (as ruleFileUrls finds it), else one robots.txt lists.
    const known = [
      ...(await knownFiles(db, projectId)).map((k) => k.url),
      ...robotsFiles.map(normalFileUrl),
    ];
    /** Each address is read once, however many values name it. */
    const byUrl = new Map<string, SitemapFileResult>();
    for (const result of results) {
      const url = ruleFileUrl(result.file, origin, known);
      result.url = url;
      const forced = isForced(result.file);
      // Read already (files are read one after another): the same answer.
      const same = byUrl.get(url);
      if (same) {
        Object.assign(result, { ...same, file: result.file });
        if (forced) {
          forcedWalked.add(url);
          if (!canPrune && result.status === "read") result.pruneSkipped = true;
        }
        continue;
      }
      byUrl.set(url, result);
      if (!site.sitemapAllowed(url)) {
        result.status = "elsewhere";
        result.reason = `it is on another site (${(() => {
          try {
            return new URL(url).host;
          } catch {
            return url;
          }
        })()})`;
        continue;
      }
      // Read in this read already, below another rule's index file: as it went.
      const before = walked.seen.has(url) ? walked.records.get(url) : undefined;
      if (walked.seen.has(url)) {
        result.files = 1;
        result.pages = before?.pages ?? 0;
        result.status =
          before?.status === "ok" ? "read" : before?.status === "partial" ? "partial" : "failed";
        if (before?.error) result.reason = before.error;
        if (forced) {
          forcedWalked.add(url);
          if (!canPrune && result.status === "read") result.pruneSkipped = true;
        }
        continue;
      }
      if (!timeLeft()) {
        result.reason = "out of time before it was read";
        continue;
      }
      const progress: Progress = {
        version: SITEMAP_PROGRESS_VERSION,
        started: seenAt,
        queue: [{ url, depth: 0 }],
        seen: [],
        failed: false,
      };
      const saveMode = activeProgress ? (seenInActive.has(url) ? "replace" : "add-paused") : "add";
      const seenBefore = new Set(walked.seen);
      try {
        const walk = await walkSitemaps(progress, {
          settings: rules,
          allowed: site.sitemapAllowed,
          get: site.get,
          lastError: site.lastError,
          timeLeft,
          beforeDeadline: site.beforeDeadline,
          log,
          limits: { perFile: MAX_SITEMAP_URLS, ...limits },
          atLimit: "cut",
          save: async (pages) => {
            await saveSitemapPages(
              db,
              projectId,
              rules,
              seenAt,
              pages,
              saveMode,
              saveMode === "replace" ? activeDeferred : undefined,
            );
            result.pages += pages.size;
            options.onProgress?.(result.file, result.pages);
          },
          addParents: (file, parents) => addSitemapParents(db, projectId, file, parents),
          hadPages: (file) => hadPages(db, projectId, file),
          walked,
        });
        // Not read again later: an index with files left is partial now.
        markPending(walked.records, walk.pending);
        if (forced) {
          for (const u of walked.seen) if (!seenBefore.has(u)) forcedWalked.add(u);
        }
        result.files = walk.files;
        if (walk.stopped) throw new StopReading(walk.stopped);
        if (walk.files === 0 && !walk.firstFailure && !walk.finished)
          result.reason = "out of time before it was read";
        else if (walk.files === 0) {
          const why = walk.firstFailure ?? site.lastError() ?? "no response";
          result.status = /robots\.txt/.test(why) ? "blocked" : "failed";
          result.reason = why;
        } else if (walk.cut === "files")
          Object.assign(result, {
            status: "partial",
            reason: `only its first ${limits.files} sitemap files are read now`,
          });
        else if (walk.cut === "urls")
          Object.assign(result, {
            status: "partial",
            reason: `only its first ${limits.urls} pages are read now`,
          });
        else if (!walk.finished)
          Object.assign(result, { status: "partial", reason: "out of time" });
        else if (walk.deep)
          Object.assign(result, {
            status: "partial",
            reason: `only sitemap files up to ${limits.depth} ${limits.depth === 1 ? "level" : "levels"} below it are read now`,
          });
        else if (progress.failed)
          Object.assign(result, {
            status: "partial",
            reason: "some of its sitemap files couldn't be read",
          });
        else if (walk.elsewhere)
          Object.assign(result, { status: "partial", reason: LISTS_ELSEWHERE });
        else {
          result.status = "read";
          if (forced && !canPrune) result.pruneSkipped = true;
        }
      } catch (error) {
        // The site is failing, or the page rules changed meanwhile: don't
        // try the other files now.
        if (!(error instanceof StopReading || error instanceof PageRulesChanged)) throw error;
        result.reason = error.message;
        break;
      }
    }
    // On manual reload (prune), drop stale entries only for the forced files
    // that read cleanly BEFORE recounting pages and applying groups so removed
    // pages disappear at once without touching non-forced files in the batch.
    const pruneFiles = new Map(
      [...walked.records].map(([url, r]) => [url, forcedWalked.has(url) && readCleanly(r)]),
    );
    const reloadPrune: SitemapPrune | null =
      canPrune && [...pruneFiles.values()].some(Boolean)
        ? { since: seenAt, files: pruneFiles, everyFile: false }
        : null;
    if (reloadPrune) {
      await db.transaction(async (tx) => {
        await holdPageRules(tx, projectId, rules);
        await saveFileRecords(tx, projectId, walked.records);
        await answeredSince(tx, projectId, walked.records);
        await dropStaleFiles(tx, projectId, reloadPrune);
      });
      recordsSaved = true;
    }
    // Each file's pages, once each: with files below it read for an earlier
    // rule (reached again), and a page two of its files list counted once.
    const read = results.filter((r) => r.url && (r.status === "read" || r.status === "partial"));
    if (read.length) {
      const counts = await db.execute<{ url: string; pages: number }>(sql`
        select x.url, count(s.page_key)::int as pages
        from jsonb_array_elements_text(${JSON.stringify([...new Set(read.map((r) => r.url))])}::jsonb) x(url)
        left join site_pages s on s.project_id = ${projectId} and s.in_sitemap and x.url = any(s.sitemaps)
        group by x.url`);
      const pages = new Map(counts.map((c) => [c.url, c.pages]));
      for (const r of read) r.pages = pages.get(r.url as string) ?? r.pages;
    }
    // The groups whose sitemap rules name a file this read reached take its
    // pages (only those groups: other groups' pages didn't change).
    const groupRules = await db.execute<{ group_id: string; value: string }>(sql`
      select distinct r.group_id, r.value from page_group_rules r
      join page_groups g on g.id = r.group_id and g.project_id = ${projectId}
      where r.kind = 'sitemap'`);
    const reached = [...walked.seen];
    const groups = new Set(
      groupRules
        .filter((r) => reached.some((f) => sitemapFileNamed(f, r.value)))
        .map((r) => r.group_id),
    );
    await applyGroups(
      db,
      projectId,
      [],
      { groups: [...groups] },
      reloadPrune ? { prune: PRUNE_SITEMAP_MEMBERS ? reloadPrune : null, log } : {},
    ).catch((error) => log(`Site reader: could not update group pages (${queryError(error)})`));
    return { status: "done", files: results };
  } finally {
    if (!recordsSaved) {
      await db
        .transaction(async (tx) => {
          await saveFileRecords(tx, projectId, walked.records);
          await answeredSince(tx, projectId, walked.records);
        })
        .catch((error) =>
          log(
            `Site reader: could not save how sitemap files were read (${(error as Error).message})`,
          ),
        );
    }
    // The daily read's last problem stays as it is.
    await site.close(undefined);
  }
}

/** applyGroups with the project's own breadcrumb levels. */
export async function applyProjectGroups(db: Db, projectId: string) {
  const [project] = await db
    .select({ levels: schema.projects.breadcrumbLevels })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  return applyGroups(
    db,
    projectId,
    (project?.levels ?? []).filter((l) => l >= 1),
  );
}

/**
 * Reads one page: its HTTP status, where it redirects, and its breadcrumbs.
 * Sitemap pages follow redirects; old URLs (`oldUrlsOf`: the pageviews'
 * connector they come from) record the redirect target. A read that fails
 * (no answer, a server error, 429) keeps what an earlier read found and
 * counts a failure, so the page is tried again later (dueForReading). False
 * when the site's wait goes past the deadline, so nothing was asked.
 */
async function readPage(
  db: Db,
  projectId: string,
  settings: Settings,
  page: { page_key: string; url: string },
  get: Get,
  now: () => Date,
  oldUrlsOf?: string,
) {
  const follow = oldUrlsOf === undefined;
  let breadcrumbs: string[] | null = null;
  let redirectTo: string | null = null;
  /** Links to the site's own pages (page keys); none for a redirect or an error. */
  let links: PageLinkKeys = { keys: [], leftOut: 0 };
  const response = await get(page.url, follow, MAX_PAGE_BYTES);
  if (response?.status === NOT_NOW) return false;
  // -1: robots.txt asks Pragnatics not to read it.
  const status = response?.status ?? null;
  const failed = status === null || status >= 500 || status === 429;
  if (response && !failed) {
    // Followed redirects end on another page; others report where they point.
    const target =
      response.finalUrl !== page.url
        ? response.finalUrl
        : response.status >= 300 && response.status < 400
          ? response.location
          : null;
    if (target) {
      const key = keyFor(target, settings);
      if (key && key !== page.page_key) redirectTo = key;
    }
    if (response.body) breadcrumbs = parseBreadcrumbs(response.body);
    // The page's own links: only when it answered itself (2xx, no redirect
    // followed), so a redirect target's links are never this page's.
    if (response.body && !target && response.status >= 200 && response.status < 300)
      links = linkKeys(response.body, response.finalUrl, settings, page.page_key);
  }
  const crumbs = breadcrumbs
    ? `{${breadcrumbs.map((b) => `"${b.replace(/["\\]/g, "\\$&")}"`).join(",")}}`
    : null;
  const at = now().toISOString();
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    // The key was read a moment ago from site pages or pageviews: written
    // only while it is still there, so a key a re-count moved meanwhile is
    // never stored again (the next read finds the new one).
    if (oldUrlsOf === undefined)
      await tx.execute(sql`
        update site_pages set read_at = ${at}::timestamptz,
          ${
            failed
              ? sql`read_failures = read_failures + 1, status = coalesce(status, ${status})`
              : sql`read_failures = 0, status = ${status},
          breadcrumbs = coalesce(${crumbs}::text[], breadcrumbs), redirect_to = ${redirectTo}`
          }
        where project_id = ${projectId} and page_key = ${page.page_key}`);
    else
      await tx.execute(sql`
        insert into site_pages (project_id, page_key, url, read_at, status, breadcrumbs, redirect_to, read_failures)
        select ${projectId}, ${page.page_key}, ${page.url}, ${at}::timestamptz, ${status}, ${crumbs}::text[], ${redirectTo}, ${failed ? 1 : 0}
        where ${hasTraffic(oldUrlsOf, page.page_key)}
        on conflict (project_id, page_key) do update set read_at = excluded.read_at,
          ${
            failed
              ? sql`read_failures = site_pages.read_failures + 1,
          status = coalesce(site_pages.status, excluded.status)`
              : sql`read_failures = 0, status = excluded.status,
          breadcrumbs = coalesce(excluded.breadcrumbs, site_pages.breadcrumbs), redirect_to = excluded.redirect_to`
          }`);
    // A read that answered replaces the page's links (none for a redirect or an
    // error); a failed read keeps what an earlier read found. Only for a row
    // written just now (an old URL is written only while it has traffic).
    if (!failed) await saveLinks(tx, projectId, page.page_key, links, at);
  });
  return true;
}

/** A page's links to the site's own pages to save, and how many it had that can't be. */
export interface PageLinkKeys {
  keys: string[];
  /** Internal links found but not kept: a key too long (LINK_KEY_BYTES), or past MAX_PAGE_LINKS. */
  leftOut: number;
}

/**
 * The longest page key kept in site_links, in bytes: both keys of a link and
 * the project ID go in one index entry, which Postgres caps at 2,704 bytes.
 * A longer key (a page key is a whole address's path and query) is left out
 * and counted, never written (that would fail the page's whole read).
 */
export const LINK_KEY_BYTES = 1000;

const tooLong = (key: string) => Buffer.byteLength(key, "utf8") > LINK_KEY_BYTES;

/**
 * The page keys a page links to on the site's own hostnames (keyFor: other
 * sites have none), each once, without the page itself: the first
 * MAX_PAGE_LINKS of them that fit an index (LINK_KEY_BYTES). The rest are
 * counted in `leftOut`, and so are all of them when the page's own key is too
 * long to keep.
 */
export function linkKeys(
  html: string,
  pageUrl: string,
  settings: Settings,
  self: string,
): PageLinkKeys {
  const internal = new Set<string>();
  for (const url of parseLinks(html, pageUrl)) {
    const key = keyFor(url, settings);
    if (key && key !== self) internal.add(key);
  }
  if (tooLong(self)) return { keys: [], leftOut: internal.size };
  const keys: string[] = [];
  let leftOut = 0;
  for (const key of internal)
    if (keys.length >= MAX_PAGE_LINKS || tooLong(key)) leftOut++;
    else keys.push(key);
  return { keys, leftOut };
}

/**
 * Replaces a page's links (site_links) and marks them saved, with how many
 * were left out, when its row was read at `at`. The links are written in a
 * savepoint: if writing them fails, the page's read still counts, its old
 * links go and every link it has is counted as left out (coverage says links
 * are incomplete), so one bad link never stops a run or blocks the page.
 */
async function saveLinks(
  tx: Pick<Database, "execute" | "transaction">,
  projectId: string,
  pageKey: string,
  links: PageLinkKeys,
  at: string,
) {
  const [row] = await tx.execute<{ n: number }>(sql`
    update site_pages set links_read_at = ${at}::timestamptz, links_left_out = ${links.leftOut}
    where project_id = ${projectId} and page_key = ${pageKey} and read_at = ${at}::timestamptz
    returning 1 as n`);
  if (!row) return;
  const clear = sql`delete from site_links where project_id = ${projectId} and from_key = ${pageKey}`;
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(clear);
      if (links.keys.length)
        await sp.execute(sql`
          insert into site_links (project_id, from_key, to_key)
          select ${projectId}::uuid, ${pageKey}, k
          from jsonb_array_elements_text(${JSON.stringify(links.keys)}::jsonb) as k
          on conflict do nothing`);
    });
  } catch {
    await tx.execute(clear);
    await tx.execute(sql`
      update site_pages set links_left_out = ${links.keys.length + links.leftOut}
      where project_id = ${projectId} and page_key = ${pageKey}`);
  }
}

/**
 * Old URLs whose new page matches a group's include path rule, and no
 * exclude rule of that group, join the group (`redirect`). Matched here with
 * the same test as the SQL (ruleMatches in @pragnatics/db), so it scales with many
 * rules: `starts_with` rules are found by the new page's prefixes (`/a/b`
 * has ``, `/a` and `/a/b`), the other kinds are tried on every new page.
 */
async function addRedirectsByRule(db: Pick<Database, "execute">, projectId: string) {
  const rules = await db.execute<{ group_id: string; kind: string; value: string }>(sql`
    select r.group_id, r.kind, r.value from page_group_rules r
    join page_groups g on g.id = r.group_id and g.project_id = ${projectId}
    where ${isIncludeRule("r")} or ${isExcludeRule("r")}`);
  const include = rules.filter((r) => ruleTest(r.kind)?.exclude === false);
  if (!include.length) return 0;
  const excludes = new Map<string, { kind: string; value: string }[]>();
  for (const r of rules) {
    if (!ruleTest(r.kind)?.exclude) continue;
    let list = excludes.get(r.group_id);
    if (!list) {
      list = [];
      excludes.set(r.group_id, list);
    }
    list.push(r);
  }
  const byPrefix = new Map<string, typeof include>();
  const others: typeof include = [];
  for (const r of include)
    if (r.kind === "starts_with") {
      const at = r.value.replace(/\/+$/, "");
      let list = byPrefix.get(at);
      if (!list) {
        list = [];
        byPrefix.set(at, list);
      }
      list.push(r);
    } else others.push(r);
  const pages = await db.execute<{ page_key: string; redirect_to: string }>(sql`
    select page_key, redirect_to from site_pages
    where project_id = ${projectId} and redirect_to is not null`);
  const pairs = new Map<string, { group_id: string; page_key: string }>();
  for (const { page_key, redirect_to: to } of pages) {
    const prefixes = new Set([to.replace(/\/+$/, "")]);
    for (let i = to.indexOf("/"); i >= 0; i = to.indexOf("/", i + 1)) prefixes.add(to.slice(0, i));
    const candidates = [...[...prefixes].flatMap((p) => byPrefix.get(p) ?? []), ...others];
    for (const r of candidates) {
      if (pairs.has(`${r.group_id} ${page_key}`) || !ruleMatches(r, to)) continue;
      if ((excludes.get(r.group_id) ?? []).some((x) => ruleMatches(x, to))) continue;
      pairs.set(`${r.group_id} ${page_key}`, { group_id: r.group_id, page_key });
    }
  }
  const rows = [...pairs.values()];
  let added = 0;
  for (let i = 0; i < rows.length; i += 5000) {
    const inserted = await db.execute(sql`
      insert into page_group_pages (group_id, page_key, source)
      select x.group_id, x.page_key, 'redirect'
      from jsonb_to_recordset(${JSON.stringify(rows.slice(i, i + 5000))}::jsonb) x(group_id uuid, page_key text)
      on conflict do nothing returning 1`);
    added += inserted.length;
  }
  return added;
}

/**
 * Whether a sitemap read takes pages a group's sitemap no longer lists out of
 * that group. On: a group built from a sitemap follows that sitemap, so a
 * page that leaves the sitemap leaves the group (with its past views), and
 * rejoins if it comes back. Each group on its own (SitemapPrune): only pages
 * that joined from the sitemap, and old URLs that joined through them; pages
 * added by hand, an import or a breadcrumb stay.
 */
export const PRUNE_SITEMAP_MEMBERS = true;

/**
 * What a daily sitemap read that went to the end lets groups drop.
 * `since`: when the read started (site_pages.sitemap_seen_at of the pages
 * it listed). `files`: each sitemap file it read, and whether it read
 * cleanly (readCleanly: in full, with every file below it, or gone for good).
 * `everyFile`: nothing was left unread on purpose (no limit, no file too
 * deep or on another site, every hostname's robots.txt read) and every file
 * read, read cleanly (one that failed may be an index that lists it), so a
 * file the read didn't reach is listed nowhere now.
 *
 * A group drops pages only when every file its sitemap rules name was read
 * cleanly in it (for a rule naming a bare file name, every file of that
 * name: the ones read, and the ones its pages came from, which with
 * `everyFile` may also be files no longer listed anywhere). A file below an
 * index that failed, was cut, left out at a limit, too deep, on another
 * site or not read makes the index partial, so it holds back only the
 * groups whose rules lead to it.
 */
export type SitemapPrune = { since: string; files: Map<string, boolean>; everyFile: boolean };

/**
 * Whether `prune`'s read lets groups drop what a file no longer lists: read
 * cleanly in it, or not reached with `everyFile` (listed nowhere now).
 * groupsToPrune and dropStaleFiles both judge files by this, so a page a
 * group drops is never taken back through a file it still has.
 */
function cleanIn(prune: SitemapPrune) {
  const ok = new Map([...prune.files].map(([f, clean]) => [normalFileUrl(f), clean]));
  return (file: string) => ok.get(normalFileUrl(file)) ?? prune.everyFile;
}

/**
 * Turns what was read into group pages: pages in a group's sitemap, a group
 * for each breadcrumb name at the chosen levels, and old URLs into the groups
 * of the page they redirect to (up to three redirects in a row). Pages are
 * only added, except with `prune`.
 *
 * `only`: just these groups' sitemap pages, and old URLs into them (a
 * sitemap rule just saved, its file just read, or a manual reload), not the
 * whole project: with many groups on one big sitemap, the whole project is
 * millions of rows. Prunes only when `options.prune` is passed.
 *
 * `prune` (a daily read that went to the end, while PRUNE_SITEMAP_MEMBERS is
 * on): in each group whose sitemap files all read cleanly (SitemapPrune), a
 * page that joined from its sitemap (`sitemap`) that this read didn't find
 * in any of those files leaves the group; then an old URL that joined
 * through a page it redirects to (`redirect`, up to three redirects in a row)
 * leaves when that page is no longer in the group (listed, or taken by an
 * include rule). Pages that joined another way (by hand, an import, a
 * breadcrumb) stay.
 */
export async function applyGroups(
  db: Db,
  projectId: string,
  levels: number[],
  only?: { groups: string[] },
  options: GroupOptions = {},
) {
  if (only && !only.groups.length) return 0;
  // One transaction under the page rules (shared): never at the same time as
  // a re-count rebuilds the project's keys, so no key it moved is copied back.
  return db.transaction(async (tx) => {
    await lockPageRules(tx, [projectId], "shared");
    return addGroupPages(tx, projectId, levels, only, options);
  });
}

/** Why a query failed: the database's own message, not the query. */
const queryError = (error: unknown) =>
  error instanceof Error && error.cause instanceof Error
    ? error.cause.message
    : String((error as Error)?.message ?? error);

/** applyGroups' options. `log`: where a prune that failed is told. */
type GroupOptions = { prune?: SitemapPrune | null; log?: (m: string) => void };

/**
 * The groups that may drop pages after `prune`'s read: every file their
 * sitemap rules name (read in it, or that their pages came from) lets them
 * (cleanIn). `filesOf`: each rule value's files on recorded pages.
 */
function groupsToPrune(
  rules: { group_id: string; value: string }[],
  filesOf: Map<string, string[]>,
  prune: SitemapPrune,
) {
  // Each file read and each value spelled once (sitemapFileNamed), as a
  // big site's read has many files and a project maybe many rules.
  const read = [...prune.files.keys()].map(normalFileUrl);
  const clean = cleanIn(prune);
  const cleanValue = new Map<string, boolean>();
  for (const value of new Set(rules.map((r) => r.value))) {
    const v = sitemapRuleValue(value);
    const named = read.filter((url) => url === v || url.endsWith(`/${v}`));
    const fromPages = filesOf.get(value) ?? [];
    cleanValue.set(
      value,
      (named.length > 0 || fromPages.length > 0) && named.every(clean) && fromPages.every(clean),
    );
  }
  const cleanGroup = new Map<string, boolean>();
  for (const { group_id, value } of rules)
    cleanGroup.set(group_id, (cleanGroup.get(group_id) ?? true) && cleanValue.get(value) === true);
  return [...cleanGroup].filter(([, ok]) => ok).map(([id]) => id);
}

/**
 * Takes out of `groups` (each read cleanly: groupsToPrune) the `sitemap`
 * pages none of the group's files (`matched`: its rules' files on recorded
 * pages) listed in the read that began at `since`, then the old URLs that
 * joined through them.
 */
async function pruneGroups(
  db: Pick<Database, "execute">,
  projectId: string,
  groups: string[],
  { matched, since }: { matched: { group_id: string; f: string }[]; since: string },
) {
  if (!groups.length) return;
  const ids = `{${groups.join(",")}}`;
  const pruned = new Set(groups);
  // A page stays while a file of its group's rules listed it in this read
  // (sitemap_seen_at: pages it didn't list keep an older one). Set-based,
  // like the insert above: the pages that stay (`keep`, joined to the
  // groups' files by hash) are built once, then the members not in it go
  // (an anti-join), so the time grows with pages and members, not members
  // times files. A group with no files left loses every sitemap page.
  await db.execute(sql`
    with m as materialized (
      select distinct * from jsonb_to_recordset(${JSON.stringify(
        matched.filter((x) => pruned.has(x.group_id)),
      )}::jsonb) m(group_id uuid, f text)
    ),
    keep as materialized (
      select m.group_id, s.page_key
      from site_pages s cross join lateral unnest(s.sitemaps) sf(f) join m on m.f = sf.f
      where s.project_id = ${projectId} and s.in_sitemap and s.sitemap_seen_at >= ${since}::timestamptz
    )
    delete from page_group_pages p
    where p.group_id = any(${ids}::uuid[]) and p.source = 'sitemap'
      and not exists (select 1 from keep k where k.group_id = p.group_id and k.page_key = p.page_key)`);
  // Old URLs whose new page left: they joined through it (up to three
  // redirects in a row, as they are added). One whose new page is still
  // in the group (listed some way, or taken by an include rule) stays,
  // as does one whose new page isn't known (added by hand as a redirect).
  for (let hop = 0; hop < 3; hop++) {
    const gone = await db.execute(sql`
      delete from page_group_pages p
      using site_pages s
      where p.source = 'redirect' and p.group_id = any(${ids}::uuid[])
        and s.project_id = ${projectId} and s.page_key = p.page_key and s.redirect_to is not null
        and not exists (select 1 from page_group_pages t
          where t.group_id = p.group_id and t.page_key = s.redirect_to)
        and not exists (select 1 from page_group_rules r
          where r.group_id = p.group_id and ${isIncludeRule("r")} and ${ruleMatchSql(sql.raw("s.redirect_to"), "r")})
      returning 1`);
    if (!gone.length) break;
  }
}

/** applyGroups' work, in its transaction (with the prune after a daily read). */
async function addGroupPages(
  db: Pick<Database, "execute" | "transaction">,
  projectId: string,
  levels: number[],
  only: { groups: string[] } | undefined,
  options: GroupOptions,
) {
  let added = 0;
  const count = async (query: ReturnType<typeof sql>) => {
    const rows = await db.execute(query);
    added += rows.length;
  };
  if (only && !only.groups.length) return 0;
  const scoped = only ? sql`and g.id = any(${`{${only.groups.join(",")}}`}::uuid[])` : sql``;
  const sitemapRules = await db.execute<{ group_id: string; value: string }>(sql`
    select r.group_id, r.value from page_group_rules r
    join page_groups g on g.id = r.group_id and g.project_id = ${projectId} ${scoped}
    where r.kind = 'sitemap'`);
  // Rules are matched to the files the site's pages are in (few) in one
  // spelling (sitemapFilesNamed), so a rule stored in another spelling
  // (`https://SITE.com/x.xml`) or a file recorded in one by an older read
  // (`café.xml` unencoded) still matches; then pages are joined to those
  // files as stored. Set-based, so it scales with rules.
  const named = await sitemapFilesNamed(
    db,
    projectId,
    sitemapRules.map((r) => r.value),
  );
  const filesOf = new Map<string, string[]>();
  for (const n of named) filesOf.set(n.value, [...(filesOf.get(n.value) ?? []), n.file]);
  const matched = sitemapRules.flatMap((r) =>
    (filesOf.get(r.value) ?? []).map((f) => ({ group_id: r.group_id, f })),
  );
  if (matched.length)
    await count(sql`
      with m as (
        select distinct * from jsonb_to_recordset(${JSON.stringify(matched)}::jsonb) m(group_id uuid, f text)
      )
      insert into page_group_pages (group_id, page_key, source)
      select distinct m.group_id, s.page_key, 'sitemap'
      from site_pages s cross join lateral unnest(s.sitemaps) sf(f) join m on m.f = sf.f
      where s.project_id = ${projectId} and s.in_sitemap
        -- Most are there already: looked up, not inserted again (much faster).
        and not exists (select 1 from page_group_pages p
          where p.group_id = m.group_id and p.page_key = s.page_key and p.source = 'sitemap')
      on conflict do nothing returning 1`);
  // A prune that fails is told and undone (a savepoint); the pages added stay.
  const prune = options.prune;
  if (prune)
    await db
      .transaction((sp) =>
        pruneGroups(sp, projectId, groupsToPrune(sitemapRules, filesOf, prune), {
          matched,
          since: prune.since,
        }),
      )
      .catch((error) =>
        options.log?.(
          `Site reader: could not take pages that left their sitemap out of groups (${queryError(error)})`,
        ),
      );
  if (only) {
    // Old URLs into these groups through the pages they moved to.
    for (let hop = 0; hop < 3; hop++) {
      const before = added;
      await count(sql`
        insert into page_group_pages (group_id, page_key, source)
        select distinct gp.group_id, s.page_key, 'redirect'
        from site_pages s
        join page_group_pages gp on gp.page_key = s.redirect_to
          and gp.group_id = any(${`{${only.groups.join(",")}}`}::uuid[])
        where s.project_id = ${projectId} and s.redirect_to is not null
          and not ${excludedSql(sql.raw("s.redirect_to"), sql.raw("gp.group_id"))}
        on conflict do nothing returning 1`);
      if (added === before) break;
    }
    return added;
  }
  for (const level of levels) {
    await db.execute(sql`
      insert into page_groups (project_id, name, breadcrumb_level)
      select distinct ${projectId}::uuid, left(trim(s.breadcrumbs[${level}]), 200), ${level}::int
      from site_pages s where s.project_id = ${projectId} and coalesce(trim(s.breadcrumbs[${level}]), '') <> ''
        -- A name can't look like a group ID (filters take IDs and names).
        and left(trim(s.breadcrumbs[${level}]), 200) !~* ${UUID_LIKE.source}
      on conflict (project_id, name) do nothing`);
    await count(sql`
      insert into page_group_pages (group_id, page_key, source)
      select g.id, s.page_key, 'breadcrumb'
      from site_pages s join page_groups g on g.project_id = ${projectId}
        and g.name = left(trim(s.breadcrumbs[${level}]), 200)
      where s.project_id = ${projectId} and coalesce(trim(s.breadcrumbs[${level}]), '') <> ''
      on conflict do nothing returning 1`);
  }
  // Old URLs whose new page matches a group's path rule join that group, unless
  // an exclude rule of the group removes the new page (@pragnatics/db page-groups.ts).
  added += await addRedirectsByRule(db, projectId);
  for (let hop = 0; hop < 3; hop++) {
    const before = added;
    await count(sql`
      insert into page_group_pages (group_id, page_key, source)
      select distinct gp.group_id, s.page_key, 'redirect'
      from site_pages s
      join page_group_pages gp on gp.page_key = s.redirect_to
      join page_groups g on g.id = gp.group_id and g.project_id = ${projectId}
      where s.project_id = ${projectId} and s.redirect_to is not null
        and not ${excludedSql(sql.raw("s.redirect_to"), sql.raw("gp.group_id"))}
      on conflict do nothing returning 1`);
    if (added === before) break;
  }
  return added;
}

/** What the reader knows about a project's site, for status commands and the API. */
export async function siteStatus(db: Db, projectId: string, at = new Date()) {
  const [row] = await db.execute<{
    in_sitemap: number;
    read: number;
    waiting: number;
    failing: number;
    with_breadcrumbs: number;
    old_urls: number;
    redirects: number;
    blocked: number;
    sitemaps_read_at: string | null;
    /** A sitemap read that goes on over several days: when it goes on (the daily limit of files is reached). */
    sitemaps_paused_until: string | null;
    /** Sitemap files still to read in the read going on. */
    sitemap_files_queued: number | null;
    last_error: string | null;
    /** Seconds between requests the site asks for (robots.txt Crawl-delay). */
    crawl_delay: number | null;
    /** A quiet note for the app, such as "This site asks for a 30-second wait between requests, so pages are read slowly." */
    note: string | null;
    /** Sitemap files the site reader has read cleanly for this project, for the group picker. */
    sitemaps: { url: string; pages: number }[];
  }>(sql`
    select
      count(*) filter (where in_sitemap)::int as in_sitemap,
      count(*) filter (where in_sitemap and read_at is not null and read_failures = 0)::int as read,
      count(*) filter (where in_sitemap and ${dueForReading(at)})::int as waiting,
      count(*) filter (where read_failures > 0)::int as failing,
      count(*) filter (where breadcrumbs is not null)::int as with_breadcrumbs,
      count(*) filter (where not in_sitemap and read_at is not null)::int as old_urls,
      count(*) filter (where redirect_to is not null)::int as redirects,
      count(*) filter (where status = -1)::int as blocked,
      st.sitemaps_read_at, st.sitemap_progress ->> 'pausedUntil' as sitemaps_paused_until,
      jsonb_array_length(st.sitemap_progress -> 'queue') as sitemap_files_queued,
      st.last_error, st.crawl_delay, null as note, '[]'::jsonb as sitemaps
    from (select ${projectId}::uuid as project_id) p
    left join site_reader_state st on st.project_id = p.project_id
    left join site_pages s on s.project_id = p.project_id
    group by st.sitemaps_read_at, st.sitemap_progress, st.last_error, st.crawl_delay`);
  if (row) {
    row.note = crawlDelayNote(row.crawl_delay);
    const files = await db.execute<{ url: string; pages: number }>(sql`
      select url, pages::int as pages from site_sitemap_files
      where project_id = ${projectId} and status in ('ok', 'partial') and pages > 0 and gone_reads = 0
      order by url limit 200`);
    row.sitemaps = files.map((f) => ({ url: f.url, pages: Number(f.pages) }));
  }
  return row;
}

/** An HTML page, not a sitemap or feed (no urlset, sitemapindex, rss or feed root). */
function notSitemap(body: string): boolean {
  const text = body.replace(/^\uFEFF/, "").slice(0, 4096);
  return (
    /<html[\s>]|<!doctype html/i.test(text) &&
    !/<(?:[a-z0-9]+:)?(?:urlset|sitemapindex|rss|feed)[\s>]/i.test(text)
  );
}
