// The website's Crawling and index answer (site-health.ts): every sitemap
// page counted by Google's newest inspection, Bing's word, and the site
// reader's last read; the pages needing attention, worst first and paged;
// and why there are no pages when the reader has none.

import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bingTotals } from "./bing.ts";
import { PRESETS } from "./range.ts";
import { SITE_HEALTH_PARTS, type SiteHealth, siteHealth } from "./site-health.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("the website's Crawling and index answer", () => {
  let conn: ReturnType<typeof createDb>;
  let db: ReturnType<typeof createDb>["db"];
  let projectId = "";
  let bare = "";
  let noDomain = "";
  const now = new Date("2026-11-21T12:00:00Z");

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    await db.execute(sql`truncate projects, connectors cascade`);
    const make = async (name: string) => {
      const [p] = await db.insert(schema.projects).values({ name, timeZone: "UTC" }).returning();
      return p?.id as string;
    };
    projectId = await make("Site");
    bare = await make("Bare");
    noDomain = await make("No domain");
    for (const id of [projectId, bare])
      await addTestConnector(db, id, {
        name: "Umami",
        type: "umami",
        hostnames: ["site.com"],
        mergeHostnames: false,
      });
    const gsc = await addTestConnector(db, projectId, {
      type: "gsc",
      name: "Search Console",
      config: { siteUrl: "https://site.com/" },
    });
    const bing = await addTestConnector(db, projectId, {
      type: "bing",
      name: "Bing",
      config: { siteUrl: "https://site.com/" },
    });

    const page = (key: string, status: number | null, extra: object = {}) => ({
      projectId,
      pageKey: key,
      url: `https://site.com${key}`,
      inSitemap: true,
      sitemaps: ["https://site.com/sitemap.xml"],
      status,
      readAt: status === null ? null : now,
      ...extra,
    });
    await db.insert(schema.sitePages).values([
      page("/", 200),
      page("/ok", 200),
      page("/gone", 404),
      page("/broken", 500),
      page("/moved", 301, { redirectTo: "/ok" }),
      page("/blocked", -1),
      page("/later", null),
      // An old address with traffic, not in a sitemap: never counted.
      { ...page("/old", 404), inSitemap: false, sitemaps: [] },
    ]);
    await db
      .insert(schema.siteReaderState)
      .values({ projectId, sitemapsReadAt: new Date("2026-11-20T00:00:00Z") });

    const inspect = (key: string, verdict: string, coverageState: string, day = "2026-11-20") => ({
      connectorId: gsc.id,
      page: `https://site.com${key}`,
      pageKey: key,
      day,
      verdict,
      coverageState,
    });
    await db
      .insert(schema.gscUrlInspection)
      .values([
        inspect("/", "PASS", "Submitted and indexed"),
        inspect("/ok", "NEUTRAL", "Crawled - currently not indexed"),
        inspect("/later", "NEUTRAL", "URL is unknown to Google", "2026-11-18"),
        inspect("/old", "PASS", "Submitted and indexed"),
      ]);

    const ref = { connectorId: bing.id };
    // "/" is in the top pages the week dated Friday 20 November, "/ok" the
    // week of 9 October (outside the last 30 days).
    await db.insert(schema.bingPages).values([
      {
        ...ref,
        week: "2026-10-09",
        page: "https://site.com/ok",
        pageKey: "/ok",
        clicks: 1,
        impressions: 5,
        position: 9,
      },
      {
        ...ref,
        week: "2026-11-20",
        page: "https://site.com/",
        pageKey: "/",
        clicks: 3,
        impressions: 30,
        position: 2,
      },
    ]);
    await db.insert(schema.bingUrlInfo).values([
      {
        ...ref,
        page: "https://site.com/ok",
        pageKey: "/ok",
        day: "2026-11-17",
        httpStatus: 200,
        lastCrawledAt: new Date("2026-11-15T00:00:00Z"),
      },
    ]);
    const crawl = (day: string, inIndex: number) => ({
      ...ref,
      day,
      crawled: 10,
      inIndex,
      linksIn: 5,
      crawlErrors: 0,
      code2xx: 10,
      code301: 0,
      code302: 0,
      code4xx: 0,
      code5xx: 0,
      otherCodes: 0,
      blockedByRobots: 0,
      timeouts: 0,
      dnsFailures: 0,
      malware: 0,
    });
    await db
      .insert(schema.bingCrawlDaily)
      .values([crawl("2026-11-19", 70), crawl("2026-11-20", 75)]);
    // Bing's search days run 1 October to 20 November (its crawl days start later).
    await db
      .insert(schema.bingDaily)
      .values(
        ["2026-10-01", "2026-11-20"].map((day) => ({ ...ref, day, clicks: 1, impressions: 10 })),
      );
  });

  afterAll(async () => {
    await conn?.close();
  });

  it("counts every sitemap page once by each source, and nothing else", async () => {
    const a = await siteHealth({ db }, projectId, { range: "last_30_days", now });
    expect(a.pages).toEqual({ total: 7, sitemapsReadAt: "2026-11-20T00:00:00.000Z" });
    expect(a.site).toEqual({
      ok: 2,
      redirects: 1,
      notFound: 1,
      errors: 1,
      blocked: 1,
      notRead: 1,
    });
    // "/old" is indexed but not in a sitemap: left out.
    expect(a.google).toMatchObject({
      indexed: 1,
      notIndexed: 2,
      notInspected: 4,
      inspected: 3,
      asOf: "2026-11-20",
    });
    expect(a.google?.byStatus).toMatchObject({ indexed: 1, not_indexed: 1, unknown: 1 });
    expect(a.bing).toMatchObject({
      inResults: 1,
      crawled: 1,
      neither: 5,
      inIndex: { count: 75, day: "2026-11-20" },
    });
  });

  it("lists the pages needing attention worst first, with every problem of each", async () => {
    const a = await siteHealth({ db }, projectId, { range: "last_30_days", now });
    expect(a.attention.total).toBe(6);
    expect(a.attention.byProblem).toEqual({
      error: 1,
      not_found: 1,
      blocked: 1,
      not_indexed: 1,
      unknown: 1,
      redirect: 1,
    });
    expect(a.attention.pages.map((p) => [p.pageKey, p.problems])).toEqual([
      ["/broken", ["error"]],
      ["/gone", ["not_found"]],
      ["/blocked", ["blocked"]],
      ["/ok", ["not_indexed"]],
      ["/later", ["unknown"]],
      ["/moved", ["redirect"]],
    ]);
    const first = await siteHealth({ db }, projectId, { limit: 2, now });
    expect(first.attention.pages.map((p) => p.pageKey)).toEqual(["/broken", "/gone"]);
    expect(first.attention.more).toBe(true);
    const next = await siteHealth({ db }, projectId, { limit: 4, offset: 2, now });
    expect(next.attention.pages.map((p) => p.pageKey)).toEqual([
      "/blocked",
      "/ok",
      "/later",
      "/moved",
    ]);
    expect(next.attention.more).toBe(false);
  });

  it("says when a range holds no whole Bing week, and never calls 0 results known", async () => {
    const a = await siteHealth({ db }, projectId, { range: "today", now });
    expect(a.bing?.weeks.count).toBe(0);
    expect(a.bing?.inResults).toBe(0);
    expect(a.notes.join(" ")).toContain("no whole Bing week");
  });

  it("reads All time from Bing's first day to its newest, as Bing's page does", async () => {
    // "/ok" was in Bing's top pages the week of 9 October (before Bing's crawl
    // days start). All time is every search day Bing has, not just today, so
    // both pages count, over every week from 9 October to 20 November.
    const all = await siteHealth({ db }, projectId, { range: "all_time", now });
    expect(all.range).toEqual({ start: "2026-10-01", end: "2026-11-21" });
    expect(all.bing?.inResults).toBe(2);
    expect(all.bing?.weeks).toEqual({ from: "2026-10-02", to: "2026-11-19", count: 7 });
    // Every preset is answered; rolling ones end at Bing's newest day (20
    // November), calendar ones are cut there (today, past it, stays whole).
    for (const range of PRESETS) {
      const a = await siteHealth({ db }, projectId, { range, now });
      expect(a.range.start < a.range.end, range).toBe(true);
      if (range !== "today") expect(a.range.end <= "2026-11-21", range).toBe(true);
    }
    // Rolling presets end at Bing's newest day (20 November), not today.
    const month = await siteHealth({ db }, projectId, { range: "last_30_days", now });
    expect(month.range).toEqual({ start: "2026-10-22", end: "2026-11-21" });
    // Days asked by hand are kept as asked.
    const days = await siteHealth({ db }, projectId, {
      range: { from: "2026-11-01", to: "2026-11-10" },
      now,
    });
    expect(days.range).toEqual({ start: "2026-11-01", end: "2026-11-11" });
  });

  it("counts the weeks Bing's totals count with two Bing connectors", async () => {
    // Both sites' days end 20 November; one site's weeks end 20 November, the
    // other's 13 November. Bing's totals count the weeks both have read (to 13
    // November), and so does "in results": "/b" is only in the newer week.
    const [two] = await db
      .insert(schema.projects)
      .values({ name: "Two sites", timeZone: "UTC" })
      .returning();
    const twoId = two?.id as string;
    const one = await addTestConnector(db, twoId, {
      type: "bing",
      name: "Bing A",
      config: { siteUrl: "https://a.example.com/" },
    });
    const other = await addTestConnector(db, twoId, {
      type: "bing",
      name: "Bing B",
      config: { siteUrl: "https://b.example.com/" },
    });
    await db.insert(schema.sitePages).values(
      ["/a", "/b"].map((key) => ({
        projectId: twoId,
        pageKey: key,
        url: `https://a.example.com${key}`,
        inSitemap: true,
        sitemaps: ["https://a.example.com/sitemap.xml"],
        status: 200,
        readAt: now,
      })),
    );
    for (const c of [one, other])
      await db.insert(schema.bingDaily).values(
        ["2026-10-30", "2026-11-20"].map((day) => ({
          connectorId: c.id,
          day,
          clicks: 1,
          impressions: 10,
        })),
      );
    const week = (connectorId: string, w: string, key: string) => ({
      connectorId,
      week: w,
      page: `https://a.example.com${key}`,
      pageKey: key,
      clicks: 1,
      impressions: 5,
      position: 3,
    });
    await db
      .insert(schema.bingPages)
      .values([
        week(one.id, "2026-11-13", "/a"),
        week(one.id, "2026-11-20", "/b"),
        week(other.id, "2026-11-13", "/a"),
      ]);
    const a = await siteHealth({ db }, twoId, { range: "all_time", now });
    const totals = await bingTotals(db, { projectId: twoId, range: "all_time", now });
    expect(totals.meta.weeks).toEqual({ from: "2026-11-06", to: "2026-11-12", count: 1 });
    expect(a.bing?.weeks).toEqual(totals.meta.weeks);
    expect(a.bing?.inResults).toBe(1);
  });

  it("has no search engine parts without their connectors, and says why there are no pages", async () => {
    const a = await siteHealth({ db }, bare, { now });
    expect(a.google).toBeNull();
    expect(a.bing).toBeNull();
    expect(a.site).toBeNull();
    expect(a.pages).toEqual({
      total: 0,
      sitemapsReadAt: null,
      reason: "Pragnatics hasn't read this site's sitemaps yet.",
    });
    expect(a.attention).toMatchObject({ total: 0, pages: [], more: false });
    const none = await siteHealth({ db }, noDomain, { now });
    expect(none.pages.reason).toBe(
      "Pragnatics reads the site's sitemaps once the project has a domain.",
    );
  });

  /** The bar count each part's list must match. */
  const barCount = (a: SiteHealth, part: (typeof SITE_HEALTH_PARTS)[number]) => {
    const [source, name] = part.split(".") as [string, string];
    if (source === "site") {
      const site = a.site as NonNullable<SiteHealth["site"]>;
      const key = {
        ok: "ok",
        redirects: "redirects",
        not_found: "notFound",
        errors: "errors",
        blocked: "blocked",
        not_read: "notRead",
      }[name] as keyof typeof site;
      return site[key];
    }
    if (source === "google") {
      const google = a.google as NonNullable<SiteHealth["google"]>;
      return name === "not_inspected"
        ? google.notInspected
        : google.byStatus[name as keyof typeof google.byStatus];
    }
    const bing = a.bing as NonNullable<SiteHealth["bing"]>;
    // The bars: in results, crawled and not in results, neither.
    if (name === "in_results") return bing.inResults;
    if (name === "neither") return bing.neither;
    return a.pages.total - bing.inResults - bing.neither;
  };

  it("lists exactly the pages each bar part counts, and keeps attention as it is", async () => {
    for (const range of ["last_30_days", "all_time"] as const) {
      const base = await siteHealth({ db }, projectId, { range, now });
      const sums = { site: 0, google: 0, bing: 0 };
      for (const part of SITE_HEALTH_PARTS) {
        const a = await siteHealth({ db }, projectId, { range, part, limit: 100, now });
        expect(a.attention, part).toEqual(base.attention);
        expect(a.list?.part).toBe(part);
        expect(a.list?.total, `${range} ${part}`).toBe(barCount(base, part));
        expect(a.list?.pages.length, part).toBe(a.list?.total);
        expect(a.list?.more).toBe(false);
        sums[part.split(".")[0] as keyof typeof sums] += a.list?.total ?? 0;
      }
      // Each source's parts add up to every page, once.
      expect(sums).toEqual({ site: 7, google: 7, bing: 7 });
    }
    const keys = async (part: (typeof SITE_HEALTH_PARTS)[number], range = "last_30_days") =>
      (
        await siteHealth({ db }, projectId, { range: range as "last_30_days", part, now })
      ).list?.pages.map((p) => p.pageKey);
    // Worst problem first, then pages with none, by page key.
    expect(await keys("site.ok")).toEqual(["/ok", "/"]);
    expect(await keys("google.not_inspected")).toEqual(["/broken", "/gone", "/blocked", "/moved"]);
    // The middle Bing bar is crawled and not in results: "/ok" is in results over all time.
    expect(await keys("bing.crawled")).toEqual(["/ok"]);
    expect(await keys("bing.crawled", "all_time")).toEqual([]);
    expect(await keys("bing.in_results", "all_time")).toEqual(["/ok", "/"]);
    // Each page says its status, whether its last read failed, and Google's answer.
    const a = await siteHealth({ db }, projectId, { part: "site.errors", now });
    expect(a.list?.pages).toEqual([
      {
        pageKey: "/broken",
        url: "https://site.com/broken",
        problems: ["error"],
        status: 500,
        failedRead: false,
        google: null,
      },
    ]);
    expect(a.attention.pages[3]).toEqual({
      pageKey: "/ok",
      url: "https://site.com/ok",
      problems: ["not_indexed"],
      status: 200,
      failedRead: false,
      google: "not_indexed",
    });
    // Paged as the attention list is.
    const first = await siteHealth({ db }, projectId, { part: "bing.neither", limit: 2, now });
    expect(first.list).toMatchObject({ total: 5, more: true });
    expect(first.list?.pages.map((p) => p.pageKey)).toEqual(["/broken", "/gone"]);
    const rest = await siteHealth({ db }, projectId, {
      part: "bing.neither",
      limit: 2,
      offset: 4,
      now,
    });
    expect(rest.list).toMatchObject({ total: 5, more: false });
    expect(rest.list?.pages.map((p) => p.pageKey)).toEqual(["/moved"]);
    // No list without a part.
    expect((await siteHealth({ db }, projectId, { now })).list).toBeUndefined();
  });

  it("refuses a part it doesn't know, and lists nothing for a source the project lacks", async () => {
    await expect(
      siteHealth({ db }, projectId, { part: "site.nope" as "site.ok", now }),
    ).rejects.toThrow(/Unknown part/);
    const a = await siteHealth({ db }, bare, { part: "bing.neither", now });
    expect(a.list).toEqual({ part: "bing.neither", total: 0, pages: [], more: false });
  });

  it("counts a page whose last read failed as an error, never as opening fine", async () => {
    const [down] = await db
      .insert(schema.projects)
      .values({ name: "Down", timeZone: "UTC" })
      .returning();
    const downId = down?.id as string;
    await addTestConnector(db, downId, {
      name: "Umami",
      type: "umami",
      hostnames: ["example.com"],
      mergeHostnames: false,
    });
    const page = (key: string, status: number | null, readFailures: number, extra = {}) => ({
      projectId: downId,
      pageKey: key,
      url: `https://example.com${key}`,
      inSitemap: true,
      sitemaps: ["https://example.com/sitemap.xml"],
      status,
      readFailures,
      readAt: now,
      ...extra,
    });
    // Only a failed first read: the site check is known, and it is an error.
    await db.insert(schema.sitePages).values(page("/first", null, 1));
    const only = await siteHealth({ db }, downId, { now });
    expect(only.site).toEqual({
      ok: 0,
      redirects: 0,
      notFound: 0,
      errors: 1,
      blocked: 0,
      notRead: 0,
    });
    await db
      .insert(schema.sitePages)
      .values([
        page("/fine", 200, 0),
        page("/down", 200, 2),
        page("/moved-down", 301, 1, { redirectTo: "/fine" }),
        page("/blocked-moved", -1, 0, { redirectTo: "/fine" }),
        page("/later", null, 0, { readAt: null }),
      ]);
    const a = await siteHealth({ db }, downId, { now });
    // Every page in exactly one part.
    expect(a.site).toEqual({
      ok: 1,
      redirects: 0,
      notFound: 0,
      errors: 3,
      blocked: 1,
      notRead: 1,
    });
    expect(a.attention.byProblem).toMatchObject({ error: 3, blocked: 1, redirect: 0 });
    const errors = await siteHealth({ db }, downId, { part: "site.errors", now });
    expect(errors.list?.pages.map((p) => [p.pageKey, p.problems, p.status, p.failedRead])).toEqual([
      ["/down", ["error"], 200, true],
      ["/first", ["error"], null, true],
      ["/moved-down", ["error"], 301, true],
    ]);
  });
});
