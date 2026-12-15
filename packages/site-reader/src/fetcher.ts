// A polite HTTP reader: one request at a time, starting at most one per
// second (or the site's Crawl-delay, however long it is), with a time limit
// and a size limit on every request and a clear user agent.
// It never connects to a private address (the machine itself, a private
// network, link-local, CGNAT, multicast): the address is checked when the
// connection is made, so the address checked is the address connected to,
// for every request and every redirect.

import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import {
  privateAddress,
  privateCheckedLookup,
  type Resolve,
  systemResolve,
} from "@pragnatics/core";

export { privateAddress, type Resolve };

export const USER_AGENT = "PragnaticsSiteReader/0.1 (+https://github.com/stack127labs/pragnatics)";

export interface Fetched {
  status: number;
  /** Where a redirect points (only when `follow` is false). */
  location: string | null;
  /** The address after following redirects. */
  finalUrl: string;
  body: string | null;
  /** The answer's headers, each with all its values (fetchPage). */
  headers?: Record<string, string[]>;
}

export interface GetOptions {
  follow: boolean;
  maxBytes: number;
  /**
   * Local testing only: this request may go to a private address (a test
   * server on 127.0.0.1). The reader sets it only for addresses a test or
   * a local setup routes on purpose (ReadOptions.origin, ReadOptions.routes).
   */
  allowPrivate?: boolean;
}

export interface Fetcher {
  get(url: string, options: GetOptions): Promise<Fetched>;
  /**
   * Seconds between requests: the site's Crawl-delay, honoured in full (never
   * less than the gap the fetcher was made with).
   */
  setGap(seconds: number): void;
  /** Milliseconds until the next request may start (0: now), so a run never waits past its deadline. */
  wait?(): number;
  /** When the last request started (milliseconds since 1970; 0 for none), kept between runs. */
  lastAt?(): number;
  /** The last request of an earlier run, so the gap holds across runs too. */
  resume?(lastRequestAt: number): void;
}

const TIMEOUT_MS = 20_000;
/** The longest wait one timer can hold (Node's timers are 32-bit). */
const MAX_TIMER_MS = 2_147_483_647;
const MAX_REDIRECTS = 5;

/** Waits `ms`, in steps a timer can hold, so a very long wait is never cut short. */
export async function pause(ms: number) {
  let left = ms;
  while (left > 0) {
    const step = Math.min(left, MAX_TIMER_MS);
    await new Promise<void>((r) => setTimeout(r, step));
    left -= step;
  }
}

/**
 * Why a request failed: `blocked` (a private address, never connected to),
 * `tls` (the HTTPS certificate or handshake is wrong), `unavailable`
 * (nothing answers: refused, reset or timed out before a secure connection),
 * or `other`.
 */
export type FailureKind = "blocked" | "tls" | "unavailable" | "other";

export class FetchError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly kind: FailureKind,
  ) {
    super(message);
  }
}

const UNAVAILABLE = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "ECONNABORTED",
  "EPIPE",
]);
const TLS =
  /^(?:CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_|HOSTNAME_MISMATCH|EPROTO)/;

/** How a failed request failed (FailureKind), from the error's code. */
export function failureKind(error: unknown): FailureKind {
  if (error instanceof FetchError) return error.kind;
  const code = String((error as { code?: unknown })?.code ?? "");
  if (code === "BLOCKED_ADDRESS") return "blocked";
  if (TLS.test(code)) return "tls";
  if (UNAVAILABLE.has(code)) return "unavailable";
  return "other";
}

/**
 * A DNS lookup for the connection itself that fails for a private address,
 * so the address checked is the one connected to (no second lookup).
 */
const checkedLookup = (resolve: Resolve, allowPrivate: boolean) =>
  privateCheckedLookup(
    resolve,
    allowPrivate,
    (hostname, address) =>
      new FetchError(
        `${hostname} is at a private address (${address}), which Pragnatics never reads`,
        "BLOCKED_ADDRESS",
        "blocked",
      ),
  );

function asFetchError(error: unknown, url: string): Error {
  if (error instanceof FetchError) return error;
  const e = error as NodeJS.ErrnoException;
  const code = String(e?.code ?? "");
  const kind = failureKind(error);
  const message =
    kind === "tls"
      ? `HTTPS certificate problem (${code}): ${e.message}`
      : `${e?.message ?? String(error)}${code && !e?.message?.includes(code) ? ` (${code})` : ""}`;
  return new FetchError(message || `request to ${url} failed`, code || "EFAILED", kind);
}

const tooBig = (url: string, maxBytes: number, unpacked = false) =>
  new FetchError(
    `${url} is larger than ${Math.round(maxBytes / 1_000_000)} MB${unpacked ? " once unpacked" : ""}`,
    "ETOOBIG",
    "other",
  );

/** Undoes one Content-Encoding, never past `maxBytes`. */
function unpack(bytes: Buffer, encoding: string, maxBytes: number, url: string) {
  const max = { maxOutputLength: maxBytes };
  try {
    if (encoding === "gzip" || encoding === "x-gzip") return gunzipSync(bytes, max);
    if (encoding === "br") return brotliDecompressSync(bytes, max);
    if (encoding === "deflate") {
      // "deflate" is zlib-wrapped by the standard, raw deflate by some servers.
      const b0 = bytes[0] ?? 0;
      // Raw deflate can start with bytes that look like a zlib header (78 9c),
      // so a zlib format error falls back to raw; size errors never do.
      const zlib = (b0 & 0x0f) === 8 && ((b0 << 8) | (bytes[1] ?? 0)) % 31 === 0;
      if (!zlib) return inflateRawSync(bytes, max);
      try {
        return inflateSync(bytes, max);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw error;
        return inflateRawSync(bytes, max);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE")
      throw tooBig(url, maxBytes, true);
    throw new FetchError(
      `${url} could not be unpacked (${encoding}): ${(error as Error).message}`,
      "EENCODING",
      "other",
    );
  }
  throw new FetchError(
    `${url} is sent in an encoding Pragnatics can't read (${encoding})`,
    "EENCODING",
    "other",
  );
}

/** The text encoding a page or file declares in its first bytes (XML declaration or meta tag), or null. */
function declaredCharset(bytes: Buffer) {
  const head = bytes.subarray(0, 4096).toString("latin1");
  const xml = /^\s*<\?xml[^>]*?\sencoding\s*=\s*["']([^"']+)["']/i.exec(head);
  if (xml?.[1]) return xml[1];
  const meta =
    /<meta\s[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head) ??
    /<meta\s[^>]*?content\s*=\s*["'][^"']*?charset\s*=\s*([\w.:-]+)/i.exec(head);
  return meta?.[1] ?? null;
}

/** A TextDecoder for a charset name, or null when it isn't one. */
function decoderFor(label: string | null | undefined) {
  if (!label) return null;
  try {
    return new TextDecoder(label.trim());
  } catch {
    return null;
  }
}

/**
 * The body as text: Content-Encoding undone (in reverse order, so "gzip, br"
 * works), then read in its character set: a byte order mark, else the
 * Content-Type charset, else what the file declares (XML declaration or
 * meta tag), else UTF-8.
 */
function decode(
  bytes: Buffer,
  headers: { encoding: string; type: string },
  maxBytes: number,
  url: string,
) {
  let out = bytes;
  const encodings = headers.encoding
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && e !== "identity");
  for (const encoding of encodings.reverse()) out = unpack(out, encoding, maxBytes, url);
  // Gzipped sitemaps (.xml.gz) arrive as raw gzip bytes.
  if (out[0] === 0x1f && out[1] === 0x8b) out = unpack(out, "gzip", maxBytes, url);
  if (out[0] === 0xef && out[1] === 0xbb && out[2] === 0xbf) return new TextDecoder().decode(out);
  if (out[0] === 0xfe && out[1] === 0xff) return new TextDecoder("utf-16be").decode(out);
  if (out[0] === 0xff && out[1] === 0xfe) return new TextDecoder("utf-16le").decode(out);
  const fromHeader = decoderFor(/;\s*charset\s*=\s*["']?([^"';\s]+)/i.exec(headers.type)?.[1]);
  // A charset in the text itself was read as ASCII, so it can't really be UTF-16.
  const inText = decoderFor(declaredCharset(out));
  const decoder =
    fromHeader ?? (inText && !inText.encoding.startsWith("utf-16") ? inText : new TextDecoder());
  return decoder.decode(out);
}

interface RequestOptions {
  maxBytes: number;
  resolve: Resolve;
  allowPrivate: boolean;
  userAgent?: string;
  timeoutMs?: number;
  /** Also read the body of an error answer (not a redirect), up to maxBytes. */
  errorBodies?: boolean;
}

/** One request, no redirects followed, connected only to a checked address. */
function requestOnce(url: URL, options: RequestOptions): Promise<Fetched> {
  const { maxBytes, resolve, allowPrivate } = options;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  return new Promise((done, fail) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // An IP address in the URL is never looked up: it is checked here.
    if (isIP(host) && privateAddress(host) && !allowPrivate)
      return fail(
        new FetchError(
          `${host} is a private address, which Pragnatics never reads`,
          "BLOCKED_ADDRESS",
          "blocked",
        ),
      );
    if (!isIP(host) && /^(?:localhost|.*\.localhost)\.?$/i.test(host) && !allowPrivate)
      return fail(
        new FetchError(
          `${host} is this machine, which Pragnatics never reads`,
          "BLOCKED_ADDRESS",
          "blocked",
        ),
      );
    const secure = url.protocol === "https:";
    let tlsDone = false;
    let settled = false;
    const finish = (error: unknown, value?: Fetched) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) fail(asFetchError(error, url.toString()));
      else done(value as Fetched);
    };
    const req = (secure ? https : http).request(
      url,
      {
        method: "GET",
        agent: false,
        lookup: checkedLookup(resolve, allowPrivate),
        headers: {
          "user-agent": options.userAgent ?? USER_AGENT,
          accept: "text/html,application/xml,text/xml,*/*",
          "accept-encoding": "gzip, deflate, br",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location ?? null;
        const headers = res.headersDistinct as Record<string, string[]>;
        const redirect = status >= 300 && status < 400;
        if (status !== 200 && (redirect || !options.errorBodies)) {
          // A redirect or an error: its body is never read or waited for.
          finish(null, { status, location, finalUrl: url.toString(), body: null, headers });
          res.on("error", () => {});
          res.destroy();
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy();
            finish(tooBig(url.toString(), maxBytes));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const body = decode(
              Buffer.concat(chunks),
              {
                encoding: String(res.headers["content-encoding"] ?? ""),
                type: String(res.headers["content-type"] ?? ""),
              },
              maxBytes,
              url.toString(),
            );
            finish(null, { status, location, finalUrl: url.toString(), body, headers });
          } catch (error) {
            finish(error);
          }
        });
        res.on("error", (e) => finish(e));
      },
    );
    req.on("socket", (socket) => {
      if (secure) socket.on("secureConnect", () => (tlsDone = true));
    });
    req.on("error", (e) => finish(e));
    const timer = setTimeout(() => {
      // Nothing answered before a secure connection: https isn't there.
      // After it: a slow site, not a missing https.
      const code = secure && tlsDone ? "ERESPONSETIMEOUT" : "ETIMEDOUT";
      finish(
        new FetchError(
          `no answer in ${timeoutMs / 1000} seconds`,
          code,
          code === "ETIMEDOUT" ? "unavailable" : "other",
        ),
      );
      req.destroy();
    }, timeoutMs);
    req.end();
  });
}

export interface FetcherOptions {
  /** Milliseconds since 1970 (tests: a fake clock). */
  now?: () => number;
  /** Waits this many milliseconds (tests: moves the fake clock). */
  sleep?: (ms: number) => Promise<void>;
  /** The DNS lookup (tests: a fake DNS). Every address is still checked. */
  resolve?: Resolve;
}
export function politeFetcher(gapSeconds = 1, options: FetcherOptions = {}): Fetcher {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? pause;
  const resolve = options.resolve ?? systemResolve;
  const minGapMs = gapSeconds * 1000;
  let gapMs = minGapMs;
  let last = 0;
  return {
    setGap(seconds) {
      if (Number.isFinite(seconds) && seconds >= 0) gapMs = Math.max(minGapMs, seconds * 1000);
    },
    wait: () => (last ? Math.max(0, last + gapMs - now()) : 0),
    lastAt: () => last,
    resume(at) {
      // A time ahead of this clock (another machine's, a test's) is ignored.
      if (at > last && at <= now()) last = at;
    },
    async get(address, { follow, maxBytes, allowPrivate = false }) {
      let current = new URL(address);
      for (let hop = 0; ; hop++) {
        if (current.protocol !== "https:" && current.protocol !== "http:")
          throw new FetchError(`${current.protocol} addresses aren't read`, "EPROTOCOL", "other");
        const wait = last + gapMs - now();
        if (last && wait > 0) await sleep(wait);
        last = now();
        // Only the address a test routes on purpose may be private, not where it redirects.
        const response = await requestOnce(current, {
          maxBytes,
          resolve,
          allowPrivate: allowPrivate && hop === 0,
        });
        const redirect = response.status >= 300 && response.status < 400 && response.location;
        if (!follow || !redirect || hop >= MAX_REDIRECTS) return response;
        try {
          current = new URL(response.location as string, current);
        } catch {
          // A Location that isn't an address: the redirect is returned as it is.
          return response;
        }
      }
    },
  };
}

export interface PageOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
  userAgent: string;
  /** The DNS lookup (tests: a fake DNS). Every address is still checked. */
  resolve?: Resolve;
  /**
   * When the whole read must be over (Date.now() milliseconds), redirects included: each
   * request gets at most the time left, and running out is an EDEADLINE FetchError.
   */
  deadline?: number;
  /**
   * Local testing only: where an origin is really served (`https://example.com` →
   * `http://127.0.0.1:4000`). A routed request may go to a private address; the page keeps
   * its own address (finalUrl, redirects).
   */
  routes?: Record<string, string>;
  /**
   * Called with each answer as it comes, redirects included (its address and HTTP status),
   * so a caller knows the chain even when a later step fails.
   */
  onAnswer?: (url: string, status: number) => void;
}

const outOfTime = () => new FetchError("the read ran out of time", "EDEADLINE", "other");

/** A page as fetchPage read it. */
export interface Page {
  status: number;
  /** The address after redirects. */
  finalUrl: string;
  /** Every address a redirect went to, in order. */
  redirects: string[];
  headers: Record<string, string[]>;
  /** The body, also of an error answer (a firewall's page); null after too many redirects. */
  body: string | null;
}

/**
 * One page, redirects followed (at most `maxRedirects`), with its headers, the body of an
 * error answer too, and the same private-address guard as every other read. For checks a
 * person asks for (the tag check), so there is no gap between requests.
 */
export async function fetchPage(address: string, options: PageOptions): Promise<Page> {
  const resolve = options.resolve ?? systemResolve;
  const routes = new Map(
    Object.entries(options.routes ?? {}).map(([from, to]) => [new URL(from).origin, to]),
  );
  let current = new URL(address);
  const redirects: string[] = [];
  for (let hop = 0; ; hop++) {
    if (current.protocol !== "https:" && current.protocol !== "http:")
      throw new FetchError(`${current.protocol} addresses aren't read`, "EPROTOCOL", "other");
    const to = routes.get(current.origin);
    const real = to ? new URL(`${current.pathname}${current.search}`, to) : current;
    let timeoutMs = options.timeoutMs;
    let cut = false;
    if (options.deadline !== undefined) {
      const left = options.deadline - Date.now();
      if (left <= 0) throw outOfTime();
      if (left < timeoutMs) [timeoutMs, cut] = [left, true];
    }
    let response: Fetched;
    try {
      response = await requestOnce(real, {
        maxBytes: options.maxBytes,
        resolve,
        allowPrivate: to !== undefined,
        userAgent: options.userAgent,
        timeoutMs,
        errorBodies: true,
      });
    } catch (error) {
      // A request cut short by the deadline ran out of the read's time, not its own.
      const timedOut =
        error instanceof FetchError &&
        (error.code === "ETIMEDOUT" || error.code === "ERESPONSETIMEOUT");
      throw cut && timedOut ? outOfTime() : error;
    }
    const headers = response.headers ?? {};
    options.onAnswer?.(current.toString(), response.status);
    const redirect = response.status >= 300 && response.status < 400 && response.location;
    if (!redirect)
      return {
        status: response.status,
        finalUrl: current.toString(),
        redirects,
        headers,
        body: response.body,
      };
    if (hop >= options.maxRedirects)
      throw new FetchError(
        `more than ${options.maxRedirects} redirects`,
        "ETOOMANYREDIRECTS",
        "other",
      );
    try {
      current = new URL(response.location as string, current);
    } catch {
      throw new FetchError(
        `a redirect to an address that can't be read (${String(response.location).slice(0, 200)})`,
        "EBADREDIRECT",
        "other",
      );
    }
    redirects.push(current.toString());
  }
}
