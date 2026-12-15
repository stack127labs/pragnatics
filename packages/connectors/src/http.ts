import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { Readable, Transform } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import zlib from "node:zlib";
import {
  PragnaticsError,
  privateAddress,
  privateCheckedLookup,
  type Resolve,
  systemResolve,
} from "@pragnatics/core";

// Small HTTP helper for connectors: time limits, retries with backoff, and
// clear error messages. Never waits forever.

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH";
  headers?: Record<string, string>;
  /** JSON, or URLSearchParams for a form (application/x-www-form-urlencoded). */
  body?: unknown;
  /** Per-attempt time limit. Default 60 s. */
  timeoutMs?: number;
  /** Extra attempts after a network error or a 5xx/429 response. Default 3. */
  retries?: number;
  signal?: AbortSignal;
  onRetry?: (retryAfter: number | null) => void;
  onRequest?: () => void;
  cooldown?: RequestCooldown;
  /**
   * Follow redirects (the default). False for an address a person typed
   * (Umami): a redirect then fails with HTTP 3xx and its body is never read,
   * so a request cannot be sent on to another address.
   */
  followRedirects?: boolean;
  /**
   * Read numbers with a fraction or exponent, and whole numbers too big for
   * a float, as their exact text (a string) instead of a float: money
   * (`parseJsonExact`). Whole numbers that fit stay numbers.
   */
  exactNumbers?: boolean;
  /** The fetch to send with (checkedFetch for an address a person gave). Default: global fetch. */
  fetch?: typeof fetch;
}

/** A request refused before it was sent: the host is at a private address. Never tried again. */
export class BlockedAddress extends PragnaticsError {
  constructor(message: string) {
    super(message);
    this.name = "BlockedAddress";
  }
}

/**
 * A `fetch` for an address a person gave, that connects only to a public
 * address unless `allowPrivate`: the host's address is checked when each
 * connection is made (the site reader's checked lookup), so a DNS answer
 * that changes after setup (DNS rebinding) can't reach this machine or its
 * network. It follows no redirects (`redirect: "manual"` behaviour). It asks
 * for gzip, deflate or br and decodes the answer as fetch does, reading at
 * most `maxBodyBytes` once decoded; enough of fetch for requestJson.
 */
export function checkedFetch(
  options: { resolve?: Resolve; allowPrivate?: boolean; maxBodyBytes?: number } = {},
): typeof fetch {
  const allowPrivate = options.allowPrivate ?? false;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const blocked = (host: string, address = host) =>
    new BlockedAddress(
      `${host} is at a private or local address (${address}); Pragnatics connects this Umami only at a public address. An admin can add a Umami at a local address.`,
    );
  const lookup = privateCheckedLookup(options.resolve ?? systemResolve, allowPrivate, blocked);
  // Kept-alive connections, each checked by the lookup when it was made. An
  // idle one doesn't keep the process running, and closes after 5 s.
  const agents = {
    "http:": new http.Agent({ keepAlive: true, timeout: 5000, lookup }),
    "https:": new https.Agent({ keepAlive: true, timeout: 5000, lookup }),
  };
  return ((input: string | URL | Request, init: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const host = url.hostname.replace(/^\[|\]$/g, "");
      // An IP address in the address is never looked up: it is checked here.
      if (
        !allowPrivate &&
        (isIP(host) ? privateAddress(host) : /^(?:.*\.)?localhost\.?$/i.test(host))
      )
        return reject(blocked(host));
      if (url.protocol !== "http:" && url.protocol !== "https:")
        return reject(new PragnaticsError(`Not a web address: ${url.protocol}`));
      let body: Buffer | undefined;
      try {
        body = requestBody(init.body);
      } catch (error) {
        return reject(error);
      }
      const headers = new Headers(init.headers);
      if (!headers.has("accept-encoding")) headers.set("accept-encoding", "gzip, deflate, br");
      // A known length, not a chunked body: some servers and proxies refuse those.
      if (body) headers.set("content-length", String(body.length));
      const req = (url.protocol === "https:" ? https : http).request(
        url,
        {
          method: init.method ?? "GET",
          headers: Object.fromEntries(headers),
          agent: agents[url.protocol],
          lookup,
          signal: init.signal ?? undefined,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const headers = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2)
            headers.append(res.rawHeaders[i] as string, res.rawHeaders[i + 1] as string);
          const empty = [101, 204, 205, 304].includes(status) || init.method === "HEAD";
          try {
            if (empty) res.resume();
            const decoded = empty ? null : decode(res, headers, maxBodyBytes);
            resolve(
              new Response(decoded && (Readable.toWeb(decoded) as ReadableStream<Uint8Array>), {
                status,
                statusText: res.statusMessage,
                headers,
              }),
            );
          } catch (error) {
            res.destroy();
            reject(error);
          }
        },
      );
      req.on("error", reject);
      req.end(body);
    })) as typeof fetch;
}

/** The most a checkedFetch answer may hold once decoded: 256 MB. */
export const MAX_BODY_BYTES = 256 * 1024 * 1024;

/** An answer larger than Pragnatics reads (or a compressed one that grows past it). Never tried again. */
export class AnswerTooLarge extends PragnaticsError {
  constructor(limit: number) {
    super(
      `The answer is larger than ${Math.round(limit / 1024 / 1024)} MB, which Pragnatics does not read`,
    );
    this.name = "AnswerTooLarge";
  }
}

/** An answer whose compression could not be undone. Temporary, like a network error. */
export class BadEncoding extends PragnaticsError {
  constructor(encoding: string) {
    super(`The answer's ${encoding} compression could not be read`);
    this.name = "BadEncoding";
  }
}

function requestBody(body: RequestInit["body"]): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof Uint8Array) return Buffer.from(body);
  throw new PragnaticsError("checkedFetch sends only a text, form or byte body");
}

/** Undoes `deflate`, with or without its zlib header (servers send both). */
function inflateAny(): Transform {
  let inner: zlib.Inflate | zlib.InflateRaw | null = null;
  const out = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!inner) {
        // A zlib header's first byte names method 8 (deflate) in its low bits.
        inner = ((chunk[0] ?? 0) & 0x0f) === 8 ? zlib.createInflate() : zlib.createInflateRaw();
        inner.on("data", (data: Buffer) => out.push(data));
        inner.on("error", (error) => out.destroy(error));
      }
      inner.write(chunk, () => done());
    },
    flush(done) {
      if (!inner) return done();
      inner.once("end", () => done());
      inner.end();
    },
  });
  return out;
}

/**
 * The answer's body with its content-encoding undone (gzip, deflate or br;
 * listed ones in reverse order), stopped with AnswerTooLarge past `limit`
 * bytes; BadEncoding for another encoding. The encoding and length headers are removed: they described the
 * body as sent.
 */
function decode(res: http.IncomingMessage, headers: Headers, limit: number): Readable {
  const codings = (headers.get("content-encoding") ?? "")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c && c !== "identity");
  const steps: Transform[] = [];
  for (const coding of codings.reverse()) {
    const step =
      coding === "gzip" || coding === "x-gzip"
        ? zlib.createGunzip()
        : coding === "deflate"
          ? inflateAny()
          : coding === "br"
            ? zlib.createBrotliDecompress()
            : null;
    // Thrown: checkedFetch then fails without reading the body.
    if (!step) throw new BadEncoding(coding.slice(0, 20));
    steps.push(step);
  }
  if (codings.length) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  let seen = 0;
  const out = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > limit) return done(new AnswerTooLarge(limit));
      done(null, chunk);
    },
  });
  const what = codings.join(", ");
  // One error for the reader: the socket's own, AnswerTooLarge, or
  // BadEncoding for anything zlib says (its message is not kept). Every
  // stream stops with it.
  const fail = (error: Error) => {
    res.destroy();
    for (const step of steps) step.destroy();
    out.destroy(error);
  };
  res.on("error", fail);
  // Done, or stopped early (cancelled, too large, an error): stop the rest too.
  out.on("close", () => {
    if (!res.complete) res.destroy();
    for (const step of steps) step.destroy();
  });
  let from: Readable = res;
  for (const step of steps) {
    step.on("error", () => fail(new BadEncoding(what)));
    from = from.pipe(step);
  }
  from.pipe(out);
  return out;
}

const retryable = (status: number) => status === 429 || status >= 500;

/** Longest wait a server may ask for (Retry-After) before we give up for this run. */
export const MAX_RETRY_AFTER_MS = 5 * 60_000;

/** One gate per connector client. All attempts re-check it after waking. */
export class RequestCooldown {
  private until = 0;
  private stopped: HttpError | undefined;
  private readonly stopWaiting = new AbortController();

  defer(error: HttpError, wait: number) {
    this.until = Math.max(this.until, performance.now() + wait);
    if (wait > MAX_RETRY_AFTER_MS) {
      this.stopped = error;
      this.stopWaiting.abort(error);
    }
  }

  get blocked() {
    if (this.stopped) throw this.stopped;
    return this.remainingMs > 0;
  }

  async wait(signal?: AbortSignal) {
    const stopped = this.stopWaiting.signal;
    const waiting = signal ? AbortSignal.any([signal, stopped]) : stopped;
    try {
      await sleep(this.remainingMs, undefined, { signal: waiting });
    } catch (error) {
      throw this.stopped ?? error;
    }
  }

  get remainingMs() {
    return Math.max(0, this.until - performance.now());
  }

  async acquire(signal?: AbortSignal): Promise<(failed?: boolean) => void> {
    while (this.blocked) await this.wait(signal);
    signal?.throwIfAborted();
    return () => {};
  }
}

const MIN_SPACING_MS = 62.5;
/**
 * A reply this slow means the service is struggling. Heavy breakdown queries on
 * a large site can take a second or two, so a lower limit would slow every
 * request, including cheap ones, for no reason.
 */
const SLOW_RESPONSE_MS = 5000;

/** What SharedPace reads the time with and waits on. */
export interface PaceClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<unknown>;
}

const realClock: PaceClock = {
  now: () => performance.now(),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};

/**
 * Start times at least `spacingMs` apart, and at most `maxPerWindow` in any
 * `windowMs`, shared by several gates (Umami Cloud: every client of one API
 * key in this process), so their attempts together keep a service's fixed
 * rate limit. Waiters go one at a time, in order. Each one checks the real
 * time of the last start when it wakes, never a time reserved in advance, so
 * waiters that all wake late together (the event loop was busy, the machine
 * slept) still start one spacing apart. A start taken and then not used (the
 * caller stopped) still counts: never more, only less.
 */
export class SharedPace {
  /** Real start times within the last window, oldest first. */
  private readonly starts: number[] = [];
  /** Settles when the waiter ahead is done. */
  private tail: Promise<void> = Promise.resolve();

  constructor(
    readonly spacingMs: number,
    readonly window: { maxPerWindow: number; windowMs: number } = {
      maxPerWindow: Number.POSITIVE_INFINITY,
      windowMs: 0,
    },
    /** The clock (tests: a fake one that can stall). */
    private readonly clock: PaceClock = realClock,
  ) {}

  /** The earliest a start may happen now, from the starts already made. */
  private earliest(now: number) {
    const { maxPerWindow, windowMs } = this.window;
    while (
      this.starts.length &&
      (this.starts[0] as number) <= now - Math.max(windowMs, this.spacingMs)
    )
      this.starts.shift();
    const last = this.starts.at(-1);
    let at = last === undefined ? now : Math.max(now, last + this.spacingMs);
    if (this.starts.length >= maxPerWindow)
      at = Math.max(at, (this.starts[this.starts.length - maxPerWindow] as number) + windowMs);
    return at;
  }

  /** Waits for its turn and the next allowed start time, and takes it. */
  async take(signal?: AbortSignal) {
    const ahead = this.tail;
    let done = () => {};
    this.tail = new Promise<void>((resolve) => {
      done = resolve;
    });
    let ours = false;
    try {
      if (signal) {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const stop = () => reject(signal.reason);
          signal.addEventListener("abort", stop, { once: true });
          ahead.then(() => {
            signal.removeEventListener("abort", stop);
            resolve();
          });
        });
      } else await ahead;
      ours = true;
      // Timers may wake early or very late: check the real time every time.
      const { now } = this.clock;
      for (let left = this.earliest(now()) - now(); left > 0; ) {
        await this.clock.sleep(Math.ceil(left), signal);
        left = this.earliest(now()) - now();
      }
      this.starts.push(now());
    } finally {
      // A waiter that stopped before its turn lets the next go only after the one ahead.
      if (ours) done();
      else ahead.then(done);
    }
  }
}

/** Shared by every endpoint and HTTP attempt of one connector. */
export class AdaptiveRequestGate extends RequestCooldown {
  /**
   * The least time between the starts of two attempts. Every attempt passes
   * here (first tries, retries, and the ones that wake together after a
   * cooldown), so a service's fixed rate limit holds whatever the gate does.
   */
  private readonly minSpacing: number;
  private spacing: number;
  private concurrency = 1;
  private healthy = 0;
  private nextStart = 0;
  private inFlight = new Set<Promise<void>>();
  /** Also passed by other gates: their attempts and ours never start closer than its spacing. */
  private readonly pace?: SharedPace;

  constructor(options: { minSpacingMs?: number; pace?: SharedPace } = {}) {
    super();
    this.pace = options.pace;
    this.minSpacing = Math.max(MIN_SPACING_MS, options.minSpacingMs ?? 0);
    this.spacing = Math.max(500, this.minSpacing);
  }

  override async acquire(signal?: AbortSignal) {
    for (;;) {
      while (this.blocked) await this.wait(signal);
      signal?.throwIfAborted();
      const remaining = this.nextStart - performance.now();
      if (remaining > 0) {
        await sleep(Math.ceil(remaining), undefined, { signal });
        continue;
      }
      if (this.inFlight.size >= this.concurrency) {
        // All outstanding attempts have their own timeout. The caller's deadline
        // also applies while waiting for a slot.
        const waiting = new AbortController();
        const waitSignal = signal ? AbortSignal.any([signal, waiting.signal]) : waiting.signal;
        try {
          await Promise.race([...this.inFlight, sleep(60_000, undefined, { signal: waitSignal })]);
        } finally {
          waiting.abort();
        }
        continue;
      }
      let resolve = () => {};
      const promise = new Promise<void>((complete) => {
        resolve = complete;
      });
      // Counted in flight while it waits for the shared pace too, so this
      // gate's other attempts still wait their turn behind it.
      this.inFlight.add(promise);
      if (this.pace) {
        this.nextStart = performance.now() + this.spacing;
        let cooling = false;
        try {
          await this.pace.take(signal);
          // A cooldown asked for while waiting: its time comes first (the
          // start time taken is given up).
          cooling = this.blocked;
        } catch (error) {
          this.inFlight.delete(promise);
          resolve();
          throw error;
        }
        if (cooling) {
          this.inFlight.delete(promise);
          resolve();
          continue;
        }
      }
      const started = performance.now();
      this.nextStart = started + this.spacing;
      return (failed?: boolean) => {
        const elapsed = performance.now() - started;
        if (failed || (failed === false && elapsed > SLOW_RESPONSE_MS)) {
          this.healthy = 0;
          this.concurrency = 1;
          this.spacing = Math.min(2000, this.spacing * 2);
          this.nextStart = Math.max(this.nextStart, performance.now() + this.spacing);
        } else if (failed === false && ++this.healthy === 4) {
          this.healthy = 0;
          // 500 ms and one in flight, then 250/2, 125/3, down to 62.5 ms and four in flight.
          this.spacing = Math.max(this.minSpacing, this.spacing / 2);
          this.concurrency = Math.min(4, this.concurrency + 1);
        }
        this.inFlight.delete(promise);
        resolve();
      };
    }
  }
}

/** Reads a Retry-After header (seconds or an HTTP date) as milliseconds, or null. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (!header) return null;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, 8.64e15 - now);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** Fetches JSON. Throws HttpError with the status and a short reason on failure. */
export async function requestJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
  const {
    method = "GET",
    headers = {},
    body,
    timeoutMs = 60_000,
    retries = 3,
    signal,
    onRetry,
    onRequest,
    cooldown,
    followRedirects = true,
    exactNumbers = false,
    fetch: send = fetch,
  } = options;
  let lastError: unknown;
  let serverWaitMs: number | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      // Wait as long as the server asked (429/503 Retry-After), else back off.
      const backoff = Math.min(30_000, 1000 * 2 ** (attempt - 1));
      const wait = serverWaitMs ?? backoff;
      if (wait > 0) await sleep(wait, undefined, { signal });
      serverWaitMs = null;
    }
    const release = await cooldown?.acquire(signal);
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let failed = true;
    try {
      signal?.throwIfAborted();
      onRequest?.();
      const form = body instanceof URLSearchParams;
      const response = await send(url, {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined
            ? {}
            : {
                "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
              }),
          ...headers,
        },
        body: body === undefined ? undefined : form ? body.toString() : JSON.stringify(body),
        signal: combined,
        redirect: followRedirects ? "follow" : "manual",
      });
      if (!followRedirects && response.status >= 300 && response.status < 400) {
        failed = false;
        await response.body?.cancel().catch(() => {});
        throw new HttpError(
          `${method} ${new URL(url).pathname} failed: HTTP ${response.status} redirect, which Pragnatics does not follow`,
          response.status,
        );
      }
      if (!response.ok) {
        const asked = retryable(response.status)
          ? retryAfterMs(response.headers.get("retry-after"))
          : null;
        const throttle = response.status === 429 || response.status === 503;
        failed = retryable(response.status);
        const stop = asked !== null && asked > MAX_RETRY_AFTER_MS;
        // Publish the header as soon as it arrives, before reading the response body.
        const cooldownError = new HttpError(
          `${method} ${new URL(url).pathname} failed: HTTP ${response.status} (the server asked to wait ${Math.round((asked ?? 0) / 1000)} s; trying again next run)`,
          response.status,
          asked,
        );
        if (asked !== null || (throttle && attempt === retries))
          cooldown?.defer(cooldownError, asked ?? 60_000);
        const text = (await response.text().catch(() => "")).slice(0, 200);
        const error = new HttpError(
          `${method} ${new URL(url).pathname} failed: HTTP ${response.status}${text ? ` ${text}` : ""}`,
          response.status,
          asked,
        );
        if (stop) throw cooldownError;
        if (retryable(response.status) && attempt < retries) {
          onRetry?.(asked);
          serverWaitMs = asked !== null && cooldown ? 0 : asked;
          lastError = error;
          continue;
        }
        throw error;
      }
      const text = await response.text();
      failed = false;
      // 204 No Content: an answer with nothing in it (Sovrn: no data for the range).
      if (response.status === 204) return null as T;
      const what = `${method} ${new URL(url).pathname}`;
      return exactNumbers ? parseJsonExact<T>(text, what) : parseJson<T>(text, what);
    } catch (error) {
      if (
        error instanceof HttpError ||
        error instanceof BlockedAddress ||
        error instanceof AnswerTooLarge
      )
        throw error;
      if (signal?.aborted) throw signal.reason ?? error;
      const where = `${method} ${new URL(url).host}${new URL(url).pathname}`;
      lastError =
        error instanceof NotJsonAnswer || error instanceof BadEncoding
          ? error
          : requestFailed(where, error, timeout.aborted, timeoutMs);
      if (attempt >= retries) break;
      onRetry?.(null);
    } finally {
      release?.(signal?.aborted ? undefined : failed);
    }
  }
  throw lastError instanceof Error ? lastError : new PragnaticsError(`${method} failed`);
}

/**
 * An answer that is not JSON (often a proxy's or a login page). Temporary,
 * like a network error: it is tried again.
 */
export class NotJsonAnswer extends PragnaticsError {
  constructor(what: string) {
    super(`${what} answered with something that is not JSON`);
    this.name = "NotJsonAnswer";
  }
}

/**
 * A service's answer read as JSON. An answer that is not JSON fails with a
 * fixed message: the parser's own message repeats the answer's text, which
 * can hold anything (a token, a page with private details).
 */
export function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new NotJsonAnswer(what);
  }
}

/** A JSON string (kept as it is) or a JSON number. */
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/**
 * Like `parseJson`, but numbers are never rounded: a number with a fraction
 * or an exponent (0.12345678901234567, 1.2e-7), or a whole number past
 * 2^53, comes back as its exact text, a string. Whole numbers that a float
 * holds exactly stay numbers. For money, where a float's rounding is wrong.
 */
export function parseJsonExact<T>(text: string, what: string): T {
  const exact = text.replace(JSON_TOKEN, (token) =>
    token.startsWith('"') || (!/[.eE]/.test(token) && Number.isSafeInteger(Number(token)))
      ? token
      : `"${token}"`,
  );
  return parseJson<T>(exact, what);
}

/**
 * A request that got no answer, in Pragnatics' words: it timed out, or it could
 * not connect, with the network's code (ECONNREFUSED) when there is one. The
 * network's own message is never kept.
 */
export function requestFailed(
  where: string,
  error: unknown,
  timedOut: boolean,
  timeoutMs: number,
): PragnaticsError {
  if (timedOut) return new PragnaticsError(`${where} timed out after ${timeoutMs} ms`);
  const code = (error as { cause?: { code?: unknown } }).cause?.code;
  return new PragnaticsError(
    `${where} could not connect${typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? `: ${code}` : ""}`,
  );
}
