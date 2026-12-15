// The server side of Pragnatics' tag (docs/script-tracker.md, section 11):
// turns checked hits into raw rows. For each hit it works out, in memory,
// the visitor ID (a hash with the connector's salt), the visit (a new one
// after 30 minutes without activity), browser, OS and device, and country,
// region and city; the IP address and user agent are then thrown away. Rows
// wait in memory and are written about once a second, in one transaction,
// through ingestBatch, the same path Umami data takes. Hits dropped (bots,
// other domains, opt-outs, rate limits) are only counted, per connector
// and hour (tag_hit_counts).
//
// A crash loses what waits in memory: at most about a second of hits (more
// only while a write fails or a page re-count holds the connector, and then
// at most MAX_WAITING rows a connector). A normal stop (SIGTERM) writes it first.
//
// While the database is down, hits of visitors already in memory wait as
// usual. A hit whose visit needs the database (a visitor not seen in the
// last 30 minutes by this process) waits too, without its address, and its
// visit is worked out at the next write that reaches the database. A hit
// that needs a new salt (the first of a site or of a salt period) can't be
// worked out without the database: it is dropped and counted as `lost`, as
// are hits over MAX_WAITING. A row the database refuses (bad data) is
// dropped alone, the rest of its batch is written, and it is counted as
// `invalid`.
//
// An engagement ping (type `engage`: visible time on the page of the
// visitor's last pageview) is stored as an engagement-only event with
// `engagement_ms`, in the visitor's open visit. It never makes a visitor or
// a visit: one with no visit active in the last 30 minutes (a tab left open,
// or a ping without a pageview) is dropped without a count. Pings are not
// hits in `tag_hit_counts`: not `kept`, and never a drop reason either.

import { randomUUID } from "node:crypto";
import type { Database } from "@pragnatics/db";
import { schema } from "@pragnatics/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ingestBatch } from "../ingest.ts";
import type {
  EventPropertyRecord,
  EventRecord,
  PageviewRecord,
  RawBatch,
  SourceCampaign,
  VisitorRecord,
  VisitRecord,
} from "../records.ts";
import type { TagConfig } from "./config.ts";
import { detectClient, isBotAgent } from "./detect.ts";
import type { GeoPlace } from "./geo.ts";
import type { TagHit } from "./hit.ts";
import { limitedLog, shortError, sqlState } from "./log-limit.ts";
import { deleteExpiredSalts, periodSalt, saltPeriodKey, visitorHash } from "./visitor.ts";

/** A visit ends after this long without activity. */
export const VISIT_GAP_MS = 30 * 60_000;
/** Rows a connector may have waiting before new hits are refused (counted as `lost`). */
export const MAX_WAITING = 50_000;
/** Hour counts are kept this long. */
const COUNT_DAYS = 8;
/** The event name of an engagement ping's row (engagement-only: never a custom event). */
export const ENGAGEMENT_EVENT = "page_engagement";

/**
 * Why a hit was not kept: a bot, another domain, an opt-out (DNT/GPC), the
 * per-address limit, a row the database refused (`invalid`), or one that
 * could not be kept while the database was down or too much was waiting (`lost`).
 */
export type DropReason = "bots" | "domains" | "optOut" | "rateLimited" | "invalid" | "lost";
export const DROP_REASONS = [
  "bots",
  "domains",
  "optOut",
  "rateLimited",
  "invalid",
  "lost",
] as const satisfies readonly DropReason[];

/** What the collector needs to know about a `pragnatics` connector. */
export interface TagSite {
  connectorId: string;
  config: TagConfig;
  /** Allowed domains (page rules), main one first. */
  hostnames: string[];
  /** Query parameters kept besides UTM tags (page rules). */
  queryAllowlist: string[];
}

/** The hit's sender, used in memory only. */
export interface TagClient {
  ip: string;
  userAgent: string;
  /** Whether the sender is a known bot or crawler. Default: isBotAgent(userAgent). */
  isBot?: boolean;
}

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

interface Waiting {
  visitors: Map<string, VisitorRecord>;
  visits: Map<string, VisitRecord>;
  pageviews: PageviewRecord[];
  events: EventRecord[];
  /** Writes that failed for this connector in a row. */
  failures: number;
}

type Counts = Record<DropReason | "kept", number>;

/** A hit whose visit waits for the database (no address or user agent: only what is derived). */
interface PendingHit {
  site: TagSite;
  hit: TagHit;
  at: Date;
  visitorId: string;
  info: ReturnType<typeof detectClient>;
  place: GeoPlace | null;
  isBot: boolean;
}

type PageKeys = Parameters<typeof ingestBatch>[1]["pageKeys"];

/** A database error caused by a row's data (it fails again however often it is tried). */
const isDataError = (error: unknown) => /^(22|23|54)/.test(sqlState(error) ?? "");

const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
export const TAG_CLICK_IDS: readonly string[] = [
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "msclkid",
  "ttclid",
  "li_fat_id",
  "twclid",
  "fbclid",
];

const stripWww = (host: string) => host.replace(/^www\./, "");

/**
 * The page's address as stored: hostname, path and a query string holding
 * only UTM tags and the parameters the site keeps (never anything else: a
 * query string can hold emails or tokens). Click IDs become kinds only.
 */
export function pageParts(url: URL, queryAllowlist: readonly string[]) {
  const kept = new URLSearchParams();
  for (const [k, v] of url.searchParams)
    if (UTM.includes(k) || (queryAllowlist.includes(k) && !TAG_CLICK_IDS.includes(k.toLowerCase())))
      kept.append(k, v);
  const clickIds = TAG_CLICK_IDS.filter((k) => url.searchParams.get(k));
  const query = kept.toString();
  let campaign: SourceCampaign | undefined;
  if (clickIds.length) {
    const tag = (k: string) => url.searchParams.get(k) || null;
    campaign = {
      utmSource: tag("utm_source"),
      utmMedium: tag("utm_medium"),
      utmCampaign: tag("utm_campaign"),
      utmContent: tag("utm_content"),
      utmTerm: tag("utm_term"),
      clickIds,
    };
  }
  return {
    hostname: url.hostname.toLowerCase(),
    path: url.pathname || "/",
    query: query || null,
    campaign,
  };
}

/** The referrer as stored: its hostname without www., and path. Self-referrals are left out (as Umami does). */
export function referrerParts(referrer: URL | null, page: URL) {
  if (!referrer) return { domain: null, path: null };
  const domain = stripWww(referrer.hostname.toLowerCase());
  if (!domain || domain === stripWww(page.hostname.toLowerCase()))
    return { domain: null, path: null };
  return { domain, path: referrer.pathname || "/" };
}

const propertyRecord = ([key, value]: [
  string,
  string | number | boolean,
]): EventPropertyRecord => ({
  key,
  value:
    typeof value === "number"
      ? { type: "number", value: String(value) }
      : typeof value === "boolean"
        ? { type: "boolean", value }
        : { type: "text", value },
});

export interface CollectorOptions {
  db: Database;
  /** Country, region and city of an address. Default: none. */
  geo?: { lookup(ip: string): GeoPlace | null };
  now?: () => Date;
  /** How often waiting rows are written. Default 1 second. */
  flushMs?: number;
  log?: (message: string) => void;
  /** An error's reason for the log, never quoting a query or its values. Default shortError. */
  describe?: (error: unknown) => string;
}

export class TagCollector {
  private readonly db: Database;
  private readonly now: () => Date;
  private readonly log: (m: string) => void;
  /** Lines that could repeat for every hit: about one a minute per kind. */
  private readonly problem: (kind: string, m: string) => void;
  private readonly describe: (error: unknown) => string;
  private waiting = new Map<string, Waiting>();
  /** `connector|visitor` → hits waiting for the database to work out their visit, in order. */
  private pending = new Map<string, PendingHit[]>();
  private pendingCount = 0;
  private counts = new Map<string, Counts>();
  /** Open visits: `connector|visitor` → visit and its last activity. */
  private openVisits = new Map<string, { visitId: string; lastAt: number }>();
  /** One hit at a time per visitor, so two hits at once never make two visits. */
  private queues = new Map<string, Promise<void>>();
  private inFlight = new Set<Promise<unknown>>();
  private salts = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  private lastChores = 0;
  private stopped = false;

  constructor(private readonly options: CollectorOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => {});
    this.problem = limitedLog(this.log, 60_000, () => this.now().getTime());
    this.describe = options.describe ?? shortError;
    // The first clean-up an hour after start (the worker does it each run too).
    this.lastChores = this.now().getTime();
  }

  /** Starts writing waiting rows about once a second. */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.options.flushMs ?? 1000);
    this.timer.unref();
  }

  /** Stops the timer, finishes hits being worked out and writes everything waiting. */
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.allSettled([...this.inFlight]);
    await this.flush();
    // A write that found a connector busy (a page re-count) gets a few more tries.
    for (let i = 0; i < 3 && this.waitingRows() > 0; i++) {
      await new Promise((r) => setTimeout(r, 200));
      await this.flush();
    }
    const left = this.waitingRows();
    if (left) this.log(`Pragnatics tag: ${left} hit rows could not be written before stopping.`);
  }

  /** Rows waiting to be written (and hits waiting for their visit), over all connectors. */
  waitingRows() {
    let n = this.pendingCount;
    for (const w of this.waiting.values()) n += w.pageviews.length + w.events.length;
    return n;
  }

  /** Counts one dropped hit. */
  drop(connectorId: string, reason: DropReason, at = this.now()) {
    this.count(connectorId, reason, at, 1);
  }

  private count(connectorId: string, reason: DropReason, at: Date, n: number) {
    const key = hourKey(connectorId, at);
    const c = this.counts.get(key) ?? zero();
    c[reason] += n;
    this.counts.set(key, c);
  }

  /**
   * Works out one kept hit's rows and puts them in the waiting batch. The
   * client's address and user agent are used here only. Resolves when the
   * rows are waiting (not yet written).
   */
  accept(site: TagSite, hit: TagHit, client: TagClient): Promise<void> {
    const at = this.now();
    const work = this.prepare(site, hit, client, at);
    this.inFlight.add(work);
    return work.finally(() => this.inFlight.delete(work));
  }

  private async prepare(site: TagSite, hit: TagHit, client: TagClient, at: Date) {
    const connectorId = site.connectorId;
    // Worked out before anything waits, so the address and user agent go at once.
    const isBot = client.isBot ?? isBotAgent(client.userAgent);
    const info = detectClient(client.userAgent, hit.screen);
    const place = this.options.geo?.lookup(client.ip) ?? null;
    const period = saltPeriodKey(site.config.saltPeriod, at);
    let salt: string;
    try {
      salt = await this.saltOf(connectorId, period);
    } catch (error) {
      // No visitor ID without the salt, and the address isn't kept to make one later.
      if (hit.type !== "engage") this.drop(connectorId, "lost", at);
      this.problem(
        "salt",
        `Pragnatics tag: a hit was dropped (counted as lost): its visitor salt could not be read: ${this.describe(error)}`,
      );
      return;
    }
    const visitorId = visitorHash(connectorId, client.ip, client.userAgent, salt);
    const key = `${connectorId}|${visitorId}`;
    const entry: PendingHit = { site, hit, at, visitorId, info, place, isBot };
    // One hit at a time per visitor: the visit is chosen after the last one's.
    await this.inQueue(key, async () => {
      const held = this.pending.get(key);
      // Behind a hit still waiting for its visit: waits too, to keep the order.
      if (held) return this.hold(key, entry, held);
      let visit: { visitId: string; at: Date } | null;
      try {
        visit = await this.visitOf(connectorId, visitorId, key, at, hit.type === "engage");
      } catch (error) {
        this.problem(
          "visit",
          `Pragnatics tag: the database could not be read to find a visitor's visit; such hits wait for the next write: ${this.describe(error)}`,
        );
        return this.hold(key, entry, null);
      }
      if (visit) this.add(site, hit, visit.at, visitorId, visit.visitId, info, place, isBot);
    });
  }

  /** Runs `work` after the visitor's earlier hits (one at a time per visitor). */
  private async inQueue(key: string, work: () => Promise<void>) {
    const before = this.queues.get(key) ?? Promise.resolve();
    const mine = before.then(work);
    const tail = mine.catch(() => {});
    this.queues.set(key, tail);
    try {
      await mine;
    } finally {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    }
  }

  /** Keeps a hit until its visit can be worked out (at most MAX_WAITING over all connectors). */
  private hold(key: string, entry: PendingHit, list: PendingHit[] | null) {
    if (this.pendingCount >= MAX_WAITING) {
      if (entry.hit.type !== "engage") this.drop(entry.site.connectorId, "lost", entry.at);
      this.problem(
        "pending-full",
        `Pragnatics tag: ${MAX_WAITING} hits wait for the database; new ones are dropped (counted as lost).`,
      );
      return;
    }
    if (list) list.push(entry);
    else this.pending.set(key, [entry]);
    this.pendingCount++;
  }

  /**
   * Works out the visits of hits that waited for the database, in order,
   * one visitor at a time. Stops at the first failure: the database is
   * still down, and the rest wait for the next write.
   */
  private async resolvePending() {
    for (const [key, list] of [...this.pending]) {
      let failed = false;
      await this.inQueue(key, async () => {
        while (list.length) {
          const e = list[0] as PendingHit;
          const visit = await this.visitOf(
            e.site.connectorId,
            e.visitorId,
            key,
            e.at,
            e.hit.type === "engage",
          );
          list.shift();
          this.pendingCount--;
          if (visit)
            this.add(e.site, e.hit, visit.at, e.visitorId, visit.visitId, e.info, e.place, e.isBot);
        }
        this.pending.delete(key);
      }).catch(() => {
        failed = true;
      });
      if (failed) return;
    }
  }

  private async saltOf(connectorId: string, period: string) {
    const key = `${connectorId}|${period}`;
    const cached = this.salts.get(key);
    if (cached) return cached;
    const salt = await periodSalt(this.db, connectorId, period);
    // Only the current period of each connector is kept in memory.
    for (const k of this.salts.keys()) if (k.startsWith(`${connectorId}|`)) this.salts.delete(k);
    this.salts.set(key, salt);
    return salt;
  }

  /**
   * The visitor's open visit (in memory, or stored by an earlier process), or
   * a new one. With `existing` (an engagement ping), only an open visit: null
   * when there is none, and nothing changes.
   */
  private async visitOf(
    connectorId: string,
    visitorId: string,
    key: string,
    at: Date,
    existing = false,
  ) {
    let open = this.openVisits.get(key);
    if (!open) {
      const [stored] = await this.db.execute<{ id: string; ended: string }>(sql`
        select v.source_visit_id as id, v.ended_at::text as ended
        from visitors p join visits v on v.visitor_id = p.id
        where p.connector_id = ${connectorId} and p.source_visitor_id = ${visitorId}
          and v.connector_id = ${connectorId}
        order by v.ended_at desc limit 1`);
      if (stored) open = { visitId: stored.id, lastAt: new Date(stored.ended).getTime() };
    }
    let t = at.getTime();
    if (!open || t - open.lastAt > VISIT_GAP_MS) {
      if (existing) return null;
      open = { visitId: randomUUID(), lastAt: t };
    } else {
      // A hit in the same millisecond as the visit's last one (or a moment
      // before it) is placed 1 ms after it, so the order hits arrived in
      // decides the entry and exit pages, never chance.
      if (t <= open.lastAt && open.lastAt - t < 1000) t = open.lastAt + 1;
      open = { visitId: open.visitId, lastAt: Math.max(open.lastAt, t) };
    }
    this.openVisits.set(key, open);
    return { visitId: open.visitId, at: new Date(t) };
  }

  private add(
    site: TagSite,
    hit: TagHit,
    at: Date,
    visitorId: string,
    visitId: string,
    info: ReturnType<typeof detectClient>,
    place: GeoPlace | null,
    isBot: boolean,
  ) {
    const connectorId = site.connectorId;
    let w = this.waiting.get(connectorId);
    if (!w) {
      w = { visitors: new Map(), visits: new Map(), pageviews: [], events: [], failures: 0 };
      this.waiting.set(connectorId, w);
    }
    if (w.pageviews.length + w.events.length >= MAX_WAITING) {
      if (hit.type !== "engage") this.drop(connectorId, "lost", at);
      this.problem(
        `full|${connectorId}`,
        `Pragnatics tag: connector ${connectorId} has ${MAX_WAITING} rows waiting to be written; new hits are dropped (counted as lost).`,
      );
      return;
    }
    const prev = w.visitors.get(visitorId);
    // Laptop or desktop needs the screen's width: a hit without one never
    // changes a device already known (left out, the stored one stays).
    const device =
      hit.screen || info.device !== "desktop" ? info.device : (prev?.device ?? undefined);
    w.visitors.set(visitorId, {
      sourceVisitorId: visitorId,
      firstSeenAt: prev && prev.firstSeenAt < at ? prev.firstSeenAt : at,
      lastSeenAt: prev && prev.lastSeenAt > at ? prev.lastSeenAt : at,
      device,
      browser: info.browser,
      os: info.os,
      screen: hit.screen ?? prev?.screen ?? null,
      language: hit.lang ?? prev?.language ?? null,
      country: place?.country ?? null,
      region: place?.region ?? null,
      city: place?.city ?? null,
      isBot: Boolean(prev?.isBot || isBot),
    });
    // ingestBatch keeps one record per visit: its earliest start and latest end are merged here.
    const visit = w.visits.get(visitId);
    w.visits.set(visitId, {
      sourceVisitId: visitId,
      sourceVisitorId: visitorId,
      startedAt: visit && visit.startedAt < at ? visit.startedAt : at,
      endedAt: visit && visit.endedAt > at ? visit.endedAt : at,
      isBot: Boolean(visit?.isBot || isBot),
    });
    const page = pageParts(hit.url, site.queryAllowlist);
    const base = { sourceVisitId: visitId, sourceVisitorId: visitorId, isBot };
    if (hit.type === "pageview") {
      const ref = referrerParts(hit.referrer, hit.url);
      w.pageviews.push({
        ...base,
        sourcePageviewId: randomUUID(),
        viewedAt: at,
        kind: "pageview",
        ...(page.campaign ? { sourceCampaign: page.campaign } : {}),
        hostname: page.hostname,
        urlPath: page.path,
        urlQuery: page.query,
        pageTitle: hit.title,
        referrerDomain: ref.domain,
        referrerPath: ref.path,
      });
    } else if (hit.type === "engage") {
      // Filed under the page's key, like the pageview the ping follows.
      w.events.push({
        ...base,
        sourceEventId: randomUUID(),
        occurredAt: at,
        name: ENGAGEMENT_EVENT,
        engagementOnly: true,
        engagementMs: hit.engagedMs,
        hostname: page.hostname,
        urlPath: page.path,
        urlQuery: page.query,
        hasProperties: false,
      });
    } else {
      w.events.push({
        ...base,
        sourceEventId: randomUUID(),
        occurredAt: at,
        name: hit.name ?? "",
        hostname: page.hostname,
        urlPath: page.path,
        urlQuery: page.query,
        hasProperties: hit.props.length > 0,
        ...(hit.props.length ? { properties: hit.props.map(propertyRecord) } : {}),
      });
    }
  }

  /**
   * Writes everything waiting, in one transaction: each connector's rows
   * through ingestBatch (a savepoint each, so one connector's problem never
   * holds back the others) and the hour counts. A connector whose page
   * keys are being re-counted (its sync lock is held) keeps its rows for
   * the next write, so they are saved with its new page rules. A row the
   * database refuses is found by halving the batch and dropped alone.
   */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing.then(() => this.flush());
    this.flushing = this.write().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async write() {
    this.pruneVisits();
    if (this.pendingCount) await this.resolvePending();
    const batches = this.waiting;
    const drops = this.counts;
    this.waiting = new Map();
    this.counts = new Map();
    const back = new Map<string, Waiting>();
    const ids = [
      ...new Set([...batches.keys(), ...[...drops.keys()].map((k) => k.split("|")[0] as string)]),
    ];
    if (ids.length) {
      try {
        await this.db.transaction(async (tx) => {
          // Kept and refused rows are counted only once their transaction is saved.
          const tally = new Map<string, Counts>();
          const known = await tx
            .select({ id: schema.connectors.id, type: schema.connectors.type })
            .from(schema.connectors)
            .where(inArray(schema.connectors.id, ids));
          const at = this.now();
          const counted = (connectorId: string, reason: "kept" | "bots" | "invalid", n: number) => {
            if (!n) return;
            const hour = hourKey(connectorId, at);
            const c = tally.get(hour) ?? zero();
            c[reason] += n;
            tally.set(hour, c);
          };
          for (const [connectorId, w] of batches) {
            if (!known.some((r) => r.id === connectorId && r.type === "pragnatics")) continue; // Deleted meanwhile: its rows go with it.
            const rows = w.pageviews.length + w.events.length;
            try {
              const done = await this.writeConnector(tx, connectorId, w);
              if (done === "busy") {
                back.set(connectorId, w);
                continue;
              }
              counted(connectorId, "kept", done.written);
              counted(connectorId, "bots", done.bots);
              counted(connectorId, "invalid", done.invalid);
              if (done.invalid)
                this.problem(
                  `invalid|${connectorId}`,
                  `Pragnatics tag: the database refused ${done.invalid} of ${rows} rows of connector ${connectorId}; they were dropped (counted as invalid), the rest written: ${this.describe(done.error)}`,
                );
            } catch (error) {
              w.failures++;
              if (w.failures >= 3) {
                counted(connectorId, "invalid", hitRows(w.pageviews, w.events));
                this.log(
                  `Pragnatics tag: ${rows} rows of connector ${connectorId} could not be written 3 times and were dropped (counted as invalid): ${this.describe(error)}`,
                );
              } else back.set(connectorId, w);
            }
          }
          const all = new Map(drops);
          for (const [k, c] of tally) all.set(k, addCounts(all.get(k) ?? zero(), c));
          await writeCounts(
            tx,
            [...all].filter(([k]) => known.some((r) => r.id === k.split("|")[0])),
          );
        });
      } catch (error) {
        this.problem(
          "write",
          `Pragnatics tag: writing hits failed, tried again in a second: ${this.describe(error)}`,
        );
        // Everything goes back, to be tried again.
        for (const [id, w] of batches) if (!back.has(id)) back.set(id, w);
        for (const [k, c] of drops) this.counts.set(k, addCounts(this.counts.get(k) ?? zero(), c));
      }
    }
    // Put back what waits, before rows that came in meanwhile.
    for (const [id, w] of back) {
      const newer = this.waiting.get(id);
      this.waiting.set(id, newer ? mergeWaiting(w, newer) : w);
    }
    await this.chores();
  }

  /**
   * One connector's rows, in a savepoint that holds its sync lock (shared;
   * a page re-count holds it alone). The page rules are read after the lock,
   * so rows are saved with the rules a re-count that just finished saved.
   */
  private writeConnector(
    tx: Tx,
    connectorId: string,
    w: Waiting,
  ): Promise<"busy" | { written: number; bots: number; invalid: number; error?: unknown }> {
    return tx.transaction(async (sp) => {
      const [lock] = await sp.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock_shared(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0)) as locked`,
      );
      if (!lock?.locked) return "busy" as const;
      const [pageKeys] = await sp
        .select({
          hostnames: schema.connectors.hostnames,
          lowercasePaths: schema.connectors.lowercasePaths,
          queryAllowlist: schema.connectors.queryAllowlist,
          mergeSlashes: schema.connectors.mergeSlashes,
          mergeHostnames: schema.connectors.mergeHostnames,
        })
        .from(schema.connectors)
        .where(eq(schema.connectors.id, connectorId));
      if (!pageKeys) return { written: 0, bots: 0, invalid: 0 };
      return this.writeRows(sp, connectorId, pageKeys, w, w.pageviews, w.events);
    });
  }

  /**
   * Writes rows in a savepoint. When the database refuses them for their
   * data, the rows are halved and each half tried on its own, down to
   * single rows: only the rows it refuses are dropped. Any other error
   * (the database is down) fails the whole connector, to be tried again.
   */
  private async writeRows(
    tx: Tx,
    connectorId: string,
    pageKeys: PageKeys,
    w: Waiting,
    pageviews: PageviewRecord[],
    events: EventRecord[],
  ): Promise<{ written: number; bots: number; invalid: number; error?: unknown }> {
    const n = pageviews.length + events.length;
    if (!n) return { written: 0, bots: 0, invalid: 0 };
    try {
      await tx.transaction((sp) =>
        ingestBatch(sp, { connectorId, pageKeys }, partOf(w, pageviews, events)),
      );
      return {
        written: hitRows(pageviews, events, false),
        bots: hitRows(pageviews, events, true),
        invalid: 0,
      };
    } catch (error) {
      if (!isDataError(error)) throw error;
      if (n === 1) return { written: 0, bots: 0, invalid: hitRows(pageviews, events), error };
      const halves: [PageviewRecord[], EventRecord[]][] =
        pageviews.length && events.length
          ? [
              [pageviews, []],
              [[], events],
            ]
          : pageviews.length
            ? [
                [pageviews.slice(0, n / 2), []],
                [pageviews.slice(n / 2), []],
              ]
            : [
                [[], events.slice(0, n / 2)],
                [[], events.slice(n / 2)],
              ];
      let written = 0;
      let bots = 0;
      let invalid = 0;
      let last: unknown = error;
      for (const [p, e] of halves) {
        const r = await this.writeRows(tx, connectorId, pageKeys, w, p, e);
        written += r.written;
        bots += r.bots;
        invalid += r.invalid;
        if (r.error) last = r.error;
      }
      return { written, bots, invalid, error: last };
    }
  }

  /** Once an hour: delete old hour counts and expired salts. */
  private async chores() {
    const now = this.now().getTime();
    if (now - this.lastChores < 3_600_000) return;
    this.lastChores = now;
    try {
      await this.db.execute(
        sql`delete from tag_hit_counts where hour < ${new Date(now - COUNT_DAYS * 86_400_000).toISOString()}::timestamptz`,
      );
      await deleteExpiredSalts(this.db, new Date(now));
    } catch (error) {
      this.log(`Pragnatics tag: hourly clean-up failed: ${this.describe(error)}`);
    }
  }

  private pruneVisits() {
    const limit = this.now().getTime() - VISIT_GAP_MS;
    for (const [k, v] of this.openVisits) if (v.lastAt < limit) this.openVisits.delete(k);
  }

  /** True while hits are being worked out or rows wait to be written (tests). */
  get busy() {
    return this.inFlight.size > 0 || this.waitingRows() > 0 || this.counts.size > 0;
  }

  /** Hits waiting for the database to work out their visit (tests). */
  get pendingHits() {
    return this.pendingCount;
  }

  get isStopped() {
    return this.stopped;
  }
}

/** Rows that are hits in tag_hit_counts: pageviews and custom events, never engagement pings. */
const hitRows = (pageviews: PageviewRecord[], events: EventRecord[], bot?: boolean) =>
  pageviews.filter((p) => bot === undefined || Boolean(p.isBot) === bot).length +
  events.filter((e) => !e.engagementOnly && (bot === undefined || Boolean(e.isBot) === bot)).length;

const zero = (): Counts => ({
  kept: 0,
  bots: 0,
  domains: 0,
  optOut: 0,
  rateLimited: 0,
  invalid: 0,
  lost: 0,
});

/** `connector|hour` of a time (the hour it starts, UTC). */
const hourKey = (connectorId: string, at: Date) => {
  const hour = new Date(at);
  hour.setUTCMinutes(0, 0, 0);
  return `${connectorId}|${hour.toISOString()}`;
};

const addCounts = (a: Counts, b: Counts): Counts => {
  const sum = { ...a, kept: a.kept + b.kept };
  for (const r of DROP_REASONS) sum[r] = a[r] + b[r];
  return sum;
};

/** Some of a connector's waiting rows, with the visitors and visits they need. */
function partOf(w: Waiting, pageviews: PageviewRecord[], events: EventRecord[]): RawBatch {
  if (pageviews === w.pageviews && events === w.events)
    return {
      visitors: [...w.visitors.values()],
      visits: [...w.visits.values()],
      pageviews,
      events,
    };
  const visitorIds = new Set<string>();
  const visitIds = new Set<string>();
  for (const r of [...pageviews, ...events]) {
    visitorIds.add(r.sourceVisitorId);
    if (r.sourceVisitId) visitIds.add(r.sourceVisitId);
  }
  return {
    visitors: [...w.visitors.values()].filter((v) => visitorIds.has(v.sourceVisitorId)),
    visits: [...w.visits.values()].filter((v) => visitIds.has(v.sourceVisitId)),
    pageviews,
    events,
  };
}

const earlier = (a: Date, b: Date) => new Date(Math.min(a.getTime(), b.getTime()));
const later = (a: Date, b: Date) => new Date(Math.max(a.getTime(), b.getTime()));

function mergeWaiting(older: Waiting, newer: Waiting): Waiting {
  const visitors = new Map(older.visitors);
  for (const [k, v] of newer.visitors) {
    const p = visitors.get(k);
    visitors.set(
      k,
      p
        ? {
            ...p,
            ...v,
            firstSeenAt: earlier(p.firstSeenAt, v.firstSeenAt),
            lastSeenAt: later(p.lastSeenAt, v.lastSeenAt),
            isBot: Boolean(p.isBot || v.isBot),
          }
        : v,
    );
  }
  const visits = new Map(older.visits);
  for (const [k, v] of newer.visits) {
    const p = visits.get(k);
    visits.set(
      k,
      p
        ? {
            ...v,
            startedAt: earlier(p.startedAt, v.startedAt),
            endedAt: later(p.endedAt, v.endedAt),
            isBot: Boolean(p.isBot || v.isBot),
          }
        : v,
    );
  }
  return {
    visitors,
    visits,
    pageviews: [...older.pageviews, ...newer.pageviews],
    events: [...older.events, ...newer.events],
    failures: older.failures,
  };
}

async function writeCounts(tx: Tx, rows: [string, Counts][]) {
  if (!rows.length) return;
  const { tagHitCounts } = schema;
  await tx
    .insert(tagHitCounts)
    .values(
      rows.map(([k, c]) => {
        const [connectorId, hour] = k.split("|") as [string, string];
        return { connectorId, hour: new Date(hour), ...c };
      }),
    )
    .onConflictDoUpdate({
      target: [tagHitCounts.connectorId, tagHitCounts.hour],
      set: {
        kept: sql`${tagHitCounts.kept} + excluded.kept`,
        bots: sql`${tagHitCounts.bots} + excluded.bots`,
        domains: sql`${tagHitCounts.domains} + excluded.domains`,
        optOut: sql`${tagHitCounts.optOut} + excluded.opt_out`,
        rateLimited: sql`${tagHitCounts.rateLimited} + excluded.rate_limited`,
        invalid: sql`${tagHitCounts.invalid} + excluded.invalid`,
        lost: sql`${tagHitCounts.lost} + excluded.lost`,
      },
    });
}

/** Sites by public ID, as the receiving end needs them. Null: no active tag has it. */
export async function loadTagSite(
  db: Pick<Database, "select">,
  siteId: string,
  parse: (config: Record<string, unknown>) => TagConfig,
): Promise<TagSite | null> {
  const { connectors } = schema;
  const [row] = await db
    .select({
      id: connectors.id,
      status: connectors.status,
      config: connectors.config,
      hostnames: connectors.hostnames,
      queryAllowlist: connectors.queryAllowlist,
    })
    .from(connectors)
    .where(and(eq(connectors.type, "pragnatics"), eq(connectors.sourceKey, siteId)));
  if (row?.status !== "active") return null;
  try {
    return {
      connectorId: row.id,
      config: parse(row.config),
      hostnames: row.hostnames,
      queryAllowlist: row.queryAllowlist,
    };
  } catch {
    return null;
  }
}

/**
 * Every active tag, by public ID: the receiving end keeps them in memory
 * (refreshed every 30 seconds), so a hit for an unknown ID never reaches
 * the database. A tag whose settings can't be read is left out.
 */
export async function loadTagSites(
  db: Pick<Database, "select">,
  parse: (config: Record<string, unknown>) => TagConfig,
): Promise<Map<string, TagSite>> {
  const { connectors } = schema;
  const rows = await db
    .select({
      id: connectors.id,
      siteId: connectors.sourceKey,
      config: connectors.config,
      hostnames: connectors.hostnames,
      queryAllowlist: connectors.queryAllowlist,
    })
    .from(connectors)
    .where(and(eq(connectors.type, "pragnatics"), eq(connectors.status, "active")));
  const sites = new Map<string, TagSite>();
  for (const row of rows) {
    if (!row.siteId) continue;
    try {
      sites.set(row.siteId, {
        connectorId: row.id,
        config: parse(row.config),
        hostnames: row.hostnames,
        queryAllowlist: row.queryAllowlist,
      });
    } catch {
      // Broken settings: no hits until they are fixed.
    }
  }
  return sites;
}
