import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../http.ts";
import { GscClient, gscAllows, gscConfig, gscKey, notGroupable } from "./client.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

/** A throwaway key made for the test; never a real one. */
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
const TOKEN = "test-token-not-real";

/** A local Google: the token address and the Search Console API. */
type Reply = { status: number; body: unknown };
let server: Server;
let base = "";
let replies: ((path: string, body: Record<string, unknown>) => Reply | undefined)[] = [];
let calls: { path: string; auth: string | undefined; body: Record<string, unknown> }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      const path = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
      if (path === "/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: TOKEN, expires_in: 3599 }));
        return;
      }
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      calls.push({ path, auth: req.headers.authorization, body });
      const reply = replies.map((r) => r(path, body)).find(Boolean) ?? { status: 404, body: {} };
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  replies = [];
  calls = [];
});

const client = () =>
  new GscClient({ key: KEY, baseUrl: base, tokenUrl: `${base}/token`, spacingMs: 1 });
const SITE = "sc-domain:example.com";

describe("Search Console client", () => {
  it("lists sites with a bearer token from the service account", async () => {
    replies.push((p) =>
      p === "/webmasters/v3/sites" ? { status: 200, body: fixture("sites") } : undefined,
    );
    const gsc = client();
    expect(await gsc.sites()).toEqual([{ siteUrl: SITE, permissionLevel: "siteRestrictedUser" }]);
    expect(calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(gsc.email).toBe(KEY.client_email);
  });

  it("asks for one day of a breakdown with the site in the path and all data states", async () => {
    replies.push(() => ({ status: 200, body: fixture("query") }));
    const day = await client().dayRows(SITE, "web", "2026-11-15", ["query"], 50_000);
    expect(day.rows).toHaveLength(11);
    expect(day.capped).toBe(false);
    expect(calls[0]?.path).toBe(`/webmasters/v3/sites/${SITE}/searchAnalytics/query`);
    expect(calls[0]?.body).toEqual({
      dataState: "all",
      type: "web",
      startDate: "2026-11-15",
      endDate: "2026-11-15",
      dimensions: ["query"],
      rowLimit: 25_000,
      startRow: 0,
    });
  });

  it("reads 25,000 rows a call up to the cap and says when the cap was hit", async () => {
    const row = (i: number) => ({ keys: [`q${i}`], clicks: 0, impressions: 1, position: 5 });
    replies.push((_, body) => ({
      status: 200,
      body: {
        rows: Array.from({ length: body.rowLimit as number }, (_, i) =>
          row((body.startRow as number) + i),
        ),
      },
    }));
    const day = await client().dayRows(SITE, "web", "2026-11-15", ["query"], 50_000);
    expect(calls.map((c) => [c.body.startRow, c.body.rowLimit])).toEqual([
      [0, 25_000],
      [25_000, 25_000],
    ]);
    expect(day.rows).toHaveLength(50_000);
    expect(day.capped).toBe(true);
    calls = [];
    const small = await client().dayRows(SITE, "web", "2026-11-15", ["query"], 100);
    expect(small.rows).toHaveLength(100);
    expect(small.capped).toBe(true);
  });

  it("fails with Google's message; a missing permission is a refused key", async () => {
    replies.push(() => ({ status: 403, body: fixture("error-no-permission") }));
    const error = await client()
      .dateTotals("https://example.com/", "web", "2026-11-15", "2026-11-15")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(403);
    expect((error as Error).message).toMatch(
      /^Search Console searchAnalytics.query \(web, date\) failed: HTTP 403 User does not have sufficient permission for site 'https:\/\/example.com\/'/,
    );
    expect((error as Error).message).not.toContain(TOKEN);
  });

  it("knows a breakdown Google refuses for a search type", async () => {
    replies.push(() => ({ status: 400, body: fixture("error-not-groupable") }));
    const error = await client()
      .dayRows(SITE, "webMultimodal", "2026-11-20", ["query"], 100)
      .catch((e: unknown) => e);
    expect(notGroupable(error)).toBe(true);
    expect(gscAllows("webMultimodal", "query")).toBe(false);
    expect(gscAllows("webMultimodal", "page")).toBe(true);
    expect(gscAllows("discover", "device")).toBe(false);
    expect(gscAllows("web", "branded")).toBe(true);
  });

  it("turns quota answers into a pause (429), also when Google sends them as 403", async () => {
    replies.push(() => ({
      status: 403,
      body: {
        error: {
          code: 403,
          message: "Quota exceeded for quota metric",
          errors: [{ reason: "rateLimitExceeded" }],
        },
      },
    }));
    const error = await client()
      .dateTotals(SITE, "web", "2026-11-15", "2026-11-15")
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(429);
  });

  it("sets an inspected URL outside the property apart from a refused key", async () => {
    replies.push(() => ({
      status: 403,
      body: {
        error: {
          code: 403,
          message: "You do not own this site, or the inspected URL is not part of this property.",
          status: "PERMISSION_DENIED",
        },
      },
    }));
    const error = await client()
      .inspect(SITE, "https://example.com/")
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(400);
    expect(calls[0]?.path).toBe("/v1/urlInspection/index:inspect");
    expect(calls[0]?.body).toEqual({ inspectionUrl: "https://example.com/", siteUrl: SITE });
  });

  it("checks settings and the stored key", () => {
    expect(gscConfig({ siteUrl: SITE })).toEqual({
      siteUrl: SITE,
      inspectLimit: 100,
      queryPageLimit: 50_000,
    });
    expect(gscConfig({ siteUrl: "https://example.com/", inspectLimit: 0 }).inspectLimit).toBe(0);
    expect(() => gscConfig({ siteUrl: "example.com" })).toThrow(/sc-domain:example.com/);
    expect(() => gscConfig({ siteUrl: "https://example.com" })).toThrow(/with the slash/);
    expect(() => gscConfig({ siteUrl: SITE, inspectLimit: 2001 })).toThrow(/0 to 2000/);
    expect(() => gscKey(null)).toThrow(/no saved credentials/);
    expect(gscKey(JSON.stringify(KEY)).client_email).toBe(KEY.client_email);
  });
});
