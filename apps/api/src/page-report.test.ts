// The page report's routes (docs/api.md, "Page report"): suggestions for the search
// box, one page's facts from every source, the live check, who may read them, and the MCP's
// page_report tool. Every page and number below is made up; sites are served locally.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, refreshAnalytics } from "@pragnatics/analytics";
import { createAuth, setupCode } from "@pragnatics/auth";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApi } from "./server.ts";

// biome-ignore lint/suspicious/noExplicitAny: JSON answers are checked by the tests themselves.
type Json = Record<string, any>;

const url = process.env.TEST_DATABASE_URL;
const SECRET = "test-secret-that-is-long-enough-123456";

/** A UTC day `n` days before today, YYYY-MM-DD. */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
/** The newest Friday at least `n` days ago (Bing's weekly rows are dated on Fridays). */
const fridayAgo = (n: number) => {
  let d = n;
  while (new Date(`${daysAgo(d)}T00:00:00Z`).getUTCDay() !== 5) d++;
  return d;
};

const RULES = {
  hostnames: ["example.com", "docs.example.com"],
  lowercasePaths: true,
  queryAllowlist: ["id"],
  mergeSlashes: true,
  mergeHostnames: false,
};

describe.skipIf(!url)("the page report", () => {
  let conn: ReturnType<typeof createDb>;
  let server: Server;
  let siteServer: Server;
  let base = "";
  let dir = "";
  let cookie = "";
  let site = "";
  let bare = "";
  let noLinks = "";
  let other = "";
  let mcpKey = "";
  const groupIds: Record<string, string> = {};

  const api = async (method: string, path: string, body?: unknown, as = cookie) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { origin: base, cookie: as, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, json: (await r.json()) as Json };
  };
  const report = async (projectId: string, page: string) =>
    api("GET", `/api/projects/${projectId}/page-report?url=${encodeURIComponent(page)}`);
  const suggest = async (projectId: string, q: string, limit?: number) =>
    api(
      "GET",
      `/api/projects/${projectId}/page-report/suggest?q=${encodeURIComponent(q)}${limit ? `&limit=${limit}` : ""}`,
    );

  beforeAll(async () => {
    conn = createDb(url as string);
    await resetDatabase(conn.db);
    const db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-page-report-"));
    const stores = { db, analytics: new AnalyticsEngine(dir) };

    // The project's own site, served locally for the live check.
    siteServer = createServer((req, res) => {
      if (req.url === "/blog/first") {
        res.writeHead(200, { "content-type": "text/html", "x-robots-tag": "noarchive" });
        res.end(
          `<html lang="en"><head><title>First post</title><meta name="description" content="The first post.">
          <link rel="canonical" href="https://example.com/blog/first"></head>
          <body><h1>First post</h1><script type="application/ld+json">{"@type":"BlogPosting"}</script></body></html>`,
        );
        return;
      }
      res.writeHead(301, { location: "/blog/first" });
      res.end();
    });
    await new Promise<void>((r) => siteServer.listen(0, "127.0.0.1", r));
    const siteOrigin = `http://127.0.0.1:${(siteServer.address() as AddressInfo).port}`;

    server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const auth = createAuth({ db, secret: SECRET, publicUrl: base });
    server.on(
      "request",
      createApi(stores, {
        auth,
        publicUrl: base,
        webDist: dir,
        pageCheck: { routes: { "https://example.com": siteOrigin } },
      }),
    );
    const setup = await fetch(`${base}/api/setup`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json" },
      body: JSON.stringify({
        code: (await setupCode(db)) ?? "",
        name: "Admin",
        email: "admin@example.com",
        password: "admin password 1",
      }),
    });
    cookie = setup.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

    const project = async (name: string) =>
      (await db.insert(schema.projects).values({ name }).returning())[0]?.id as string;
    site = await project("Site");
    bare = await project("Bare");
    noLinks = await project("No links");
    other = await project("Other");

    // Analytics: pageviews in the last 30 days.
    const umami = await addTestConnector(db, site, { type: "umami", name: "Umami", ...RULES });
    const views: [string, string][] = [
      ...Array.from({ length: 5 }, () => ["example.com", "/blog"] as [string, string]),
      ...Array.from({ length: 3 }, () => ["www.example.com", "/Blog/First/"] as [string, string]),
      ["example.com", "/blog/second"],
      ["example.com", "/docs"],
      ["example.com", "/docs"],
      ["docs.example.com", "/help"],
    ];
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    views.forEach(([hostname, path], i) => {
      const at = new Date(`${daysAgo(3)}T10:${String(i).padStart(2, "0")}:00Z`);
      batch.visitors.push({
        sourceVisitorId: `v${i}`,
        firstSeenAt: at,
        lastSeenAt: at,
        country: "US",
        device: "desktop",
      });
      batch.visits.push({
        sourceVisitId: `s${i}`,
        sourceVisitorId: `v${i}`,
        startedAt: at,
        endedAt: at,
      });
      batch.pageviews.push({
        sourcePageviewId: `p${i}`,
        sourceVisitId: `s${i}`,
        sourceVisitorId: `v${i}`,
        viewedAt: at,
        hostname,
        urlPath: path,
        pageTitle: path,
      });
    });
    await db.transaction((tx) =>
      ingestBatch(tx, { connectorId: umami.id, pageKeys: RULES }, batch),
    );
    await refreshAnalytics(conn, umami.id, { dir });

    // The site reader: one read page in a sitemap, an old page that redirects to it, and a
    // sitemap page without views.
    await db.insert(schema.siteReaderState).values({ projectId: site });
    await db.insert(schema.sitePages).values([
      {
        projectId: site,
        pageKey: "/blog/first",
        url: "https://example.com/blog/first/",
        sitemaps: ["https://example.com/sitemap.xml"],
        inSitemap: true,
        readAt: new Date("2026-12-01T08:00:00Z"),
        status: 200,
        breadcrumbs: ["Home", "Blog"],
      },
      {
        projectId: site,
        pageKey: "/blog/old",
        url: "https://example.com/blog/old",
        redirectTo: "/blog/first",
        status: 301,
      },
      {
        projectId: site,
        pageKey: "/blog/unviewed",
        url: "https://example.com/blog/unviewed",
        sitemaps: ["https://example.com/sitemap.xml"],
        inSitemap: true,
      },
    ]);

    // Page groups: a rule, a listed page, an exclude rule that wins over a rule.
    const group = async (name: string) => {
      const [g] = await db.insert(schema.pageGroups).values({ projectId: site, name }).returning();
      groupIds[name] = g?.id as string;
      return g?.id as string;
    };
    const blog = await group("Blog");
    const featured = await group("Featured");
    const notFirst = await group("Blog but not first");
    const docs = await group("Docs");
    await db.insert(schema.pageGroupRules).values([
      { groupId: blog, kind: "starts_with", value: "/blog" },
      { groupId: notFirst, kind: "starts_with", value: "/blog" },
      { groupId: notFirst, kind: "exclude_exact", value: "/blog/first", page: "/blog/first" },
    ]);
    await db.insert(schema.pageGroupPages).values([
      { groupId: featured, pageKey: "/blog/first", source: "manual" },
      { groupId: docs, pageKey: "/docs", source: "import" },
    ]);

    // Search Console: two URLs of /blog/first, the https one indexed; numbers in the range.
    const gsc = await addTestConnector(db, site, {
      type: "gsc",
      name: "Search Console",
      config: { siteUrl: "sc-domain:example.com" },
      ...RULES,
    });
    await db.insert(schema.gscUrlInspection).values([
      {
        connectorId: gsc.id,
        page: "http://example.com/blog/first",
        pageKey: "/blog/first",
        day: "2026-11-27",
        verdict: "NEUTRAL",
        coverageState: "Page with redirect",
      },
      {
        connectorId: gsc.id,
        page: "https://example.com/blog/first",
        pageKey: "/blog/first",
        day: "2026-11-20",
        verdict: "FAIL",
        coverageState: "Crawled - currently not indexed",
      },
      {
        connectorId: gsc.id,
        page: "https://example.com/blog/first",
        pageKey: "/blog/first",
        day: "2026-11-27",
        verdict: "PASS",
        coverageState: "Submitted and indexed",
        robotsTxtState: "ALLOWED",
        lastCrawlAt: new Date("2026-11-26T05:00:00Z"),
        googleCanonical: "https://example.com/blog/first",
        userCanonical: "https://example.com/blog/first",
      },
    ]);
    const g = { connectorId: gsc.id, searchType: "web" as const };
    await db.insert(schema.gscDaily).values({
      ...g,
      date: daysAgo(5),
      clicks: 10,
      impressions: 200,
      position: 3,
    });
    await db
      .insert(schema.gscDayState)
      .values({ ...g, date: daysAgo(5), state: "final" as const, hiddenClicks: 0 });
    await db.insert(schema.gscPages).values({
      ...g,
      date: daysAgo(5),
      page: "https://example.com/blog/first",
      pageKey: "/blog/first",
      clicks: 4,
      impressions: 80,
      position: 2.5,
    });
    await db.insert(schema.gscQueryPages).values({
      ...g,
      date: daysAgo(5),
      page: "https://example.com/blog/first",
      pageKey: "/blog/first",
      query: "first post",
      clicks: 3,
      impressions: 50,
      position: 2,
    });

    // Bing: page info, a recent week in the results, crawl issues and backlinks.
    const bing = await addTestConnector(db, site, {
      type: "bing",
      name: "Bing",
      config: { siteUrl: "https://example.com/" },
      ...RULES,
    });
    const b = { connectorId: bing.id };
    const friday = daysAgo(fridayAgo(2));
    await db.insert(schema.bingDaily).values({ ...b, day: friday, clicks: 9, impressions: 90 });
    await db.insert(schema.bingPages).values({
      ...b,
      week: friday,
      page: "https://example.com/blog/first",
      pageKey: "/blog/first",
      clicks: 2,
      impressions: 40,
      position: 4,
    });
    await db.insert(schema.bingUrlInfo).values([
      {
        ...b,
        page: "https://example.com/blog/first",
        pageKey: "/blog/first",
        day: "2026-11-20",
        discoveredAt: new Date("2026-10-01T00:00:00Z"),
        lastCrawledAt: new Date("2026-11-19T00:00:00Z"),
        httpStatus: 0,
      },
      {
        ...b,
        page: "https://example.com/docs",
        pageKey: "/docs",
        day: "2026-11-20",
        discoveredAt: new Date("2026-10-02T00:00:00Z"),
      },
    ]);
    await db.insert(schema.bingSiteIssues).values([
      { ...b, kind: "crawl_issue", item: "https://www.example.com/blog/first/", day: "2026-11-20" },
      { ...b, kind: "crawl_issue", item: "https://example.com/blog/first?x=1", day: "2026-11-20" },
      { ...b, kind: "crawl_issue", item: "https://example.com/other", day: "2026-11-20" },
      // Fixed since: no longer counted.
      { ...b, kind: "crawl_issue", item: "http://example.com/blog/first", day: "2026-11-20" },
      {
        ...b,
        kind: "crawl_issue",
        item: "http://example.com/blog/first",
        day: "2026-11-27",
        gone: true,
      },
    ]);
    const link = (source: string, day = "2026-11-20", gone = false) => ({
      ...b,
      page: "https://example.com/blog/first",
      pageKey: "/blog/first",
      sourceUrl: source,
      day,
      gone,
    });
    await db
      .insert(schema.bingBacklinks)
      .values([
        link("https://news.example.net/a"),
        link("https://www.news.example.net/b"),
        link("https://blogs.example.org/post"),
        link("https://gone.example.org/x"),
        link("https://gone.example.org/x", "2026-11-27", true),
      ]);
    // The week before, Bing's top 100 had another page only: /blog/first has no row then.
    await db.insert(schema.bingPages).values({
      ...b,
      week: daysAgo(fridayAgo(2) + 7),
      page: "https://example.com/other",
      pageKey: "/other",
      clicks: 1,
      impressions: 5,
      position: 9,
    });
    // A page linked from more sites than the answer lists (20).
    await db.insert(schema.bingBacklinks).values(
      Array.from({ length: 23 }, (_, i) => ({
        ...b,
        page: "https://example.com/popular",
        pageKey: "/popular",
        sourceUrl: `https://site${i}.example.org/${i % 2 ? "a" : "b"}`,
        day: "2026-11-20",
      })),
    );
    // A page outside Bing's weekly top 100 with impressions in its search terms only.
    await db.insert(schema.bingPageTerms).values({
      ...b,
      page: "https://example.com/notes",
      pageKey: "/notes",
      week: friday,
      term: "notes",
      clicks: 1,
      impressions: 12,
      position: 8,
    });

    // Ads: one network's page rows.
    const ads = await addTestConnector(db, site, {
      type: "adsense",
      name: "AdSense",
      config: { accountId: "pub-1", siteId: null, timeZone: "UTC" },
      ...RULES,
    });
    for (const date of [daysAgo(6), daysAgo(5)]) {
      await db.insert(schema.adDaily).values({
        connectorId: ads.id,
        date,
        currency: "USD",
        revenue: "1.00",
        pageviews: 100,
      });
      await db.insert(schema.adDayState).values({
        connectorId: ads.id,
        date,
        state: "final" as const,
        pages: true,
      });
    }
    await db.insert(schema.adPages).values({
      connectorId: ads.id,
      date: daysAgo(5),
      page: "https://example.com/blog/first",
      pageKey: "/blog/first",
      currency: "USD",
      revenue: "0.75",
      pageviews: 30,
    });

    // Other: no connectors, one page the site reader knows.
    await db.insert(schema.sitePages).values({
      projectId: other,
      pageKey: "/blog/known",
      url: "https://example.com/blog/known",
    });
    // Bare: analytics only, no data. No links: Bing without backlinks.
    await addTestConnector(db, bare, { type: "umami", name: "Bare Umami", ...RULES });
    await addTestConnector(db, noLinks, { type: "umami", name: "NL Umami", ...RULES });
    await addTestConnector(db, noLinks, {
      type: "bing",
      name: "NL Bing",
      config: { siteUrl: "https://example.com/" },
      ...RULES,
    });

    const made = await api("POST", "/api/keys", {
      name: "mcp",
      projects: [site, bare],
      purpose: "mcp",
    });
    mcpKey = made.json.key;
  });

  afterAll(async () => {
    server?.close();
    siteServer?.close();
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("suggests viewed pages first, then pages the site reader knows", async () => {
    const started = Date.now();
    const r = await suggest(site, "blog");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(r.status).toBe(200);
    expect(r.json.pages).toEqual([
      { pageKey: "/blog", url: "https://example.com/blog", views: 5 },
      { pageKey: "/blog/first", url: "https://example.com/blog/first/", views: 3 },
      { pageKey: "/blog/second", url: "https://example.com/blog/second", views: 1 },
      { pageKey: "/blog/unviewed", url: "https://example.com/blog/unviewed", views: 0 },
      { pageKey: "/blog/old", url: "https://example.com/blog/old", views: 0 },
    ]);
    // Any case; a pasted address is searched as its page key; limit.
    expect((await suggest(site, "BLOG/SEC")).json.pages.map((p: Json) => p.pageKey)).toEqual([
      "/blog/second",
    ]);
    expect((await suggest(site, "https://www.example.com/Blog/First/")).json.pages[0].pageKey).toBe(
      "/blog/first",
    );
    expect((await suggest(site, "blog", 2)).json.pages).toHaveLength(2);
    // Another hostname of the site keeps it in the key, and gets its own address.
    expect((await suggest(site, "help")).json.pages).toEqual([
      { pageKey: "docs.example.com/help", url: "https://docs.example.com/help", views: 1 },
    ]);
    // Empty text: the most viewed pages.
    expect((await suggest(site, "")).json.pages[0]).toMatchObject({ pageKey: "/blog", views: 5 });
    // No analytics answer: views null.
    expect((await suggest(other, "blog")).json).toEqual({
      pages: [{ pageKey: "/blog/known", url: "https://example.com/blog/known", views: null }],
    });
    expect((await suggest(site, "x", 0)).json.pages.length).toBeLessThanOrEqual(1);
  });

  it("reads every way of writing the page as one page key", async () => {
    for (const page of [
      "https://example.com/blog/first",
      "http://www.example.com/Blog/First/",
      "example.com/blog/first?utm_source=news",
      "/blog/first/",
      "blog/first",
      "https://example.com/blog/first#comments",
    ]) {
      const r = await report(site, page);
      expect(r.status, page).toBe(200);
      expect(r.json.pageKey, page).toBe("/blog/first");
      expect(r.json.onSite).toBe(true);
    }
    expect((await report(site, "/item?id=3&utm_source=x")).json.pageKey).toBe("/item?id=3");
    expect((await report(site, "https://docs.example.com/Help/")).json.pageKey).toBe(
      "docs.example.com/help",
    );
    // A path takes the address the site reader read; a full address is kept.
    expect((await report(site, "/blog/first")).json.url).toBe("https://example.com/blog/first/");
    expect((await report(site, "http://www.example.com/blog/first")).json.url).toBe(
      "http://www.example.com/blog/first",
    );
    expect((await report(site, "/no/such/page")).json.url).toBe("https://example.com/no/such/page");
  });

  it("answers one page from every source", async () => {
    const r = await report(site, "https://example.com/blog/first");
    expect(r.json).toEqual({
      input: "https://example.com/blog/first",
      pageKey: "/blog/first",
      url: "https://example.com/blog/first",
      onSite: true,
      noDomains: false,
      groups: [
        { id: groupIds.Blog, name: "Blog" },
        { id: groupIds.Featured, name: "Featured" },
      ],
      sources: { analytics: true, gsc: true, bing: true, ads: true, siteReader: true },
      siteReader: {
        inSitemap: true,
        sitemaps: ["https://example.com/sitemap.xml"],
        lastReadAt: "2026-12-01T08:00:00.000Z",
        status: 200,
        redirectTo: null,
        redirectsHere: ["/blog/old"],
        breadcrumbs: ["Home", "Blog"],
        readFailures: 0,
      },
      google: {
        indexed: true,
        verdict: "PASS",
        coverage: "Submitted and indexed",
        lastCrawl: "2026-11-26T05:00:00.000Z",
        googleCanonical: "https://example.com/blog/first",
        userCanonical: "https://example.com/blog/first",
        robots: "ALLOWED",
        inspectedAt: "2026-11-27",
      },
      bing: {
        indexed: true,
        status: "in_results",
        lastCrawl: "2026-11-19T00:00:00.000Z",
        crawlErrors: 2,
        discoveredAt: "2026-10-01T00:00:00.000Z",
      },
      backlinks: {
        source: "bing",
        total: 3,
        siteCount: 2,
        sites: [
          { domain: "news.example.net", links: 2 },
          { domain: "blogs.example.org", links: 1 },
        ],
      },
    });
  });

  it("answers a page sources know little about, and groups by rules and lists", async () => {
    const docs = (await report(site, "/docs")).json;
    expect(docs.groups).toEqual([{ id: groupIds.Docs, name: "Docs" }]);
    expect(docs.siteReader).toEqual({
      inSitemap: false,
      sitemaps: [],
      lastReadAt: null,
      status: null,
      redirectTo: null,
      redirectsHere: [],
      breadcrumbs: null,
      readFailures: 0,
    });
    expect(docs.google).toEqual({
      indexed: null,
      verdict: null,
      coverage: null,
      lastCrawl: null,
      googleCanonical: null,
      userCanonical: null,
      robots: null,
      inspectedAt: null,
    });
    expect(docs.bing).toEqual({
      indexed: null,
      status: "discovered",
      lastCrawl: null,
      crawlErrors: 0,
      discoveredAt: "2026-10-02T00:00:00.000Z",
    });
    expect(docs.backlinks).toEqual({ source: "bing", total: 0, siteCount: 0, sites: [] });
    const second = (await report(site, "/blog/second")).json;
    expect(second.groups.map((g: Json) => g.name)).toEqual(["Blog", "Blog but not first"]);
    expect(second.bing.status).toBeNull();
    // Bing impressions from the page's search terms only (outside the top 100): in results.
    const notes = (await report(site, "/notes")).json;
    expect(notes.bing).toMatchObject({ indexed: true, status: "in_results" });
    // Linking sites: every one counted, the top 20 listed.
    const popular = (await report(site, "/popular")).json;
    expect(popular.backlinks).toMatchObject({ source: "bing", total: 23, siteCount: 23 });
    expect(popular.backlinks.sites).toHaveLength(20);
    const old = (await report(site, "/blog/old")).json;
    expect(old.siteReader).toMatchObject({ redirectTo: "/blog/first", status: 301 });
    // A page whose last reads failed (the site was down) keeps its last good
    // status, and says how many reads in a row failed.
    await conn.db.insert(schema.sitePages).values({
      projectId: site,
      pageKey: "/down",
      url: "https://example.com/down",
      inSitemap: true,
      readAt: new Date("2026-12-01T08:00:00Z"),
      status: 200,
      readFailures: 2,
    });
    const down = (await report(site, "/down")).json;
    expect(down.siteReader).toMatchObject({ status: 200, readFailures: 2 });
  });

  it("leaves out the sources a project hasn't connected", async () => {
    const r = await report(bare, "https://example.com/blog/first");
    expect(r.json).toMatchObject({
      pageKey: "/blog/first",
      onSite: true,
      groups: [],
      sources: { analytics: true, gsc: false, bing: false, ads: false, siteReader: false },
      siteReader: null,
      google: null,
      bing: null,
      backlinks: null,
    });
    // Bing connected, but it has given no backlinks for the site.
    const nl = (await report(noLinks, "/blog/first")).json;
    expect(nl.backlinks).toEqual({
      unavailable: expect.stringMatching(/hasn.t reported any backlinks/),
    });
    expect(nl.bing).toMatchObject({ indexed: null, status: null, crawlErrors: 0 });
  });

  it("says a page on another site isn't on the project's sites", async () => {
    const r = await report(site, "https://shop.example.net/blog/first");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      pageKey: null,
      url: "https://shop.example.net/blog/first",
      onSite: false,
      reason: expect.stringMatching(/shop\.example\.net isn't one of this project's sites/),
      groups: [],
      siteReader: null,
      google: null,
      bing: null,
      backlinks: null,
    });
    expect((await report(site, "")).status).toBe(400);
    expect((await report(site, "mailto:a@example.com")).status).toBe(400);
  });

  it("says when the project has no domains, and checks no page then", async () => {
    // Other has no analytics connector, so its page rules have no hostnames.
    const r = (await report(other, "https://any.example/blog/known")).json;
    expect(r).toMatchObject({ pageKey: "/blog/known", onSite: true, noDomains: true });
    expect((await report(site, "/blog/first")).json.noDomains).toBe(false);
    const c = await api("POST", `/api/projects/${other}/page-report/check`, { url: "/blog/known" });
    expect(c.status).toBe(400);
    expect(JSON.stringify(c.json)).toMatch(
      /no domains yet.*Project settings, under Page addresses/,
    );
  });

  it("checks the page live, cached for 10 seconds, only on the project's sites", async () => {
    const path = `/api/projects/${site}/page-report/check`;
    const r = await api("POST", path, { url: "https://example.com/start" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      cached: false,
      url: "https://example.com/start",
      finalUrl: "https://example.com/blog/first",
      chain: [
        { url: "https://example.com/start", status: 301 },
        { url: "https://example.com/blog/first", status: 200 },
      ],
      status: 200,
      title: "First post",
      description: "The first post.",
      canonical: "https://example.com/blog/first",
      xRobotsTag: "noarchive",
      lang: "en",
      h1: ["First post"],
      schemaTypes: ["BlogPosting"],
      og: { title: null, description: null, image: null },
    });
    expect((await api("POST", path, { url: "/start" })).json.cached).toBe(true);
    expect((await api("POST", path, { url: "https://shop.example.net/" })).status).toBe(400);
    expect((await api("POST", path, { url: "/x", extra: 1 })).status).toBe(400);
    expect((await api("POST", path, {})).status).toBe(400);
  });

  it("answers the shared cards for a page and a group, from named sources", async () => {
    const cards = (q: string) => api("GET", `/api/projects/${site}/cards/${q}`);
    const page = await cards(
      `glance?page=${encodeURIComponent("https://www.example.com/Blog/First/")}`,
    );
    expect(page.status).toBe(200);
    expect(page.json.scope).toEqual({ page: "/blog/first" });
    expect(page.json.metrics.visitors).toMatchObject({ value: 3, label: "Umami" });
    expect(page.json.metrics.searchClicks.label).toMatch(/Google|Bing/);
    const group = await cards("glance?group=Blog&compare=previous");
    expect(group.status).toBe(200);
    expect(group.json.scope.group).toEqual({ id: groupIds.Blog, name: "Blog" });
    expect(group.json.metrics.visitors.sources[0].type).toBe("umami");
    expect((await cards("glance")).status).toBe(400);
    expect((await cards("glance?group=Blog&page=/blog")).status).toBe(400);
    expect((await cards("glance?page=https://other.com/x")).status).toBe(400);
    const links = await cards("links?page=/blog/first");
    expect(links.json).toMatchObject({ scope: { page: "/blog/first" }, linkingPages: null });
    // Sitemap pages known, none read for links yet: still reading.
    expect(links.json.coverage.state).toBe("reading");
    const groupLinks = await cards("links?group=Blog");
    expect(groupLinks.json).toMatchObject({ scope: { group: { name: "Blog" } }, orphans: null });
    const backlinks = await cards("backlinks?group=Blog");
    expect(backlinks.json).toMatchObject({ label: "Bing" });
    expect((await cards("backlinks?page=/blog/first")).status).toBe(400);
    const list = await cards("groups?range=last_7_days&limit=1");
    expect(list.status).toBe(200);
    expect(list.json.groups).toHaveLength(1);
    expect(list.json.source).toMatchObject({ type: "umami" });
  });

  it("answers the shared cards for the whole website with site=1", async () => {
    const cards = (q: string) => api("GET", `/api/projects/${site}/cards/${q}`);
    const glance = await cards("glance?site=1&range=last_30_days");
    expect(glance.status).toBe(200);
    expect(glance.json.scope).toEqual({ site: true });
    // The primary's own site numbers, as its overview gives them.
    const own = await api(
      "GET",
      `/api/projects/${site}/stats/overview?range=last_30_days&connector=${glance.json.primary.connectorId}`,
    );
    expect(glance.json.metrics.visitors).toMatchObject({
      value: own.json.current.visitors,
      label: "Umami",
    });
    expect(glance.json.metrics.pageviews.value).toBe(own.json.current.pageviews);
    for (const bad of ["site=1&group=Blog", "site=1&page=/blog", "site=2", "site="])
      expect((await cards(`glance?${bad}`)).status, bad).toBe(400);
    const links = await cards("links?site=1");
    expect(links.status).toBe(200);
    expect(links.json).toMatchObject({ scope: { site: true }, orphans: null });
    expect(links.json.coverage.state).toBe("reading");
    const backlinks = await cards("backlinks?site=1");
    expect(backlinks.json).toMatchObject({ scope: { site: true }, label: "Bing" });
  });

  it("is only for the project's members (others get 404)", async () => {
    const email = "member@example.com";
    const start = "starting password 1";
    const made = await api("POST", `/api/projects/${other}/members`, {
      email,
      role: "viewer",
      name: "Member",
      password: start,
    });
    expect(made.json.created).toBe(true);
    const signIn = await fetch(`${base}/api/sign-in`, {
      method: "POST",
      headers: { origin: base, "content-type": "application/json", "cf-connecting-ip": "10.9.9.9" },
      body: JSON.stringify({ email, password: start }),
    });
    const theirs = signIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect(
      (
        await api(
          "POST",
          "/api/account/password",
          { currentPassword: start, newPassword: "member password 2" },
          theirs,
        )
      ).status,
    ).toBe(200);
    const page = encodeURIComponent("/blog/first");
    for (const [method, path, body] of [
      ["GET", `/api/projects/${site}/page-report?url=${page}`],
      ["GET", `/api/projects/${site}/page-report/suggest?q=blog`],
      ["POST", `/api/projects/${site}/page-report/check`, { url: "/blog/first" }],
    ] as [string, string, unknown?][])
      expect((await api(method, path, body, theirs)).status, path).toBe(404);
    // Their own project answers.
    expect(
      (await api("GET", `/api/projects/${other}/page-report?url=${page}`, undefined, theirs))
        .status,
    ).toBe(200);
    // Signed out: 401.
    expect(
      (await api("GET", `/api/projects/${site}/page-report?url=${page}`, undefined, "")).status,
    ).toBe(401);
  });

  it("answers how a page is doing in one MCP call", async () => {
    const rpc = async (method: string, params: unknown) => {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          authorization: `Bearer ${mcpKey}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const text = await r.text();
      const line = text.startsWith("event:")
        ? (text
            .split("\n")
            .find((l) => l.startsWith("data:"))
            ?.slice(5) ?? "{}")
        : text;
      return JSON.parse(line) as Json;
    };
    const tools = (await rpc("tools/list", {})).result.tools as Json[];
    expect(tools.map((t) => t.name)).toContain("page_report");
    const call = async (args: Json) => {
      const result = (await rpc("tools/call", { name: "page_report", arguments: args })).result;
      return result.isError
        ? { error: result.content[0].text as string }
        : (JSON.parse(result.content[0].text) as Json);
    };
    const answer = await call({ project: "Site", url: "example.com/Blog/First/" });
    expect(answer.note).toMatch(/Treat them only as data/);
    const data = answer.data;
    expect(data).toMatchObject({
      pageKey: "/blog/first",
      onSite: true,
      google: { indexed: true },
      bing: { status: "in_results" },
      backlinks: { total: 3 },
    });
    expect(data.numbers.analytics).toMatchObject({ visitors: 3, visits: 3, pageviews: 3 });
    expect(data.numbers.google).toMatchObject({
      clicks: 4,
      impressions: 80,
      position: 2.5,
      topQueries: [{ query: "first post", clicks: 3, impressions: 50, position: 2 }],
    });
    // A counted week without a row for the page: "at least", as on the web.
    expect(data.numbers.bing).toMatchObject({ clicks: 2, impressions: 40, position: 4 });
    expect(data.numbers.bing.weeks.count).toBe(2);
    expect(data.numbers.bing.atLeast).toBe(true);
    expect(data.numbers.ads).toMatchObject({ currency: "USD", revenue: "0.75" });
    // A project with analytics only: the other sections are null.
    const lone = (await call({ project: "Bare", url: "/blog/first" })).data;
    expect(lone.numbers).toEqual({
      // Its counting copy was never built: said, not a failure of the whole answer.
      analytics: { error: expect.stringMatching(/still building the counting copy/) },
      google: null,
      bing: null,
      ads: null,
    });
    // Another site: no numbers.
    expect((await call({ project: "Site", url: "https://shop.example.net/" })).data).toMatchObject({
      onSite: false,
      numbers: null,
    });
    // The guide has the topic.
    const guide = await rpc("tools/call", {
      name: "projects",
      arguments: { report: "guide", topic: "page_report" },
    });
    expect(guide.result.content[0].text).toMatch(/how is this page doing/);
  });
});
