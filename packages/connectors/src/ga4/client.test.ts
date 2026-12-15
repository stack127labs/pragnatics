import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../http.ts";
import {
  GA4_SPLIT_REGEX_MAX_CHARS,
  GA4_SPLIT_REGEX_MAX_EXPRESSIONS,
  Ga4Client,
  ga4Config,
  ga4Dimensions,
  ga4SplitQueryFilter,
  nextHour,
  nextPacificMidnight,
} from "./client.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

/** A throwaway key made for the test; never a real one. */
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};
const TOKEN = "test-token-not-real";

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

const NOW = new Date("2026-11-24T15:30:00Z");
const client = () =>
  new Ga4Client({
    key: KEY,
    dataUrl: base,
    adminUrl: base,
    tokenUrl: `${base}/token`,
    spacingMs: 1,
    retryMs: 1,
    now: () => NOW,
  });
const PROPERTY = "412345678";
const RUN = `/v1beta/properties/${PROPERTY}:runReport`;

/** A report answer with the quota GA4 says is left. */
const withQuota = (name: string, remaining: number, hour = 39_000) => ({
  ...fixture(name),
  propertyQuota: {
    tokensPerDay: { consumed: 2, remaining },
    tokensPerHour: { consumed: 2, remaining: hour },
    tokensPerProjectPerHour: { consumed: 2, remaining: 13_000 },
  },
});

describe("GA4 client", () => {
  it("asks for one page of a report, ordered for stable paging, with the quota", async () => {
    replies.push((p) =>
      p === RUN ? { status: 200, body: withQuota("pages", 199_000) } : undefined,
    );
    const ga4 = client();
    const report = await ga4.report(PROPERTY, "pages", "2025-11-01", "2025-11-30", {
      offset: 250_000,
    });
    expect(report.rows).toHaveLength(4);
    expect(calls[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.body).toMatchObject({
      dateRanges: [{ startDate: "2025-11-01", endDate: "2025-11-30" }],
      dimensions: [{ name: "date" }, { name: "pagePath" }],
      orderBys: [
        { dimension: { dimensionName: "date" } },
        { dimension: { dimensionName: "pagePath" } },
      ],
      limit: 250_000,
      offset: 250_000,
      returnPropertyQuota: true,
    });
    expect(ga4.tokensUsed).toBe(2);
    expect(ga4.tokensLeftToday).toBe(199_000);
  });

  it("asks page reports for each page's hostname, and its query string when one is kept", () => {
    expect(ga4Dimensions(["date", "pagePath"], undefined)).toEqual(["date", "pagePath"]);
    expect(ga4Dimensions(["date", "pagePath"], { query: false })).toEqual([
      "date",
      "pagePath",
      "hostName",
    ]);
    expect(ga4Dimensions(["date", "landingPage"], { query: true })).toEqual([
      "date",
      "landingPagePlusQueryString",
      "hostName",
    ]);
    // Reports without a page are asked as before.
    expect(ga4Dimensions(["date", "countryId"], { query: true })).toEqual(["date", "countryId"]);
  });

  it("reads a property's web stream hostnames and most viewed paths", async () => {
    replies.push((p) =>
      p === `/v1beta/properties/${PROPERTY}/dataStreams`
        ? {
            status: 200,
            body: {
              dataStreams: [
                {
                  type: "WEB_DATA_STREAM",
                  webStreamData: { defaultUri: "https://www.example.com" },
                },
                { type: "WEB_DATA_STREAM", webStreamData: { defaultUri: "docs.example.com" } },
                { type: "ANDROID_APP_DATA_STREAM" },
              ],
            },
          }
        : undefined,
    );
    replies.push((p, b) =>
      p === RUN
        ? {
            status: 200,
            body: {
              dimensionHeaders: (b.dimensions as { name: string }[]).map((d) => ({ name: d.name })),
              metricHeaders: [{ name: "screenPageViews", type: "TYPE_INTEGER" }],
              rows: [
                { dimensionValues: [{ value: "/Guide" }], metricValues: [{ value: "9" }] },
                { dimensionValues: [{ value: "/guide" }], metricValues: [{ value: "2" }] },
              ],
              rowCount: 2,
            },
          }
        : undefined,
    );
    const ga4 = client();
    expect(await ga4.webStreamHosts(PROPERTY)).toEqual(["www.example.com", "docs.example.com"]);
    expect(await ga4.pagePaths(PROPERTY, "2026-09-01", "2026-11-30")).toEqual(["/Guide", "/guide"]);
    expect(calls[1]?.body).toMatchObject({
      dimensions: [{ name: "pagePath" }],
      orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
    });
  });

  it("orders the page split by page views within each day", async () => {
    replies.push(() => ({ status: 200, body: fixture("split") }));
    await client().report(PROPERTY, "split", "2025-11-15", "2025-11-15");
    expect(calls[0]?.body.orderBys).toEqual([
      { dimension: { dimensionName: "date" } },
      { metric: { metricName: "screenPageViews" }, desc: true },
      { dimension: { dimensionName: "pagePath" } },
      { dimension: { dimensionName: "sessionDefaultChannelGroup" } },
      { dimension: { dimensionName: "countryId" } },
      { dimension: { dimensionName: "deviceCategory" } },
    ]);
  });

  it("stops before the next call once 10% or less of the daily tokens is left", async () => {
    replies.push(() => ({ status: 200, body: withQuota("pages", 19_000) }));
    const ga4 = client();
    await ga4.report(PROPERTY, "pages", "2025-11-01", "2025-11-30");
    const stopped = await ga4.report(PROPERTY, "pages", "2025-11-01", "2025-11-30").catch((e) => e);
    expect(stopped).toBeInstanceOf(HttpError);
    expect(stopped.status).toBe(429);
    // Daily tokens come back at midnight Pacific: 08:00 UTC on 25 November.
    expect(stopped.retryAfter).toBe(Date.parse("2026-11-25T08:00:00Z") - NOW.getTime());
    expect(calls).toHaveLength(1);
  });

  it("stops until the next hour when the hourly tokens are low", async () => {
    replies.push(() => ({ status: 200, body: withQuota("pages", 150_000, 3_000) }));
    const ga4 = client();
    await ga4.report(PROPERTY, "pages", "2025-11-01", "2025-11-30");
    const stopped = await ga4.report(PROPERTY, "pages", "2025-11-01", "2025-11-30").catch((e) => e);
    expect(stopped.retryAfter).toBe(Date.parse("2026-11-24T16:01:00Z") - NOW.getTime());
  });

  it("tries a server error again, and stops with an hour's pause at the third", async () => {
    let n = 0;
    replies.push(() => (++n <= 1 ? { status: 503, body: {} } : undefined));
    replies.push(() => ({ status: 200, body: fixture("events") }));
    const ga4 = client();
    expect((await ga4.report(PROPERTY, "events", "2025-11-15", "2025-11-15")).rows).toHaveLength(6);
    expect(ga4.serverErrors).toBe(1);
    replies = [() => ({ status: 500, body: {} })];
    const stopped = await ga4
      .report(PROPERTY, "events", "2025-11-15", "2025-11-15")
      .catch((e) => e);
    expect(stopped.status).toBe(503);
    expect(stopped.retryAfter).toBe(3_600_000);
    expect(ga4.serverErrors).toBe(3);
  });

  it("explains a refused property with Google's own words, as a refused key", async () => {
    replies.push(() => ({ status: 403, body: fixture("error-no-permission") }));
    const error = await client()
      .report(PROPERTY, "daily", "2025-11-01", "2025-11-30")
      .catch((e) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(403);
    expect(error.message).toMatch(/^GA4 runReport \(date\) failed: HTTP 403 User does not have/);
    expect(error.message).not.toContain(TOKEN);
  });

  it("turns a quota answer into a pause, not a refused key", async () => {
    replies.push(() => ({
      status: 429,
      body: {
        error: {
          code: 429,
          message: "Exhausted property tokens per day",
          status: "RESOURCE_EXHAUSTED",
        },
      },
    }));
    const error = await client()
      .report(PROPERTY, "daily", "2025-11-01", "2025-11-30")
      .catch((e) => e);
    expect(error.status).toBe(429);
    expect(error.retryAfter).toBeGreaterThanOrEqual(15 * 60_000);
  });

  it("finds the property's first day and reads the Admin API", async () => {
    replies.push((p, body) =>
      p === RUN && body.limit === 1
        ? {
            status: 200,
            body: {
              dimensionHeaders: [{ name: "date" }],
              metricHeaders: [{ name: "sessions", type: "TYPE_INTEGER" }],
              rows: [{ dimensionValues: [{ value: "20251002" }], metricValues: [{ value: "3" }] }],
              rowCount: 418,
            },
          }
        : undefined,
    );
    replies.push((p) =>
      p === "/v1beta/accountSummaries"
        ? { status: 200, body: fixture("account-summaries") }
        : undefined,
    );
    replies.push((p) =>
      p === `/v1beta/properties/${PROPERTY}`
        ? { status: 200, body: fixture("property") }
        : undefined,
    );
    const ga4 = client();
    expect(await ga4.firstDay(PROPERTY, "2026-11-24")).toBe("2025-10-02");
    expect(calls[0]?.body.dateRanges).toEqual([{ startDate: "2015-08-14", endDate: "2026-11-24" }]);
    expect((await ga4.properties()).map((p) => p.propertyId)).toEqual([PROPERTY]);
    expect((await ga4.property(PROPERTY)).timeZone).toBe("America/New_York");
  });

  it("checks settings and works out when budgets reset", () => {
    expect(ga4Config({ propertyId: "properties/412345678" })).toEqual({
      propertyId: "412345678",
      timeZone: "UTC",
      currency: "USD",
      serviceLevel: "GOOGLE_ANALYTICS_STANDARD",
      splitLimit: 50_000,
      bigQueryMaxGb: 20,
    });
    expect(() => ga4Config({ propertyId: "G-ABC123" })).toThrow(/numeric property ID/);
    expect(() => ga4Config({ propertyId: "1", splitLimit: -1 })).toThrow(/splitLimit/);
    expect(ga4Config({ propertyId: "1", bigQueryMaxGb: 500 }).bigQueryMaxGb).toBe(500);
    expect(() => ga4Config({ propertyId: "1", bigQueryMaxGb: 0 })).toThrow(/bigQueryMaxGb/);
    // Summer: midnight Pacific is 07:00 UTC.
    expect(nextPacificMidnight(new Date("2026-07-01T06:59:00Z")).toISOString()).toBe(
      "2026-07-01T07:00:00.000Z",
    );
    expect(nextPacificMidnight(NOW).toISOString()).toBe("2026-11-25T08:00:00.000Z");
    expect(nextHour(NOW).toISOString()).toBe("2026-11-24T16:01:00.000Z");
  });
});

describe("the page split's rows with a kept query parameter", () => {
  it("asks only query strings that hold a kept parameter, by name or encoded name", () => {
    const filter = ga4SplitQueryFilter(["id", "page.no"]) as {
      filter: { fieldName: string; stringFilter: { matchType: string; value: string } };
    };
    expect(filter.filter.fieldName).toBe("pagePathPlusQueryString");
    expect(filter.filter.stringFilter.matchType).toBe("FULL_REGEXP");
    const re = new RegExp(`^(?:${filter.filter.stringFilter.value})$`);
    const pass = [
      "/p?id=1",
      "/p?a=1&id=2",
      "/p?%69d=3",
      "/p?id",
      "/p?page.no=2",
      "/a/b?x=&id=1#top",
      "/p?%69%64=1",
      "/p?page%2Eno=1",
      "/p?utm_source=x&%69d=1",
    ];
    // Only parameters the page key drops, also encoded ones: the split without query strings.
    const fail = [
      "/p",
      "/p?utm_source=x",
      "/p?%75tm_source=ad",
      "/p?xid=1",
      "/p?%78id=1",
      "/p?pagexno=2",
      "/id=1",
      "/p?a=id",
      "/p#x?id=1",
    ];
    expect(pass.filter((p) => !re.test(p))).toEqual([]);
    expect(fail.filter((p) => re.test(p))).toEqual([]);
  });

  type Expr = {
    orGroup?: { expressions: Expr[] };
    filter?: { stringFilter: { value: string } };
  };
  /** Whether a query string passes the filter (one expression, or any of an orGroup's). */
  const passes = (f: Expr, path: string): boolean =>
    f.orGroup
      ? f.orGroup.expressions.some((e) => passes(e, path))
      : new RegExp(`^(?:${f.filter?.stringFilter.value})$`).test(path);

  it("splits a long allowlist into expressions under the length limit, matching the same rows", () => {
    const names = Array.from({ length: 50 }, (_, i) => `param${i}_${"a".repeat(10)}`);
    const filter = ga4SplitQueryFilter(names) as Expr;
    const group = filter.orGroup?.expressions ?? [];
    expect(group.length).toBeGreaterThan(1);
    expect(group.length).toBeLessThanOrEqual(GA4_SPLIT_REGEX_MAX_EXPRESSIONS);
    for (const e of group)
      expect(e.filter?.stringFilter.value.length).toBeLessThanOrEqual(GA4_SPLIT_REGEX_MAX_CHARS);
    for (const name of names) {
      expect(passes(filter, `/p?${name}=1`)).toBe(true);
      expect(passes(filter, `/p?x=1&${name}`)).toBe(true);
    }
    expect(passes(filter, "/p?utm_source=x")).toBe(false);
    expect(passes(filter, "/p?param0_aaaaaaaaaax=1")).toBe(false);
  });

  it("gives up (null) when one name alone or too many expressions are needed", () => {
    // One 100-character name is over the limit on its own.
    expect(ga4SplitQueryFilter(["id", "n".repeat(100)])).toBeNull();
    // 50 names of 70 characters: one expression each, more than allowed.
    expect(
      ga4SplitQueryFilter(Array.from({ length: 50 }, (_, i) => `k${i}${"x".repeat(68)}`)),
    ).toBeNull();
    // A short allowlist is still one expression.
    expect(ga4SplitQueryFilter(["id"])).toHaveProperty("filter");
  });
});
