import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HttpError } from "../http.ts";
import { BingClient, bingApiKey, bingConfig, PacedGate } from "./client.ts";

/** A tiny local Bing. Each method answers with the next reply in its list. */
let server: Server;
let base = "";
const replies = new Map<string, { status: number; body: unknown }[]>();
const urls: URL[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    urls.push(url);
    const method = url.pathname.split("/").pop() ?? "";
    const queue = replies.get(method) ?? [];
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    res.writeHead(reply?.status ?? 404, { "content-type": "application/json" });
    res.end(JSON.stringify(reply?.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webmaster/api.svc/json`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  replies.clear();
  urls.length = 0;
});

const KEY = "test-key-not-real";
const client = () => new BingClient({ apiKey: KEY, baseUrl: base, spacingMs: 1 });

describe("Bing client", () => {
  it("calls the method with the key and the site, and reads the answer", async () => {
    replies.set("GetQueryTrafficStats", [
      {
        status: 200,
        body: { d: [{ Date: "/Date(1795219200000)/", Clicks: 10, Impressions: 45 }] },
      },
    ]);
    const bing = client();
    const days = await bing.termDays("https://site.com/", "running shoes & socks");
    expect(days.rows).toEqual([{ day: "2026-11-21", clicks: 10, impressions: 45 }]);
    const url = urls[0];
    expect(url?.pathname).toBe("/webmaster/api.svc/json/GetQueryTrafficStats");
    expect(url?.searchParams.get("apikey")).toBe(KEY);
    expect(url?.searchParams.get("siteUrl")).toBe("https://site.com/");
    expect(url?.searchParams.get("query")).toBe("running shoes & socks");
    expect(bing.requests).toBe(1);
  });

  it("fails with Bing's own message and never shows the key", async () => {
    replies.set("GetQueryStats", [
      { status: 400, body: { ErrorCode: 3, Message: `ERROR!!! InvalidApiKey ${KEY}` } },
    ]);
    const error = await client()
      .terms("https://site.com/")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(400);
    expect((error as Error).message).toBe(
      "Bing GetQueryStats failed: HTTP 400 ERROR!!! InvalidApiKey …",
    );
    expect((error as Error).message).not.toContain(KEY);
  });

  it("never shows part of the key when the error text is cut through it", async () => {
    // The shared HTTP helper keeps the first 200 characters of an error body.
    const pad = "x".repeat(200 - JSON.stringify({ Message: "" }).length + 2 - 6);
    replies.set("GetQueryStats", [{ status: 400, body: { Message: `${pad}${KEY}` } }]);
    const error = await client()
      .terms("https://site.com/")
      .catch((e: unknown) => e);
    expect((error as Error).message).not.toContain(KEY.slice(0, 4));
    expect((error as Error).message).toMatch(/…$/);
  });

  it("turns Bing's 'slow down' answer into a temporary failure", async () => {
    replies.set("GetPageStats", [{ status: 400, body: { ErrorCode: 4, Message: "ThrottleUser" } }]);
    const error = await client()
      .pages("https://site.com/")
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(429);
  });
});

describe("Bing settings", () => {
  it("fills the default limits and checks their range", () => {
    expect(bingConfig({ siteUrl: "https://site.com/" })).toEqual({
      siteUrl: "https://site.com/",
      pageLimit: 1000,
      pairLimit: 2000,
    });
    expect(
      bingConfig({ siteUrl: "https://site.com/", pageLimit: 0, pairLimit: 20_000 }),
    ).toMatchObject({ pageLimit: 0, pairLimit: 20_000 });
    expect(() => bingConfig({ siteUrl: "https://site.com/", pageLimit: 10_001 })).toThrow(
      /pageLimit must be a whole number from 0 to 10000/,
    );
    expect(() => bingConfig({ siteUrl: "https://site.com/", pairLimit: 1.5 })).toThrow(/pairLimit/);
    expect(() => bingConfig({})).toThrow(/needs siteUrl/);
  });

  it("reads the API key from the stored secret", () => {
    expect(bingApiKey(JSON.stringify({ apiKey: "k" }))).toBe("k");
    expect(() => bingApiKey(null)).toThrow(/no saved credentials/);
    expect(() => bingApiKey("{}")).toThrow(/no API key/);
  });
});

describe("Paced gate", () => {
  it("doubles the gap after a failure and comes back after healthy calls", async () => {
    const gate = new PacedGate(10);
    (await gate.acquire())(true);
    expect(gate.spacing).toBe(20);
    (await gate.acquire())(true);
    expect(gate.spacing).toBe(40);
    (await gate.acquire())(false);
    (await gate.acquire())(false);
    expect(gate.spacing).toBe(10);
  });

  it("keeps calls apart", async () => {
    const gate = new PacedGate(30);
    const started = performance.now();
    (await gate.acquire())(false);
    (await gate.acquire())(false);
    (await gate.acquire())(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(55);
  });
});
