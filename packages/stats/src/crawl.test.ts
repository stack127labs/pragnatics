// The Crawl tab of the Bing and Search Console connector pages: Bing's crawl
// numbers, page info and sitemaps, Google's URL inspection and sitemaps, and
// the shared sitemap card.

import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bingBacklinks, bingCrawl, bingCrawlPages, bingIssues, bingSitemaps } from "./bing.ts";
import {
  gscAttention,
  gscIndexStatus,
  gscInspectionSummary,
  gscSitemaps,
  gscUrlInspection,
} from "./gsc.ts";
import { projectSitemaps, sameSite, sitemapPath } from "./sitemaps.ts";

const url = process.env.TEST_DATABASE_URL;

const state = {
  verdict: null,
  coverageState: null,
  robotsTxtState: null,
  pageFetchState: null,
  googleCanonical: null,
  userCanonical: null,
};

describe("plain index statuses and attention groups", () => {
  it("turns Google's verdict and coverage state into a plain status", () => {
    const status = (verdict: string | null, coverageState: string | null) =>
      gscIndexStatus({ verdict, coverageState });
    expect(status("PASS", "Submitted and indexed")).toBe("indexed");
    expect(status("NEUTRAL", "Indexed, not submitted in sitemap")).toBe("indexed");
    expect(status("NEUTRAL", "Page with redirect")).toBe("redirect");
    expect(status("NEUTRAL", "URL is unknown to Google")).toBe("unknown");
    expect(status("NEUTRAL", "Crawled - currently not indexed")).toBe("not_indexed");
    expect(status("FAIL", "Redirect error")).toBe("not_indexed");
    expect(status("FAIL", null)).toBe("not_indexed");
    expect(status(null, null)).toBe("other");
  });

  it("puts a page in every attention group it matches", () => {
    expect(gscAttention({ ...state, coverageState: "URL is unknown to Google" })).toEqual([
      "unknown",
    ]);
    // Never fetched (an unknown page) is not a fetch problem.
    expect(
      gscAttention({
        ...state,
        coverageState: "URL is unknown to Google",
        pageFetchState: "PAGE_FETCH_STATE_UNSPECIFIED",
      }),
    ).toEqual(["unknown"]);
    expect(
      gscAttention({
        ...state,
        verdict: "FAIL",
        coverageState: "Not found (404)",
        pageFetchState: "NOT_FOUND",
        robotsTxtState: "ALLOWED",
      }),
    ).toEqual(["not_indexed", "fetch"]);
    expect(gscAttention({ ...state, verdict: "PASS", robotsTxtState: "DISALLOWED" })).toEqual([
      "fetch",
    ]);
    expect(
      gscAttention({
        ...state,
        verdict: "PASS",
        googleCanonical: "https://site.com/a",
        userCanonical: "https://site.com/a?x",
      }),
    ).toEqual(["canonical"]);
    // A redirect pointing at the canonical both agree on needs no attention.
    expect(
      gscAttention({
        ...state,
        coverageState: "Page with redirect",
        pageFetchState: "SUCCESSFUL",
        googleCanonical: "https://site.com/",
        userCanonical: "https://site.com/",
      }),
    ).toEqual([]);
  });

  it("pairs properties by scope: URL prefixes with other paths on one host are other sites", () => {
    const gsc = (siteUrl: string) => ({ type: "gsc", siteUrl });
    const bing = (siteUrl: string) => ({ type: "bing", siteUrl });
    expect(sameSite(gsc("https://site.com/blog/"), bing("https://site.com/shop/"))).toBe(false);
    expect(sameSite(gsc("https://site.com/blog/"), bing("http://www.site.com/blog/"))).toBe(true);
    expect(sameSite(gsc("https://site.com/"), bing("https://site.com/blog/"))).toBe(true);
    expect(sameSite(gsc("https://site.com/"), bing("https://site.com/blog/"), true)).toBe(false);
    expect(sameSite(gsc("sc-domain:site.com"), bing("https://shop.site.com/"))).toBe(true);
    expect(sameSite(gsc("sc-domain:site.com"), bing("https://other.com/"))).toBe(false);
  });

  it("matches sitemaps by path", () => {
    expect(sitemapPath("https://www.site.com/sitemaps/a.xml")).toBe("/sitemaps/a.xml");
    expect(sitemapPath("https://site.com/sitemap.xml?p=2")).toBe("/sitemap.xml?p=2");
    expect(sitemapPath("not a url")).toBe("not a url");
  });
});

describe.skipIf(!url)("Crawl tab answers", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  let bingOnly = "";
  let bing = "";
  let gsc = "";
  const now = new Date("2026-12-01T12:00:00Z");

  const crawlDay = (day: string, n: Partial<typeof schema.bingCrawlDaily.$inferInsert> = {}) => ({
    connectorId: bing,
    day,
    crawled: 100,
    inIndex: 50,
    linksIn: 5,
    crawlErrors: 10,
    code2xx: 90,
    code301: 5,
    code302: 0,
    code4xx: 3,
    code5xx: 0,
    otherCodes: 2,
    blockedByRobots: 1,
    timeouts: 0,
    dnsFailures: 0,
    malware: 0,
    ...n,
  });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = project?.id as string;
    bing = (
      await addTestConnector(db, projectId, {
        type: "bing",
        name: "Bing",
        config: { siteUrl: "https://site.com/" },
      })
    ).id;
    gsc = (
      await addTestConnector(db, projectId, {
        type: "gsc",
        name: "Search Console",
        config: { siteUrl: "sc-domain:site.com" },
      })
    ).id;
    const [other] = await db.insert(schema.projects).values({ name: "Bing only" }).returning();
    bingOnly = other?.id as string;
    await linkConnector(db, bingOnly, bing);

    // Bing's totals end on 20 November, its crawl days one day later. The
    // range 18 to 21 November has every day; 14 to 17 November misses the 15th.
    await db
      .insert(schema.bingDaily)
      .values({ connectorId: bing, day: "2026-11-20", clicks: 1, impressions: 2 });
    await db
      .insert(schema.bingCrawlDaily)
      .values([
        crawlDay("2026-11-14", { crawled: 30, crawlErrors: 3, timeouts: 3, blockedByRobots: 4 }),
        crawlDay("2026-11-16", { crawled: 30, crawlErrors: 3, timeouts: 3 }),
        crawlDay("2026-11-17", { crawled: 30, crawlErrors: 3, timeouts: 3, blockedByRobots: 2 }),
        crawlDay("2026-11-18", { crawled: 100, inIndex: 40, linksIn: 4 }),
        crawlDay("2026-11-19", { crawled: 200, timeouts: 1 }),
        crawlDay("2026-11-20", { crawled: 100, crawlErrors: 30 }),
        crawlDay("2026-11-21", { crawled: 101, inIndex: 70, linksIn: 9, code2xx: 80, code4xx: 13 }),
      ]);
    const info = (page: string, day: string, n: object) => ({
      connectorId: bing,
      page,
      pageKey: new URL(page).pathname,
      day,
      ...n,
    });
    await db.insert(schema.bingUrlInfo).values([
      // The home page was checked again on the 30th with no change: no new row.
      info("https://site.com/", "2026-11-23", {
        httpStatus: 0,
        linksIn: 17,
        documentSize: 1000,
        discoveredAt: new Date("2025-10-01T07:00:00Z"),
        lastCrawledAt: new Date("2026-11-23T11:45:00Z"),
      }),
      info("https://site.com/a", "2026-11-23", { httpStatus: 0, linksIn: 1, documentSize: 10 }),
      info("https://site.com/a", "2026-11-30", {
        httpStatus: 200,
        linksIn: 54,
        documentSize: 400,
        discoveredAt: new Date("2026-06-10T07:00:00Z"),
        lastCrawledAt: new Date("2026-11-30T09:00:00Z"),
      }),
      info("https://site.com/b", "2026-11-30", {
        httpStatus: 0,
        linksIn: null,
        documentSize: 5000,
        discoveredAt: new Date("2026-11-21T08:00:00Z"),
        lastCrawledAt: new Date("2026-11-29T04:00:00Z"),
      }),
    ]);
    await db.insert(schema.syncRuns).values([
      {
        connectorId: bing,
        trigger: "schedule",
        status: "success",
        startedAt: new Date("2026-11-30T11:00:00Z"),
        finishedAt: new Date("2026-11-30T11:22:10Z"),
        stats: { bing: { weeklyFinished: true } },
      },
      {
        connectorId: gsc,
        trigger: "schedule",
        status: "success",
        startedAt: new Date("2026-12-01T10:00:00Z"),
        finishedAt: new Date("2026-12-01T10:01:09Z"),
        stats: { gsc: { inspected: 4, weeklyFinished: true } },
      },
    ]);
    const map = (url: string, day: string, n: object = {}) => ({
      connectorId: bing,
      url,
      day,
      type: "Sitemap",
      status: "Success",
      size: 0,
      ...n,
    });
    await db.insert(schema.bingSitemaps).values([
      map("https://site.com/sitemap.xml", "2026-11-10", { type: "Sitemap Index", urlCount: 80 }),
      map("https://site.com/sitemap.xml", "2026-11-20", { type: "Sitemap Index", urlCount: 95 }),
      map("https://site.com/sitemaps/a.xml", "2026-11-10", { urlCount: 50 }),
      map("https://site.com/sitemaps/a.xml", "2026-11-19", { urlCount: 60 }),
      map("https://site.com/sitemaps/b.xml", "2026-11-19", { urlCount: 35, size: 2048 }),
      map("https://site.com/sitemaps/old.xml", "2026-11-10", { urlCount: 7 }),
      {
        connectorId: bing,
        url: "https://site.com/sitemaps/old.xml",
        day: "2026-11-20",
        gone: true,
      },
    ]);
    const look = (page: string, day: string, n: object) => ({
      connectorId: gsc,
      page,
      pageKey: new URL(page).pathname,
      day,
      ...n,
    });
    await db.insert(schema.gscUrlInspection).values([
      look("https://site.com/", "2026-11-24", {
        verdict: "PASS",
        coverageState: "Submitted and indexed",
        pageFetchState: "SUCCESSFUL",
        robotsTxtState: "ALLOWED",
        lastCrawlAt: new Date("2026-11-24T00:00:00Z"),
        googleCanonical: "https://site.com/",
        userCanonical: "https://site.com/",
      }),
      look("https://site.com/", "2026-12-01", {
        verdict: "PASS",
        coverageState: "Submitted and indexed",
        pageFetchState: "SUCCESSFUL",
        robotsTxtState: "ALLOWED",
        lastCrawlAt: new Date("2026-11-30T08:00:00Z"),
        googleCanonical: "https://site.com/",
        userCanonical: "https://site.com/",
      }),
      look("https://site.com/stats", "2026-11-24", {
        verdict: "NEUTRAL",
        coverageState: "Crawled - currently not indexed",
        pageFetchState: "SUCCESSFUL",
        robotsTxtState: "ALLOWED",
        lastCrawlAt: new Date("2026-07-14T23:00:00Z"),
        googleCanonical: "https://site.com/stats",
        userCanonical: "https://site.com/stats",
      }),
      look("https://site.com/docs", "2026-11-24", {
        verdict: "NEUTRAL",
        coverageState: "URL is unknown to Google",
        pageFetchState: "PAGE_FETCH_STATE_UNSPECIFIED",
      }),
      look("https://www.site.com/", "2026-11-24", {
        verdict: "NEUTRAL",
        coverageState: "Page with redirect",
        pageFetchState: "SUCCESSFUL",
        robotsTxtState: "ALLOWED",
        lastCrawlAt: new Date("2026-11-30T08:00:00Z"),
        googleCanonical: "https://site.com/",
        userCanonical: "https://site.com/",
      }),
    ]);
    const gmap = (path: string, day: string, n: object = {}) => ({
      connectorId: gsc,
      path,
      day,
      type: "sitemap",
      isIndex: false,
      isPending: false,
      errors: 0,
      warnings: 0,
      ...n,
    });
    await db.insert(schema.gscSitemaps).values([
      gmap("https://site.com/sitemaps/a.xml", "2026-11-24", {
        contents: [
          { type: "web", submitted: 40 },
          { type: "image", submitted: "5" },
        ],
        warnings: 2,
        lastDownloaded: new Date("2026-11-04T09:38:50Z"),
      }),
      gmap("https://www.site.com/sitemaps/c.xml", "2026-11-24", {
        contents: [{ type: "web", submitted: 3 }],
        isPending: true,
        errors: 1,
      }),
      gmap("https://site.com/sitemap_index.xml", "2026-11-24", {
        isIndex: true,
        contents: [{ type: "web", submitted: 48 }],
      }),
      gmap("https://site.com/sitemaps/gone.xml", "2026-11-24", {
        contents: [{ type: "web", submitted: 9 }],
      }),
      {
        connectorId: gsc,
        path: "https://site.com/sitemaps/gone.xml",
        day: "2026-11-30",
        gone: true,
      },
    ]);
  });

  afterAll(async () => {
    await conn?.close();
  });

  it("ends crawl presets at Bing's newest crawl day and averages day counts per day", async () => {
    const r = await bingCrawl(db, { projectId, range: "last_7_days", compare: "previous", now });
    // Bing's totals end on the 20th, its crawl days on the 21st.
    expect(r.meta).toMatchObject({ from: "2026-11-15", to: "2026-11-21", newestDay: "2026-11-21" });
    expect(r.meta.notes[0]).toContain("Bing's newest crawl day, 2026-11-21");
    expect(r.totals).toEqual({
      days: 6,
      missingDays: ["2026-11-15"],
      perDay: { crawled: 93.5, crawlErrors: 11, timeouts: 1.2, dnsFailures: 0, malware: 0 },
      sums: { crawled: 561, crawlErrors: 66, timeouts: 7, dnsFailures: 0, malware: 0 },
      // A snapshot: the newest day's, never added up.
      blockedByRobots: 1,
      newestDay: "2026-11-21",
    });
    // 8 to 14 November: only the 14th is a Bing day; days before Bing's first are not missing.
    expect(r.previous).toMatchObject({ days: 1, missingDays: [], blockedByRobots: 4 });
    expect(r.previousDays).toHaveLength(1);
    expect(r.days.map((d) => d.day)).toEqual([
      "2026-11-16",
      "2026-11-17",
      "2026-11-18",
      "2026-11-19",
      "2026-11-20",
      "2026-11-21",
    ]);
    expect(r.days[0]).not.toHaveProperty("connectorId");
  });

  it("gives index and HTTP code snapshots of the range's first and newest crawl day", async () => {
    const r = await bingCrawl(db, { projectId, from: "2026-11-18", to: "2026-11-21", now });
    expect(r).not.toHaveProperty("previous");
    expect(r.index).toEqual({
      from: "2026-11-18",
      to: "2026-11-21",
      inIndex: { first: 40, newest: 70, change: 30 },
      linksIn: { first: 4, newest: 9, change: 5 },
    });
    expect(r.http).toEqual({
      day: "2026-11-21",
      total: 100,
      codes: [
        { code: "2xx", count: 80, share: 0.8 },
        { code: "301", count: 5, share: 0.05 },
        { code: "302", count: 0, share: 0 },
        { code: "4xx", count: 13, share: 0.13 },
        { code: "5xx", count: 0, share: 0 },
        { code: "other", count: 2, share: 0.02 },
      ],
    });
    const none = await bingCrawl(db, { projectId, from: "2026-12-05", to: "2026-12-06", now });
    expect(none).toMatchObject({ totals: null, index: null, http: null, days: [] });
    expect(none.meta.range.noData).toBe(true);
  });

  it("lists Bing's newest page info per page, sorted for each tab", async () => {
    const links = await bingCrawlPages(db, { projectId, now });
    expect(links.lastCheckAt).toBe("2026-11-30T11:22:10.000Z");
    expect(links.total).toBe(3);
    expect(links.more).toBe(false);
    // The home page keeps its 23 November answer: checked again, nothing changed.
    expect(links.pages).toEqual([
      expect.objectContaining({ pageKey: "/a", linksIn: 54, httpStatus: 200, since: "2026-11-30" }),
      expect.objectContaining({
        pageKey: "/",
        linksIn: 17,
        documentSize: 1000,
        httpStatus: null,
        since: "2026-11-23",
        lastCrawledAt: "2026-11-23T11:45:00.000Z",
      }),
      expect.objectContaining({ pageKey: "/b", linksIn: null, httpStatus: null }),
    ]);
    const keys = async (sort: string, extra: object = {}) =>
      (await bingCrawlPages(db, { projectId, sort, now, ...extra })).pages.map((p) => p.pageKey);
    expect(await keys("size")).toEqual(["/b", "/", "/a"]);
    expect(await keys("found")).toEqual(["/b", "/a", "/"]);
    expect(await keys("crawled")).toEqual(["/", "/b", "/a"]);
    expect(await keys("page", { dir: "desc" })).toEqual(["/b", "/a", "/"]);
    expect(await keys("links", { search: "B" })).toEqual(["/b"]);
    expect(
      await keys("links", { filters: [{ field: "page", op: "is", values: ["/", "/b"] }] }),
    ).toEqual(["/", "/b"]);
    const paged = await bingCrawlPages(db, { projectId, limit: 1, offset: 1, now });
    expect(paged.pages.map((p) => p.pageKey)).toEqual(["/"]);
    expect(paged.more).toBe(true);
    await expect(bingCrawlPages(db, { projectId, sort: "clicks" })).rejects.toThrow(
      'bing/crawl/pages can\'t sort by "clicks"',
    );
  });

  it("gives Bing's sitemaps with growth, removed ones last, index sitemaps kept apart", async () => {
    const r = await bingSitemaps(db, { projectId, from: "2026-11-15", to: "2026-11-21", now });
    expect(r.sitemaps.map((s) => [s.url, s.gone, s.growth])).toEqual([
      ["https://site.com/sitemap.xml", false, 15],
      ["https://site.com/sitemaps/a.xml", false, 10],
      // First seen after the range's start: growth since then.
      ["https://site.com/sitemaps/b.xml", false, 0],
      ["https://site.com/sitemaps/old.xml", true, 0],
    ]);
    expect(r.sitemaps[0]).toMatchObject({
      isIndex: true,
      startDay: "2026-11-10",
      startCount: 80,
      urlCount: 95,
      size: null,
    });
    expect(r.sitemaps[2]).toMatchObject({ startDay: "2026-11-19", size: 2048, isIndex: false });
    expect(r.sitemaps[3]).toMatchObject({ goneOn: "2026-11-20", urlCount: 7, status: "Success" });
    expect(r.totals).toEqual({ sitemaps: 3, urls: 95, indexUrls: 95, notSuccess: 0, removed: 1 });
  });

  it("says when Bing lists no site issues or backlinks", async () => {
    const issues = await bingIssues(db, { projectId, now });
    expect(issues).toMatchObject({
      counts: {
        crawl_issue: 0,
        blocked_url: 0,
        deep_link_block: 0,
        query_parameter: 0,
        connected_page: 0,
      },
      empty: true,
      crawlSettings: null,
      issues: [],
    });
    const links = await bingBacklinks(db, { projectId, now });
    expect(links).toMatchObject({ total: 0, empty: true, backlinks: [] });
  });

  it("counts Google's newest answer per inspected URL by plain status and attention group", async () => {
    const r = await gscInspectionSummary(db, { projectId, now });
    expect(r.asOf).toBe("2026-12-01");
    expect(r.lastCheckAt).toBe("2026-12-01T10:01:09.000Z");
    expect(r.total).toBe(4);
    expect(r.statuses.map((s) => [s.status, s.count])).toEqual([
      ["indexed", 1],
      ["redirect", 1],
      ["not_indexed", 1],
      ["unknown", 1],
      ["other", 0],
    ]);
    expect(r.statuses[2]).toMatchObject({
      label: "Not indexed",
      share: 0.25,
      reasons: [{ coverageState: "Crawled - currently not indexed", count: 1 }],
    });
    expect(r.attention).toEqual([
      { group: "not_indexed", label: "Not indexed", count: 1 },
      { group: "unknown", label: "Unknown to Google", count: 1 },
      { group: "canonical", label: "Canonical mismatch", count: 0 },
      { group: "fetch", label: "Fetch or robots.txt problem", count: 0 },
    ]);
  });

  it("lists inspected pages by status, group or last crawl", async () => {
    const all = await gscUrlInspection(db, { projectId, now });
    expect(all.pages.map((p) => [p.page, p.status])).toEqual([
      ["https://site.com/stats", "not_indexed"],
      ["https://site.com/docs", "unknown"],
      ["https://www.site.com/", "redirect"],
      ["https://site.com/", "indexed"],
    ]);
    expect(all).toMatchObject({ total: 4, more: false, asOf: "2026-12-01" });
    const crawled = await gscUrlInspection(db, { projectId, sort: "last_crawl", now });
    expect(crawled.pages.map((p) => [p.page, p.daysSinceCrawl])).toEqual([
      ["https://site.com/docs", null],
      ["https://site.com/stats", 139],
      ["https://site.com/", 1],
      ["https://www.site.com/", 1],
    ]);
    const unknown = await gscUrlInspection(db, { projectId, group: "unknown", now });
    expect(unknown.pages.map((p) => p.page)).toEqual(["https://site.com/docs"]);
    const redirects = await gscUrlInspection(db, { projectId, status: "redirect", limit: 1 });
    expect(redirects).toMatchObject({ total: 1, more: false });
    const first = await gscUrlInspection(db, { projectId, limit: 1, now });
    expect(first).toMatchObject({ total: 4, more: true });
    const history = await gscUrlInspection(db, { projectId, page: "https://site.com/" });
    expect(history.pages).toHaveLength(2);
    await expect(gscUrlInspection(db, { projectId, status: "fine" })).rejects.toThrow(
      "status must be one of",
    );
    await expect(gscUrlInspection(db, { projectId, group: "slow" })).rejects.toThrow(
      "group must be one of",
    );
  });

  it("filters, sorts and pages a long inspection history in the database, as the plain rules say", async () => {
    const [other] = await db.insert(schema.projects).values({ name: "Many pages" }).returning();
    const otherId = other?.id as string;
    const many = (
      await addTestConnector(db, otherId, {
        type: "gsc",
        name: "Search Console",
        config: { siteUrl: "sc-domain:example.com" },
      })
    ).id;
    const verdicts = ["PASS", "NEUTRAL", "FAIL", null];
    const coverages = [
      "Submitted and indexed",
      " Indexed, not submitted in sitemap",
      // JavaScript's trim takes these off too.
      "\uFEFFIndexed\uFEFF",
      "\u00A0Page with redirect\u3000",
      "Page with redirect",
      "URL is unknown to Google",
      "Crawled - currently not indexed",
      "",
      null,
    ];
    const fetches = ["SUCCESSFUL", "PAGE_FETCH_STATE_UNSPECIFIED", "SOFT_404", "", null];
    const robots = ["ALLOWED", "DISALLOWED", null];
    const canonicals = [
      ["https://example.com/a", "https://example.com/a"],
      ["https://example.com/a", "https://example.com/b"],
      ["", "https://example.com/b"],
      [null, null],
    ];
    type Row = {
      connectorId: string;
      page: string;
      pageKey: string;
      day: string;
      verdict: string | null;
      coverageState: string | null;
      pageFetchState: string | null;
      robotsTxtState: string | null;
      googleCanonical: string | null;
      userCanonical: string | null;
      lastCrawlAt: Date | null;
    };
    const rows: Row[] = [];
    for (let i = 0; i < 84; i++) {
      // Two answers for some pages: only the newest counts.
      // U+1F600 (two UTF-16 units from 0xD83D) comes before U+FF21 in JavaScript.
      const page = `https://example.com/${["Z", "a", "é", "B", "_", "\u{1F600}", "\uFF21"][i % 7]}${i % 2 ? "" : "\u{1F600}"}${i}`;
      const [google, user] = canonicals[i % 4] as [string | null, string | null];
      for (const day of i % 3 === 0 ? ["2026-11-01", "2026-11-24"] : ["2026-11-24"])
        rows.push({
          connectorId: many,
          page,
          pageKey: new URL(page).pathname,
          day,
          verdict: day === "2026-11-01" ? "PASS" : (verdicts[i % 4] ?? null),
          coverageState:
            day === "2026-11-01"
              ? "Submitted and indexed"
              : (coverages[i % coverages.length] ?? null),
          pageFetchState: fetches[i % 5] ?? null,
          robotsTxtState: robots[i % 3] ?? null,
          googleCanonical: google,
          userCanonical: user,
          lastCrawlAt: i % 6 === 0 ? null : new Date(Date.UTC(2026, 10, 1 + (i % 9), i % 24)),
        });
    }
    await db.insert(schema.gscUrlInspection).values(rows);
    // The newest answer per page, ordered as the list's rules say, in JavaScript.
    const newest = new Map<string, Row>();
    for (const r of rows) if ((newest.get(r.page)?.day ?? "") < r.day) newest.set(r.page, r);
    const rank = ["not_indexed", "unknown", "other", "redirect", "indexed"];
    const expected = (sort: string, dir: "asc" | "desc", keep: (r: Row) => boolean) => {
      const flip = dir === "desc" ? -1 : 1;
      const byPage = (a: { page: string }, b: { page: string }) => (a.page < b.page ? -1 : 1);
      return [...newest.values()].filter(keep).sort((a, b) => {
        if (sort === "page") return flip * byPage(a, b);
        if (sort === "last_crawl") {
          const x = a.lastCrawlAt?.toISOString() ?? "";
          const y = b.lastCrawlAt?.toISOString() ?? "";
          return x === y ? byPage(a, b) : flip * (x < y ? -1 : 1);
        }
        const x = rank.indexOf(gscIndexStatus(a));
        const y = rank.indexOf(gscIndexStatus(b));
        return x === y ? byPage(a, b) : flip * (x - y);
      });
    };
    const filters: [object, (r: Row) => boolean][] = [
      [{}, () => true],
      [{ status: "not_indexed" }, (r) => gscIndexStatus(r) === "not_indexed"],
      [{ status: "other" }, (r) => gscIndexStatus(r) === "other"],
      [{ group: "canonical" }, (r) => gscAttention(r).includes("canonical")],
      [{ group: "fetch" }, (r) => gscAttention(r).includes("fetch")],
      [{ group: "unknown", status: "unknown" }, (r) => gscIndexStatus(r) === "unknown"],
    ];
    for (const sort of ["status", "page", "last_crawl"])
      for (const dir of ["asc", "desc"] as const)
        for (const [filter, keep] of filters) {
          const want = expected(sort, dir, keep).map((r) => r.page);
          const got: string[] = [];
          for (let offset = 0; ; offset += 7) {
            const page = await gscUrlInspection(db, {
              projectId: otherId,
              sort,
              dir,
              limit: 7,
              offset,
              now,
              ...filter,
            });
            expect(page.total).toBe(want.length);
            got.push(...page.pages.map((p) => String(p.page)));
            if (!page.more) break;
          }
          expect({ sort, dir, filter, got }).toEqual({ sort, dir, filter, got: want });
        }
    // The cards count the same rows.
    const summary = await gscInspectionSummary(db, { projectId: otherId, now });
    expect(summary.total).toBe(newest.size);
    expect(summary.asOf).toBe("2026-11-24");
    for (const s of summary.statuses)
      expect(s.count).toBe(
        [...newest.values()].filter((r) => gscIndexStatus(r) === s.status).length,
      );
    for (const a of summary.attention)
      expect(a.count).toBe(
        [...newest.values()].filter((r) => gscAttention(r).includes(a.group)).length,
      );
    const notIndexed = summary.statuses.find((s) => s.status === "not_indexed");
    expect(notIndexed?.reasons.reduce((n, r) => n + r.count, 0)).toBe(notIndexed?.count);
  });

  it("gives Google's sitemaps with URL totals, removed ones last", async () => {
    const r = await gscSitemaps(db, { projectId, now });
    expect(r.sitemaps.map((s) => [s.path, s.urls, s.gone])).toEqual([
      ["https://site.com/sitemap_index.xml", 48, false],
      ["https://site.com/sitemaps/a.xml", 45, false],
      ["https://www.site.com/sitemaps/c.xml", 3, false],
      ["https://site.com/sitemaps/gone.xml", 9, true],
    ]);
    expect(r.sitemaps[1]).toMatchObject({
      warnings: 2,
      errors: 0,
      lastDownloaded: "2026-11-04T09:38:50.000Z",
    });
    expect(r.sitemaps[3]).toMatchObject({ goneOn: "2026-11-30" });
    expect(r.totals).toEqual({
      sitemaps: 3,
      urls: 48,
      indexUrls: 48,
      errors: 1,
      warnings: 2,
      pending: 1,
      removed: 1,
    });
  });

  it("puts Bing's and Google's sitemaps side by side, matched by path", async () => {
    const r = await projectSitemaps(db, { projectId });
    expect(r.connectors.bing?.id).toBe(bing);
    expect(r.connectors.gsc?.id).toBe(gsc);
    expect(r.sitemaps.map((s) => [s.path, s.bing?.listed, s.google?.listed])).toEqual([
      ["/sitemap.xml", true, false],
      ["/sitemap_index.xml", false, true],
      ["/sitemaps/a.xml", true, true],
      ["/sitemaps/b.xml", true, false],
      // Google lists it on www: the same path.
      ["/sitemaps/c.xml", false, true],
    ]);
    expect(r.sitemaps[2]).toMatchObject({
      bing: { urlCount: 60, status: "Success" },
      google: { urls: 45, warnings: 2 },
    });
    expect(r.totals).toEqual({
      bing: { sitemaps: 3, urls: 95 },
      google: { sitemaps: 3, urls: 48 },
      onlyBing: 2,
      onlyGoogle: 2,
    });

    const one = await projectSitemaps(db, { projectId: bingOnly });
    expect(one.connectors.gsc).toBeNull();
    expect(one.sitemaps.every((s) => s.google === null && s.bing?.listed)).toBe(true);
    expect(one.totals).toMatchObject({ google: null, onlyBing: null, onlyGoogle: null });

    const [none] = await db.insert(schema.projects).values({ name: "None" }).returning();
    await expect(projectSitemaps(db, { projectId: none?.id as string })).rejects.toThrow(
      "No Bing or Search Console connector in this project",
    );
  });

  it("never pairs a connector with the other engine's connector for another site", async () => {
    const [p] = await db.insert(schema.projects).values({ name: "Two sites" }).returning();
    const two = p?.id as string;
    await linkConnector(db, two, bing);
    const other = (
      await addTestConnector(db, two, {
        type: "gsc",
        name: "Other site",
        config: { siteUrl: "sc-domain:other.org" },
      })
    ).id;
    // Search Console's other.org is the default: no Bing connector is for it.
    const r = await projectSitemaps(db, { projectId: two });
    expect(r.connectors.gsc?.id).toBe(other);
    expect(r.connectors.bing).toBeNull();
    expect(r.sitemaps.every((s) => s.bing === null)).toBe(true);
    expect(r.notes.join(" ")).toMatch(
      /No Bing connector of this project is for sc-domain:other\.org/,
    );
    // Bing's site asked: no Search Console connector is for site.com in this project.
    const b = await projectSitemaps(db, { projectId: two, connector: bing });
    expect(b.connectors.bing?.id).toBe(bing);
    expect(b.connectors.gsc).toBeNull();
    // A domain property pairs with a host on it.
    await linkConnector(db, two, gsc);
    const paired = await projectSitemaps(db, { projectId: two, connector: bing });
    expect(paired.connectors.gsc?.id).toBe(gsc);
  });

  it("pairs URL-prefix properties by path, never /blog/ with /shop/ on one host", async () => {
    const [p] = await db.insert(schema.projects).values({ name: "Prefixes" }).returning();
    const id = p?.id as string;
    const add = (type: string, name: string, siteUrl: string) =>
      addTestConnector(db, id, { type, name, config: { siteUrl } }).then((c) => c.id);
    const blog = await add("gsc", "Blog", "https://shop-and-blog.com/blog/");
    const shopBing = await add("bing", "Shop on Bing", "https://shop-and-blog.com/shop/");
    const r = await projectSitemaps(db, { projectId: id, connector: blog });
    expect(r.connectors.bing).toBeNull();
    expect(r.notes.join(" ")).toMatch(
      /No Bing connector of this project is for https:\/\/shop-and-blog\.com\/blog\//,
    );
    const blogBing = await add("bing", "Blog on Bing", "https://shop-and-blog.com/blog/");
    expect(
      (await projectSitemaps(db, { projectId: id, connector: blog })).connectors.bing?.id,
    ).toBe(blogBing);
    expect(
      (await projectSitemaps(db, { projectId: id, connector: shopBing })).connectors.gsc,
    ).toBeNull();
  });
});
