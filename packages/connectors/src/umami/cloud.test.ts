// Umami Cloud against a fake server: the documented API address
// (https://api.umami.is/v1), routes without `/api`, and the key in an
// `x-umami-api-key` header. The real Umami Cloud is not called.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLOUD_SPACING_MS, isUmamiCloud, UMAMI_CLOUD_API, UmamiClient } from "./client.ts";

describe("Umami Cloud", () => {
  let server: Server;
  let base = "";
  const seen: { path: string; headers: IncomingHttpHeaders }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push({ path: req.url ?? "", headers: req.headers });
      const ok = req.headers["x-umami-api-key"] === "cloud-key";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(
        JSON.stringify(ok ? { id: "w", name: "Example", domain: "example.com" } : { error: "no" }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  /** A Cloud client whose requests go to the fake server instead of api.umami.is. */
  const cloudClient = (auth: ConstructorParameters<typeof UmamiClient>[0]["auth"]) => {
    const client = new UmamiClient({ baseUrl: UMAMI_CLOUD_API, auth });
    const url = client.url.bind(client);
    client.url = (path: string) => url(path).replace(UMAMI_CLOUD_API, base);
    return client;
  };

  it("knows Umami Cloud's addresses and nothing else", () => {
    expect(isUmamiCloud("https://api.umami.is/v1")).toBe(true);
    expect(isUmamiCloud("https://cloud.umami.is/websites/x")).toBe(true);
    expect(isUmamiCloud("https://umami.example.com")).toBe(false);
    expect(isUmamiCloud("https://api.umami.is.example.com")).toBe(false);
    expect(isUmamiCloud("not an address")).toBe(false);
  });

  it("drops /api from routes and sends the key as x-umami-api-key", async () => {
    const client = cloudClient({ apiKey: "cloud-key" });
    expect(client.cloud).toBe(true);
    expect(client.url("/api/websites/w/stats")).toBe(`${base}/websites/w/stats`);
    expect(await client.website("w")).toEqual({ name: "Example", domain: "example.com" });
    const last = seen.at(-1);
    expect(last?.path).toBe("/websites/w");
    expect(last?.headers["x-umami-api-key"]).toBe("cloud-key");
    expect(last?.headers.authorization).toBeUndefined();
  });

  it("refuses a username and password, and never asks Cloud for /api/config", async () => {
    const before = seen.length;
    const client = cloudClient({ username: "me", password: "pw" });
    await expect(client.website("w")).rejects.toThrow(/API key only/);
    expect(await client.hasLegacyConfig()).toBe(false);
    expect(seen.length).toBe(before);
  });

  it("keeps a self-hosted Umami as it was: /api routes and a bearer token", () => {
    const client = new UmamiClient({
      baseUrl: "https://umami.example.com/",
      auth: { apiKey: "k" },
    });
    expect(client.cloud).toBe(false);
    expect(client.url("/api/websites/w")).toBe("https://umami.example.com/api/websites/w");
  });

  it("keeps a self-hosted Umami's gate unpaced by Cloud's limit", async () => {
    const selfHosted = new UmamiClient({ baseUrl: base, auth: { apiKey: "k" } });
    const started = performance.now();
    // The adaptive gate alone: 500 ms spacing at first, never Cloud's floor on top.
    const release = await selfHosted.cooldown.acquire();
    release(false);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("Umami Cloud pacing on every attempt", () => {
  let server: Server;
  let base = "";
  const arrivals: number[] = [];
  let answered = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.headers["x-umami-api-key"] === "cloud-key") arrivals.push(performance.now());
      const n = req.headers["x-umami-api-key"] === "cloud-key" ? ++answered : 0;
      // The first answer asks for a cooldown (every waiting call then wakes
      // at once), and one more fails, so its retry goes through the gate too.
      if (n === 1) {
        res.writeHead(429, { "retry-after": "1", "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (n === 5) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "w", name: "Example", domain: "example.com" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  /** A Cloud client sending to the fake server; `starts` gets the time each attempt is let through. */
  const paced = (apiKey: string, starts: number[]) => {
    const client = new UmamiClient({ baseUrl: UMAMI_CLOUD_API, auth: { apiKey } });
    const url = client.url.bind(client);
    client.url = (path: string) => url(path).replace(UMAMI_CLOUD_API, base);
    const acquire = client.cooldown.acquire.bind(client.cooldown);
    client.cooldown.acquire = async (signal?: AbortSignal) => {
      const release = await acquire(signal);
      starts.push(performance.now());
      return release;
    };
    return client;
  };

  /** The most starts any 15 s holds. */
  const busiest = (times: number[]) => {
    let most = 0;
    for (const [i, start] of times.entries())
      most = Math.max(most, times.slice(i).filter((t) => t < start + 15_000).length);
    return most;
  };

  it("keeps every client of one key at least 334 ms apart and at most 45 starts in 15 s", async () => {
    expect(CLOUD_SPACING_MS).toBe(334);
    const starts: number[] = [];
    // Two clients of the same key (a sync and a history copy): one pace.
    const one = paced("cloud-key", starts);
    const two = paced("cloud-key", starts);
    const results = await Promise.all(
      Array.from({ length: 60 }, (_, i) => (i % 2 ? one : two).website("w")),
    );
    expect(results.every((r) => r.domain === "example.com")).toBe(true);
    // 60 calls, one cooldown and one failure tried again: 62 attempts.
    expect(starts.length).toBe(62);
    expect(arrivals.length).toBe(62);
    // The gate lets each start through only once its time has come, 334 ms
    // after the last. A start seen here (or at the server) can be late by
    // what else the process was doing, which moves one gap down and the next
    // up, so the checks allow for that: a gap may look up to 150 ms short,
    // and a 15 s window may catch one start more than the 45 the pace allows.
    // Still under Cloud's 50 either way.
    const TOLERANCE_MS = 150;
    const gaps = starts.slice(1).map((t, i) => t - (starts[i] as number));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(CLOUD_SPACING_MS - TOLERANCE_MS);
    // On average the pace holds: 61 gaps, one of them the 1 s cooldown.
    expect(
      ((starts.at(-1) as number) - (starts[0] as number)) / gaps.length,
    ).toBeGreaterThanOrEqual(CLOUD_SPACING_MS - 1);
    expect(busiest(starts)).toBeLessThanOrEqual(46);
    expect(busiest(arrivals)).toBeLessThanOrEqual(46);
  }, 60_000);

  it("never paces one key by another's", async () => {
    const starts: number[] = [];
    const other = paced("other-key", starts);
    const busy = paced("cloud-key", []);
    // Take the shared pace of cloud-key for a while.
    const waiting = Promise.all(Array.from({ length: 4 }, () => busy.website("w")));
    const started = performance.now();
    await other.website("w").catch(() => {});
    expect(starts.length).toBe(1);
    expect((starts[0] as number) - started).toBeLessThan(CLOUD_SPACING_MS);
    await waiting;
  }, 30_000);
});
