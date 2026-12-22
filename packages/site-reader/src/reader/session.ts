// The reader's way to one site: the claim, robots.txt, paced requests, the stop signals and the saved sitemap progress.

import type { schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { type Fetched, failureKind, politeFetcher } from "../fetcher.ts";
import { allowed, parseRobots, type Robots } from "../parse.ts";
import { bareHost, hostKey, normalFileUrl, originKey, privateHost } from "./addresses.ts";
import { MAX_FAILURES_IN_A_ROW, ROBOTS_FOR_MS } from "./limits.ts";
import type { Db, ReadOptions, Settings } from "./types.ts";

export class StopReading extends Error {}
/** The site's wait before the next request goes past the deadline: the run stops here and goes on later. */
export class OutOfTime extends Error {}

/** A request not sent because the site's wait goes past the deadline. */
export const NOT_NOW = -2;

/** What a read asks for: a page of the site, or a sitemap file (which may be elsewhere, when the site points there). */
type Kind = "page" | "sitemap";

export type Get = (
  url: string,
  follow: boolean,
  maxBytes: number,
  kind?: Kind,
) => Promise<Fetched | null>;

/**
 * Claims a project's site until the deadline (and 5 minutes more, in case a
 * run dies), so two runs never read one site at once. False when another run
 * holds it. The claim expires by itself.
 */
export async function claim(db: Db, projectId: string, deadline: Date, now: () => Date) {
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
export function session(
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

export type Progress = NonNullable<typeof schema.siteReaderState.$inferSelect.sitemapProgress>;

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

export type Session = ReturnType<typeof session>;
