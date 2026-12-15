import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AdsenseClient, adsenseConfig } from "../adsense/client.ts";
import { EzoicClient } from "../ezoic/client.ts";
import { FreestarClient } from "../freestar/client.ts";
import {
  GAM_REPORT_NAME,
  GamClient,
  gamDay,
  gamError,
  gamOperationError,
  gamReportName,
} from "../gam/client.ts";
import { consentUrl, exchangeCode, GoogleUserAuth, pkce } from "../google/oauth.ts";
import { HttpError, parseJsonExact } from "../http.ts";
import { MediavineClient } from "../mediavine/client.ts";
import { MgidClient } from "../mgid/client.ts";
import { RaptiveClient } from "../raptive/client.ts";
import { SovrnClient } from "../sovrn/client.ts";
import { adSettings, createAdClient } from "./networks.ts";
import {
  type AdClient,
  chunks,
  decimal,
  isoCurrency,
  plainDecimal,
  type ReportLock,
  readMetrics,
  totalOf,
} from "./types.ts";

const fixtureText = (network: string, name: string) =>
  readFileSync(new URL(`../${network}/fixtures/${name}.json`, import.meta.url), "utf8");
const fixture = (network: string, name: string): unknown => JSON.parse(fixtureText(network, name));

/**
 * Reads a day's pages to the end as the sync does: part by part, `maxRows` in
 * all, starting again on `restart` (at most 3 times, then the day is left
 * unread). `between` runs after each part that has a next one: tests change
 * the network's list there.
 */
async function readParts(
  c: Pick<AdClient, "pages">,
  maxRows: number,
  between: (part: number) => void = () => {},
) {
  let restarts = 0;
  let got: string[] = [];
  let cursor: string | null = null;
  for (let part = 1; ; part++) {
    const r = await c.pages("2026-11-28", maxRows - got.length, undefined, cursor);
    if (r.restart) {
      if (++restarts >= 3) return { got, read: false, capped: false, restarts };
      got = [];
      cursor = null;
      continue;
    }
    got.push(...r.rows.map((x) => x.page));
    if (!r.next) return { got, read: true, capped: r.capped, restarts };
    cursor = r.next;
    between(part);
  }
}

/** A local server: each path answers with the next reply in its list. */
let server: Server;
let base = "";
/** A reply: a fixed answer, or (`answer`) one made from each request's body. */
type Reply = { status: number; body: unknown; text?: string; answer?: (body: string) => unknown };
const replies = new Map<string, Reply[]>();
const seen: { url: URL; method: string; headers: IncomingMessage["headers"]; body: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      seen.push({ url, method: req.method ?? "", headers: req.headers, body });
      const queue = replies.get(url.pathname) ?? [];
      const reply = queue.length > 1 ? queue.shift() : queue[0];
      res.writeHead(reply?.status ?? 404, { "content-type": "application/json" });
      const answer = reply?.answer?.(body) ?? reply?.body;
      res.end(reply?.text ?? JSON.stringify(answer ?? { error: "no reply" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  replies.clear();
  seen.length = 0;
});
const reply = (
  path: string,
  ...bodies: {
    status?: number;
    body?: unknown;
    text?: string;
    answer?: (body: string) => unknown;
  }[]
) =>
  replies.set(
    path,
    bodies.map((b) => ({ status: b.status ?? 200, body: b.body, text: b.text, answer: b.answer })),
  );

/** Money values a float would round: each network's answer must keep them digit for digit. */
const EXACT = [
  ["0.12345678901234567", "0.12345678901234567"],
  ["1.23456789e-7", "0.000000123456789"],
  ["1e-13", "0.0000000000001"],
] as const;

describe("shared values", () => {
  it("keeps revenue exact and refuses text", () => {
    expect(decimal("12.340")).toBe("12.340");
    expect(decimal(41.2731)).toBe("41.2731");
    expect(decimal(1e-7)).toBe("0.0000001");
    expect(decimal(null)).toBeNull();
    expect(decimal("12,3")).toBeUndefined();
    expect(decimal(Number.NaN)).toBeUndefined();
    // Exponent text becomes plain decimal text, digit for digit (no float).
    expect(decimal("1.23456789e-7")).toBe("0.000000123456789");
    expect(decimal("1e-13")).toBe("0.0000000000001");
    expect(decimal("-1.5E+3")).toBe("-1500");
    expect(decimal("12.5e1")).toBe("125");
    expect(plainDecimal("1e99999")).toBeUndefined();
  });

  it("reads JSON numbers as exact text, keeping whole numbers as numbers", () => {
    expect(
      parseJsonExact(
        '{"a":0.12345678901234567,"b":12,"c":"x\\"1.5","d":[1e-13,-3,99999999999999999999]}',
        "t",
      ),
    ).toEqual({
      a: "0.12345678901234567",
      b: 12,
      c: 'x"1.5',
      d: ["1e-13", -3, "99999999999999999999"],
    });
  });
  it("splits ranges", () => {
    expect(chunks("2026-01-01", "2026-01-05", 2)).toEqual([
      ["2026-01-01", "2026-01-02"],
      ["2026-01-03", "2026-01-04"],
      ["2026-01-05", "2026-01-05"],
    ]);
  });

  it("reads catalog metrics exactly, scaled as documented, and leaves out what is missing", () => {
    const fields = [
      { key: "sessions", field: "s", kind: "count" },
      { key: "viewability", field: "v", kind: "decimal", shift: 2 },
      { key: "active_view_time", field: "t", kind: "decimal", shift: -3 },
      { key: "adjustments", field: "a", kind: "decimal" },
      { key: "ad_requests", field: "missing", kind: "count" },
    ] as const;
    expect(readMetrics({ s: "12", v: "0.6512", t: 15234, a: "-2.50" }, fields)).toEqual({
      sessions: 12,
      viewability: "65.12",
      active_view_time: "15.234",
      adjustments: "-2.50",
    });
    // A value that is there but not a number: only that metric is left out
    // (never guessed), and named so the client sets aside a reject for it.
    const invalid: string[] = [];
    expect(readMetrics({ s: "n/a", v: "0.5", a: "x" }, fields, invalid)).toEqual({
      viewability: "50",
    });
    expect(invalid).toEqual(["s", "a"]);
    expect(readMetrics({ s: null }, fields)).toEqual({});
  });
});

describe("Google sign-in (AdSense)", () => {
  const oauth = { clientId: "client-id.apps", clientSecret: "client-secret-not-real" };

  it("builds a consent address with offline access, consent and PKCE", () => {
    const { verifier, challenge } = pkce();
    expect(verifier.length).toBeGreaterThan(43);
    const url = new URL(
      consentUrl({
        clientId: oauth.clientId,
        redirectUri: "https://pragnatics.example.com/api/oauth/google/callback",
        scopes: ["https://www.googleapis.com/auth/adsense.readonly"],
        state: "s1",
        challenge,
      }),
    );
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(url.searchParams.get("state")).toBe("s1");
  });

  it("exchanges the code with the verifier and keeps the refresh token", async () => {
    reply("/token", { body: { access_token: "a", refresh_token: "r-token", scope: "x y" } });
    const got = await exchangeCode(
      oauth,
      { code: "c", verifier: "v", redirectUri: "https://x/cb" },
      { tokenUrl: `${base}/token` },
    );
    expect(got).toEqual({ refreshToken: "r-token", scopes: ["x", "y"] });
    const form = new URLSearchParams(seen[0]?.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code_verifier")).toBe("v");
  });

  it("turns a revoked sign-in into a refused key (401) without the secret", async () => {
    reply("/token", {
      status: 400,
      body: { error: "invalid_grant", error_description: "Token has been expired or revoked." },
    });
    const auth = new GoogleUserAuth(oauth, "refresh-not-real", { tokenUrl: `${base}/token` });
    const error = await auth.token().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(401);
    expect((error as Error).message).toContain("invalid_grant");
    expect((error as Error).message).not.toContain("client-secret-not-real");
    expect((error as Error).message).not.toContain("refresh-not-real");
  });
});

describe("AdSense client", () => {
  const oauth = { clientId: "id", clientSecret: "secret-not-real" };
  const client = (
    siteId: string | null = "ca-pub-1234567890123456:1111",
    skipMetricGroups?: string[],
  ) =>
    new AdsenseClient({
      oauth,
      refreshToken: "refresh-not-real",
      baseUrl: `${base}/v2`,
      tokenUrl: `${base}/token`,
      spacingMs: 1,
      skipMetricGroups,
      config: adsenseConfig({
        accountId: "pub-1234567890123456",
        siteId,
        timeZone: "America/New_York",
      }),
    });
  beforeEach(() => reply("/token", { body: { access_token: "access-1", expires_in: 3600 } }));

  it("lists accounts and their sites", async () => {
    reply("/v2/accounts", { body: fixture("adsense", "accounts") });
    reply("/v2/accounts/pub-1234567890123456/sites", { body: fixture("adsense", "sites") });
    const sites = await client().sites();
    expect(sites).toEqual([
      {
        id: "pub-1234567890123456",
        name: "Example Publisher",
        domain: null,
        timeZone: "America/New_York",
      },
      {
        id: "pub-1234567890123456/ca-pub-1234567890123456:1111",
        name: "Example Publisher",
        domain: "example.com",
        timeZone: "America/New_York",
      },
      {
        id: "pub-1234567890123456/ca-pub-1234567890123456:2222",
        name: "Example Publisher",
        domain: "other-example.org",
        timeZone: "America/New_York",
      },
    ]);
    const accounts = await client().accounts();
    expect(accounts[0]).toMatchObject({ id: "pub-1234567890123456", timeZone: "America/New_York" });
  });

  it("asks a report for the site's days and reads exact revenue", async () => {
    reply("/v2/accounts/pub-1234567890123456/reports:generate", {
      body: fixture("adsense", "report-days"),
    });
    const days = await client().days("2026-11-28", "2026-11-30");
    expect(days.rows).toEqual([
      {
        date: "2026-11-28",
        currency: "USD",
        revenue: "12.34",
        impressions: 4100,
        clicks: 21,
        pageviews: 2050,
        // Every metric asked: ratios 0-1 as percents, milliseconds as seconds.
        metrics: {
          ad_requests: 5200,
          matched_ad_requests: 4300,
          individual_ad_impressions: 8800,
          funnel_requests: 40,
          funnel_impressions: 35,
          funnel_clicks: 3,
          gross_revenue: "12.5",
          viewability: "65.12",
          measurability: "90.13",
          active_view_time: "15.234",
          // Premium accounts' spam ratios, 0-1, as percents.
          page_views_spam_ratio: "1",
          ad_requests_spam_ratio: "2",
          matched_ad_requests_spam_ratio: "1.5",
          impressions_spam_ratio: "1.2",
          individual_ad_impressions_spam_ratio: "1.1",
          clicks_spam_ratio: "5",
        },
      },
      {
        date: "2026-11-29",
        currency: "USD",
        revenue: "0.07",
        impressions: 90,
        clicks: 0,
        pageviews: 60,
        metrics: {
          ad_requests: 120,
          matched_ad_requests: 95,
          individual_ad_impressions: 180,
          funnel_requests: 0,
          funnel_impressions: 0,
          funnel_clicks: 0,
          gross_revenue: "0.07",
          viewability: "50",
          measurability: "87.5",
          active_view_time: "9.000",
          page_views_spam_ratio: "0",
          ad_requests_spam_ratio: "0",
          matched_ad_requests_spam_ratio: "0",
          impressions_spam_ratio: "0",
          individual_ad_impressions_spam_ratio: "0",
          clicks_spam_ratio: "0",
        },
      },
    ]);
    expect(days.metrics).toBeUndefined();
    expect(days.rejected).toHaveLength(1);
    const call = seen.find((s) => s.url.pathname.endsWith("reports:generate"));
    const q = call?.url.searchParams;
    expect(q?.getAll("dimensions")).toEqual(["DATE"]);
    expect(q?.getAll("metrics")).toEqual([
      "ESTIMATED_EARNINGS",
      "IMPRESSIONS",
      "CLICKS",
      "PAGE_VIEWS",
      "AD_REQUESTS",
      "MATCHED_AD_REQUESTS",
      "INDIVIDUAL_AD_IMPRESSIONS",
      "TOTAL_EARNINGS",
      "FUNNEL_REQUESTS",
      "FUNNEL_IMPRESSIONS",
      "FUNNEL_CLICKS",
      "ACTIVE_VIEW_VIEWABILITY",
      "ACTIVE_VIEW_MEASURABILITY",
      "ACTIVE_VIEW_TIME",
      "PAGE_VIEWS_SPAM_RATIO",
      "AD_REQUESTS_SPAM_RATIO",
      "MATCHED_AD_REQUESTS_SPAM_RATIO",
      "IMPRESSIONS_SPAM_RATIO",
      "INDIVIDUAL_AD_IMPRESSIONS_SPAM_RATIO",
      "CLICKS_SPAM_RATIO",
    ]);
    expect(q?.getAll("filters")).toEqual(["OWNED_SITE_ID==ca-pub-1234567890123456:1111"]);
    expect(q?.get("startDate.year")).toBe("2026");
    expect(q?.get("startDate.month")).toBe("11");
    expect(q?.get("endDate.day")).toBe("30");
    expect(call?.headers.authorization).toBe("Bearer access-1");
  });

  it("reads pages of a day and says when Google cut the rows", async () => {
    reply("/v2/accounts/pub-1234567890123456/reports:generate", {
      body: fixture("adsense", "report-pages"),
    });
    const pages = await client(null).pages("2026-11-28", 2);
    expect(pages.rows.map((r) => [r.page, r.revenue])).toEqual([
      ["https://example.com/guides/first?utm_source=x", "8.5"],
      ["https://www.example.com/", "3.1"],
    ]);
    expect(pages.rows[0]?.metrics).toEqual({
      ad_requests: 3000,
      matched_ad_requests: 2600,
      individual_ad_impressions: 5000,
      funnel_requests: 10,
      funnel_impressions: 8,
      funnel_clicks: 1,
      gross_revenue: "8.9",
      viewability: "70",
      measurability: "95",
      active_view_time: "20.000",
    });
    expect(pages.capped).toBe(true);
    const q = seen.at(-1)?.url.searchParams;
    expect(q?.getAll("filters")).toEqual([]);
    expect(q?.get("limit")).toBe("2");
  });

  /** An AdSense report answer of one day with these metrics (DATE first). */
  const adsenseAnswer = (cells: Record<string, string>) => ({
    body: {
      headers: [
        { name: "DATE" },
        ...Object.keys(cells).map((name) =>
          name === "ESTIMATED_EARNINGS" ? { name, currencyCode: "USD" } : { name },
        ),
      ],
      rows: [
        { cells: [{ value: "2026-11-28" }, ...Object.values(cells).map((value) => ({ value }))] },
      ],
    },
  });
  const BASE = { ESTIMATED_EARNINGS: "1.5", IMPRESSIONS: "9", CLICKS: "1", PAGE_VIEWS: "4" };

  it("asks each group on its own when Google refuses them together, and leaves out only the refused one", async () => {
    reply(
      "/v2/accounts/pub-1234567890123456/reports:generate",
      // Every group at once: refused (a premium-only metric on a plain account).
      { status: 400, body: { error: { status: "INVALID_ARGUMENT" } } },
      // The base four alone.
      adsenseAnswer(BASE),
      // Each group on its own: requests, funnel and activeview come; spam is refused.
      adsenseAnswer({
        ...BASE,
        AD_REQUESTS: "20",
        MATCHED_AD_REQUESTS: "18",
        INDIVIDUAL_AD_IMPRESSIONS: "30",
        TOTAL_EARNINGS: "1.6",
      }),
      adsenseAnswer({ ...BASE, FUNNEL_REQUESTS: "2", FUNNEL_IMPRESSIONS: "1", FUNNEL_CLICKS: "0" }),
      adsenseAnswer({
        ...BASE,
        ACTIVE_VIEW_VIEWABILITY: "0.5",
        ACTIVE_VIEW_MEASURABILITY: "0.9",
        ACTIVE_VIEW_TIME: "1000",
      }),
      { status: 400, body: { error: { status: "INVALID_ARGUMENT" } } },
      // The next report: every group but spam, at once.
      adsenseAnswer(BASE),
    );
    const c = client();
    const days = await c.days("2026-11-28", "2026-11-28");
    expect(days.rows).toEqual([
      expect.objectContaining({
        revenue: "1.5",
        impressions: 9,
        metrics: {
          ad_requests: 20,
          matched_ad_requests: 18,
          individual_ad_impressions: 30,
          gross_revenue: "1.6",
          funnel_requests: 2,
          funnel_impressions: 1,
          funnel_clicks: 0,
          viewability: "50",
          measurability: "90",
          active_view_time: "1.000",
        },
      }),
    ]);
    expect(days.metrics).toEqual({ unsupported: ["days:spam"] });
    const asked = seen.filter((x) => x.url.pathname.endsWith("reports:generate"));
    expect(asked.map((x) => x.url.searchParams.getAll("metrics").length)).toEqual([
      20, 4, 8, 7, 7, 10,
    ]);
    // The client remembers: spam is not asked again.
    await c.days("2026-11-28", "2026-11-28");
    expect(seen.at(-1)?.url.searchParams.getAll("metrics")).toHaveLength(14);
    // A connector whose spam group was refused before (the sync's list): never asked.
    seen.length = 0;
    reply("/v2/accounts/pub-1234567890123456/reports:generate", adsenseAnswer(BASE));
    await client(undefined, ["days:spam"]).days("2026-11-28", "2026-11-28");
    expect(seen.at(-1)?.url.searchParams.getAll("metrics")).toHaveLength(14);
  });

  it("keeps the base numbers and other groups when one group fails (not refused), and says so", async () => {
    reply(
      "/v2/accounts/pub-1234567890123456/reports:generate",
      { status: 400, body: { error: { status: "INVALID_ARGUMENT" } } },
      adsenseAnswer(BASE),
      // requests: an answer Google never gives (no headers): failed, read again later.
      { body: { rows: [] } },
      adsenseAnswer({ ...BASE, FUNNEL_REQUESTS: "2", FUNNEL_IMPRESSIONS: "1", FUNNEL_CLICKS: "0" }),
      { status: 400, body: { error: { status: "INVALID_ARGUMENT" } } },
      { status: 400, body: { error: { status: "INVALID_ARGUMENT" } } },
    );
    const days = await client().days("2026-11-28", "2026-11-28");
    expect(days.rows[0]?.metrics).toEqual({
      funnel_requests: 2,
      funnel_impressions: 1,
      funnel_clicks: 0,
    });
    expect(days.metrics).toEqual({
      unsupported: ["days:activeview", "days:spam"],
      failed: ["days:requests"],
    });
  });

  it("keeps a row whose metric is not readable, without that metric, and sets the metric aside", async () => {
    reply(
      "/v2/accounts/pub-1234567890123456/reports:generate",
      adsenseAnswer({ ...BASE, AD_REQUESTS: "lots", MATCHED_AD_REQUESTS: "3" }),
    );
    const days = await client(undefined, ["days:funnel", "days:activeview", "days:spam"]).days(
      "2026-11-28",
      "2026-11-28",
    );
    expect(days.rows).toEqual([
      expect.objectContaining({ revenue: "1.5", metrics: { matched_ad_requests: 3 } }),
    ]);
    expect(days.rejected).toEqual([
      expect.objectContaining({
        sourceId: "adsense:2026-11-28:metrics",
        reason: expect.stringContaining("AD_REQUESTS"),
      }),
    ]);
  });

  it("turns Google's quota answer into a pause (429) with the code only", async () => {
    reply("/v2/accounts/pub-1234567890123456/reports:generate", {
      status: 429,
      body: fixture("adsense", "error-quota"),
    });
    const error = await client()
      .days("2026-11-28", "2026-11-28")
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(429);
    expect((error as Error).message).toBe("AdSense failed: HTTP 429 RESOURCE_EXHAUSTED");
  }, 20_000);

  it("needs the self-hoster's OAuth client", () => {
    expect(() =>
      createAdClient("adsense", null, JSON.stringify({ refreshToken: "r" }), { oauth: null }),
    ).toThrow(/PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID/);
  });
});

describe("Mediavine client", () => {
  const client = () =>
    new MediavineClient({ token: "mv_pat_secret", siteId: "9367", baseUrl: base, spacingMs: 1 });

  it("lists the token's sites", async () => {
    reply("/v1/me", { body: fixture("mediavine", "me") });
    expect(await client().sites()).toEqual([
      { id: "9367", name: "example.com", domain: "example.com" },
      { id: "9368", name: null, domain: null },
    ]);
    expect(seen[0]?.headers.authorization).toBe("Bearer mv_pat_secret");
  });

  it("reads earnings per day in USD", async () => {
    reply("/v1/site-reports/9367/earnings", { body: fixture("mediavine", "earnings") });
    const days = await client().days("2026-11-28", "2026-11-29");
    expect(days.rows[0]).toEqual({
      date: "2026-11-28",
      currency: "USD",
      revenue: "41.2731",
      // paid_impressions; filled ones (house and PSA ads too) are their own metric.
      impressions: 17800,
      clicks: null,
      pageviews: 3300,
      // Mediavine's `finalized`: the sync stops reading the day again.
      final: true,
      metrics: {
        sessions: 2100,
        monetizable_sessions: 2000,
        filled_impressions: 18000,
        non_auction_revenue: "1.25",
        adjustments: "0",
        viewability: "71.2",
        // Mediavine's cpm leaves out non-auction revenue: its own metric, never the all-revenue CPM.
        auction_cpm: "2.31",
      },
    });
    expect(days.rows[1]?.final).toBe(false);
    // Pageviews and sessions 0 while Google Analytics catches up: not there
    // yet (null, left out), never a real 0. Adjustments are signed.
    expect(days.rows[1]?.pageviews).toBeNull();
    expect(days.rows[1]?.metrics).toEqual({
      filled_impressions: 17300,
      non_auction_revenue: "0",
      adjustments: "-2.5",
      viewability: "70.1",
      auction_cpm: "2.2",
    });
    expect(seen[0]?.url.searchParams.get("start_date")).toBe("2026-11-28");
  });

  it("follows the cursor for a day's pages, sending sort every time", async () => {
    reply(
      "/v1/site-reports/9367/pages",
      { body: fixture("mediavine", "pages-1") },
      { body: fixture("mediavine", "pages-2") },
    );
    // One part per call: the sync asks again with `next`, maybe in the next run.
    const c = client();
    const first = await c.pages("2026-11-28", 5000);
    expect(first.rows.map((r) => r.page)).toEqual(["/recipes/weeknight-pasta/"]);
    expect(first.rows[0]).toMatchObject({
      impressions: 7000,
      pageviews: 1200,
      // CPM is worked out from all revenue; Mediavine's own (auction only) is its own metric.
      metrics: {
        monetizable_pageviews: 1150,
        filled_impressions: 7100,
        viewability: "72",
        paid_fill_rate: "98.1",
        auction_cpm: "2.6",
      },
    });
    expect(first.rows[0]?.metrics).not.toHaveProperty("cpm");
    expect(first).toMatchObject({ capped: false, next: "c2" });
    const second = await c.pages("2026-11-28", 5000 - first.rows.length, undefined, first.next);
    expect(second.rows.map((r) => r.page)).toEqual(["/"]);
    // As seen live: paid_impressions null on pages; Mediavine's own CPM is
    // still the auction CPM, never stored as the all-revenue CPM.
    expect(second.rows[0]).toMatchObject({
      impressions: null,
      metrics: {
        monetizable_pageviews: 880,
        filled_impressions: 4100,
        viewability: "69",
        paid_fill_rate: "97",
        auction_cpm: "2.1",
      },
    });
    expect(second.rows[0]?.metrics).not.toHaveProperty("cpm");
    expect(second).toMatchObject({ capped: false, next: null });
    expect(seen[1]?.url.searchParams.get("cursor")).toBe("c2");
    expect(seen[1]?.url.searchParams.get("sort")).toBe("net_revenue");
    expect(seen[0]?.url.searchParams.get("end_date")).toBe("2026-11-28");
  });

  it("stops at the page limit and says the day is capped", async () => {
    reply("/v1/site-reports/9367/pages", { body: fixture("mediavine", "pages-1") });
    const pages = await client().pages("2026-11-28", 1);
    expect(pages.rows).toHaveLength(1);
    expect(pages.capped).toBe(true);
    expect(pages.next).toBeNull();
  });

  it("keeps revenue digit for digit", async () => {
    reply("/v1/site-reports/9367/earnings", {
      text: `{"data":[${EXACT.map(([v], i) => `{"date_et":"2026-11-0${i + 1}","net_revenue":${v},"paid_impressions":10,"pageviews":5}`).join(",")}]}`,
    });
    const days = await client().days("2026-11-01", "2026-11-03");
    expect(days.rows.map((r) => r.revenue)).toEqual(EXACT.map(([, out]) => out));
  });

  it("never shows the token in an error", async () => {
    reply("/v1/me", { status: 401, body: { error: "bad token mv_pat_secret" } });
    const error = await client()
      .sites()
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(401);
    expect((error as Error).message).not.toContain("mv_pat_secret");
  });
});

describe("Ezoic client", () => {
  const client = () =>
    new EzoicClient({ apiKey: "ezoic-key-secret", domainId: "55501", baseUrl: base, spacingMs: 1 });

  it("lists domains with the key header", async () => {
    reply("/domains", { body: fixture("ezoic", "domains") });
    expect(await client().sites()).toEqual([
      { id: "55501", name: "example.com", domain: "example.com" },
    ]);
    expect(seen[0]?.headers["x-api-key"]).toBe("ezoic-key-secret");
  });

  it("days are Ezoic's America/Chicago days", () => {
    expect(adSettings("ezoic", { domainId: "55501" }).timeZone).toBe("America/Chicago");
  });

  it("reads revenue's currency from the column unit, and fails when it is unknown", async () => {
    const columns = (unit: unknown) => ({
      columns: [
        {
          name: "report_day",
          data_type: "date",
          column_type: "dimension",
          data_sets: ["pageview"],
        },
        {
          name: "revenue",
          data_type: "number",
          column_type: "metric",
          unit,
          data_sets: ["pageview"],
        },
      ],
    });
    reply("/query", { body: fixture("ezoic", "query-days") });
    reply("/columns", { body: columns({ type: "currency", value: "EUR" }) });
    expect((await client().days("2026-11-28", "2026-11-29")).rows[0]?.currency).toBe("EUR");
    for (const unit of [undefined, { type: "currency" }, { type: "count" }, "USD"]) {
      reply("/columns", { body: columns(unit) });
      await expect(client().days("2026-11-28", "2026-11-29")).rejects.toThrow(
        /no currency for revenue/,
      );
    }
  });

  it("keeps revenue digit for digit", async () => {
    reply("/columns", { body: fixture("ezoic", "columns") });
    reply("/query", {
      text: `{"rows":[${EXACT.map(([v], i) => `{"report_day":"2026-11-0${i + 1}","revenue":${v},"pageviews":5}`).join(",")}],"total_rows":3}`,
    });
    const days = await client().days("2026-11-01", "2026-11-03");
    expect(days.rows.map((r) => r.revenue)).toEqual(EXACT.map(([, out]) => out));
  });

  it("asks only for columns Ezoic lists, and reads days", async () => {
    reply("/columns", { body: fixture("ezoic", "columns") });
    reply("/query", { body: fixture("ezoic", "query-days") });
    const days = await client().days("2026-11-28", "2026-11-29");
    expect(days.rows[0]).toEqual({
      date: "2026-11-28",
      currency: "USD",
      revenue: "15.4321",
      impressions: null,
      clicks: null,
      pageviews: 2400,
      // visits, kept as sessions (epmv is worked out from them).
      metrics: { sessions: 1200 },
    });
    const body = JSON.parse(seen.find((s) => s.url.pathname === "/query")?.body ?? "{}");
    expect(body).toMatchObject({
      data_set: "pageview",
      date_range: { start_date: "2026-11-28", end_date: "2026-11-29" },
      dimensions: ["report_day"],
      metrics: ["revenue", "pageviews", "visits"],
      domain_id: 55501,
    });
  });

  it("reads a day's pages and says when rows were cut", async () => {
    reply("/columns", { body: fixture("ezoic", "columns") });
    reply("/query", { body: fixture("ezoic", "query-pages") });
    const pages = await client().pages("2026-11-28", 2);
    expect(pages.rows.map((r) => [r.page, r.revenue])).toEqual([
      ["https://example.com/a", "10.1"],
      ["https://example.com/b", "5.3321"],
    ]);
    expect(pages.capped).toBe(true);
  });

  /**
   * Ezoic's /query over one day's pages, as its docs describe it: sorted by
   * the asked columns, then `offset` and `limit`, with `total_rows`. Tests
   * change `pages` (page → revenue) between calls.
   */
  const ezoicDay = (pages: Map<string, number>, total = (n: number): unknown => n) => ({
    answer: (body: string) => {
      const q = JSON.parse(body) as {
        sort: { column: "page" | "revenue"; direction: "asc" | "desc" }[];
        limit: number;
        offset: number;
      };
      const rows = [...pages].map(([page, revenue]) => ({
        page,
        revenue,
        pageviews: 1,
        visits: 1,
      }));
      rows.sort((x, y) => {
        for (const { column, direction } of q.sort) {
          const a = x[column];
          const b = y[column];
          const by = a < b ? -1 : a > b ? 1 : 0;
          if (by) return direction === "asc" ? by : -by;
        }
        return 0;
      });
      return { rows: rows.slice(q.offset, q.offset + q.limit), total_rows: total(rows.length) };
    },
  });
  const named = (n: number) => `https://example.com/p${String(n).padStart(6, "0")}`;
  const queries = () =>
    seen
      .filter((s) => s.url.pathname === "/query")
      .map((s) => JSON.parse(s.body) as { limit: number; offset: number; sort: unknown });
  /** Reads a day's pages to the end as the sync does: part by part, `maxRows` in all. */
  const readDay = async (c: EzoicClient, maxRows: number) => {
    const got: string[] = [];
    let cursor: string | null = null;
    for (;;) {
      const part = await c.pages("2026-11-28", maxRows - got.length, undefined, cursor);
      if (part.restart) return { got, restart: true, capped: false };
      got.push(...part.rows.map((r) => r.page));
      if (!part.next) return { got, restart: false, capped: part.capped };
      cursor = part.next;
    }
  };

  it("reads a day's pages in parts by page, which revenue changes can't reorder", async () => {
    // 100,001 pages: a full part of 100,000, then one more.
    const pages = new Map(Array.from({ length: 100_001 }, (_, i) => [named(i), 1]));
    reply("/columns", { body: fixture("ezoic", "columns") });
    reply("/query", ezoicDay(pages));
    const c = client();
    const first = await c.pages("2026-11-28", 1_000_000);
    expect(first.rows).toHaveLength(100_000);
    expect(first).toMatchObject({ capped: false });
    expect(JSON.parse(first.next as string)).toEqual({
      offset: 100_000,
      last: named(99_999),
      by: "page",
    });
    // Between parts, the last page read earns more (it would move up a revenue order).
    pages.set(named(99_999), 50);
    const second = await c.pages("2026-11-28", 900_000, undefined, first.next);
    expect(second).toMatchObject({ capped: false, next: null });
    expect(second.rows.map((r) => r.page)).toEqual([named(100_000)]);
    // The second part asked again from the last page read, to check the place.
    expect(queries().map((q) => [q.limit, q.offset, q.sort])).toEqual([
      [100_000, 0, [{ column: "page", direction: "asc" }]],
      [100_000, 99_999, [{ column: "page", direction: "asc" }]],
    ]);
  });

  it("starts the day again when pages were added or removed before the place reached", async () => {
    const pages = new Map(Array.from({ length: 100_010 }, (_, i) => [named(i), 1]));
    reply("/columns", { body: fixture("ezoic", "columns") });
    reply("/query", ezoicDay(pages));
    const c = client();
    const first = await c.pages("2026-11-28", 1_000_000);
    // A new page sorts before the place: every later row moved one on.
    pages.set("https://example.com/new", 3);
    expect(await c.pages("2026-11-28", 900_000, undefined, first.next)).toEqual({
      rows: [],
      rejected: [],
      capped: false,
      restart: true,
    });
    // A page before the place went: also a restart, never a skipped row.
    pages.delete("https://example.com/new");
    pages.delete(named(5));
    expect((await c.pages("2026-11-28", 900_000, undefined, first.next)).restart).toBe(true);
    // A place this client can't read (another version's): a restart, not a failure.
    for (const bad of ["100000", "{}", '{"offset":-1,"last":"x","by":"page"}'])
      expect((await c.pages("2026-11-28", 10, undefined, bad)).restart).toBe(true);
    // Read again from the start, the whole day comes once each.
    const all = await readDay(client(), 1_000_000);
    expect(all).toMatchObject({ restart: false, capped: false });
    expect(new Set(all.got).size).toBe(all.got.length);
    expect(all.got).toHaveLength(pages.size);
  });

  it("keeps the top earners of a day past the limit, and restarts when they move", async () => {
    // 150,000 pages and a limit of 120,000: capped, read most revenue first.
    const pages = new Map(Array.from({ length: 150_000 }, (_, i) => [named(i), i % 1000]));
    reply("/columns", { body: fixture("ezoic", "columns") });
    reply("/query", ezoicDay(pages));
    const c = client();
    const first = await c.pages("2026-11-28", 120_000);
    expect(JSON.parse(first.next as string)).toMatchObject({ offset: 100_000, by: "revenue" });
    expect(queries().map((q) => [q.limit, q.offset, q.sort])).toEqual([
      [100_000, 0, [{ column: "page", direction: "asc" }]],
      [
        100_000,
        0,
        [
          { column: "revenue", direction: "desc" },
          { column: "page", direction: "asc" },
        ],
      ],
    ]);
    // A page not read yet becomes the top earner: rows before the place moved.
    pages.set(named(149_000), 5000);
    expect((await c.pages("2026-11-28", 20_000, undefined, first.next)).restart).toBe(true);
    // Unchanged from the start: the 120,000 top earners, then capped.
    const all = await readDay(client(), 120_000);
    expect(all).toMatchObject({ restart: false, capped: true });
    expect(all.got).toHaveLength(120_000);
    const lowest = all.got.reduce((m, p) => Math.min(m, pages.get(p) as number), Infinity);
    expect([...pages.values()].filter((r) => r > lowest).length).toBeLessThan(120_000);
  });

  it("never trusts a total that isn't a whole number at least the rows given", async () => {
    const pages = new Map(Array.from({ length: 4 }, (_, i) => [named(i), 1]));
    for (const total of [null, -1, 2.5, "x", 2, 0, undefined]) {
      reply("/columns", { body: fixture("ezoic", "columns") });
      // A full part of 3 and a total that can't be trusted: one more row tells.
      reply(
        "/query",
        ezoicDay(pages, () => total),
      );
      seen.length = 0;
      expect(await client().pages("2026-11-28", 3), String(total)).toMatchObject({
        capped: true,
        next: null,
      });
      expect(queries().at(-1)).toMatchObject({ limit: 1, offset: 3 });
      // A short part ends the day, whatever the total says.
      expect(await client().pages("2026-11-28", 10), String(total)).toMatchObject({
        capped: false,
        next: null,
      });
    }
    // A total that disagrees with a short answer is not trusted either.
    reply("/columns", { body: fixture("ezoic", "columns") });
    reply(
      "/query",
      ezoicDay(pages, () => 9),
    );
    expect(await client().pages("2026-11-28", 10)).toMatchObject({ capped: false, next: null });
    expect(totalOf("12", 0, 10, 10)).toBe(12);
    expect(totalOf(12, 0, 10, 10)).toBe(12);
    expect(totalOf(12, 5, 10, 10)).toBe(undefined);
    expect(totalOf(15, 5, 10, 10)).toBe(15);
    expect(totalOf(15, 5, 9, 10)).toBe(undefined);
    expect(totalOf(14, 5, 9, 10)).toBe(14);
  });

  it("asks for no pages when Ezoic lists no page column", async () => {
    reply("/columns", {
      body: {
        columns: [
          { name: "report_day" },
          { name: "revenue", unit: { type: "currency", value: "USD" } },
        ],
      },
    });
    const pages = await client().pages("2026-11-28", 10);
    expect(pages).toMatchObject({ rows: [], unavailable: true });
    expect(seen.some((s) => s.url.pathname === "/query")).toBe(false);
  });
});

describe("Raptive client", () => {
  const client = () =>
    new RaptiveClient({
      clientId: "raptive-client",
      clientSecret: "raptive-secret",
      siteId: "site_123",
      baseUrl: base,
      spacingMs: 1,
    });
  beforeEach(() => reply("/oauth/token", { body: fixture("raptive", "token") }));

  it("signs in with client credentials and lists sites", async () => {
    reply("/creator-api/v1/sites", { body: fixture("raptive", "sites") });
    expect(await client().sites()).toEqual([
      { id: "site_123", name: "Example Site", domain: "example.com" },
    ]);
    const token = seen[0];
    expect(token?.method).toBe("POST");
    expect(token?.headers.authorization).toBe(
      `Basic ${Buffer.from("raptive-client:raptive-secret").toString("base64")}`,
    );
    expect(new URLSearchParams(token?.body).get("grant_type")).toBe("client_credentials");
    expect(seen[1]?.headers.authorization).toBe("Bearer test-access-token-not-real");
  });

  it("reads daily earnings, video earnings per day and the first day", async () => {
    reply("/creator-api/v1/sites/site_123/earnings", { body: fixture("raptive", "earnings") });
    reply("/creator-api/v1/sites/site_123/video/earnings", {
      body: fixture("raptive", "video-earnings"),
    });
    reply("/creator-api/v1/sites/site_123/date-bounds", {
      body: fixture("raptive", "date-bounds"),
    });
    const c = client();
    const days = await c.days("2026-11-28", "2026-11-29");
    // Video earnings are their own metric, never added to revenue.
    expect(days.rows[0]?.metrics).toEqual({
      sessions: expect.any(Number),
      video_revenue: "12.75",
      video_impressions_per_pageview: "0.42",
    });
    expect(days.rows[1]).toEqual({
      date: "2026-11-29",
      currency: "USD",
      revenue: "99.1",
      impressions: null,
      clicks: null,
      pageviews: 11000,
      // rpm and rps are worked out from these; an unreadable ippv is left out, never the day.
      metrics: { sessions: 6900, video_revenue: "10.5" },
    });
    expect(days.rejected).toEqual([
      expect.objectContaining({ sourceId: "raptive:video:2026-11-29:metrics" }),
    ]);
    expect(days.metrics).toBeUndefined();
    const v = seen.find((s) => s.url.pathname.endsWith("/video/earnings"))?.url.searchParams;
    expect(v?.get("aggregationPeriod")).toBe("daily");
    expect(v?.get("startDate")).toBe("2026-11-28");
    const q = seen.find((s) => s.url.pathname.endsWith("/earnings"))?.url.searchParams;
    expect(q?.get("aggregationPeriod")).toBe("daily");
    expect(q?.get("disableOverride")).toBe("false");
    expect(await c.firstDay()).toBe("2025-06-01");
  });

  it("leaves out video metrics Raptive refuses, and records the refusal", async () => {
    reply("/creator-api/v1/sites/site_123/earnings", { body: fixture("raptive", "earnings") });
    reply("/creator-api/v1/sites/site_123/video/earnings", { status: 403, body: {} });
    const c = client();
    const days = await c.days("2026-11-28", "2026-11-29");
    expect(days.rows[1]?.metrics).toEqual({ sessions: 6900 });
    expect(days.metrics).toEqual({ unsupported: ["days:video"] });
    // Not asked again by this client, nor by one the sync tells.
    await c.days("2026-11-28", "2026-11-29");
    seen.length = 0;
    const told = new RaptiveClient({
      clientId: "raptive-client",
      clientSecret: "raptive-secret",
      siteId: "site_123",
      baseUrl: base,
      spacingMs: 1,
      skipMetricGroups: ["days:video"],
    });
    await told.days("2026-11-28", "2026-11-29");
    expect(seen.filter((s) => s.url.pathname.endsWith("/video/earnings"))).toEqual([]);
  });

  it("keeps Raptive's page scores, and its own values only where the counts are missing", async () => {
    reply("/creator-api/v1/sites/site_123/pages/performance", {
      body: {
        data: [
          {
            pageUrl: "https://example.com/no-counts",
            earnings: 5,
            impressions: null,
            pageviews: null,
            rpm: 12.5,
            viewability: { value: 0.6 },
            cpm: { value: 4.2, score: 81 },
            impressionsPerPageview: { value: 2.9, score: 33 },
            pageviewsPercent: 3.1,
          },
        ],
        meta: { page: { next: null } },
      },
    });
    const pages = await client().pages("2026-11-28", 5000);
    expect(pages.rows[0]?.metrics).toEqual({
      viewability: "60",
      cpm: "4.2",
      impressions_per_pageview: "2.9",
      network_rpm: "12.5",
      raptive_cpm_score: "81",
      raptive_ipp_score: "33",
    });
  });

  it("reads a day's pages one day at a time", async () => {
    reply("/creator-api/v1/sites/site_123/pages/performance", {
      body: fixture("raptive", "pages"),
    });
    const pages = await client().pages("2026-11-28", 5000);
    expect(pages.rows[0]).toMatchObject({
      page: "https://example.com/posts/how-to",
      revenue: "82.12",
      impressions: 23500,
      pageviews: 9100,
      // viewability {value} is a 0-1 ratio: kept as a percent. cpm,
      // impressionsPerPageview and rpm are worked out from the counts; the
      // scores are Raptive's own, kept as given.
      metrics: { viewability: "71", raptive_cpm_score: "74", raptive_ipp_score: "60" },
    });
    expect(pages.rows[0]?.metrics).not.toHaveProperty("cpm");
    const q = seen.at(-1)?.url.searchParams;
    expect(q?.get("startDate")).toBe("2026-11-28");
    expect(q?.get("endDate")).toBe("2026-11-28");
    expect(q?.get("page[size]")).toBe("500");
  });

  /**
   * Raptive's page list of one day, as its docs describe it: sorted by
   * earnings (most first; ties by URL here), then page[number] and
   * page[size], with meta.page.next. Tests change `pages` between calls.
   */
  const raptiveDay = (pages: Map<string, number>) => ({
    answer: () => {
      const q = seen.at(-1)?.url.searchParams as URLSearchParams;
      const size = Number(q.get("page[size]"));
      const number = Number(q.get("page[number]"));
      const rows = [...pages]
        .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
        .map(([pageUrl, earnings]) => ({ pageUrl, earnings, impressions: 1, pageviews: 1 }));
      const from = (number - 1) * size;
      return {
        data: rows.slice(from, from + size),
        meta: { page: { number, size, next: from + size < rows.length ? number + 1 : null } },
      };
    },
  });
  const PAGES = "/creator-api/v1/sites/site_123/pages/performance";
  const asked = () =>
    seen
      .filter((s) => s.url.pathname === PAGES)
      .map((s) => [s.url.searchParams.get("page[number]"), s.url.searchParams.get("page[size]")]);
  const url = (n: number) => `https://example.com/p${String(n).padStart(4, "0")}`;

  it("reads a big day in parts by page number, keeping the page size, one call a part", async () => {
    const pages = new Map(Array.from({ length: 501 }, (_, i) => [url(i), 1000 - i]));
    reply(PAGES, raptiveDay(pages));
    const c = client();
    const first = await c.pages("2026-11-28", 600);
    expect(first.rows).toHaveLength(500);
    expect(first).toMatchObject({ capped: false });
    expect(JSON.parse(first.next as string)).toEqual({ page: 2, size: 500 });
    const second = await c.pages("2026-11-28", 100, undefined, first.next);
    expect(second.rows.map((r) => r.page)).toEqual([url(500)]);
    expect(second).toMatchObject({ capped: false, next: null });
    // No call besides the parts themselves: 2 calls for 501 rows.
    expect(asked()).toEqual([
      ["1", "500"],
      ["2", "500"],
    ]);
    // A place of the version before (with the last page read) goes on as it is.
    const old = await c.pages("2026-11-28", 100, undefined, '{"page":2,"size":500,"last":"x"}');
    expect(old.rows.map((r) => r.page)).toEqual([url(500)]);
  });

  it("starts the day again from a place it can't read; a move across a part's end shows as a page read twice", async () => {
    const pages = new Map(Array.from({ length: 1200 }, (_, i) => [url(i), 2000 - i]));
    reply(PAGES, raptiveDay(pages));
    const c = client();
    // A place this client can't read (the "page:size" of an older version): a restart.
    for (const bad of ["2:500", "{}", '{"page":2,"size":0}', '{"page":1,"size":500}'])
      expect((await c.pages("2026-11-28", 10, undefined, bad)).restart).toBe(true);
    // A page read moves past the first part's end, and one not read moves
    // up into it: the client can't see it, the page read comes twice, which
    // the sync's end-of-day check catches (packages/sync/src/ads.test.ts).
    const read = await readParts(client(), 5000, (part) => {
      if (part === 1) {
        pages.set(url(0), 2000 - 700);
        pages.set(url(1100), 9999);
      }
    });
    expect(read).toMatchObject({ read: true, restarts: 0 });
    expect(read.got).toHaveLength(pages.size);
    expect(read.got.filter((p) => p === url(0))).toHaveLength(2);
    expect(read.got).not.toContain(url(1100));
  });

  it("keeps revenue digit for digit", async () => {
    reply("/creator-api/v1/sites/site_123/earnings", {
      text: `{"data":[${EXACT.map(([v], i) => `{"date":"2026-11-0${i + 1}","earnings":${v},"pageviews":5}`).join(",")}]}`,
    });
    const days = await client().days("2026-11-01", "2026-11-03");
    expect(days.rows.map((r) => r.revenue)).toEqual(EXACT.map(([, out]) => out));
  });

  it("refused credentials are a refused key without the secret", async () => {
    reply("/oauth/token", { status: 401, body: { detail: "bad raptive-secret" } });
    const error = await client()
      .sites()
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(401);
    expect((error as Error).message).not.toContain("raptive-secret");
  });
});

describe("Google Ad Manager client", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = {
    client_email: "pragnatics@example.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
  const NET = "/v1/networks/21700000";
  const REPORT = gamReportName("connector-1");
  const client = (
    networkCode: string | undefined = "21700000",
    extra: { reportKey?: string; lockReport?: ReportLock } = { reportKey: "connector-1" },
  ) =>
    new GamClient({
      key,
      networkCode,
      baseUrl: `${base}/v1`,
      tokenUrl: `${base}/token`,
      spacingMs: 1,
      pollMs: 1,
      ...extra,
    });
  beforeEach(() => reply("/token", { body: { access_token: "gam-access", expires_in: 3600 } }));
  const report = () => {
    reply(NET, { body: fixture("gam", "network") });
    reply(
      `${NET}/reports`,
      { body: fixture("gam", "reports-empty") },
      { body: fixture("gam", "report") },
    );
    reply(`${NET}/reports/555`, { body: fixture("gam", "report") });
    reply(`${NET}/reports/555:run`, { body: fixture("gam", "run") });
    reply(`${NET}/operations/reports/runs/777`, { body: fixture("gam", "run-done") });
    // As saved: JSON.parse would round the long decimal before the client sees it.
    reply(`${NET}/reports/555/results/999:fetchRows`, { text: fixtureText("gam", "rows") });
  };

  it("lists the networks the service account can read, with currency and time zone", async () => {
    reply("/v1/networks", { body: fixture("gam", "networks") });
    expect(await client(undefined).sites()).toEqual([
      { id: "21700000", name: "Example Media", domain: null, timeZone: "America/New_York" },
    ]);
    expect(seen.at(-1)?.headers.authorization).toBe("Bearer gam-access");
    const token = new URLSearchParams(seen[0]?.body);
    expect(token.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
  });

  it("runs one hidden report for the days and reads exact revenue", async () => {
    report();
    const days = await client().days("2026-11-28", "2026-11-30");
    expect(days.rows.map((r) => [r.date, r.revenue, r.impressions, r.clicks, r.pageviews])).toEqual(
      [
        ["2026-11-28", "41.2731", 15230, 41, null],
        ["2026-11-29", "0.12345678901234567", 12010, 0, null],
      ],
    );
    expect(days.metrics).toBeUndefined();
    const [d1, d2] = days.rows.map((r) => r.metrics ?? {});
    expect(d1).toMatchObject({
      ad_requests: 20000,
      matched_ad_requests: 16000,
      unmatched_ad_requests: 4000,
      unfilled_impressions: 4000,
      code_served: 16500,
      eligible_impressions: 15000,
      measurable_impressions: 14000,
      viewable_impressions: 9800,
      viewable_revenue: "39.5",
      revenue_without_cpd: "40.1",
      active_view_time: "12.75",
      // Bids, delivery, video and audio, as Google gives them (PERCENT kept as given).
      bids: 1101,
      bid_average_cpm: "12.15",
      ecpm_without_cpd: "16.15",
      dropoff_rate: "19.15",
      video_starts: 2501,
      video_average_view_rate: "35.15",
      ever_muted_rate: "62.15",
      // From Google Analytics: this network has a link (non-zero in the range).
      sessions: 6100,
      ad_viewers: 900,
      ad_exposure_seconds: "1200.5",
      ad_unit_exposure_seconds: "3000",
    });
    // Every catalog metric asked (72), but the Google Analytics ones that are
    // 0 on every day read: absent, never a real-looking 0.
    expect(Object.keys(d1 ?? {})).toHaveLength(67);
    expect(d1).not.toHaveProperty("ga_revenue");
    expect(d1).not.toHaveProperty("ga_views");
    // A linked network's 0 sessions on one day is a real 0.
    expect(d2).toMatchObject({ ad_requests: 15000, sessions: 0, active_view_time: "9.5" });
    // Revenue in another form than doubleValue is set aside, never guessed.
    expect(days.rejected).toEqual([
      expect.objectContaining({
        sourceId: "gam:2026-11-30",
        reason: "REVENUE is not a doubleValue",
      }),
    ]);
    const made = seen.find((s) => s.method === "POST" && s.url.pathname === `${NET}/reports`);
    expect(JSON.parse(made?.body ?? "{}")).toMatchObject({
      displayName: REPORT,
      visibility: "HIDDEN",
      reportDefinition: {
        reportType: "HISTORICAL",
        timeZoneSource: "PUBLISHER",
        currencyCode: "USD",
      },
    });
    const patch = seen.find((s) => s.method === "PATCH");
    expect(patch?.url.searchParams.get("updateMask")).toBe("reportDefinition");
    expect(JSON.parse(patch?.body ?? "{}").reportDefinition).toMatchObject({
      dimensions: ["DATE"],
      metrics: expect.arrayContaining([
        "REVENUE",
        "IMPRESSIONS",
        "CLICKS",
        "AD_REQUESTS",
        "RESPONSES_SERVED",
        "UNMATCHED_AD_REQUESTS",
        "UNFILLED_IMPRESSIONS",
        "CODE_SERVED_COUNT",
        "ACTIVE_VIEW_ELIGIBLE_IMPRESSIONS",
        "ACTIVE_VIEW_MEASURABLE_IMPRESSIONS",
        "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS",
        "ACTIVE_VIEW_REVENUE",
        "REVENUE_WITHOUT_CPD",
        "ACTIVE_VIEW_AVERAGE_VIEWABLE_TIME",
        "BIDS",
        "BID_AVERAGE_CPM",
        "ACTIVE_VIEW_NON_MEASURABLE_IMPRESSIONS",
        "ACTIVE_VIEW_NON_VIEWABLE_IMPRESSIONS",
        "ACTIVE_VIEW_PLUS_MEASURABLE_COUNT",
        "AVERAGE_ECPM_WITHOUT_CPD",
        "BEGIN_TO_RENDER_IMPRESSIONS",
        "IMPRESSIONS_WITH_COMPANION",
        "DROPOFF_RATE",
        "MUTED_IMPRESSIONS",
        "MUTE_ELIGIBLE_IMPRESSIONS",
        "OPPORTUNITIES",
        "UNLOADED_IMPRESSIONS_DUE_TO_CPU",
        "UNLOADED_IMPRESSIONS_DUE_TO_NETWORK",
        "VIDEO_VIEWERSHIP_STARTS",
        "VIDEO_VIEWERSHIP_TOTAL_ERROR_COUNT",
        "VIDEO_INTERACTION_PAUSES",
        "ACTIVE_VIEW_AUDIO_MEASURABLE_IMPRESSIONS",
        "SESSIONS",
        "AD_VIEWERS",
        "AD_EXPOSURE_SECONDS",
        "AD_UNIT_EXPOSURE_SECONDS",
        "GOOGLE_ANALYTICS_VIEWS",
        "GOOGLE_ANALYTICS_REVENUE",
      ]),
      dateRange: {
        fixed: {
          startDate: { year: 2026, month: 11, day: 28 },
          endDate: { year: 2026, month: 11, day: 30 },
        },
      },
    });
    expect(
      seen.find((s) => s.url.pathname.endsWith(":fetchRows"))?.url.searchParams.get("pageSize"),
    ).toBe("10000");
  });

  it("runs each group on its own when Google refuses them together, leaving out only the refused one", async () => {
    report();
    reply(
      `${NET}/reports/555`,
      // Every group at once: refused.
      { status: 400, body: {} },
      // Base three; core, bids, activeview, delivery come; video is refused; ga comes.
      { body: fixture("gam", "report") },
      { body: fixture("gam", "report") },
      { body: fixture("gam", "report") },
      { body: fixture("gam", "report") },
      { body: fixture("gam", "report") },
      { status: 400, body: {} },
      { body: fixture("gam", "report") },
    );
    const c = client();
    const days = await c.days("2026-11-28", "2026-11-30");
    // The core group's values are the fixture's (asked first after the base three).
    expect(days.rows[0]).toMatchObject({
      revenue: "41.2731",
      metrics: { ad_requests: 20000, active_view_time: "12.75" },
    });
    expect(days.metrics).toEqual({ unsupported: ["days:video"] });
    const patches = seen.filter((x) => x.method === "PATCH");
    expect(patches.map((x) => JSON.parse(x.body).reportDefinition.metrics.length)).toEqual([
      75, 3, 14, 5, 6, 12, 41, 12,
    ]);
    // A report run Google refuses (INVALID_ARGUMENT) is a refusal too, as a PATCH's 400.
    expect(gamOperationError({ code: 3 })).toMatchObject({ status: 400 });
  });

  it("reuses its report by name instead of making another", async () => {
    report();
    reply(`${NET}/reports`, {
      body: {
        reports: [
          // Another connector's report (another installation, or before names had a hash).
          { name: "networks/21700000/reports/444", displayName: GAM_REPORT_NAME },
          { name: "networks/21700000/reports/445", displayName: gamReportName("connector-2") },
          { name: "networks/21700000/reports/555", displayName: REPORT },
        ],
      },
    });
    const c = client();
    await c.days("2026-11-28", "2026-11-30");
    await c.days("2026-11-28", "2026-11-30");
    expect(seen.filter((s) => s.method === "POST" && s.url.pathname === `${NET}/reports`)).toEqual(
      [],
    );
    expect(
      seen.filter((s) => s.method === "GET" && s.url.pathname === `${NET}/reports`),
    ).toHaveLength(1);
    expect(seen.filter((s) => s.method === "PATCH")).toHaveLength(2);
    expect(seen.filter((s) => s.url.pathname.includes("/reports/44"))).toEqual([]);
  });

  it("names each connector's report after a hash of its ID, never the ID", () => {
    expect(REPORT).toMatch(/^Pragnatics: revenue per day [0-9a-f]{16}$/);
    expect(REPORT).not.toContain("connector-1");
    expect(gamReportName("connector-2")).not.toBe(REPORT);
    expect(gamReportName("connector-1")).toBe(REPORT);
  });

  it("reads no days without a report key", async () => {
    await expect(client("21700000", {}).days("2026-11-28", "2026-11-30")).rejects.toThrow(
      /no report key/,
    );
  });

  it("finds, changes and runs the report under its lock, released before the rows", async () => {
    report();
    const events: string[] = [];
    const lockReport: ReportLock = async (name, run) => {
      events.push(`lock ${name}`);
      const calls = seen.length;
      try {
        return await run();
      } finally {
        events.push(
          `unlock after ${seen
            .slice(calls)
            .map((s) => `${s.method} ${s.url.pathname.split("/").at(-1)}`)
            .join(", ")}`,
        );
      }
    };
    await client("21700000", { reportKey: "connector-1", lockReport }).days(
      "2026-11-28",
      "2026-11-30",
    );
    expect(events).toEqual([
      `lock ${REPORT}`,
      "unlock after GET reports, POST reports, PATCH 555, POST 555:run, GET 777",
    ]);
    expect(seen.at(-1)?.url.pathname).toMatch(/:fetchRows$/);
  });

  it("a failed run gives only Google's code: refused key, pause or plain failure", async () => {
    const run = (error: unknown) => {
      report();
      reply(`${NET}/operations/reports/runs/777`, {
        body: { name: "networks/21700000/operations/reports/runs/777", done: true, error },
      });
      return client()
        .days("2026-11-28", "2026-11-30")
        .catch((e: unknown) => e);
    };
    const secret = "token ya29.secret-in-message";
    const denied = await run({ code: 7, message: secret });
    expect(denied).toBeInstanceOf(HttpError);
    expect((denied as HttpError).status).toBe(403);
    expect((denied as Error).message).toBe(
      "Google Ad Manager report run failed: PERMISSION_DENIED: HTTP 403",
    );
    expect((await run({ code: 16, message: secret })) as HttpError).toMatchObject({ status: 401 });
    const quota = (await run({ code: 8, message: secret })) as HttpError;
    expect(quota).toBeInstanceOf(HttpError);
    expect(quota.status).toBe(429);
    const other = (await run({ code: 13, message: secret })) as Error;
    expect(other).not.toBeInstanceOf(HttpError);
    expect(other.message).toBe("Google Ad Manager report run failed: INTERNAL");
    for (const e of [denied, quota, other]) expect((e as Error).message).not.toContain("ya29");
    expect(gamOperationError({ message: secret }).message).toBe(
      "Google Ad Manager report run failed: no code",
    );
    expect(gamOperationError({ code: "99" }).message).toBe(
      "Google Ad Manager report run failed: code 99",
    );
  });

  it("never keeps rows of a report whose dates changed meanwhile", async () => {
    report();
    await expect(client().days("2026-11-01", "2026-11-30")).rejects.toThrow(/changed while it ran/);
  });

  it("reads DATE values in either documented-looking form", () => {
    expect(gamDay({ stringValue: "2026-11-28" })).toBe("2026-11-28");
    expect(gamDay({ intValue: "20261128" })).toBe("2026-11-28");
    expect(gamDay({ stringValue: "2026-02-30" })).toBeUndefined();
    expect(gamDay({ doubleValue: 1 })).toBeUndefined();
  });

  it("gives no page rows", async () => {
    expect(await client().pages()).toMatchObject({ rows: [], unavailable: true });
    expect(seen).toEqual([]);
  });

  it("a refused service account is a refused key; a quota answer is a pause", async () => {
    reply("/v1/networks", {
      status: 403,
      body: {
        error: { code: 403, status: "PERMISSION_DENIED", message: "gam-access is not a user" },
      },
    });
    const refused = await client(undefined)
      .sites()
      .catch((e: unknown) => e);
    expect((refused as HttpError).status).toBe(403);
    expect((refused as Error).message).toBe(
      "Google Ad Manager /v1/networks failed: HTTP 403 PERMISSION_DENIED",
    );
    // Google's quota answer becomes a pause (429), whatever its HTTP status.
    const quota = gamError(
      new HttpError(
        'GET /v1/networks/21700000 failed: HTTP 403 {"error":{"status":"RESOURCE_EXHAUSTED"}}',
        403,
      ),
    );
    expect((quota as HttpError).status).toBe(429);
    expect((quota as Error).message).toBe(
      "Google Ad Manager /v1/networks/21700000 failed: HTTP 403 RESOURCE_EXHAUSTED",
    );
  });
});

describe("MGID client", () => {
  const client = () =>
    new MgidClient({
      clientId: "700001",
      token: "mgid-token-secret-0123456789abcd",
      siteId: "example.com",
      currency: "EUR",
      baseUrl: base,
      spacingMs: 1,
      now: () => Date.parse("2026-12-04T12:00:00Z"),
    });
  const PATH = "/v2/pub/account/700001/website-custom-report";

  it("lists the domains of the last 90 days", async () => {
    reply(PATH, { body: fixture("mgid", "sites") });
    expect((await client().sites()).map((s) => s.id)).toEqual(["example.com", "other-example.org"]);
    const q = seen[0]?.url.searchParams;
    expect(seen[0]?.headers.authorization).toBe("Bearer mgid-token-secret-0123456789abcd");
    expect(q?.get("dateInterval")).toBe("interval");
    expect(q?.get("startDate")).toBe("2026-09-05");
    expect(q?.get("endDate")).toBe("2026-12-04");
    expect(q?.get("dimensions")).toBe("website");
  });

  it("reads days in Pacific time with exact revenue, and sets unreadable rows aside", async () => {
    reply(PATH, { body: fixture("mgid", "days") });
    reply(PATH, {
      text: '[{"date":"2026-11-28","website":"example.com","pageViews":1,"revenue":0.12345678901234567}]',
    });
    const days = await client().days("2026-11-28", "2026-11-30");
    // The owner's currency (MGID does not say one), never USD by guess.
    expect(days.rows).toEqual([
      {
        date: "2026-11-28",
        currency: "EUR",
        revenue: "0.12345678901234567",
        impressions: null,
        clicks: null,
        pageviews: 1,
        metrics: {},
      },
    ]);
    reply(PATH, { text: fixtureText("mgid", "days") });
    const fromFixture = await client().days("2026-11-28", "2026-11-30");
    expect(fromFixture.rows.map((r) => [r.date, r.revenue, r.pageviews])).toEqual([
      ["2026-11-28", "42.15", 124500],
      ["2026-11-29", "0.12345678901234567", 131200],
    ]);
    // Every metric MGID lists: its own CPM, CPC and rates as it gives them;
    // visibilityRate as MGID's own (its scale is not documented), never viewability.
    expect(fromFixture.rows[0]?.metrics).toEqual({
      measurable_impressions: 310000,
      mgid_visibility_rate: "64.5",
      cpm: "0.136",
      cpc: "0.042",
      advertiser_cpm: "0.19",
      ad_ctr: "0.21",
      advertiser_ctr: "0.18",
      organic_clicks: 830,
      organic_ctr: "0.07",
      organic_viewable_ctr: "0.11",
    });
    // A day without them has none (never 0).
    expect(fromFixture.rows[1]?.metrics).toEqual({});
    expect(fromFixture.rejected).toHaveLength(1);
    // No widget report for this key (404 here): left out and recorded.
    expect(fromFixture.metrics).toEqual({ unsupported: ["days:widgets"] });
    const q = seen.filter((x) => x.url.pathname === PATH).at(-1)?.url.searchParams;
    expect(q?.get("timeZone")).toBe("America/Los_Angeles");
    expect(q?.get("website")).toBe("example.com");
    expect(q?.get("metrics")).toBe(
      "pageViews,revenue,viewWithVisibility,visibilityRate,adCPM,adCPC,advCPM,adCTR,advCTR,orgClicks,orgCTR,orgvCTR",
    );
    expect(q?.get("dimensions")).toBe("date,website");
  });

  const WIDGETS = "/v1/publishers/700001/widget-custom-report";

  it("adds the widget report's counts per day, and MGID's own widget rates for one-row days", async () => {
    reply(PATH, { text: fixtureText("mgid", "days") });
    reply(WIDGETS, { text: fixtureText("mgid", "widgets") });
    const days = await client().days("2026-11-28", "2026-11-30");
    expect(days.metrics).toBeUndefined();
    expect(days.rows[0]?.metrics).toMatchObject({
      ad_requests: 52000,
      widget_impressions: 310500,
      widget_clicks: 640,
      video_impressions: 1200,
      widget_cpm: "0.135",
      widget_ecpm: "0.14",
      widget_cpc: "0.065",
      widget_ctr: "0.21",
      widget_visibility_rate: "64.1",
    });
    // Two rows for the site that day (www and bare): counts added, rates left out.
    expect(days.rows[1]?.metrics).toEqual({
      ad_requests: 31000,
      widget_impressions: 205000,
      widget_clicks: 310,
      video_impressions: 500,
    });
    const q = seen.find((x) => x.url.pathname === WIDGETS)?.url.searchParams;
    expect(q?.get("dimensions")).toBe("date,domain");
    expect(q?.get("metrics")).toBe(
      "adRequests,impressions,clicks,videoImpressions,cpm,eCpm,cpc,ctr,visibilityRate",
    );
    expect(q?.get("startDate")).toBe("2026-11-28");
    expect(q?.get("timeZone")).toBe("America/Los_Angeles");
  });

  it("reads the widget report from an object holding its rows, and leaves an unknown answer to read again", async () => {
    reply(PATH, { text: fixtureText("mgid", "days") });
    reply(WIDGETS, { body: { data: fixture("mgid", "widgets") } }, { body: { total: 1 } });
    const c = client();
    expect((await c.days("2026-11-28", "2026-11-30")).rows[0]?.metrics).toMatchObject({
      widget_impressions: 310500,
    });
    const unknown = await c.days("2026-11-28", "2026-11-30");
    // The day's own numbers stay; the widget metrics are read again later.
    expect(unknown.rows[0]?.metrics).not.toHaveProperty("widget_impressions");
    expect(unknown.rows[0]?.revenue).toBe("42.15");
    expect(unknown.metrics).toEqual({ failed: ["days:widgets"] });
  });

  it("reads no days without the owner's currency", async () => {
    const noCurrency = new MgidClient({ clientId: "700001", token: "t", siteId: "example.com" });
    await expect(noCurrency.days("2026-11-28", "2026-11-30")).rejects.toThrow(/no currency/);
    expect(seen).toEqual([]);
  });

  it("a refused token is a refused key without the token", async () => {
    reply(PATH, { status: 401, body: { errors: ["bad mgid-token-secret-0123456789abcd"] } });
    const error = await client()
      .sites()
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(401);
    expect((error as Error).message).not.toContain("mgid-token-secret");
  });
});

describe("Sovrn client", () => {
  const client = () =>
    new SovrnClient({
      publisherId: "262681",
      apiKey: "abcdefg.00000000-0000-0000-0000-000000000000",
      siteId: "example.com",
      baseUrl: base,
      spacingMs: 1,
      now: () => Date.parse("2026-12-04T12:00:00Z"),
    });
  const PATH = "/reporting/advertising/publishers/262681/account";

  it("lists the domains of the last 28 days with the key header", async () => {
    reply(PATH, { body: fixture("sovrn", "sites") });
    expect((await client().sites()).map((s) => s.id)).toEqual(["example.com", "other-example.org"]);
    expect(seen[0]?.headers["x-api-key"]).toBe("abcdefg.00000000-0000-0000-0000-000000000000");
    const q = seen[0]?.url.searchParams;
    expect(q?.get("start")).toBe("2026-11-06T00:00:00Z");
    expect(q?.get("end")).toBe("2026-12-04T00:00:00Z");
    expect(q?.get("granularity")).toBe("day");
  });

  it("asks one UTC day per call and reads exact revenue; no data is no row", async () => {
    reply(PATH, { body: fixture("sovrn", "day") }, { status: 204, text: "" });
    const days = await client().days("2026-11-28", "2026-11-29");
    expect(days.rows).toEqual([
      {
        date: "2026-11-28",
        currency: "USD",
        revenue: "0.000000123456789",
        impressions: 52000,
        clicks: null,
        pageviews: null,
      },
    ]);
    const asked = seen.map((s) => [s.url.searchParams.get("start"), s.url.searchParams.get("end")]);
    expect(asked).toEqual([
      ["2026-11-28T00:00:00Z", "2026-11-29T00:00:00Z"],
      ["2026-11-29T00:00:00Z", "2026-11-30T00:00:00Z"],
    ]);
    expect(seen[0]?.url.searchParams.get("domain")).toBe("example.com");
    expect(seen[0]?.url.searchParams.get("metrics")).toBe("publisherRevenue,impressions");
  });

  it("fails clearly on two rows for the domain on one day, never adds them up", async () => {
    reply(PATH, { body: fixture("sovrn", "sites") });
    await expect(client().days("2026-11-28", "2026-11-28")).rejects.toThrow(/more than one row/);
  });

  it("a refused key is a refused key without the key", async () => {
    reply(PATH, { status: 401, body: { error: "bad abcdefg.00000000" } });
    const error = await client()
      .sites()
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(401);
    expect((error as Error).message).not.toContain("abcdefg");
  });
});

describe("Freestar client", () => {
  const client = () =>
    new FreestarClient({
      token: "freestar-token-secret",
      siteId: "example.com",
      currency: "GBP",
      baseUrl: base,
      spacingMs: 1,
      continueWaitMs: 1,
      now: () => Date.parse("2026-12-04T12:00:00Z"),
    });
  const body = (i = -1) =>
    JSON.parse(seen.filter((s) => s.url.pathname === "/load").at(i)?.body ?? "{}");

  it("lists the domains of the last 90 days", async () => {
    reply("/load", { body: fixture("freestar", "sites") });
    expect(await client().sites()).toEqual([
      { id: "example.com", name: "Example", domain: "example.com" },
      { id: "other-example.org", name: "Other", domain: "other-example.org" },
    ]);
    expect(seen[0]?.headers.authorization).toBe("Bearer freestar-token-secret");
  });

  it("asks again while Freestar says Continue wait, then reads exact UTC days", async () => {
    reply(
      "/load",
      { body: fixture("freestar", "continue-wait") },
      { body: fixture("freestar", "days") },
      { body: fixture("freestar", "requests") },
      { body: fixture("freestar", "viewability") },
      { text: fixtureText("freestar", "adblock") },
    );
    const days = await client().days("2026-11-28", "2026-11-29");
    expect(days.metrics).toBeUndefined();
    expect(days.rows).toEqual([
      {
        date: "2026-11-28",
        currency: "GBP",
        revenue: "123.45",
        impressions: 45120,
        clicks: null,
        pageviews: 20100,
        // Sessions, Freestar's own fill rate (as given), ad requests (second
        // cube), viewability counts (third) and ad-block recovery (fourth).
        metrics: {
          sessions: 11800,
          freestar_fill_rate: "0.74",
          ad_requests: 61000,
          eligible_impressions: 45000,
          measurable_impressions: 43000,
          viewable_impressions: 30100,
          abr_detected_pageviews: 2400,
          abr_recovered_pageviews: 1500,
          abr_recovered_impressions: 2900,
          abr_recovered_revenue: "4.125",
          abr_detected_users: 900,
          abr_recovered_users: 610,
          abr_recovered_share: "62.5",
        },
      },
      {
        date: "2026-11-29",
        currency: "GBP",
        revenue: "0.0000000000001",
        impressions: 0,
        clicks: null,
        pageviews: 3,
        // No viewability row that day: absent, never 0. Two ad-block rows that
        // day: counts and money added exactly, users and the share left out.
        metrics: {
          sessions: 2,
          ad_requests: 9,
          abr_detected_pageviews: 30,
          abr_recovered_pageviews: 10,
          abr_recovered_impressions: 10,
          abr_recovered_revenue: "0.03",
        },
      },
    ]);
    expect(seen.filter((s) => s.url.pathname === "/load")).toHaveLength(5);
    expect(body(1).query).toMatchObject({
      measures: [
        "NdrWebCombinedWithPageviews.net_revenue",
        "NdrWebCombinedWithPageviews.impressions",
        "NdrWebCombinedWithPageviews.pageviews",
        "NdrWebCombinedWithPageviews.sessions",
        "NdrWebCombinedWithPageviews.fill_rate",
      ],
      timeDimensions: [
        {
          dimension: "NdrWebCombinedWithPageviews.record_date",
          dateRange: ["2026-11-28", "2026-11-29"],
        },
      ],
      filters: [
        {
          member: "NdrWebCombinedWithPageviews.site_domain",
          operator: "equals",
          values: ["example.com"],
        },
      ],
    });
    expect(body(2).query).toMatchObject({
      measures: ["NdrWebCombinedWithRequests.requests"],
      timeDimensions: [
        {
          dimension: "NdrWebCombinedWithRequests.record_date",
          dateRange: ["2026-11-28", "2026-11-29"],
        },
      ],
    });
    // NdrViewability's record_date is a string: one startsWith value per day.
    expect(body(3).query.filters).toContainEqual({
      member: "NdrViewability.record_date",
      operator: "startsWith",
      values: ["2026-11-28", "2026-11-29"],
    });
    expect(body(4).query.measures).toContain("NdrAdBlockRecovery.detected_users");
    expect(body(4).query.filters).toContainEqual({
      member: "NdrAdBlockRecovery.record_date",
      operator: "startsWith",
      values: ["2026-11-28", "2026-11-29"],
    });
  });

  it("keeps a day's revenue when a metrics query fails, and says which to read again", async () => {
    reply(
      "/load",
      { body: fixture("freestar", "days") },
      // An error answer: not a confirmed refusal, read again later.
      { body: { error: "Cube NdrWebCombinedWithRequests not found" } },
      { body: fixture("freestar", "viewability") },
      // A refusal (HTTP 403): recorded, not asked again.
      { status: 403, body: {} },
    );
    const c = client();
    const days = await c.days("2026-11-28", "2026-11-29");
    expect(days.rows[0]).toMatchObject({
      revenue: "123.45",
      metrics: { sessions: 11800, viewable_impressions: 30100 },
    });
    expect(days.rows[0]?.metrics).not.toHaveProperty("ad_requests");
    expect(days.metrics).toEqual({ unsupported: ["days:adblock"], failed: ["days:requests"] });
    // Not asked again by this client: days, requests and viewability only.
    seen.length = 0;
    reply(
      "/load",
      { body: fixture("freestar", "days") },
      { body: fixture("freestar", "requests") },
      { body: fixture("freestar", "viewability") },
    );
    await c.days("2026-11-28", "2026-11-29");
    expect(seen.filter((s) => s.url.pathname === "/load")).toHaveLength(3);
  });

  it("never marks a day's metrics read when a metrics query times out or fails with a server error", async () => {
    reply("/load", { body: fixture("freestar", "days") }, { status: 502, body: {} });
    const c = new FreestarClient({
      token: "freestar-token-secret",
      siteId: "example.com",
      currency: "GBP",
      baseUrl: base,
      spacingMs: 1,
      continueWaitMs: 1,
      skipMetricGroups: ["days:viewability", "days:adblock"],
    });
    const days = await c.days("2026-11-28", "2026-11-29");
    expect(days.rows[0]?.revenue).toBe("123.45");
    expect(days.metrics).toEqual({ failed: ["days:requests"] });
  }, 20_000);

  /**
   * Freestar's /load over one day's NdrUrl rows, as a Cube.js query works:
   * sorted by `order` (in its key order), then `offset` and `limit`, with
   * `total` when asked. Tests change `pages` (URL → revenue) between calls.
   */
  const freestarDay = (pages: Map<string, number>, withTotal = true) => ({
    answer: (text: string) => {
      const q = (
        JSON.parse(text) as {
          query: {
            order?: Record<string, "asc" | "desc">;
            limit: number;
            offset?: number;
            total?: boolean;
          };
        }
      ).query;
      const rows: Record<string, string | number>[] = [...pages].map(([page, revenue]) => ({
        "NdrUrl.clean_url": page,
        "NdrUrl.record_date": "2026-11-28",
        "NdrUrl.net_revenue": revenue,
        "NdrUrl.impressions": 1,
      }));
      const order = Object.entries(q.order ?? {});
      rows.sort((x, y) => {
        for (const [member, direction] of order) {
          const a = x[member] as string | number;
          const b = y[member] as string | number;
          const by = a < b ? -1 : a > b ? 1 : 0;
          if (by) return direction === "asc" ? by : -by;
        }
        return 0;
      });
      const from = q.offset ?? 0;
      return {
        query: { timezone: "UTC" },
        data: rows.slice(from, from + q.limit),
        ...(q.total && withTotal ? { total: rows.length } : {}),
      };
    },
  });
  const named = (n: number) => `https://example.com/p${String(n).padStart(6, "0")}/`;
  const urlQueries = () =>
    seen
      .filter((s) => s.url.pathname === "/load")
      .map((s) => (JSON.parse(s.body) as { query: Record<string, unknown> }).query)
      .filter((q) => (q.dimensions as string[]).includes("NdrUrl.clean_url"))
      .map((q) => [q.limit, q.offset, q.order]);
  const BY_URL = { "NdrUrl.clean_url": "asc", "NdrUrl.record_date": "asc" };
  const BY_REVENUE = {
    "NdrUrl.net_revenue": "desc",
    "NdrUrl.clean_url": "asc",
    "NdrUrl.record_date": "asc",
  };

  it("reads a day's pages after checking the URL report's day format", async () => {
    reply(
      "/load",
      { body: fixture("freestar", "url-day") },
      { body: { ...(fixture("freestar", "pages") as object), total: 3 } },
    );
    const pages = await client().pages("2026-11-28", 2);
    expect(pages.rows.map((r) => [r.page, r.revenue, r.impressions, r.currency])).toEqual([
      ["https://example.com/a/", "0.75", 60, "GBP"],
      ["https://example.com/b/", "0.5", 40, "GBP"],
    ]);
    // Freestar's total (3) says the day has more than the 2 wanted: capped,
    // so it is asked again most revenue first, to keep the top earners.
    expect(pages).toMatchObject({ capped: true, next: null });
    expect(urlQueries()).toEqual([
      [2, 0, BY_URL],
      [2, 0, BY_REVENUE],
    ]);
    expect(body().query).toMatchObject({ total: true });
  });

  it("reads a day's pages in parts by URL, which revenue changes can't reorder", async () => {
    // 50,001 pages: a full part of 50,000, then one more.
    const pages = new Map(Array.from({ length: 50_001 }, (_, i) => [named(i), 1]));
    reply("/load", freestarDay(pages));
    const c = client();
    const first = await c.pages("2026-11-28", 1_000_000);
    expect(first.rows).toHaveLength(50_000);
    expect(first).toMatchObject({ capped: false });
    expect(JSON.parse(first.next as string)).toEqual({
      offset: 50_000,
      last: JSON.stringify([named(49_999), "2026-11-28"]),
      by: "url",
    });
    // Between parts, the last page read earns more (it would move up a revenue order).
    pages.set(named(49_999), 50);
    const second = await c.pages("2026-11-28", 950_000, undefined, first.next);
    expect(second).toMatchObject({ capped: false, next: null });
    expect(second.rows.map((r) => r.page)).toEqual([named(50_000)]);
    // The second part asked again from the last row read, to check the place.
    expect(urlQueries()).toEqual([
      [50_000, 0, BY_URL],
      [50_000, 49_999, BY_URL],
    ]);
  });

  it("starts the day again when pages were added or removed before the place reached", async () => {
    const pages = new Map(Array.from({ length: 50_010 }, (_, i) => [named(i), 1]));
    reply("/load", freestarDay(pages));
    const c = client();
    const first = await c.pages("2026-11-28", 1_000_000);
    // A new page sorts before the place: every later row moved one on.
    pages.set("https://example.com/new/", 3);
    expect(await c.pages("2026-11-28", 950_000, undefined, first.next)).toEqual({
      rows: [],
      rejected: [],
      capped: false,
      restart: true,
    });
    // A page before the place went: also a restart, never a skipped row.
    pages.delete("https://example.com/new/");
    pages.delete(named(5));
    expect((await c.pages("2026-11-28", 950_000, undefined, first.next)).restart).toBe(true);
    // A place this client can't read (an offset from the version before): a restart.
    for (const bad of ["50000", "{}", '{"offset":-1,"last":"x","by":"url"}'])
      expect((await c.pages("2026-11-28", 10, undefined, bad)).restart).toBe(true);
    // A page moves across the boundary between parts: either every page
    // comes once, or the day is not read.
    let changes = 0;
    const read = await readParts(client(), 1_000_000, () => {
      if (changes++ < 1) pages.set("https://example.com/a-new-top-page/", 99);
    });
    expect(read).toMatchObject({ read: true, restarts: 1, capped: false });
    expect(new Set(read.got).size).toBe(read.got.length);
    expect(read.got).toHaveLength(pages.size);
  });

  it("keeps the top earners of a day past the limit, and restarts when they move", async () => {
    // 60,000 pages and a limit of 55,000: capped, read most revenue first.
    const pages = new Map(Array.from({ length: 60_000 }, (_, i) => [named(i), i % 1000]));
    reply("/load", freestarDay(pages));
    const c = client();
    const first = await c.pages("2026-11-28", 55_000);
    expect(JSON.parse(first.next as string)).toMatchObject({ offset: 50_000, by: "revenue" });
    expect(urlQueries()).toEqual([
      [50_000, 0, BY_URL],
      [50_000, 0, BY_REVENUE],
    ]);
    // A page not read yet becomes the top earner: rows before the place moved.
    pages.set(named(59_000), 5000);
    expect((await c.pages("2026-11-28", 5000, undefined, first.next)).restart).toBe(true);
    // Read again from the start: the 55,000 top earners once each, then capped.
    const all = await readParts(client(), 55_000);
    expect(all).toMatchObject({ read: true, restarts: 0, capped: true });
    expect(new Set(all.got).size).toBe(55_000);
    const lowest = all.got.reduce((m, p) => Math.min(m, pages.get(p) as number), Infinity);
    expect([...pages.values()].filter((r) => r > lowest).length).toBeLessThan(55_000);
  });

  it("leaves the day unread while its list keeps changing between parts", async () => {
    const pages = new Map(Array.from({ length: 50_005 }, (_, i) => [named(i), 1]));
    reply("/load", freestarDay(pages));
    let n = 0;
    const read = await readParts(client(), 1_000_000, () => {
      pages.set(`https://example.com/a${n++}/`, 1);
    });
    expect(read).toMatchObject({ read: false, restarts: 3 });
  });

  it("without Freestar's total, one more row past a full part tells", async () => {
    const pages = new Map(Array.from({ length: 50_001 }, (_, i) => [named(i), 1]));
    reply("/load", freestarDay(pages, false));
    const c = client();
    // A full part of 50,000 and 50,000 wanted: one extra one-row query.
    const full = await c.pages("2026-11-28", 50_000);
    expect(urlQueries().at(-1)).toEqual([1, 50_000, BY_URL]);
    expect(full).toMatchObject({ capped: true, next: null });
    // Nothing past it: the day is complete.
    pages.delete(named(50_000));
    expect(await c.pages("2026-11-28", 50_000)).toMatchObject({ capped: false, next: null });
    // A full part and more wanted: the next part, no extra query.
    pages.set(named(50_000), 1);
    const calls = seen.length;
    const part = await c.pages("2026-11-28", 60_000);
    expect(part).toMatchObject({ capped: false });
    expect(JSON.parse(part.next as string)).toMatchObject({ offset: 50_000, by: "url" });
    expect(seen.length - calls).toBe(1);
    // A total that can't be trusted (a fraction, or fewer than the rows) is
    // ignored: the rows tell (a full part asks on, a short one ends the day).
    for (const total of [2.5, 3]) {
      reply("/load", {
        answer: (text) => ({ ...(freestarDay(pages).answer(text) as object), total }),
      });
      expect((await c.pages("2026-11-28", 60_000)).next, String(total)).toBeTruthy();
    }
    reply("/load", {
      answer: (text) => ({ ...(freestarDay(pages).answer(text) as object), total: 2.5 }),
    });
    const short = await c.pages("2026-11-28", 60_000, undefined, part.next);
    expect(short).toMatchObject({ capped: false, next: null });
    expect(short.rows).toHaveLength(1);
  });

  it("reads no days or pages without the owner's currency", async () => {
    const noCurrency = new FreestarClient({ token: "t", siteId: "example.com", baseUrl: base });
    await expect(noCurrency.days("2026-11-28", "2026-11-29")).rejects.toThrow(/no currency/);
    await expect(noCurrency.pages("2026-11-28", 10)).rejects.toThrow(/no currency/);
    expect(seen).toEqual([]);
  });

  it("starts the day again from a saved place it can't read", async () => {
    reply("/load", { body: fixture("freestar", "url-day") });
    expect(await client().pages("2026-11-28", 10, undefined, "abc")).toEqual({
      rows: [],
      rejected: [],
      capped: false,
      restart: true,
    });
  });

  it("fails clearly when the URL report's days are not YYYY-MM-DD", async () => {
    reply("/load", { body: { data: [{ "NdrUrl.record_date": "11/28/2026" }] } });
    await expect(client().pages("2026-11-28", 10)).rejects.toThrow(/format Pragnatics can't read/);
    reply("/load", { body: { data: [] } });
    expect(await client().pages("2026-11-28", 10)).toMatchObject({ unavailable: true });
  });

  it("a refused token is a refused key without the token", async () => {
    reply("/load", { status: 403, body: { error: "bad freestar-token-secret" } });
    const error = await client()
      .sites()
      .catch((e: unknown) => e);
    expect((error as HttpError).status).toBe(403);
    expect((error as Error).message).not.toContain("freestar-token-secret");
  });
});

describe("Phase 2 networks in the shared table", () => {
  it("knows each network's time zone, pages and settings", () => {
    expect(adSettings("gam", { networkCode: "21700000", timeZone: "Europe/Paris" })).toMatchObject({
      id: "21700000",
      timeZone: "Europe/Paris",
    });
    expect(adSettings("mgid", { siteId: "example.com", currency: "USD" }).timeZone).toBe(
      "America/Los_Angeles",
    );
    expect(adSettings("sovrn", { siteId: "example.com" }).timeZone).toBe("UTC");
    expect(adSettings("freestar", { siteId: "example.com", currency: "EUR" }).timeZone).toBe("UTC");
    expect(() => adSettings("gam", { networkCode: "abc" })).toThrow(/networkCode/);
  });

  it("MGID and Freestar need the owner's ISO 4217 currency, never USD by guess", () => {
    for (const type of ["mgid", "freestar"] as const) {
      expect(() => adSettings(type, { siteId: "example.com" })).toThrow(/send "currency"/);
      expect(() => adSettings(type, { siteId: "example.com", currency: "XYZ" })).toThrow(
        /ISO 4217/,
      );
    }
    expect(isoCurrency("eur")).toBe("EUR");
    expect(isoCurrency(" JPY ")).toBe("JPY");
    expect(isoCurrency("XYZ")).toBeUndefined();
    expect(isoCurrency("US")).toBeUndefined();
    expect(isoCurrency(840)).toBeUndefined();
    const freestar = createAdClient(
      "freestar",
      { siteId: "example.com", currency: "eur" },
      JSON.stringify({ token: "t" }),
    );
    expect(freestar.type).toBe("freestar");
  });

  it("builds clients from stored secrets without repeating them in errors", () => {
    expect(() => createAdClient("sovrn", null, JSON.stringify({ apiKey: "k" }))).toThrow(
      /no publisherId/,
    );
    expect(() =>
      createAdClient("mgid", null, JSON.stringify({ clientId: "abc", token: "secret-tok" })),
    ).toThrow(/client ID is a number/);
    expect(() => createAdClient("gam", null, JSON.stringify({ key: "{}" }))).toThrow(
      /not a service account key/,
    );
    expect(createAdClient("freestar", null, JSON.stringify({ token: "t" })).type).toBe("freestar");
  });
});
