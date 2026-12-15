// The group dashboard's data (docs/api.md, Page groups): a page group
// as a filter on Search Console, Bing and ad page rows, its pages without
// views, its health and how visits reach it. One site with two hostnames
// kept apart (shop.site.com pages have keys like `shop.site.com/blog/x`), an
// encoded path (`/caf%C3%A9/menu` is `/café/menu`), and two Search Console
// properties answered combined.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnalyticsEngine,
  markAllAnalytics,
  refreshAllAnalytics,
  refreshAnalytics,
} from "@pragnatics/analytics";
import { ingestBatch, type PageviewRecord, pageKeyOf, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adsOverTime, adsPage, adsPages, adsTotals } from "./ads.ts";
import { bingPages, bingTerms, bingTotals } from "./bing.ts";
import { addPages, addRule, createGroup, groupHealth, groupPages, groupReach } from "./groups.ts";
import { GscFilterUnavailable, gscOverTime, gscPages, gscQueries, gscTotals } from "./gsc.ts";
import { overview, top } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const RULES = {
  hostnames: ["site.com", "shop.site.com"],
  mergeHostnames: false,
  lowercasePaths: false,
  queryAllowlist: [],
};
const key = (page: string) => pageKeyOf(page, RULES);

describe.skipIf(!url)("the group dashboard's data", () => {
  let conn: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let groupId = "";
  let gscA = "";
  let gscB = "";
  const now = new Date("2026-11-21T12:00:00Z");
  const s = () => ({ db: conn.db, analytics });
  const group = (not = false) => [
    { field: "group" as const, values: [groupId], ...(not ? { not } : {}) },
  ];

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    const { db } = conn;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-group-dashboard-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC" })
      .returning();
    projectId = project?.id as string;
    const umami = await addTestConnector(db, projectId, {
      name: "Umami",
      type: "umami",
      hostnames: RULES.hostnames,
      mergeHostnames: false,
    });
    const at = (iso: string) => new Date(iso);
    const view = (id: string, visit: string, when: string, path: string, host = "site.com") =>
      ({
        sourcePageviewId: id,
        sourceVisitId: visit,
        sourceVisitorId: visit,
        viewedAt: at(when),
        hostname: host,
        urlPath: path,
      }) satisfies PageviewRecord;
    const visits = [
      ["v1", "2026-11-20T10:00:00Z"],
      ["v2", "2026-11-20T11:00:00Z"],
      ["v3", "2026-11-19T09:00:00Z"],
      ["v4", "2026-11-18T09:00:00Z"],
      ["v5", "2026-10-01T09:00:00Z"],
      ["v6", "2026-11-20T12:00:00Z"],
    ] as const;
    const batch: RawBatch = {
      visitors: visits.map(([id, t]) => ({
        sourceVisitorId: id,
        firstSeenAt: at(t),
        lastSeenAt: at(t),
      })),
      visits: visits.map(([id, t]) => ({
        sourceVisitId: id,
        sourceVisitorId: id,
        startedAt: at(t),
        endedAt: at(t),
      })),
      pageviews: [
        // Entered in the group.
        view("p1", "v1", "2026-11-20T10:00:00Z", "/blog/a"),
        view("p2", "v1", "2026-11-20T10:01:00Z", "/blog/b"),
        // Entered on the home page, then reached the group.
        view("p3", "v2", "2026-11-20T11:00:00Z", "/"),
        view("p4", "v2", "2026-11-20T11:01:00Z", "/blog/a"),
        // An encoded path: its page key is /café/menu.
        view("p5", "v3", "2026-11-19T09:00:00Z", "/caf%C3%A9/menu"),
        // Another hostname kept apart: shop.site.com/blog/x.
        view("p6", "v4", "2026-11-18T09:00:00Z", "/blog/x", "shop.site.com"),
        // Traffic only before the range.
        view("p7", "v5", "2026-10-01T09:00:00Z", "/blog/old"),
        // Not in the group: another page, and one an exclude rule removes.
        view("p8", "v6", "2026-11-20T12:00:00Z", "/docs"),
        view("p9", "v6", "2026-11-20T12:01:00Z", "/blog/excluded"),
      ],
      events: [],
    };
    await db.transaction((tx) =>
      ingestBatch(tx, { connectorId: umami.id, pageKeys: RULES }, batch),
    );
    await refreshAllAnalytics(conn, { dir });

    groupId = (await createGroup(db, projectId, "Blog")).id;
    await addRule(db, projectId, "Blog", "starts_with", "/blog");
    await addRule(db, projectId, "Blog", "starts_with", "/caf%C3%A9");
    await addRule(db, projectId, "Blog", "exclude_exact", "/blog/excluded");
    await addPages(db, projectId, "Blog", ["https://shop.site.com/blog/x"], "manual");
    await addPages(db, projectId, "Blog", ["/blog/never"], "import");

    // Search Console: two properties, answered combined.
    gscA = (
      await addTestConnector(db, projectId, {
        type: "gsc",
        name: "SC site",
        config: { siteUrl: "https://site.com/" },
      })
    ).id;
    gscB = (
      await addTestConnector(db, projectId, {
        type: "gsc",
        name: "SC shop",
        config: { siteUrl: "https://shop.site.com/" },
      })
    ).id;
    const web = "web" as const;
    const date = "2026-11-19";
    for (const id of [gscA, gscB]) {
      await db.insert(schema.gscDaily).values({
        connectorId: id,
        searchType: web,
        date,
        clicks: 20,
        impressions: 200,
        position: 4,
      });
      await db
        .insert(schema.gscDayState)
        .values({ connectorId: id, searchType: web, date, state: "final", hiddenClicks: 0 });
    }
    const page = (connectorId: string, page: string, clicks: number) => ({
      connectorId,
      searchType: web,
      date,
      page,
      pageKey: key(page),
      clicks,
      impressions: clicks * 10,
      position: 3,
    });
    await db
      .insert(schema.gscPages)
      .values([
        page(gscA, "https://site.com/blog/a", 5),
        page(gscA, "https://site.com/caf%C3%A9/menu", 2),
        page(gscA, "https://site.com/docs", 7),
        page(gscA, "https://site.com/blog/excluded", 1),
        page(gscB, "https://shop.site.com/blog/x", 3),
      ]);
    const pair = (connectorId: string, query: string, p: string, clicks: number) => ({
      ...page(connectorId, p, clicks),
      query,
    });
    await db
      .insert(schema.gscQueryPages)
      .values([
        pair(gscA, "blog a", "https://site.com/blog/a", 4),
        pair(gscA, "cafe", "https://site.com/caf%C3%A9/menu", 2),
        pair(gscA, "docs", "https://site.com/docs", 7),
        pair(gscB, "shop", "https://shop.site.com/blog/x", 3),
      ]);
    const inspected = (
      p: string,
      values: Partial<typeof schema.gscUrlInspection.$inferInsert>,
    ) => ({
      connectorId: gscA,
      page: p,
      pageKey: key(p),
      day: "2026-11-15",
      ...values,
    });
    await db.insert(schema.gscUrlInspection).values([
      inspected("https://site.com/blog/a", {
        verdict: "PASS",
        coverageState: "Submitted and indexed",
      }),
      // Another URL of the same page key: the page counts once, as indexed.
      inspected("https://www.site.com/blog/a", { coverageState: "URL is unknown to Google" }),
      inspected("https://site.com/blog/b", { coverageState: "Crawled - currently not indexed" }),
      inspected("https://site.com/docs", { verdict: "PASS" }),
    ]);

    // Bing: one week (Friday 13 November covers 6 to 12 November).
    const bing = (
      await addTestConnector(db, projectId, {
        type: "bing",
        name: "Bing",
        config: { siteUrl: "https://site.com/" },
      })
    ).id;
    await db.insert(schema.bingDaily).values([
      { connectorId: bing, day: "2026-11-01", clicks: 10, impressions: 100 },
      { connectorId: bing, day: "2026-11-19", clicks: 10, impressions: 100 },
    ]);
    const week = "2026-11-13";
    await db.insert(schema.bingPages).values([
      {
        connectorId: bing,
        week,
        page: "https://site.com/blog/a",
        pageKey: "/blog/a",
        clicks: 2,
        impressions: 20,
        position: 2,
      },
      {
        connectorId: bing,
        week,
        page: "https://site.com/docs",
        pageKey: "/docs",
        clicks: 5,
        impressions: 50,
        position: 6,
      },
    ]);
    await db.insert(schema.bingPageTerms).values([
      {
        connectorId: bing,
        week,
        page: "https://site.com/blog/a",
        pageKey: "/blog/a",
        term: "blog",
        clicks: 2,
        impressions: 20,
      },
      {
        connectorId: bing,
        week,
        page: "https://site.com/docs",
        pageKey: "/docs",
        term: "docs",
        clicks: 5,
        impressions: 50,
      },
    ]);
    await db.insert(schema.bingUrlInfo).values([
      {
        connectorId: bing,
        page: "https://site.com/blog/b",
        pageKey: "/blog/b",
        day: "2026-11-15",
        lastCrawledAt: new Date("2026-11-10T00:00:00Z"),
      },
      {
        connectorId: bing,
        page: "https://site.com/blog/old",
        pageKey: "/blog/old",
        day: "2026-11-15",
        lastCrawledAt: null,
      },
    ]);

    // Ads: Mediavine in UTC days, its pages on 20 November.
    const mv = (
      await addTestConnector(db, projectId, {
        type: "mediavine",
        name: "Mediavine",
        config: { siteId: "1", timeZone: "UTC" },
      })
    ).id;
    const ad = { connectorId: mv, date: "2026-11-20", currency: "USD" };
    await db.insert(schema.adDaily).values({ ...ad, revenue: "5.00", impressions: 500 });
    await db.insert(schema.adDayState).values({ ...ad, state: "final", pages: true });
    const adPage = (p: string, revenue: string, impressions: number) => ({
      ...ad,
      page: p,
      pageKey: key(p),
      revenue,
      impressions,
      pageviews: 10,
    });
    await db
      .insert(schema.adPages)
      .values([
        adPage("https://site.com/blog/a", "1.50", 100),
        adPage("https://site.com/caf%C3%A9/menu", "0.50", 40),
        adPage("https://site.com/docs", "3.00", 300),
      ]);
  }, 120_000);

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("filters Search Console by group across two properties, hosts and encoded paths", async () => {
    const q = { projectId, now, from: "2026-11-19", to: "2026-11-19" };
    const all = await gscTotals(conn.db, { ...q, filters: group() });
    expect(all.meta.combined).toBe(true);
    // /blog/a 5, /café/menu 2 (Google's encoded URL), shop.site.com/blog/x 3.
    expect(all.totals).toMatchObject({ clicks: 10, impressions: 100, atLeast: false });
    expect(all.meta.notes.some((n) => n.startsWith("Filtered by page group"))).toBe(true);
    const not = await gscTotals(conn.db, { ...q, filters: group(true) });
    // /docs 7 and /blog/excluded 1 (an exclude rule removes it).
    expect(not.totals).toMatchObject({ clicks: 8 });
    // One property only.
    const one = await gscTotals(conn.db, { ...q, connector: gscA, filters: group() });
    expect(one.totals).toMatchObject({ clicks: 7 });
    // With a page filter (the same dimension), but not with country.
    const both = await gscTotals(conn.db, {
      ...q,
      filters: [...group(), { field: "page", op: "starts_with", values: ["/blog"] }],
    });
    expect(both.totals).toMatchObject({ clicks: 5 });
    await expect(
      gscTotals(conn.db, { ...q, filters: [...group(), { field: "country", values: ["US"] }] }),
    ).rejects.toBeInstanceOf(GscFilterUnavailable);
    expect(all.meta.filterFields?.group).toMatchObject({ ops: ["is"], off: null });
    expect(all.meta.filterFields?.group.notWith.page).toBeUndefined();

    const days = await gscOverTime(conn.db, { ...q, filters: group() });
    expect(days.rows).toEqual([expect.objectContaining({ date: "2026-11-19", clicks: 10 })]);

    const pages = await gscPages(s(), { ...q, filters: group() });
    expect(pages.total).toBe(3);
    expect(pages.pages.map((p) => p.pageKey).sort()).toEqual([
      "/blog/a",
      "/café/menu",
      "shop.site.com/blog/x",
    ]);

    const queries = await gscQueries(conn.db, { ...q, filters: group() });
    expect(queries.queries.map((x) => [x.query, x.clicks])).toEqual([
      ["blog a", 4],
      ["shop", 3],
      ["cafe", 2],
    ]);
    expect(queries.totals).toMatchObject({ clicks: 10, impressions: 100 });
    expect(queries).toMatchObject({ inQueries: { clicks: 9, impressions: 90 } });
    expect(queries.hidden).toBeNull();

    // A group no one has: no pages, and a note why.
    const gone = await gscTotals(conn.db, {
      ...q,
      filters: [{ field: "group", values: ["Nope"] }],
    });
    expect(gone.totals).toMatchObject({ clicks: 0 });
    expect(gone.meta.notes.some((n) => n.startsWith("No page group has the ID or name"))).toBe(
      true,
    );
  });

  it("filters Bing pages, totals and terms by group", async () => {
    const q = { projectId, now, from: "2026-10-30", to: "2026-11-19" };
    const totals = await bingTotals(conn.db, { ...q, filters: group() });
    expect(totals.totals).toMatchObject({ clicks: 2, impressions: 20 });
    const pages = await bingPages(conn.db, { ...q, filters: group() });
    expect(pages.pages.map((p) => p.pageKey)).toEqual(["/blog/a"]);
    const terms = await bingTerms(conn.db, { ...q, filters: group() });
    expect(terms.terms).toEqual([expect.objectContaining({ term: "blog", atLeast: true })]);
    // Without a filter, terms stay Bing's own top 100 (none stored here).
    expect((await bingTerms(conn.db, q)).terms).toEqual([]);
  });

  it("filters ad revenue by group, with the group's pageviews for Pragnatics RPM", async () => {
    const q = { projectId, now, from: "2026-11-20", to: "2026-11-20", filters: group() };
    const totals = await adsTotals(s(), q);
    // /blog/a 1.50 and /café/menu 0.50, never /docs.
    expect(totals.totals).toMatchObject({ revenue: "2", impressions: 140, networkPageviews: 20 });
    // The group's pageviews on 20 November: /blog/a twice, /blog/b once.
    expect(totals.totals?.pageviews).toBe(3);
    expect(totals.totals?.pragnaticsRpm).toBeCloseTo(666.67, 1);
    expect(totals.meta.notes.some((n) => n.startsWith("Filtered by page group"))).toBe(true);
    const days = await adsOverTime(s(), q);
    expect(days.days).toEqual([expect.objectContaining({ date: "2026-11-20", revenue: "2" })]);
    const pages = await adsPages(s(), q);
    expect(pages.pages.map((p) => [p.pageKey, p.revenue, p.pageviews])).toEqual([
      ["/blog/a", "1.5", 2],
      ["/café/menu", "0.5", 0],
    ]);
    // Without a filter: the site's totals.
    expect((await adsTotals(s(), { ...q, filters: [] })).totals?.revenue).toBe("5");
    await expect(
      adsTotals(s(), { ...q, filters: [{ field: "page", values: ["/a"] }] }),
    ).rejects.toThrow("Ad answers can be filtered only by group, not by page");
    await expect(adsPage(s(), { ...q, page: "/blog/a" })).rejects.toThrow("takes no filters");
  });

  it("lists the group's pages without views in a range", async () => {
    const none = await groupPages(s(), projectId, groupId, { noViews: true, now });
    expect(none.total).toBe(2);
    expect(none.pages).toEqual([
      { page: "/blog/never", how: ["import", "rule: starts_with /blog"], pageviews: 0 },
      { page: "/blog/old", how: ["rule: starts_with /blog"], pageviews: 0 },
    ]);
    // The group's own pageviews in the range: /blog/a 2, /blog/b, /café/menu, shop 1 each.
    expect(none.pageviews).toBe(5);
    // A range with /blog/old's traffic: only /blog/never.
    const october = await groupPages(s(), projectId, "Blog", {
      noViews: true,
      range: { from: "2026-10-01", to: "2026-10-01" },
      now,
    });
    expect(october.pages.map((p) => p.page)).toEqual([
      "/blog/a",
      "/blog/b",
      "/blog/never",
      "/café/menu",
      "shop.site.com/blog/x",
    ]);
    // Search works with it.
    const searched = await groupPages(s(), projectId, groupId, {
      noViews: true,
      search: "old",
      now,
    });
    expect(searched.pages.map((p) => p.page)).toEqual(["/blog/old"]);
  });

  it("gives the group's health: sources, views, Google and Bing", async () => {
    const health = await groupHealth(s(), projectId, groupId, { now });
    expect(health.range).toEqual({ start: "2026-10-23", end: "2026-11-22" });
    expect(health.pages).toEqual({
      total: 6,
      bySource: { manual: 1, import: 1, sitemap: 0, breadcrumb: 0, redirect: 0, rule: 5 },
    });
    expect(health.views).toEqual({ withViews: 4, withoutViews: 2 });
    // /blog/a indexed (one of its URLs), /blog/b not indexed; /docs is not in the group.
    expect(health.google).toEqual({
      indexed: 1,
      notIndexed: 1,
      notInspected: 4,
      byStatus: { indexed: 1, redirect: 0, not_indexed: 1, unknown: 0, other: 0 },
      asOf: "2026-11-15",
    });
    // /blog/a in Bing's week of 13 November; /blog/b crawled; /blog/old has no crawl date.
    expect(health.bing).toEqual({
      inResults: 1,
      crawled: 1,
      neither: 4,
      // Bing's first week is 13 November: the range's weeks start there.
      weeks: { from: "2026-11-06", to: "2026-11-12", count: 1 },
    });
  });

  it("tells visits that started in the group from visits that came from another page", async () => {
    const reach = await groupReach(s(), projectId, groupId, { now });
    // v1 entered on /blog/a, v3 on /café/menu, v4 on shop.site.com/blog/x; v2 entered on /.
    expect(reach).toMatchObject({
      visits: 4,
      startedInGroup: 3,
      cameFromOther: 1,
      exact: true,
    });
    const same = await overview(s(), { projectId, now, filters: group() });
    expect(same.current.visits).toBe(reach.visits);
  });

  // A group with listed pages only (no include rule: the group test never reads
  // the tables' own keys) and an exclude rule on one of them, through the
  // set-based test on Search Console, Bing and ad page rows.
  it("matches a group of listed pages only, with an exclude rule, on search and ad rows", async () => {
    const { db } = conn;
    const listed = (await createGroup(db, projectId, "Listed")).id;
    await addPages(db, projectId, "Listed", ["/blog/a", "/docs", "/blog/excluded"], "manual");
    await addRule(db, projectId, "Listed", "exclude_exact", "/docs");
    const only = (not = false) => [
      { field: "group" as const, values: [listed], ...(not ? { not } : {}) },
    ];
    const q = { projectId, now, from: "2026-11-19", to: "2026-11-19" };
    // /blog/a 5 and /blog/excluded 1 (excluded only in Blog); /docs is excluded here.
    expect((await gscTotals(db, { ...q, filters: only() })).totals).toMatchObject({ clicks: 6 });
    // Everything else: /café/menu 2, /docs 7, shop.site.com/blog/x 3.
    expect((await gscTotals(db, { ...q, filters: only(true) })).totals).toMatchObject({
      clicks: 12,
    });
    const queries = await gscQueries(db, { ...q, filters: only() });
    expect(queries.queries.map((x) => [x.query, x.clicks])).toEqual([["blog a", 4]]);
    // Either group: Blog's 10 and Listed's /blog/excluded 1.
    const either = await gscTotals(db, {
      ...q,
      filters: [{ field: "group", values: [listed, groupId] }],
    });
    expect(either.totals).toMatchObject({ clicks: 11 });
    const bing = await bingPages(db, {
      projectId,
      now,
      from: "2026-10-30",
      to: "2026-11-19",
      filters: only(),
    });
    expect(bing.pages.map((p) => p.pageKey)).toEqual(["/blog/a"]);
    const ads = await adsTotals(s(), {
      projectId,
      now,
      from: "2026-11-20",
      to: "2026-11-20",
      filters: only(),
    });
    expect(ads.totals).toMatchObject({ revenue: "1.5" });
    await db.delete(schema.pageGroups).where(eq(schema.pageGroups.id, listed));
  });

  it("adds up two ad networks by group, each network's rows with its own metrics", async () => {
    const { db } = conn;
    const [mv] = await db
      .select({ id: schema.connectors.id })
      .from(schema.connectors)
      .where(eq(schema.connectors.type, "mediavine"));
    const mvId = mv?.id as string;
    // Mediavine's page rows get its metrics; a Raptive connector its own.
    const metricsOf = async (page: string, metrics: Record<string, string>) =>
      db
        .update(schema.adPages)
        .set({ metrics })
        .where(and(eq(schema.adPages.connectorId, mvId), eq(schema.adPages.page, page)));
    await metricsOf("https://site.com/blog/a", { auction_cpm: "2" });
    await metricsOf("https://site.com/caf%C3%A9/menu", { auction_cpm: "4", viewability: "70" });
    const rap = (
      await addTestConnector(db, projectId, {
        type: "raptive",
        name: "Raptive",
        config: { siteId: "2" },
      })
    ).id;
    const ad = { connectorId: rap, date: "2026-11-20", currency: "USD" };
    await db.insert(schema.adDaily).values({ ...ad, revenue: "2.00", pageviews: 30 });
    await db.insert(schema.adDayState).values({ ...ad, state: "final", pages: true });
    await db.insert(schema.adPages).values([
      {
        ...ad,
        page: "https://site.com/blog/a",
        pageKey: "/blog/a",
        revenue: "0.40",
        pageviews: 10,
        metrics: { cpm: "4", raptive_cpm_score: "80" },
      },
      {
        ...ad,
        page: "https://site.com/docs",
        pageKey: "/docs",
        revenue: "1.60",
        pageviews: 20,
        metrics: { cpm: "9", raptive_cpm_score: "20" },
      },
    ]);
    try {
      const q = { projectId, now, from: "2026-11-20", to: "2026-11-20" };
      for (const not of [false, true]) {
        const both = await adsTotals(s(), { ...q, filters: group(not) });
        // Each network's numbers are its own answer's.
        for (const id of [mvId, rap]) {
          const one = await adsTotals(s(), { ...q, connector: id, filters: group(not) });
          expect(both.connectors.find((c) => c.id === id)?.totals).toEqual(one.totals);
        }
        // Connectors are listed in the project's order.
        for (const m of both.meta.metrics ?? [])
          expect(m.connectors).toEqual([mvId, rap].filter((id) => m.connectors.includes(id)));
      }
      const both = await adsTotals(s(), { ...q, filters: group() });
      // In the group: /blog/a and /café/menu. CPM is exact where Mediavine has
      // impressions (2.00 over 140), so Raptive's own CPM is left out.
      expect(both.totals?.revenue).toBe("2.4");
      expect(both.totals?.metrics).toMatchObject({
        cpm: "14.28571428571428571",
        auction_cpm: "2.5714285714285714",
        raptive_cpm_score: 80,
      });
      expect(both.totals?.approximate).not.toContain("cpm");
      const raptive = both.connectors.find((c) => c.id === rap)?.totals;
      expect(raptive?.metrics).toMatchObject({ cpm: "4", raptive_cpm_score: 80 });
      expect(raptive?.approximate).toContain("cpm");
      expect(raptive?.metrics).not.toHaveProperty("auction_cpm");
    } finally {
      await db.delete(schema.connectors).where(eq(schema.connectors.id, rap));
      await metricsOf("https://site.com/blog/a", {});
      await metricsOf("https://site.com/caf%C3%A9/menu", {});
    }
  });
});

// A GA4-style connector: totals days (2 to 8 November, one row per page and
// day, entry pages with visits) and raw days from an export (9 and 10 November).
describe.skipIf(!url)("the group dashboard on totals and mixed days", () => {
  let conn: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  const now = new Date("2026-11-11T12:00:00Z");
  const s = () => ({ db: conn.db, analytics });
  const days = (from: string, to: string) => ({ range: { from, to }, now });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    const { db } = conn;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-group-mixed-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC" })
      .returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: "UTC",
        currency: "USD",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays: [["2026-11-09", "2026-11-10"]] },
      },
      hostnames: ["site.com"],
    });
    const c = { connectorId: connector.id };
    for (const day of ["02", "03", "04", "05", "06", "07", "08"]) {
      const date = `2026-11-${day}`;
      const busy = day === "07";
      await db.insert(schema.totalsDays).values({
        ...c,
        date,
        visitors: busy ? 3 : 0,
        newVisitors: 0,
        visits: busy ? 3 : 0,
        engagedVisits: 0,
        pageviews: busy ? 5 : 0,
        events: 0,
        engagementSeconds: 0,
        visitSeconds: 0,
        keyEvents: 0,
        revenue: 0,
      });
      if (!busy) continue;
      const row = (kind: "page" | "entry_page", path: string, visits: number, views?: number) => ({
        ...c,
        date,
        kind,
        path,
        pageKey: path,
        visitors: visits,
        visits,
        ...(views === undefined ? {} : { pageviews: views }),
      });
      await db
        .insert(schema.totalsBreakdowns)
        .values([
          row("page", "/blog/a", 2, 3),
          row("page", "/docs", 1, 2),
          row("entry_page", "/blog/a", 2),
          row("entry_page", "/docs", 1),
        ]);
    }
    // Raw: one visit on 9 November, entering on /docs and reaching /blog/a.
    const start = new Date("2026-11-09T10:00:00Z");
    const batch: RawBatch = {
      visitors: [{ sourceVisitorId: "u1", firstSeenAt: start, lastSeenAt: start }],
      visits: [{ sourceVisitId: "v1", sourceVisitorId: "u1", startedAt: start, endedAt: start }],
      pageviews: ["/docs", "/blog/a"].map((path, i) => ({
        sourcePageviewId: `p${i}`,
        sourceVisitId: "v1",
        sourceVisitorId: "u1",
        viewedAt: new Date(start.getTime() + i * 60_000),
        hostname: "site.com",
        urlPath: path,
      })),
      events: [],
    };
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: connector.id,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: false, queryAllowlist: [] },
        },
        batch,
      ),
    );
    await markAllAnalytics(conn, connector.id);
    await refreshAnalytics(conn, connector.id, { dir });
    await createGroup(db, projectId, "Blog");
    await addRule(db, projectId, "Blog", "starts_with", "/blog");
    await addPages(db, projectId, "Blog", ["/blog/quiet"], "import");
  }, 120_000);

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  // The group's page rows on totals days: /blog/a only (3 views, 2 visits),
  // never /docs. /blog/quiet is listed, so the group test reads page_group_pages:
  // the page key must be the analytics row's, not the listed row's own.
  it("filters totals days' numbers and lists by group", async () => {
    const group = (not = false) => [
      { field: "group" as const, values: ["Blog"], ...(not ? { not } : {}) },
    ];
    const q = { projectId, ...days("2026-11-07", "2026-11-08") };
    const blog = await overview(s(), { ...q, filters: group() });
    expect(blog.current).toMatchObject({ pageviews: 3, visits: 2 });
    const site = await overview(s(), q);
    expect(site.current).toMatchObject({ pageviews: 5 });
    const pages = await top(s(), { ...q, by: "page", filters: group() });
    expect(pages.rows.map((r) => [r.value, r.pageviews])).toEqual([["/blog/a", 3]]);
    const rest = await top(s(), { ...q, by: "page", filters: group(true) });
    expect(rest.rows.map((r) => [r.value, r.pageviews])).toEqual([["/docs", 2]]);
    const groups = await top(s(), { ...q, by: "group" });
    expect(groups.rows.map((r) => r.pageviews)).toEqual([3]);
  });

  it("is exact on raw days", async () => {
    expect(
      await groupReach(s(), projectId, "Blog", days("2026-11-09", "2026-11-10")),
    ).toMatchObject({ visits: 1, startedInGroup: 0, cameFromOther: 1, exact: true });
  });

  it("adds totals days' entry pages to startedInGroup, and leaves the rest null", async () => {
    const reach = await groupReach(s(), projectId, "Blog", days("2026-11-07", "2026-11-10"));
    expect(reach).toMatchObject({
      visits: null,
      startedInGroup: 2,
      cameFromOther: null,
      exact: false,
    });
    expect(
      reach.meta.notes.some((n) => n.includes("2026-11-07 to 2026-11-08 are totals days")),
    ).toBe(true);
  });

  it("knows pages without views on totals days from their page rows", async () => {
    const none = await groupPages(s(), projectId, "Blog", {
      noViews: true,
      ...days("2026-11-07", "2026-11-08"),
    });
    expect(none.pages.map((p) => p.page)).toEqual(["/blog/quiet"]);
    const before = await groupPages(s(), projectId, "Blog", {
      noViews: true,
      ...days("2026-11-02", "2026-11-03"),
    });
    expect(before.pages.map((p) => p.page)).toEqual(["/blog/a", "/blog/quiet"]);
    const health = await groupHealth(s(), projectId, "Blog", days("2026-11-05", "2026-11-10"));
    expect(health.pages.total).toBe(2);
    expect(health.views).toEqual({ withViews: 1, withoutViews: 1 });
    expect(health.google).toBeNull();
    expect(health.bing).toBeNull();
  });
});

// range=all_time on the group dashboard starts where the stats answers start
// it, for every kind of connector: raw only (no export: its first pageview),
// an export (its first copied day), totals only (its first totals day with
// data) and mixed (totals, then days copied from an export). Each has a group
// page viewed only on its first day and one viewed on its last: all_time
// lists neither without views, and reach counts both visits.
describe.skipIf(!url)("the group dashboard over all time, on every kind of connector", () => {
  let conn: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  const now = new Date("2026-11-21T12:00:00Z");
  const s = () => ({ db: conn.db, analytics });
  const projects: Record<string, string> = {};
  const RULES1 = { hostnames: ["site.com"], lowercasePaths: false, queryAllowlist: [] };

  const raw = async (connectorId: string, views: [string, string][]) => {
    const batch: RawBatch = {
      visitors: views.map(([t], i) => ({
        sourceVisitorId: `u${i}`,
        firstSeenAt: new Date(t),
        lastSeenAt: new Date(t),
      })),
      visits: views.map(([t], i) => ({
        sourceVisitId: `v${i}`,
        sourceVisitorId: `u${i}`,
        startedAt: new Date(t),
        endedAt: new Date(t),
      })),
      pageviews: views.map(([t, path], i) => ({
        sourcePageviewId: `p${i}`,
        sourceVisitId: `v${i}`,
        sourceVisitorId: `u${i}`,
        viewedAt: new Date(t),
        hostname: "site.com",
        urlPath: path,
      })),
      events: [],
    };
    await conn.db.transaction((tx) => ingestBatch(tx, { connectorId, pageKeys: RULES1 }, batch));
  };
  const totals = async (
    connectorId: string,
    from: string,
    to: string,
    busy: [string, string][],
  ) => {
    const { db } = conn;
    for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); ) {
      const date = d.toISOString().slice(0, 10);
      const path = busy.find(([b]) => b === date)?.[1];
      const n = path ? 1 : 0;
      await db.insert(schema.totalsDays).values({
        connectorId,
        date,
        visitors: n,
        newVisitors: 0,
        visits: n,
        engagedVisits: 0,
        pageviews: n,
        events: 0,
        engagementSeconds: 0,
        visitSeconds: 0,
        keyEvents: 0,
        revenue: 0,
      });
      if (path)
        await db.insert(schema.totalsBreakdowns).values(
          (["page", "entry_page"] as const).map((kind) => ({
            connectorId,
            date,
            kind,
            path,
            pageKey: path,
            visitors: 1,
            visits: 1,
            ...(kind === "page" ? { pageviews: 1 } : {}),
          })),
        );
      d = new Date(d.getTime() + 86_400_000);
    }
  };
  const ga4 = (projectId: string, rawDays?: [string, string][]) =>
    addTestConnector(conn.db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: "UTC",
        currency: "USD",
        splitLimit: 0,
        ...(rawDays ? { bigQuery: { status: "ready", rawDays } } : {}),
      },
      hostnames: ["site.com"],
    });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    const { db } = conn;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-group-all-time-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    for (const name of ["raw", "export", "totals", "mixed"]) {
      const [p] = await db.insert(schema.projects).values({ name, timeZone: "UTC" }).returning();
      projects[name] = p?.id as string;
      await createGroup(db, p?.id as string, "Blog");
      await addRule(db, p?.id as string, "Blog", "starts_with", "/blog");
      await addPages(db, p?.id as string, "Blog", ["/blog/never"], "import");
    }
    const first: [string, string][] = [
      ["2026-10-01T09:00:00Z", "/blog/first"],
      ["2026-11-20T09:00:00Z", "/blog/last"],
    ];
    // Raw only (Umami): pageviews on 1 October and 20 November.
    const umami = await addTestConnector(db, projects.raw as string, {
      type: "umami",
      name: "Umami",
      hostnames: ["site.com"],
    });
    await raw(umami.id, first);
    // An export: every day copied, 1 October to today.
    const exported = await ga4(projects.export as string, [["2026-10-01", "2026-11-21"]]);
    await raw(exported.id, first);
    await markAllAnalytics(conn, exported.id);
    // Totals only: days from 28 September, the first with data 1 October.
    const totalsOnly = await ga4(projects.totals as string);
    await totals(totalsOnly.id, "2026-09-28", "2026-11-20", [
      ["2026-10-01", "/blog/first"],
      ["2026-11-20", "/blog/last"],
    ]);
    // Mixed: totals 1 October to 8 November, copied from the export after.
    const mixed = await ga4(projects.mixed as string, [["2026-11-09", "2026-11-21"]]);
    await totals(mixed.id, "2026-10-01", "2026-11-08", [["2026-10-01", "/blog/first"]]);
    await raw(mixed.id, [["2026-11-20T09:00:00Z", "/blog/last"]]);
    await markAllAnalytics(conn, mixed.id);
    await refreshAllAnalytics(conn, { dir });
  }, 120_000);

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  for (const kind of ["raw", "export", "totals", "mixed"])
    it(`starts all_time at the first data day on a ${kind} connector`, async () => {
      const projectId = projects[kind] as string;
      const q = { range: "all_time" as const, now };
      const all = { start: "2026-10-01", end: "2026-11-22" };
      const site = await overview(s(), { projectId, ...q });
      expect(site.meta.range).toMatchObject({ start: all.start, end: "2026-11-21" });
      expect(site.current.pageviews).toBe(2);
      const health = await groupHealth(s(), projectId, "Blog", q);
      expect(health.range).toEqual(all);
      expect(health.views).toEqual({ withViews: 2, withoutViews: 1 });
      const none = await groupPages(s(), projectId, "Blog", { noViews: true, ...q });
      expect(none.pages.map((p) => p.page)).toEqual(["/blog/never"]);
      expect(none.meta.range).toMatchObject({ start: all.start, end: "2026-11-21" });
      const reach = await groupReach(s(), projectId, "Blog", q);
      expect(reach.range).toEqual(all);
      expect(reach.startedInGroup).toBe(2);
    });
});
