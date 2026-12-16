// The receiving end of Pragnatics' own tag (docs/script-tracker.md,
// section 11): the script file at PRAGNATICS_SCRIPT_PATH (default /p.js) and the
// hit address at PRAGNATICS_COLLECT_PATH (default /api/p).
//
// Kept apart from the read API on purpose: this module can only add hits.
// It never reads stored data, never looks at cookies, sessions or keys, and
// answers every hit that parses with the same empty 204 (kept or dropped),
// so a sender learns nothing. It runs in the server's process (no new
// service for the installers) but shares nothing with the API's handlers
// except the trusted-proxy rule for the visitor's address (client-ip.ts),
// which visitor IDs depend on.
//
// The active tags are kept in memory and read again every 30 seconds (or
// at most every 5 seconds when an unknown but well-formed ID comes in, so a
// new tag counts at once): a hit for an unknown ID never reaches the
// database, and a database outage keeps the tags already known. The
// per-address limit keeps no address: it counts under an HMAC of it, with
// a random key made at each start.

import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type DropReason,
  isBotAgent,
  isEngageHit,
  limitedLog,
  loadTagSites,
  normalizeHost,
  parseTagHit,
  SITE_ID,
  shortError,
  TAG_LIMITS,
  type TagCollector,
  TagHitInvalid,
  type TagSite,
  tagConfig,
  tagHitSite,
} from "@pragnatics/core";
import type { Database } from "@pragnatics/db";
import {
  clientIpOf,
  isLocalAddress,
  limitKey,
  plainAddress,
  type TrustProxy,
  trustsSender,
} from "./client-ip.ts";
import { compressBuffer, pickEncoding } from "./compress.ts";
import { RateLimiter } from "./rate-limit.ts";

/** The tag's script, as the tracker package builds it. */
export interface TagScript {
  /** The minified script. */
  js: string;
  /** Its Subresource Integrity value, `sha384-…`. */
  sri: string;
}

/** Hits one address may send each minute (an IPv6 address counts by its /64). */
export const TAG_RATE = { max: 300, windowMs: 60_000 };
/** How long the active tags are kept in memory: changes reach the receiving end this fast. */
const SITE_CACHE_MS = 30_000;
/** An unknown ID reads the tags again at most this often (a tag just added counts at once). */
const SITE_RETRY_MS = 5_000;

/** The tag-status warning when hits come through a proxy PRAGNATICS_TRUST_PROXY doesn't trust. */
export const PROXY_WARNING =
  "Hits arrive through a proxy that isn't trusted, so every visitor looks like the same person. Set PRAGNATICS_TRUST_PROXY (see docs/self-host.md).";
/** The softer note when hits come from a local or private address without forwarding headers. */
export const PROXY_NOTE =
  "Hits arrive from a local or private address without a forwarding header. If a proxy or tunnel sits in front of Pragnatics, every visitor may look like the same person: have it send X-Forwarded-For and set PRAGNATICS_TRUST_PROXY (see docs/self-host.md).";
const FORWARDING_HEADERS = ["x-forwarded-for", "cf-connecting-ip", "forwarded"];
/** The script file is cached by browsers this long, then checked again with its ETag. */
const SCRIPT_MAX_AGE = 600;

export interface TagHandlerOptions {
  db: Database;
  collector: TagCollector;
  scriptPath: string;
  collectPath: string;
  /** The script, or null while it isn't built. Injected, so tests stub it. */
  script: () => TagScript | null | Promise<TagScript | null>;
  rate?: { max: number; windowMs: number };
  /** PRAGNATICS_TRUST_PROXY, to notice hits from a proxy it doesn't trust. Default none. */
  trustProxy?: TrustProxy;
  log?: (message: string) => void;
  /** An error's reason for the log, never quoting a query. Default shortError. */
  describe?: (error: unknown) => string;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

/** Whether a page's hostname is one of the site's (www. or not, any case, any port). */
export function allowedHost(hostname: string, allowed: readonly string[]): boolean {
  const host = normalizeHost(hostname);
  return allowed.some((h) => normalizeHost(h) === host);
}

/**
 * Whether an Origin header (when sent) is one of the site's hosts. "null" counts as not sent:
 * browsers send it for the script's no-cors POST from a page with Referrer-Policy no-referrer
 * (helmet's default), so refusing it would drop every hit of such a site. The page's own
 * address is still checked. Junk is refused.
 */
export function allowedOrigin(origin: string | undefined, allowed: readonly string[]): boolean {
  if (origin === undefined || origin === "null") return true;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && allowedHost(u.hostname, allowed);
  } catch {
    return false;
  }
}

const header = (req: IncomingMessage, name: string) => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v)?.trim();
};

/** Reads the body, at most `max` bytes: null when it is larger. */
async function readBody(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const length = Number(req.headers["content-length"] ?? 0);
  if (length > max) {
    req.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createTagHandler(options: TagHandlerOptions) {
  const { db, collector, scriptPath, collectPath } = options;
  const log = options.log ?? (() => {});
  const problem = limitedLog(log);
  const describe = options.describe ?? shortError;
  const trust: TrustProxy = options.trustProxy ?? { mode: "none" };
  const rate = options.rate ?? TAG_RATE;
  const limiter = new RateLimiter(rate.max, rate.windowMs);
  // Engagement pings get their own per-address budget (2x hits) so offices,
  // schools and mobile NATs never lose real pageviews to pings.
  const engageLimiter = new RateLimiter(rate.max * 2, rate.windowMs);
  // Old windows are forgotten on a timer, so the map never holds a quiet sender for long.
  const sweeper = setInterval(() => {
    limiter.sweep();
    engageLimiter.sweep();
  }, rate.windowMs);
  sweeper.unref();
  // A new key each start: the limit's keys can't be turned back into addresses.
  const limitSecret = randomBytes(32);
  const limitId = (ip: string) =>
    createHmac("sha256", limitSecret).update(limitKey(ip)).digest("base64url").slice(0, 22);

  let sites: Map<string, TagSite> | null = null;
  let sitesAt = 0;
  let sitesGen = 0;
  let loading: Promise<void> | null = null;
  const reload = () => {
    const gen = sitesGen;
    loading ??= loadTagSites(db, tagConfig)
      .then((found) => {
        sites = found;
        sitesAt = sitesGen === gen ? Date.now() : 0;
      })
      .catch((error) => {
        // The tags already known keep counting; tried again in 5 seconds.
        sitesAt = Date.now() - SITE_CACHE_MS + SITE_RETRY_MS;
        problem(
          "sites",
          `Pragnatics tag: the tags could not be read from the database${sites ? "; the ones already known keep counting" : ""}: ${describe(error)}`,
        );
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  };
  /** The active tag with this public ID, from memory. */
  const siteOf = async (siteId: string): Promise<TagSite | null> => {
    const age = Date.now() - sitesAt;
    if (!sites || age >= SITE_CACHE_MS) await reload();
    else if (!sites.has(siteId) && age >= SITE_RETRY_MS) await reload();
    return sites?.get(siteId) ?? null;
  };
  /** A site from memory only (no database read), for counting a rate-limited hit. */
  const cachedSite = (siteId: string) => sites?.get(siteId) ?? null;

  // Whether hits look like they all come from one proxy (tag-status says so).
  let untrustedProxy = false;
  let localDirect = false;
  let publicDirect = false;
  const notice = (req: IncomingMessage) => {
    if (untrustedProxy && localDirect && publicDirect) return;
    const socket = plainAddress(req.socket?.remoteAddress ?? "");
    const forwarded = FORWARDING_HEADERS.some((h) => req.headers[h] !== undefined);
    if (forwarded) {
      if (untrustedProxy || trustsSender(trust, socket)) return;
      untrustedProxy = true;
      log(
        "Warning: Pragnatics tag hits arrive with a forwarding header (X-Forwarded-For, CF-Connecting-IP or Forwarded) from a sender PRAGNATICS_TRUST_PROXY does not trust, so every visitor may look like the same person. Set PRAGNATICS_TRUST_PROXY (docs/self-host.md).",
      );
    } else if (isLocalAddress(socket)) localDirect = true;
    else publicDirect = true;
  };

  const end = (
    res: ServerResponse,
    status: number,
    body?: string,
    extra: Record<string, string> = {},
  ) => {
    res.writeHead(status, {
      ...CORS,
      "cache-control": "no-store",
      ...(body ? { "content-type": "text/plain; charset=utf-8" } : {}),
      ...extra,
    });
    res.end(body);
  };

  const collect = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "OPTIONS") return end(res, 204);
    if (req.method !== "POST")
      return end(res, 405, "Send hits with POST.", { allow: "POST, OPTIONS" });
    const ip = clientIpOf(req);
    const key = limitId(ip);
    const raw = await readBody(req, TAG_LIMITS.bodyBytes);
    if (raw === null) return end(res, 413, `A hit can be at most ${TAG_LIMITS.bodyBytes} bytes.`);
    const text = raw.toString("utf8");
    if (isEngageHit(text)) {
      if (!engageLimiter.allow(key)) return end(res, 204);
    } else if (!limiter.allow(key)) {
      // Counted only for a site already in memory: a flood never reaches the database.
      const id = tagHitSite(text);
      const site = id ? cachedSite(id) : null;
      if (site) collector.drop(site.connectorId, "rateLimited");
      return end(res, 429, "Too many hits. Wait a minute.", { "retry-after": "60" });
    }
    let hit: ReturnType<typeof parseTagHit>;
    try {
      hit = parseTagHit(raw);
    } catch (error) {
      if (error instanceof TagHitInvalid) return end(res, error.status, error.message);
      throw error;
    }
    // An ID that can't be a tag's never reaches the tag list.
    const site = SITE_ID.test(hit.site) ? await siteOf(hit.site) : null;
    // An unknown or paused site: answered like any other hit, never stored.
    if (!site) return end(res, 204);
    notice(req);
    // Engagement pings are not hits in the counts: dropped ones are not counted either.
    const drop = (reason: DropReason) => {
      if (hit.type !== "engage") collector.drop(site.connectorId, reason);
    };
    const userAgent = header(req, "user-agent") ?? "";
    // The page's address and the browser's Origin (when sent) must both be the site's.
    if (
      !allowedHost(hit.url.hostname, site.hostnames) ||
      !allowedOrigin(header(req, "origin"), site.hostnames)
    ) {
      drop("domains");
      return end(res, 204);
    }
    if (
      (site.config.respectDnt && header(req, "dnt") === "1") ||
      (site.config.respectGpc && header(req, "sec-gpc") === "1")
    ) {
      drop("optOut");
      return end(res, 204);
    }
    // Always collect bot hits tagged as bots so disabling the bot filter shows
    // past and new bot traffic combined; while the filter is on, reports hide them.
    const isBot = isBotAgent(userAgent);
    try {
      await collector.accept(site, hit, { ip, userAgent, isBot });
    } catch (error) {
      // The hit is lost; the sender needn't know. One line a minute at most.
      problem("accept", `Pragnatics tag: a hit could not be counted: ${describe(error)}`);
    }
    return end(res, 204);
  };

  let etagOf: { js: string; etag: string; raw: Buffer; br?: Buffer; gz?: Buffer } | null = null;
  const script = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      return void res.end();
    }
    const file = await options.script();
    if (!file) {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      return void res.end("The Pragnatics tag script is not built on this server.");
    }
    if (etagOf?.js !== file.js) {
      const raw = Buffer.from(file.js, "utf8");
      etagOf = {
        js: file.js,
        raw,
        etag: `"${createHash("sha256").update(raw).digest("base64url").slice(0, 27)}"`,
      };
    }
    const headers: Record<string, string> = {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": `public, max-age=${SCRIPT_MAX_AGE}`,
      etag: etagOf.etag,
      vary: "Accept-Encoding",
      // Lets a page load it with integrity=… crossorigin="anonymous".
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    };
    const match = header(req, "if-none-match");
    if (match?.split(",").some((t) => t.trim() === etagOf?.etag)) {
      res.writeHead(304, headers);
      return void res.end();
    }
    const enc = pickEncoding(req);
    let body = etagOf.raw;
    if (enc === "br") {
      etagOf.br ??= compressBuffer(etagOf.raw, "br", { staticAsset: true });
      body = etagOf.br;
    } else if (enc === "gzip") {
      etagOf.gz ??= compressBuffer(etagOf.raw, "gzip", { staticAsset: true });
      body = etagOf.gz;
    }
    res.writeHead(200, {
      ...headers,
      ...(enc ? { "content-encoding": enc } : {}),
      "content-length": String(body.length),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };

  return {
    /** What tag-status says about the proxy setting (see PROXY_WARNING), from the hits since start. */
    proxyStatus: () => ({
      proxyWarning: untrustedProxy ? PROXY_WARNING : null,
      proxyNote: !untrustedProxy && localDirect && !publicDirect ? PROXY_NOTE : null,
    }),
    /** Drops site-list freshness so connector changes reach the collector at once. */
    invalidateSites: () => {
      sitesGen++;
      sitesAt = 0;
    },
    /** Stops the limit's clean-up timer. */
    close: () => clearInterval(sweeper),
    /** Whether this address is the tag's (answered by `handle`, before anything else). */
    owns: (pathname: string) => pathname === collectPath || pathname === scriptPath,
    handle: async (req: IncomingMessage, res: ServerResponse, url: URL) => {
      // Nothing of the dashboard's own security headers applies to these answers.
      for (const name of ["content-security-policy", "x-frame-options", "referrer-policy"])
        res.removeHeader(name);
      if (url.pathname === scriptPath) return script(req, res);
      return collect(req, res);
    },
  };
}
