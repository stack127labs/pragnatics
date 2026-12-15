import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { PragnaticsError } from "@pragnatics/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AdaptiveRequestGate,
  AnswerTooLarge,
  BadEncoding,
  BlockedAddress,
  checkedFetch,
  HttpError,
  NotJsonAnswer,
  requestJson,
  retryAfterMs,
} from "./http.ts";
import { ServiceFormatError } from "./types.ts";
import { UmamiClient } from "./umami/client.ts";

/** A tiny local server. Each path answers from a list of replies, in order. */
let server: Server;
let base = "";
const replies = new Map<
  string,
  {
    status: number;
    body: unknown;
    /** Sent as it is, instead of `body` as JSON. */
    raw?: string;
    headers?: Record<string, string>;
    waitFor?: Promise<void>;
  }[]
>();
const hits = new Map<string, number[]>();

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const path = (req.url ?? "").split("?")[0] ?? "";
    hits.set(path, [...(hits.get(path) ?? []), Date.now()]);
    const queue = replies.get(path) ?? [];
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    await reply?.waitFor;
    res.writeHead(reply?.status ?? 404, { "content-type": "application/json", ...reply?.headers });
    res.end(reply?.raw ?? JSON.stringify(reply?.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(
  () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
);

describe("requestJson", () => {
  it("reads Retry-After as seconds or as a date", () => {
    expect(retryAfterMs("3")).toBe(3000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(retryAfterMs("soon")).toBeNull();
    expect(retryAfterMs(null)).toBeNull();
  });

  it("does not follow a redirect when told not to, and never reads where it points", async () => {
    replies.set("/moved", [
      { status: 302, body: { secret: "x" }, headers: { location: "/target" } },
    ]);
    replies.set("/target", [{ status: 200, body: { name: "private" } }]);
    const error = await requestJson(`${base}/moved`, { followRedirects: false, retries: 0 }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(302);
    expect((error as Error).message).toBe(
      "GET /moved failed: HTTP 302 redirect, which Pragnatics does not follow",
    );
    expect(hits.get("/target")).toBeUndefined();
    // Followed by default.
    expect(await requestJson(`${base}/moved`, { retries: 0 })).toEqual({ name: "private" });
  });

  it("waits as long as the server asks before trying again", async () => {
    replies.set("/slow", [
      { status: 429, body: {}, headers: { "retry-after": "1" } },
      { status: 200, body: { ok: true } },
    ]);
    expect(await requestJson(`${base}/slow`)).toEqual({ ok: true });
    const [first, second] = hits.get("/slow") ?? [];
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(950);
  });

  it("fails with a fixed message, never the answer's text, when a 200 answer is not JSON", async () => {
    replies.set("/not-json", [{ status: 200, body: null, raw: '"private-token-12345' }]);
    const error = (await requestJson(`${base}/not-json`, { retries: 1 }).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error).toBeInstanceOf(NotJsonAnswer);
    expect(error).toBeInstanceOf(PragnaticsError);
    expect(error.message).toBe("GET /not-json answered with something that is not JSON");
    // Often a proxy's page for a moment: tried again, like a network error.
    expect(hits.get("/not-json")).toHaveLength(2);
  });

  it("keeps only the network's code when it cannot connect", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const error = (await requestJson(`http://127.0.0.1:${port}/x`, { retries: 0 }).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error).toBeInstanceOf(PragnaticsError);
    expect(error.message).toBe(`GET 127.0.0.1:${port}/x could not connect: ECONNREFUSED`);
  });

  it("gives up for this run when the server asks for a very long wait", async () => {
    replies.set("/busy", [{ status: 503, body: {}, headers: { "retry-after": "3600" } }]);
    const error = (await requestJson(`${base}/busy`).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(HttpError);
    expect(error.message).toMatch(/asked to wait 3600 s/);
    expect(hits.get("/busy")).toHaveLength(1);
  });
});

describe("UmamiClient answers", () => {
  const client = () =>
    new UmamiClient({ baseUrl: base, auth: { apiKey: "umami_test" }, timeoutMs: 5000 });

  it("applies one connector's Retry-After to another retry and a new login", async () => {
    const umami = new UmamiClient({ baseUrl: base, auth: { username: "test", password: "test" } });
    const login = "/api/auth/login";
    const throttled = "/api/websites/cool/event-data/slow";
    const other = "/api/websites/cool/event-data/flaky";
    const expired = "/api/websites/cool/event-data/expired";
    hits.delete(login);
    hits.delete(throttled);
    hits.delete(other);
    hits.delete(expired);
    replies.set(login, [{ status: 200, body: { token: "test" } }]);
    // 3 s exceeds the worst-case spacing queue after 429 + 500 (~2 s without shared cooldown).
    replies.set(throttled, [
      { status: 429, headers: { "retry-after": "3" }, body: {} },
      { status: 200, body: [] },
    ]);
    let notify: () => void = () => {};
    const headerSeen = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const stop = new AbortController();
    const watchdog = setTimeout(() => {
      notify();
      stop.abort(new Error("Timed out waiting for Retry-After test requests"));
    }, 16_000);
    // 1 login + 7 warm answers = 8 healthy answers, opening 3 slots in flight.
    replies.set("/api/websites/cool/event-data/warm", [{ status: 200, body: [] }]);
    // Hold both in-flight requests until `slow` receives Retry-After, so `flaky`'s
    // 500 cannot drop concurrency to 1 before `slow` acquires a slot.
    replies.set(other, [
      { status: 500, body: {}, waitFor: headerSeen },
      { status: 200, body: [] },
    ]);
    replies.set(expired, [
      { status: 401, body: {}, waitFor: headerSeen },
      { status: 200, body: [] },
    ]);
    const waitForHit = async (path: string, pending: Promise<unknown>) => {
      let settled = false;
      let failed = false;
      let err: unknown;
      pending.then(
        () => {
          settled = true;
        },
        (error: unknown) => {
          settled = true;
          failed = true;
          err = error;
        },
      );
      while (!hits.has(path)) {
        if (failed) throw err;
        if (settled) throw new Error(`Request to ${path} finished before hitting server`);
        stop.signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    let expiring: Promise<unknown> | undefined;
    let flaky: Promise<unknown> | undefined;
    try {
      for (let i = 0; i < 7; i++) await umami.eventData("cool", "warm", stop.signal);
      expiring = umami.eventData("cool", "expired", stop.signal);
      await waitForHit(expired, expiring);
      flaky = umami.eventData("cool", "flaky", stop.signal);
      await waitForHit(other, flaky);
      await Promise.all([expiring, flaky, umami.eventData("cool", "slow", stop.signal, notify)]);
    } finally {
      clearTimeout(watchdog);
      notify();
      stop.abort();
      await Promise.allSettled([expiring, flaky]);
    }
    const start = hits.get(throttled)?.[0] ?? 0;
    expect(hits.get(other)?.[0] ?? 0).toBeLessThanOrEqual(start);
    expect((hits.get(other)?.[1] ?? 0) - start).toBeGreaterThanOrEqual(2950);
    expect((hits.get(login)?.at(-1) ?? 0) - start).toBeGreaterThanOrEqual(2950);
  }, 20_000);

  it("paces every endpoint on one gate and slows after a failed attempt", async () => {
    const umami = client();
    const stats = "/api/websites/pace/stats";
    const events = "/api/websites/pace/events";
    const props = "/api/websites/pace/event-data/fixture-event";
    replies.set(stats, [
      { status: 200, body: { pageviews: 0, visits: 0, visitors: 0, bounces: 0, totaltime: 0 } },
    ]);
    replies.set(events, [{ status: 200, body: { data: [], count: 0 } }]);
    replies.set(props, [
      { status: 500, body: {} },
      { status: 200, body: [] },
    ]);
    await umami.stats("pace", new Date(0), new Date(1000));
    await umami.events("pace", new Date(0), new Date(1000), { pageSize: 10 });
    const umamiTrouble = umami.eventData("pace", "fixture-event");
    while (!hits.has(props)) await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.all([umamiTrouble, umami.stats("pace", new Date(0), new Date(1000))]);

    expect((hits.get(events)?.[0] ?? 0) - (hits.get(stats)?.[0] ?? 0)).toBeGreaterThanOrEqual(475);
    expect((hits.get(stats)?.[1] ?? 0) - (hits.get(props)?.[0] ?? 0)).toBeGreaterThanOrEqual(975);
  }, 10_000);

  it("ramps a healthy service up to four requests in flight, and drops to one after a failure", async () => {
    const gate = new AdaptiveRequestGate();
    // 4 healthy answers per step: 500 ms/1, 250 ms/2, 125 ms/3, then 62.5 ms/4.
    for (let i = 0; i < 12; i++) (await gate.acquire())(false);
    const held = [];
    for (let i = 0; i < 4; i++) held.push(await gate.acquire());
    let fifth = false;
    const next = gate.acquire().then((release) => {
      fifth = true;
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fifth).toBe(false);
    for (const release of held.slice(1)) release(false);
    held[0]?.(true);
    (await next)(false);
    // After the failure only one request may be in flight again.
    const one = await gate.acquire();
    let second = false;
    const after = gate.acquire().then((release) => {
      second = true;
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(second).toBe(false);
    one(false);
    (await after)(false);
  }, 15_000);

  it("accepts totals as numbers, strings or { value }", async () => {
    replies.set("/api/websites/w/stats", [
      {
        status: 200,
        body: { pageviews: "12", visitors: { value: 5 }, visits: 7, bounces: 2, totaltime: "23" },
      },
    ]);
    expect(await client().stats("w", new Date(0), new Date(1000))).toEqual({
      pageviews: 12,
      visitors: 5,
      visits: 7,
      bounces: 2,
      totaltime: 23,
    });
  });

  it("fails with a clear error when an answer has an unexpected shape", async () => {
    replies.set("/api/websites/w/events", [{ status: 200, body: { rows: [], total: 0 } }]);
    const error = (await client()
      .events("w", new Date(0), new Date(1000), { pageSize: 10 })
      .catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(ServiceFormatError);
    expect(error.message).toMatch(/\/api\/websites\/…\/events/);
  });
});

describe("checkedFetch: the transport of an address a person gave", () => {
  let server: Server;
  let base = "";
  let hits = 0;
  const sockets = new Set<unknown>();

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++;
      sockets.add(req.socket);
      if (req.url === "/moved") {
        res.writeHead(302, { location: "http://example.com/" });
        res.end();
        return;
      }
      if (req.url === "/empty") {
        res.writeHead(204);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", "x-two": "a" });
        res.end(JSON.stringify({ method: req.method, body, key: req.headers["x-key"] ?? null }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("sends and reads like fetch when the address is allowed", async () => {
    const send = checkedFetch({ allowPrivate: true });
    expect(
      await requestJson(`${base}/x`, {
        method: "POST",
        body: { a: 1 },
        headers: { "x-key": "k" },
        fetch: send,
      }),
    ).toEqual({ method: "POST", body: '{"a":1}', key: "k" });
    expect(await requestJson(`${base}/empty`, { fetch: send })).toBeNull();
    // A redirect is never followed.
    await expect(
      requestJson(`${base}/moved`, { fetch: send, followRedirects: false }),
    ).rejects.toThrow(/HTTP 302 redirect/);
  });

  it("keeps a checked connection alive for the next request", async () => {
    const send = checkedFetch({ allowPrivate: true });
    sockets.clear();
    for (let i = 0; i < 3; i++) await requestJson(`${base}/x`, { fetch: send });
    expect(sockets.size).toBe(1);
  });

  it("refuses a private address at once, without trying again", async () => {
    const before = hits;
    const started = performance.now();
    const send = checkedFetch();
    await expect(requestJson(`${base}/x`, { fetch: send })).rejects.toThrow(BlockedAddress);
    await expect(requestJson("http://localhost:1/x", { fetch: send, retries: 3 })).rejects.toThrow(
      BlockedAddress,
    );
    const named = checkedFetch({ resolve: async () => [{ address: "10.0.0.5", family: 4 }] });
    await expect(requestJson("http://inside.example/x", { fetch: named })).rejects.toThrow(
      /10\.0\.0\.5/,
    );
    expect(hits).toBe(before);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("checkedFetch: a server that always compresses", () => {
  let server: Server;
  let base = "";
  const seen: {
    url: string;
    acceptEncoding: string | null;
    length: string | null;
    chunked: boolean;
    body: string;
  }[] = [];
  const answer = JSON.stringify({
    ok: true,
    list: Array.from({ length: 200 }, (_, i) => `/page-${i}`),
  });

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const url = req.url ?? "";
        seen.push({
          url,
          acceptEncoding: req.headers["accept-encoding"] ?? null,
          length: req.headers["content-length"] ?? null,
          chunked: req.headers["transfer-encoding"] === "chunked",
          body,
        });
        // Whatever was asked for.
        const send = (encoding: string, bytes: Buffer) => {
          res.writeHead(200, { "content-type": "application/json", "content-encoding": encoding });
          res.end(bytes);
        };
        if (url === "/gzip") return send("gzip", zlib.gzipSync(answer));
        if (url === "/br") return send("br", zlib.brotliCompressSync(answer));
        if (url === "/deflate") return send("deflate", zlib.deflateSync(answer));
        if (url === "/deflate-raw") return send("deflate", zlib.deflateRawSync(answer));
        if (url === "/twice") return send("deflate, gzip", zlib.gzipSync(zlib.deflateSync(answer)));
        if (url === "/broken") return send("gzip", Buffer.from("not gzip at all"));
        if (url === "/unknown") return send("zstd", Buffer.from(answer));
        // 4 MB of spaces, a few KB compressed.
        if (url === "/bomb") return send("gzip", zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024, " ")));
        if (url === "/big") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(" ".repeat(64 * 1024));
          return;
        }
        if (url === "/post") return send("gzip", zlib.gzipSync(JSON.stringify({ got: body })));
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("asks for gzip, deflate or br and reads each of them", async () => {
    const send = checkedFetch({ allowPrivate: true });
    for (const path of ["/gzip", "/br", "/deflate", "/deflate-raw", "/twice"])
      expect(await requestJson(`${base}${path}`, { fetch: send, retries: 0 })).toEqual(
        JSON.parse(answer),
      );
    expect(seen.at(-1)?.acceptEncoding).toBe("gzip, deflate, br");
    // The caller's own choice is kept.
    const raw = await send(`${base}/gzip`, { headers: { "accept-encoding": "gzip" } });
    expect(seen.at(-1)?.acceptEncoding).toBe("gzip");
    expect(raw.headers.get("content-encoding")).toBeNull();
    expect(await raw.json()).toEqual(JSON.parse(answer));
  });

  it("sends a POST body with its length, not in chunks", async () => {
    const send = checkedFetch({ allowPrivate: true });
    const body = { name: "Página", list: [1, 2, 3] };
    expect(
      await requestJson(`${base}/post`, { method: "POST", body, fetch: send, retries: 0 }),
    ).toEqual({ got: JSON.stringify(body) });
    const sent = seen.at(-1);
    expect(sent?.chunked).toBe(false);
    expect(sent?.length).toBe(String(Buffer.byteLength(JSON.stringify(body))));
    await requestJson(`${base}/post`, {
      method: "POST",
      body: new URLSearchParams({ a: "1" }),
      fetch: send,
      retries: 0,
    });
    expect(seen.at(-1)).toMatchObject({ length: "3", body: "a=1", chunked: false });
  });

  it("stops an answer that grows past the limit once decoded, without trying again", async () => {
    const send = checkedFetch({ allowPrivate: true, maxBodyBytes: 1024 * 1024 });
    const before = seen.length;
    await expect(requestJson(`${base}/bomb`, { fetch: send, retries: 2 })).rejects.toThrow(
      AnswerTooLarge,
    );
    await expect(
      requestJson(`${base}/big`, {
        fetch: checkedFetch({ allowPrivate: true, maxBodyBytes: 1000 }),
        retries: 2,
      }),
    ).rejects.toThrow(/larger than/);
    expect(seen.length - before).toBe(2);
  });

  it("fails a broken or unknown compression with its own message, tried again like a network error", async () => {
    const send = checkedFetch({ allowPrivate: true });
    const before = seen.length;
    const broken = requestJson(`${base}/broken`, { fetch: send, retries: 1, onRetry: () => {} });
    await expect(broken).rejects.toThrow(BadEncoding);
    await expect(requestJson(`${base}/broken`, { fetch: send, retries: 0 })).rejects.toThrow(
      "The answer's gzip compression could not be read",
    );
    await expect(requestJson(`${base}/unknown`, { fetch: send, retries: 0 })).rejects.toThrow(
      "The answer's zstd compression could not be read",
    );
    // The broken one was tried twice.
    expect(seen.slice(before).filter((r) => r.url === "/broken")).toHaveLength(3);
  });
});
