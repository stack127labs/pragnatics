import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BingClient } from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  ensurePartitions,
  resetDatabase,
  SEARCH_READ_SCOPE,
  schema,
} from "@pragnatics/db";
import { and, eq, ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bingDue, bingPageUrl, syncBing } from "./bing.ts";
import { runDueConnectors } from "./schedule.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const API_KEY = "test-key-not-real";
const SITE = "https://example.com/";

/** Trimmed real answers from example.com, saved with the connector. */
const fixture = (method: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../connectors/src/bing/fixtures/${method}.json`, import.meta.url),
      "utf8",
    ),
  );
const date = (day: string) => `/Date(${Date.parse(`${day}T00:00:00Z`)})/`;
const dayRows = (from: string, to: string, clicks: (day: string) => number) => {
  const out = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push({ Date: date(day), Clicks: clicks(day), Impressions: clicks(day) * 10 });
  }
  return out;
};

/** A local Bing. Each method answers from `answers`, else from its saved fixture. */
type Reply = { status: number; body: unknown };
let server: Server;
let base = "";
let answers: Record<string, (params: URLSearchParams) => Reply | undefined> = {};
let calls: { method: string; params: URLSearchParams }[] = [];
let onCall: () => void = () => {};

beforeAll(async () => {
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    const method = u.pathname.split("/").pop() ?? "";
    calls.push({ method, params: u.searchParams });
    onCall();
    let reply = answers[method]?.(u.searchParams);
    if (!reply) {
      try {
        reply = { status: 200, body: fixture(method) };
      } catch {
        reply = { status: 200, body: { d: [] } };
      }
    }
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webmaster/api.svc/json`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!url)("Bing sync", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let connectorId: string;
  let projectId: string;
  let clock: number;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });

  afterAll(async () => {
    await conn?.close();
  });

  const START = Date.parse("2026-11-23T08:00:00Z");

  beforeEach(async () => {
    answers = {};
    calls = [];
    onCall = () => {};
    clock = START;
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Example" }).returning();
    projectId = project?.id as string;
    connectorId = await addConnector({ pageLimit: 0, pairLimit: 0 });
  });

  async function addConnector(limits: { pageLimit: number; pairLimit: number }) {
    await db.delete(schema.connectors).where(eq(schema.connectors.type, "bing"));
    const connector = await addTestConnector(
      db,
      projectId,
      {
        type: "bing",
        name: "Example Bing",
        config: { siteUrl: SITE, ...limits },
        hostnames: ["example.com"],
      },
      encryptSecret(JSON.stringify({ apiKey: API_KEY }), secretKey),
    );
    connectorId = connector.id;
    return connectorId;
  }

  const options = (over: { deadlineMs?: number; force?: boolean } = {}) => ({
    trigger: "manual",
    secretKey,
    force: over.force,
    deadline: new Date(clock + (over.deadlineMs ?? 3_600_000)),
    now: () => new Date(clock),
    createBingClient: (apiKey: string) => new BingClient({ apiKey, baseUrl: base, spacingMs: 0 }),
  });
  const run = (over?: Parameters<typeof options>[0]) => syncBing(conn, connectorId, options(over));
  const count = async (table: Parameters<Database["$count"]>[0]) => db.$count(table);
  const asked = (method: string) => calls.filter((c) => c.method === method);
  /** The weekly job's saved work (not the saved read days). */
  const work = () =>
    db.$count(schema.syncWindowWork, ne(schema.syncWindowWork.scope, SEARCH_READ_SCOPE));
  const saved = async () =>
    (
      await db
        .select({ key: schema.syncWindowWork.key, value: schema.syncWindowWork.value })
        .from(schema.syncWindowWork)
        .where(eq(schema.syncWindowWork.scope, SEARCH_READ_SCOPE))
        .orderBy(schema.syncWindowWork.key)
    ).map((r) => [r.key, r.value.encoded, r.value.at]);

  it("runs the daily job and the weekly one, and the total check matches", async () => {
    const results = await runDueConnectors(conn, options());
    expect(results).toHaveLength(1);
    const outcome = results[0]?.outcome;
    expect(outcome?.status).toBe("success");
    // 11 daily calls, then one daily-numbers call per term of the newest week (3 in the fixture).
    expect(calls.slice(0, 11).map((c) => c.method)).toEqual([
      "GetRankAndTrafficStats",
      "GetQueryStats",
      "GetPageStats",
      "GetCrawlStats",
      "GetFeeds",
      "GetCrawlIssues",
      "GetBlockedUrls",
      "GetDeepLinkBlocks",
      "GetQueryParameters",
      "GetConnectedPages",
      "GetCrawlSettings",
    ]);
    expect(asked("GetQueryTrafficStats")).toHaveLength(3);
    for (const c of calls) {
      expect(c.params.get("apikey")).toBe(API_KEY);
      if (c.method !== "GetUserSites") expect(c.params.get("siteUrl")).toBe(SITE);
    }

    expect(await count(schema.bingDaily)).toBe(10);
    expect(await count(schema.bingTerms)).toBe(5);
    expect(await count(schema.bingCrawlDaily)).toBe(3);
    expect(await count(schema.bingSitemaps)).toBe(3);
    expect(await count(schema.bingTermDaily)).toBe(12);
    const pages = await db.select().from(schema.bingPages).orderBy(schema.bingPages.week);
    expect(pages[0]).toMatchObject({
      week: "2025-10-24",
      page: "https://example.com/running-shoes-guide",
      pageKey: "/running-shoes-guide",
      clicks: 17,
      position: 7,
    });
    const [settings] = await db.select().from(schema.bingSiteIssues);
    expect(settings).toMatchObject({ kind: "crawl_settings", item: "settings", gone: false });

    const [check] = await db.select().from(schema.syncChecks);
    expect(check).toMatchObject({
      day: "2026-11-21",
      status: "match",
      pragnatics: { clicks: expect.any(Number), impressions: expect.any(Number) },
    });
    expect(check?.pragnatics).toEqual(check?.source);

    const due = await bingDue(db, connectorId, new Date(clock + 60_000));
    expect(due).toEqual({ daily: false, weekly: null, retryAt: null });
    expect(await bingDue(db, connectorId, new Date(clock + 86_400_000))).toMatchObject({
      daily: true,
    });
    // Not due: the worker does nothing.
    calls = [];
    const again = await runDueConnectors(conn, { ...options(), force: false });
    expect(again[0]?.outcome.status).toBe("not-due");
    expect(calls).toHaveLength(0);
  });

  it("saves the newest days read only when the daily job finished", async () => {
    // Bing fails after the days were written (a later call of the daily job).
    answers.GetCrawlSettings = () => ({ status: 500, body: { Message: "Server error" } });
    const failed = await run();
    expect(failed.status).toBe("failed");
    expect(await count(schema.bingDaily)).toBe(10);
    expect(await saved()).toEqual([]);
    expect(await bingDue(db, connectorId, new Date(clock + 16 * 60_000))).toMatchObject({
      daily: true,
    });
    // The next run finishes: the newest day, crawl day and week are saved with the cursor.
    delete answers.GetCrawlSettings;
    clock += 16 * 60_000;
    expect((await run()).status).toBe("success");
    const [newest] = await db.execute<{ day: string; crawl: string; week: string }>(sql`select
      (select max(day)::text from bing_daily) as day,
      (select max(day)::text from bing_crawl_daily) as crawl,
      greatest((select max(week) from bing_pages), (select max(week) from bing_terms))::text as week`);
    const at = new Date(clock).toISOString();
    expect(await saved()).toEqual([
      ["bing:crawl", newest?.crawl, at],
      ["bing:day", newest?.day, at],
      ["bing:week", newest?.week, at],
    ]);
  });

  it("rewrites the newest 14 days and keeps older days as they are", async () => {
    const values = (day: string, clicks: number) => ({
      connectorId,
      day,
      clicks,
      impressions: clicks * 10,
    });
    await db.insert(schema.bingDaily).values([
      values("2026-09-01", 1), // Bing no longer has it
      values("2026-10-01", 2), // Bing now says something else
      values("2026-11-10", 3), // in the newest 14 days, missing from this answer: kept
      values("2026-11-11", 4), // in the newest 14 days, Bing changed it
    ]);
    answers.GetRankAndTrafficStats = () => ({
      status: 200,
      body: {
        d: [
          ...dayRows("2026-10-01", "2026-10-01", () => 99),
          ...dayRows("2026-11-08", "2026-11-21", (d) => (d === "2026-11-10" ? -1 : 50)).filter(
            (r) => r.Clicks >= 0,
          ),
        ],
      },
    });
    const outcome = await run();
    expect(outcome.status).toBe("success");
    const rows = await db
      .select({ day: schema.bingDaily.day, clicks: schema.bingDaily.clicks })
      .from(schema.bingDaily)
      .orderBy(schema.bingDaily.day);
    const byDay = Object.fromEntries(rows.map((r) => [r.day, r.clicks]));
    expect(byDay["2026-09-01"]).toBe(1);
    expect(byDay["2026-10-01"]).toBe(2);
    expect(byDay["2026-11-10"]).toBe(3);
    expect(byDay["2026-11-11"]).toBe(50);
    expect(byDay["2026-11-08"]).toBe(50);
    expect(rows).toHaveLength(2 + 14);
  });

  it("never deletes saved days when Bing answers with only a few of them", async () => {
    await db.insert(schema.bingDaily).values(
      dayRows("2026-11-08", "2026-11-21", () => 7).map((r) => ({
        connectorId,
        day: new Date(Number(r.Date.slice(6, -2))).toISOString().slice(0, 10),
        clicks: 7,
        impressions: 70,
      })),
    );
    // A short answer with one day, and a stale one far in the past.
    answers.GetRankAndTrafficStats = () => ({
      status: 200,
      body: {
        d: [
          ...dayRows("2026-11-21", "2026-11-21", () => 9),
          ...dayRows("2026-06-01", "2026-06-01", () => 5),
        ],
      },
    });
    expect((await run()).status).toBe("success");
    const rows = await db
      .select({ day: schema.bingDaily.day, clicks: schema.bingDaily.clicks })
      .from(schema.bingDaily)
      .orderBy(schema.bingDaily.day);
    const byDay = Object.fromEntries(rows.map((r) => [r.day, r.clicks]));
    expect(rows).toHaveLength(15);
    expect(byDay["2026-11-21"]).toBe(9);
    expect(byDay["2026-11-08"]).toBe(7);
    expect(byDay["2026-06-01"]).toBe(5);
  });

  it("stores a snapshot row only when something changed, and marks what Bing stopped listing", async () => {
    await run();
    expect(await count(schema.bingSitemaps)).toBe(3);
    // Same answers again, same day and next day: nothing new.
    await run({ force: true });
    clock += 86_400_000;
    await run({ force: true });
    expect(await count(schema.bingSitemaps)).toBe(3);

    const feeds = fixture("GetFeeds") as { d: Record<string, unknown>[] };
    answers.GetFeeds = () => ({
      status: 200,
      body: { d: [{ ...feeds.d[0], Status: "Failed" }, feeds.d[1]] },
    });
    answers.GetCrawlIssues = () => ({
      status: 200,
      body: { d: [{ Url: "https://example.com/old", HttpCode: 404, Issues: 2, InLinks: 1 }] },
    });
    clock += 86_400_000;
    await run({ force: true });
    const day = new Date(clock).toISOString().slice(0, 10);
    const today = await db
      .select()
      .from(schema.bingSitemaps)
      .where(eq(schema.bingSitemaps.day, day))
      .orderBy(sql`${schema.bingSitemaps.url} collate "C"`);
    expect(today.map((r) => [r.url, r.status, r.gone])).toEqual([
      [String(feeds.d[2]?.Url), null, true],
      ["https://example.com/sitemaps/moved.xml", "Failed", false],
    ]);
    const [issue] = await db
      .select()
      .from(schema.bingSiteIssues)
      .where(eq(schema.bingSiteIssues.kind, "crawl_issue"));
    expect(issue).toMatchObject({ item: "https://example.com/old", data: { HttpCode: 404 } });

    // The issue is fixed: a gone row; it is not repeated after that.
    answers.GetCrawlIssues = () => ({ status: 200, body: { d: [] } });
    clock += 86_400_000;
    await run({ force: true });
    clock += 86_400_000;
    await run({ force: true });
    const rows = await db
      .select({ gone: schema.bingSiteIssues.gone })
      .from(schema.bingSiteIssues)
      .where(eq(schema.bingSiteIssues.kind, "crawl_issue"))
      .orderBy(schema.bingSiteIssues.day);
    expect(rows.map((r) => r.gone)).toEqual([false, true]);
  });

  it("stops the weekly job part way and continues where it stopped", async () => {
    await addConnector({ pageLimit: 5, pairLimit: 4 });
    answers.GetLinkCounts = () => ({
      status: 200,
      body: {
        d: {
          Links: [
            { Url: "https://example.com/blog/a", Count: 2 },
            { Url: "https://example.com/blog/b", Count: 7 },
          ],
          TotalPages: 1,
        },
      },
    });
    answers.GetUrlLinks = (p) => ({
      status: 200,
      body: {
        d: {
          Details: [{ Url: `https://fan.site/${p.get("link")?.slice(-1)}`, AnchorText: "codes" }],
          TotalPages: 1,
        },
      },
    });
    // Each call takes a second; the first run may work for 13 seconds.
    onCall = () => {
      clock += 1000;
    };
    const first = await run({ deadlineMs: 13_000 });
    expect(first.status).toBe("partial");
    expect(first.status !== "skipped" && first.stats.bing?.weeklyFinished).toBe(false);
    expect(await work()).toBe(2);
    const done = asked("GetPageQueryStats").length;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(3);

    const second = await run();
    expect(second.status).toBe("success");
    // Every page, term, pair and link target was asked for exactly once.
    const pages = asked("GetPageQueryStats").map((c) => c.params.get("page"));
    expect(pages).toEqual([...new Set(pages)]);
    expect(pages).toHaveLength(3);
    expect(asked("GetUrlInfo")).toHaveLength(3);
    expect(asked("GetQueryTrafficStats")).toHaveLength(3);
    expect(asked("GetQueryPageDetailStats")).toHaveLength(4);
    expect(asked("GetUrlLinks").map((c) => c.params.get("link"))).toEqual([
      "https://example.com/blog/b",
      "https://example.com/blog/a",
    ]);
    // The daily job did not run twice.
    expect(asked("GetRankAndTrafficStats")).toHaveLength(1);

    expect(await count(schema.bingPageTerms)).toBe(15);
    expect(await count(schema.bingUrlInfo)).toBe(3);
    expect(await count(schema.bingPositions)).toBe(4 * 6);
    expect(await count(schema.bingBacklinks)).toBe(2);
    expect(await work()).toBe(0);
    expect(await bingDue(db, connectorId, new Date(clock))).toMatchObject({ weekly: null });
  });

  it("ranks pages by Bing impressions, then by the pageviews of the project's primary connector", async () => {
    await addConnector({ pageLimit: 5, pairLimit: 0 });
    const at = new Date(clock - 86_400_000);
    await ensurePartitions(db, at, at);
    const umami = await addTestConnector(db, projectId, { type: "umami", name: "Umami" });
    const ref = { connectorId: umami.id };
    const [visitor] = await db
      .insert(schema.visitors)
      .values({ ...ref, sourceVisitorId: "v", firstSeenAt: at, lastSeenAt: at })
      .returning();
    const [visit] = await db
      .insert(schema.visits)
      .values({
        ...ref,
        visitorId: visitor?.id as number,
        sourceVisitId: "v",
        startedAt: at,
        endedAt: at,
      })
      .returning();
    const view = (id: string, pageKey: string) => ({
      ...ref,
      visitId: visit?.id as number,
      visitorId: visitor?.id as number,
      sourcePageviewId: id,
      viewedAt: at,
      urlPath: pageKey,
      pageKey,
    });
    await db
      .insert(schema.pageviews)
      .values([view("1", "/new-page"), view("2", "/new-page"), view("3", "/other")]);
    await db
      .insert(schema.sitePages)
      .values({ projectId, pageKey: "/new-page", url: "https://example.com/New-Page" });
    await run();
    expect(asked("GetPageQueryStats").map((c) => c.params.get("page"))).toEqual([
      "https://example.com/articles/best-fishing-rods",
      "https://example.com/articles/fishing-tackle-shop",
      "https://example.com/articles/car-care-basics",
      "https://example.com/New-Page",
      "https://example.com/other",
    ]);
  });

  it("sets aside a page Bing refuses and finishes the rest", async () => {
    await addConnector({ pageLimit: 5, pairLimit: 0 });
    answers.GetUrlInfo = (p) =>
      p.get("url")?.endsWith("car-care-basics")
        ? { status: 400, body: { ErrorCode: 7, Message: "ERROR!!! InvalidUrl" } }
        : undefined;
    const outcome = await run();
    expect(outcome.status).toBe("success");
    const rejects = await db.select().from(schema.syncRejects);
    expect(rejects).toEqual([
      expect.objectContaining({
        kind: "bing",
        sourceId: "GetUrlInfo:https://example.com/articles/car-care-basics",
        // Pragnatics' own words: Bing's answer text is never stored.
        reason:
          "Bing GetUrlInfo failed: HTTP 400, the service didn't accept the request or the key.",
      }),
    ]);
    expect(await count(schema.bingUrlInfo)).toBe(2);
  });

  it("fails at once on a bad API key, in Pragnatics' words and without the key", async () => {
    answers.GetRankAndTrafficStats = () => ({
      status: 400,
      body: { ErrorCode: 3, Message: "ERROR!!! InvalidApiKey" },
    });
    const outcome = await run();
    expect(outcome).toMatchObject({
      status: "failed",
      permanent: true,
      error: `No key works for Example Bing: the key from "Example" (Bing GetRankAndTrafficStats failed: HTTP 400 InvalidApiKey, the service didn't accept the request or the key.)`,
    });
    const [saved] = await db.select().from(schema.syncRuns);
    expect(saved?.error).not.toContain(API_KEY);
    expect(saved?.error).not.toContain("ERROR!!!");
    // The refused key is marked, without the key itself.
    const [key] = await db.select().from(schema.connectorCredentials);
    expect(key?.lastError).toBe(
      "Bing GetRankAndTrafficStats failed: HTTP 400 InvalidApiKey, the service didn't accept the request or the key.",
    );
    // Tried again 15 minutes later, not on every worker tick.
    expect((await bingDue(db, connectorId, new Date(clock + 60_000))).daily).toBe(false);
    expect((await bingDue(db, connectorId, new Date(clock + 16 * 60_000))).daily).toBe(true);
  });

  it("waits when Bing says slow down", async () => {
    answers.GetQueryStats = () => ({
      status: 400,
      body: { ErrorCode: 4, Message: "ThrottleUser" },
    });
    const outcome = await run();
    // A pause, not a failure: the next run continues after the wait.
    expect(outcome).toMatchObject({ status: "partial" });
    const due = await bingDue(db, connectorId, new Date(clock + 1000));
    expect(due.retryAt?.getTime()).toBeGreaterThanOrEqual(clock + 10 * 60_000);
    calls = [];
    const next = await run({ force: true });
    expect(next.status).toBe("partial");
    expect(calls).toHaveLength(0);
  });

  it("has no re-import or history copy", async () => {
    const outcome = await syncBing(conn, connectorId, { ...options(), historyCopy: true });
    expect(outcome.status).toBe("skipped");
    expect(calls).toHaveLength(0);
    expect(
      await db.$count(schema.syncRuns, and(eq(schema.syncRuns.connectorId, connectorId))),
    ).toBe(0);
  });
});

describe("Bing page URLs from page keys", () => {
  const rules = (hostnames: string[], mergeHostnames = false) => ({
    hostnames,
    lowercasePaths: true,
    queryAllowlist: [] as string[],
    mergeHostnames,
  });

  it("puts a page on its own hostname, and only pages on the Bing site", () => {
    const site = "https://www.example.com/";
    const two = rules(["example.com", "docs.example.com"]);
    // A path is on the main hostname, in the Bing site's spelling (www.).
    expect(bingPageUrl("/blog", two, site)).toBe("https://www.example.com/blog");
    // A key with a hostname is on that hostname, a subdomain of the site.
    expect(bingPageUrl("docs.example.com/help", two, site)).toBe("https://docs.example.com/help");
    // Not on the Bing site: left out.
    expect(bingPageUrl("other.example/help", two, site)).toBeNull();
    expect(bingPageUrl("/blog", rules(["shop.example.org"]), site)).toBeNull();
    expect(bingPageUrl("(not set)", two, site)).toBeNull();
    // Merged hostnames, or none known: a path is on the Bing site.
    expect(bingPageUrl("/a", rules(["a.example.net", "example.com"], true), site)).toBe(
      "https://www.example.com/a",
    );
    expect(bingPageUrl("/a", rules([]), "http://example.com:8080/")).toBe(
      "http://example.com:8080/a",
    );
  });
});
