// The shared cards (docs/api.md, "Cards"): which source the Quick
// glance numbers come from (the one asked for, else the primary; never
// another), never two sources added, the compared number from the same source;
// internal links, a group's backlinks and the groups list.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAllAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type PageviewRecord, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adsTotals } from "./ads.ts";
import { bingTotals } from "./bing.ts";
import {
  type AnalyticsAnswer,
  analyticsSourceOf,
  analyticsValues,
  glance,
  groupBacklinks,
  groupCards,
  groupLinks,
  linksCoverage,
  type ProjectConnector,
  pageLinks,
  seriesStep,
  siteBacklinks,
  siteLinks,
} from "./cards.ts";
import { compareParam, toolOverTime, toolOverview } from "./compare-tool.ts";
import { addRule, createGroup, groupHealth } from "./groups.ts";
import { gscTotals } from "./gsc.ts";
import { type Metrics, type Overview, overview } from "./stats.ts";

// ---------------------------------------------------------------------------
// The choice of source, on made-up answers
// ---------------------------------------------------------------------------

const conn = (id: string, type: string, primary = false): ProjectConnector => ({
  connectorId: id,
  type,
  name: `${type} site`,
  primary,
});

const metrics = (m: Partial<Metrics>): Metrics => ({
  visitors: null,
  visits: null,
  pageviews: null,
  pagesPerVisit: null,
  bounceRate: null,
  avgVisitDuration: null,
  events: null,
  engagedVisits: null,
  engagementRate: null,
  newVisitors: null,
  keyEvents: null,
  revenue: null,
  ...m,
});

const answer = (
  now: Partial<Metrics>,
  was?: Partial<Metrics>,
  extra: Partial<Overview["meta"]> = {},
): AnalyticsAnswer => {
  const current = metrics(now);
  const previous = was ? metrics(was) : undefined;
  const change: Record<string, number | null> = {};
  if (previous)
    for (const k of Object.keys(current) as (keyof Metrics)[]) {
      const a = current[k];
      const b = previous[k];
      change[k] = typeof a === "number" && typeof b === "number" && b ? ((a - b) / b) * 100 : null;
    }
  return {
    ok: {
      meta: {
        connector: { connectorId: "x", name: "x", primary: false },
        days: "raw",
        timeZone: "UTC",
        range: { start: "2026-11-01", end: "2026-11-30", from: "", to: "" },
        ...(previous
          ? { previous: { start: "2026-10-02", end: "2026-10-31", from: "", to: "" } }
          : {}),
        copy: {} as Overview["meta"]["copy"],
        countingWaiting: 0,
        ...extra,
      },
      current,
      ...(previous ? { previous, change } : {}),
    },
  };
};

describe("which source the Quick glance numbers come from", () => {
  const ga4 = conn("g", "ga4", true);
  const tag = conn("t", "pragnatics");
  const umami = conn("u", "umami");

  it("takes the asked source, else the primary (else the oldest), and nothing else", () => {
    const all = [conn("gsc", "gsc"), umami, ga4, tag, conn("ads", "mediavine")];
    expect(analyticsSourceOf(all)?.connectorId).toBe("g");
    expect(analyticsSourceOf(all, "u")?.connectorId).toBe("u");
    expect(analyticsSourceOf(all, "connector:t")?.connectorId).toBe("t");
    expect(analyticsSourceOf(all, "Umami Site")?.connectorId).toBe("u");
    expect(analyticsSourceOf([umami, tag])?.connectorId).toBe("u");
    expect(analyticsSourceOf([conn("gsc", "gsc")])).toBeNull();
    expect(() => analyticsSourceOf(all, "gsc")).toThrow(/No website analytics connector "gsc"/);
    expect(() => analyticsSourceOf(all, "nope")).toThrow(/No website analytics connector/);
  });

  it("takes every number from the source with its own compare", () => {
    const values = analyticsValues(
      umami,
      answer(
        { visitors: 10, visits: 12, pageviews: 30, bounceRate: 40, avgVisitDuration: 65 },
        { visitors: 5, visits: 6, pageviews: 15, bounceRate: 50, avgVisitDuration: 60 },
      ),
    );
    expect(values.visitors).toMatchObject({
      value: 10,
      previous: 5,
      change: 100,
      label: "Umami",
      sources: [{ connectorId: "u", type: "umami", name: "umami site" }],
    });
    expect(values.bounceRate).toMatchObject({ value: 40, label: "Umami" });
  });

  it("leaves a number the source can't give unknown, never another tool's, never 0", () => {
    const values = analyticsValues(ga4, answer({ visitors: 3, visits: 3, pageviews: 4 }));
    expect(values.visitors).toMatchObject({ value: 3, label: "GA4" });
    expect(values.avgVisitDuration).toMatchObject({
      value: null,
      previous: null,
      sources: [],
      label: null,
      reason: "GA4 gives no visit duration here.",
    });
  });

  it("gives no numbers when the source can't answer, never another tool's", () => {
    const why = "The counting copy is being built. Try again in a few minutes.";
    const values = analyticsValues(tag, { error: why });
    for (const m of ["visitors", "pageviews", "bounceRate", "avgVisitDuration"] as const)
      expect(values[m]).toMatchObject({ value: null, sources: [], reason: why });
  });

  it("says no visits when the source had none", () => {
    const values = analyticsValues(
      umami,
      answer({ visitors: 0, visits: 0, pageviews: 0, bounceRate: null, avgVisitDuration: null }),
    );
    expect(values.visitors).toMatchObject({ value: 0, label: "Umami" });
    expect(values.bounceRate).toMatchObject({
      value: null,
      label: "Umami",
      reason: "No visits in this range.",
    });
  });

  it("keeps visitors that are a range, marked not exact", () => {
    const values = analyticsValues(
      ga4,
      answer(
        { visitors: null, visitorsAtLeast: 90, visitorsAtMost: 140, visits: 150, pageviews: 400 },
        { visitors: 70, visits: 100, pageviews: 300 },
      ),
    );
    expect(values.visitors).toMatchObject({
      value: 90,
      atLeast: true,
      atMost: 140,
      previous: 70,
      // A lower bound is never compared with an exact number.
      change: null,
      label: "GA4",
    });
  });

  it("gives a source that started inside the range only its own days, with no note", () => {
    const values = analyticsValues(tag, {
      ...answer(
        { visitors: 40, visits: 50, pageviews: 90, bounceRate: 30, avgVisitDuration: 20 },
        { visitors: null, visits: null, pageviews: null },
        { previous: { start: "2026-10-02", end: "2026-10-31", from: "", to: "", noData: true } },
      ),
      firstDay: "2026-11-29",
    });
    for (const m of ["visitors", "pageviews", "bounceRate", "avgVisitDuration"] as const) {
      expect(values[m]).toMatchObject({
        label: "Pragnatics tag",
        days: { from: "2026-11-29", to: "2026-11-30" },
        previous: null,
        change: null,
      });
      expect(values[m].note).toBeUndefined();
    }
  });

  it("says what to connect without an analytics connector", () => {
    expect(analyticsValues(null, null).visitors).toMatchObject({
      value: null,
      reason:
        "Connect the Pragnatics tag, Umami or Google Analytics to see visitors and pageviews.",
    });
  });
});

describe("the sparkline's step", () => {
  it("is days up to 2 months, weeks up to a year, then months", () => {
    expect(seriesStep("2026-11-01", "2026-11-30")).toBe("day");
    expect(seriesStep("2026-09-01", "2026-11-30")).toBe("week");
    expect(seriesStep("2025-01-01", "2026-11-30")).toBe("month");
  });
});

// ---------------------------------------------------------------------------
// On a real database and counting copy
// ---------------------------------------------------------------------------

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("the cards on stored data", () => {
  let db: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let umamiId = "";
  let tagId = "";
  let blogId = "";
  let emptyId = "";
  const now = new Date("2026-11-21T12:00:00Z");
  const s = () => ({ db: db.db, analytics });
  const RULES = { hostnames: ["example.com"], lowercasePaths: false, queryAllowlist: [] };

  /** `n` visits of one pageview each to `path` on `day`. */
  const visits = (prefix: string, n: number, day: string, path: string): RawBatch => {
    const at = (i: number) => new Date(`${day}T10:${String(i % 60).padStart(2, "0")}:00Z`);
    const ids = Array.from({ length: n }, (_, i) => `${prefix}-${day}-${path}-${i}`);
    return {
      visitors: ids.map((id, i) => ({
        sourceVisitorId: id,
        firstSeenAt: at(i),
        lastSeenAt: at(i),
      })),
      visits: ids.map((id, i) => ({
        sourceVisitId: id,
        sourceVisitorId: id,
        startedAt: at(i),
        endedAt: at(i),
      })),
      pageviews: ids.map(
        (id, i): PageviewRecord => ({
          sourcePageviewId: id,
          sourceVisitId: id,
          sourceVisitorId: id,
          viewedAt: at(i),
          hostname: "example.com",
          urlPath: path,
        }),
      ),
      events: [],
    };
  };

  beforeAll(async () => {
    db = createDb(url as string, { max: 2 });
    dir = await mkdtemp(join(tmpdir(), "pragnatics-cards-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db.db);
    const [project] = await db.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC", breadcrumbLevels: [2] })
      .returning();
    projectId = project?.id as string;
    umamiId = (
      await addTestConnector(db.db, projectId, {
        name: "Umami",
        type: "umami",
        hostnames: RULES.hostnames,
      })
    ).id;
    tagId = (
      await addTestConnector(db.db, projectId, {
        name: "Tag",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    // Umami (primary): 3 visits to /blog/a this period, 2 the period before.
    // The tag: 5 and 4 (it counts the same people differently).
    const ingest = (connectorId: string, batch: RawBatch) =>
      db.db.transaction((tx) => ingestBatch(tx, { connectorId, pageKeys: RULES }, batch));
    await ingest(umamiId, visits("u", 3, "2026-11-10", "/blog/a"));
    await ingest(umamiId, visits("u", 2, "2026-10-10", "/blog/a"));
    await ingest(umamiId, visits("u", 1, "2026-11-12", "/docs"));
    // Data before the compared period, so both periods are wholly covered.
    await ingest(umamiId, visits("u", 1, "2026-09-01", "/docs"));
    await ingest(tagId, visits("t", 1, "2026-09-01", "/docs"));
    await ingest(tagId, visits("t", 5, "2026-11-10", "/blog/a"));
    await ingest(tagId, visits("t", 4, "2026-10-10", "/blog/a"));
    await refreshAllAnalytics(db, { dir });
    blogId = (await createGroup(db.db, projectId, "Blog")).id;
    await addRule(db.db, projectId, "Blog", "starts_with", "/blog");
    emptyId = (await createGroup(db.db, projectId, "Empty")).id;
    await addRule(db.db, projectId, "Empty", "starts_with", "/nothing");

    // The site reader's pages and links: /blog/a and /blog/b in the group; /blog/b has no links in.
    const page = (key: string, status: number) => ({
      projectId,
      pageKey: key,
      url: `https://example.com${key}`,
      inSitemap: true,
      readAt: now,
      linksReadAt: now,
      status,
    });
    await db.db
      .insert(schema.sitePages)
      .values([
        page("/", 200),
        page("/docs", 200),
        page("/blog/a", 200),
        page("/blog/b", 200),
        page("/old", 404),
      ]);
    await db.db.insert(schema.sitePages).values({
      projectId,
      pageKey: "/blog/unread",
      url: "https://example.com/blog/unread",
      inSitemap: true,
    });
    await db.db.insert(schema.siteLinks).values([
      { projectId, fromKey: "/", toKey: "/blog/a" },
      { projectId, fromKey: "/docs", toKey: "/blog/a" },
      { projectId, fromKey: "/blog/a", toKey: "/docs" },
      // A 404 page's old links don't count.
      { projectId, fromKey: "/old", toKey: "/blog/b" },
    ]);
  });
  afterAll(async () => {
    await db?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("takes a group's numbers from the primary with its own compare, never added to the tag's", async () => {
    const g = await glance(s(), {
      projectId,
      scope: { group: "Blog" },
      range: "last_30_days",
      compare: "previous",
      now,
    });
    expect(g.scope).toEqual({ group: { id: blogId, name: "Blog" } });
    expect(g.primary).toEqual({ connectorId: umamiId, type: "umami", name: "Umami" });
    expect(g.metrics.visitors).toMatchObject({
      value: 3,
      previous: 2,
      change: 50,
      label: "Umami",
      sources: [{ connectorId: umamiId }],
    });
    expect(g.metrics.pageviews).toMatchObject({ value: 3, previous: 2 });
    expect(g.metrics.bounceRate).toMatchObject({ value: 100, label: "Umami" });
    // No search or ad connector: null, with what to connect.
    expect(g.metrics.searchClicks).toMatchObject({ value: null, sources: [] });
    expect(g.metrics.searchClicks.reason).toMatch(/Connect Google Search Console or Bing/);
    expect(g.metrics.revenue).toMatchObject({ value: null, currency: null });
  });

  it("answers one page the same way", async () => {
    const g = await glance(s(), {
      projectId,
      scope: { page: "/blog/a" },
      range: "last_30_days",
      now,
    });
    expect(g.scope).toEqual({ page: "/blog/a" });
    expect(g.metrics.visitors).toMatchObject({
      value: 3,
      previous: null,
      change: null,
      label: "Umami",
    });
  });

  /**
   * Umami's copy as a sync leaves it: caught up, everything before `until`
   * copied (default: now, a current copy). Undone after `run`.
   */
  const umamiCopied = async (run: () => Promise<void>, until = now) => {
    await db.db.insert(schema.syncRuns).values({
      connectorId: umamiId,
      trigger: "schedule",
      status: "success",
      finishedAt: until,
      stats: { dataCaughtUp: true },
    });
    await db.db
      .insert(schema.syncState)
      .values({ connectorId: umamiId, stream: "data", cursor: until, updatedAt: until });
    try {
      await run();
    } finally {
      await db.db.delete(schema.syncRuns).where(sql`connector_id = ${umamiId}`);
      await db.db.delete(schema.syncState).where(sql`connector_id = ${umamiId}`);
    }
  };

  it("compares each number with the same days counted by another tool (compare=connector:ID)", () =>
    umamiCopied(async () => {
      const g = await glance(s(), {
        projectId,
        scope: { site: true },
        range: "last_30_days",
        compare: "none",
        compareWith: tagId,
        now,
      });
      // Umami's own site numbers, the tag's for the same days beside them, never added.
      expect(g.metrics.visitors).toMatchObject({
        value: 4,
        previous: 5,
        change: -20,
        label: "Umami",
        previousLabel: "Pragnatics tag",
        previousSource: { connectorId: tagId, type: "pragnatics", name: "Tag" },
      });
      expect(g.metrics.visitors.previousDays).toEqual(g.metrics.visitors.days);
      expect(g.metrics.pageviews).toMatchObject({
        value: 4,
        previous: 5,
        previousLabel: "Pragnatics tag",
      });
      // Search and revenue aren't compared with a tool.
      expect(g.metrics.searchClicks.previous).toBeNull();
    }));

  it("gives no compared number from the tool a number already comes from", async () => {
    const g = await glance(s(), {
      projectId,
      scope: { site: true },
      range: "last_30_days",
      compare: "none",
      compareWith: umamiId,
      now,
    });
    expect(g.metrics.visitors).toMatchObject({ value: 4, previous: null, change: null });
    expect(g.metrics.visitors.previousLabel).toBeUndefined();
  });

  it("gives no compared number when the number's own source starts inside the range", () =>
    umamiCopied(async () => {
      const g = await glance(s(), {
        projectId,
        scope: { site: true },
        from: "2026-08-20",
        to: "2026-11-20",
        compare: "none",
        compareWith: tagId,
        now,
      });
      // Umami's number starts at its first data day (1 Sep): part of the range, so nothing to compare.
      expect(g.metrics.visitors).toMatchObject({
        value: 7,
        previous: null,
        change: null,
        previousLabel: "Pragnatics tag",
      });
      expect(g.metrics.visitors.days?.from).toBe("2026-09-01");
    }));

  it("gives no compared number when either tool's data stops before the range ends", async () => {
    const ask = {
      projectId,
      scope: { site: true } as const,
      range: "last_30_days" as const,
      compare: "none" as const,
      now,
    };
    // Umami's copy stalled two days ago: Umami against the tag, and the tag against Umami.
    await umamiCopied(async () => {
      const g = await glance(s(), { ...ask, compareWith: tagId });
      expect(g.metrics.visitors).toMatchObject({ value: 4, previous: null, change: null });
      const o = await toolOverview(s(), {
        projectId,
        connector: tagId,
        range: "last_30_days",
        compareWith: umamiId,
        now,
      });
      expect(o.current.pageviews).toBe(5);
      expect(o.previous?.pageviews).toBeNull();
      expect(o.change?.pageviews).toBeNull();
      expect(o.meta.previous?.noData).toBe(true);
      // The chart keeps Umami's days before its copy stopped, the days after are gaps.
      const t = await toolOverTime(s(), {
        projectId,
        connector: tagId,
        range: "last_30_days",
        compareWith: umamiId,
        step: "day",
        now,
      });
      const at = (day: string) => t.points.find((p) => p.time.startsWith(day))?.previous;
      expect(at("2026-11-12")?.pageviews).toBe(1);
      expect(at("2026-11-19")?.pageviews).toBeNull();
      expect(at("2026-11-20")?.pageviews).toBeNull();
    }, new Date("2026-11-19T00:00:00Z"));
  });

  it("refuses a tool that isn't a website analytics connector of the project", async () => {
    await expect(
      glance(s(), { projectId, scope: { site: true }, compareWith: "nope", now }),
    ).rejects.toThrow(/No website analytics connector "nope"/);
  });

  it("answers overview and over-time compared with another tool, step by step", () =>
    umamiCopied(async () => {
      const q = {
        projectId,
        connector: umamiId,
        range: "last_30_days" as const,
        compareWith: tagId,
        now,
      };
      const o = await toolOverview(s(), q);
      expect(o.current).toMatchObject({ visitors: 4, pageviews: 4 });
      expect(o.previous).toMatchObject({ visitors: 5, pageviews: 5 });
      expect(o.change?.pageviews).toBe(-20);
      // The window the tag counted: the same instants as Umami's.
      expect(o.meta.previous).toMatchObject({
        start: o.meta.range.start,
        end: o.meta.range.end,
        from: o.meta.range.from,
        to: o.meta.range.to,
        connector: { connectorId: tagId, type: "pragnatics", name: "Tag" },
      });
      expect(o.meta.previous?.noData).toBeUndefined();
      const t = await toolOverTime(s(), { ...q, step: "day" });
      const day = t.points.find((p) => p.time.startsWith("2026-11-10"));
      expect(day).toMatchObject({
        previousTime: day?.time,
        current: { pageviews: 3 },
        previous: { pageviews: 5 },
      });
      // The same tool as the asked one: as compare=none.
      const same = await toolOverview(s(), { ...q, compareWith: umamiId });
      expect(same.previous).toBeUndefined();
      expect(same.meta.previous).toBeUndefined();
    }));

  it("marks the tool's totals unknown, and its steps before its first data as gaps", () =>
    umamiCopied(async () => {
      const q = {
        projectId,
        connector: umamiId,
        range: { from: "2026-08-25", to: "2026-09-05" },
        compareWith: tagId,
        now,
      };
      const o = await toolOverview(s(), q);
      expect(o.meta.previous?.noData).toBe(true);
      expect(o.previous?.pageviews).toBeNull();
      expect(o.change?.pageviews).toBeNull();
      const t = await toolOverTime(s(), { ...q, step: "day" });
      expect(t.points.find((p) => p.time.startsWith("2026-08-26"))?.previous?.pageviews).toBeNull();
      // The tag's first day started partway through: not all of it, a gap too.
      const at = (day: string) => t.points.find((p) => p.time.startsWith(day))?.previous;
      expect(at("2026-09-01")?.pageviews).toBeNull();
      expect(at("2026-09-02")?.pageviews).toBe(0);
    }));
  it("says how much of the site is read for links, and counts a page's links in", async () => {
    expect(await linksCoverage(db.db, projectId)).toMatchObject({
      state: "reading",
      pages: 6,
      read: 5,
    });
    expect((await linksCoverage(db.db, projectId)).note).toMatch(
      /^Still reading your site \(5 of 6 pages/,
    );
    const a = await pageLinks(db.db, { projectId, page: "/blog/a" });
    expect(a).toMatchObject({ linkingPages: 2, linksOut: 1 });
    expect(a.top.map((t) => t.pageKey).sort()).toEqual(["/", "/docs"]);
    const b = await pageLinks(db.db, { projectId, page: "/blog/b" });
    expect(b).toMatchObject({ linkingPages: 0, linksOut: 0, top: [] });
  });

  it("says links are off only when the site can't be read", async () => {
    const make = async (name: string, type: "website" | "github" = "website") => {
      const [p] = await db.db.insert(schema.projects).values({ name, type }).returning();
      return p?.id as string;
    };
    // A website with a domain, not read yet: reading, without breadcrumb levels.
    const fresh = await make("Fresh site");
    await addTestConnector(db.db, fresh, {
      name: "Fresh Umami",
      type: "umami",
      hostnames: ["example.org"],
    });
    expect(await linksCoverage(db.db, fresh)).toMatchObject({ state: "reading", pages: 0 });
    // Its sitemap read ended with no pages: off, with why.
    await db.db.insert(schema.siteReaderState).values({ projectId: fresh, sitemapsReadAt: now });
    const empty = await linksCoverage(db.db, fresh);
    expect(empty.state).toBe("off");
    expect(empty.note).toMatch(/found no pages in this site's sitemap/);
    // No domain: off.
    const bare = await make("No domain");
    await addTestConnector(db.db, bare, { name: "Bare Umami", type: "umami" });
    const noDomain = await linksCoverage(db.db, bare);
    expect(noDomain.state).toBe("off");
    expect(noDomain.note).toMatch(/no domain set/);
    // Not a website.
    expect((await linksCoverage(db.db, await make("Repo", "github"))).state).toBe("off");
  });

  it("finds a group's pages without links in (orphans)", async () => {
    const g = await groupLinks(db.db, { projectId, group: blogId });
    // /blog/unread counts as one of the group's pages, but isn't called an orphan.
    expect(g).toMatchObject({
      pages: 3,
      withLinksIn: 1,
      orphans: { count: 1, pages: [{ pageKey: "/blog/b", url: "https://example.com/blog/b" }] },
      linksWithin: 0,
      linksToSite: 1,
    });
  });

  it("says plainly when Bing isn't connected or has no backlinks, and sums a group's", async () => {
    expect((await groupBacklinks(db.db, { projectId, group: "Blog" })).reason).toMatch(
      /^Connect Bing/,
    );
    const bing = await addTestConnector(db.db, projectId, { name: "Bing", type: "bing" });
    const none = await groupBacklinks(db.db, { projectId, group: "Blog" });
    expect(none).toMatchObject({ label: "Bing", links: null, sites: null });
    expect(none.reason).toMatch(/^Bing hasn't reported any backlinks/);
    const link = (page: string, from: string, day: string, gone = false) => ({
      connectorId: bing.id,
      page: `https://example.com${page}`,
      pageKey: page,
      sourceUrl: from,
      day,
      gone,
    });
    await db.db.insert(schema.bingBacklinks).values([
      link("/blog/a", "https://news.example.org/1", "2026-11-01"),
      link("/blog/a", "https://news.example.org/2", "2026-11-01"),
      link("/blog/b", "https://www.blog.example.net/x", "2026-11-01"),
      // Gone in its newest answer: not counted.
      link("/blog/b", "https://old.example.net/y", "2026-11-01"),
      link("/blog/b", "https://old.example.net/y", "2026-11-08", true),
      // Not in the group.
      link("/docs", "https://news.example.org/3", "2026-11-01"),
    ]);
    const g = await groupBacklinks(db.db, { projectId, group: "Blog" });
    expect(g).toMatchObject({
      label: "Bing",
      source: { connectorId: bing.id, type: "bing" },
      links: 3,
      sites: 2,
      topSites: [
        { domain: "news.example.org", links: 2 },
        { domain: "blog.example.net", links: 1 },
      ],
      topPages: [
        { pageKey: "/blog/a", links: 2, sites: 1 },
        { pageKey: "/blog/b", links: 1, sites: 1 },
      ],
    });
    await db.db.execute(sql`delete from project_connectors where connector_id = ${bing.id}`);
  });

  it("adds the site reader's own check to a group's health", async () => {
    const h = await groupHealth(s(), projectId, "Blog", { range: "last_30_days", now });
    // The group's pages with traffic or listed: /blog/a (traffic). Read 200.
    expect(h.site).toMatchObject({ ok: 1, redirects: 0, notFound: 0, errors: 0, blocked: 0 });
    expect(h.site?.notRead).toBe(h.pages.total - 1);
  });

  it("counts a group's page whose last reads failed as an error, as the site's page does", async () => {
    // /blog/a's last reads failed (the site was down): its kept 200 is not "ok".
    await db.db.execute(
      sql`update site_pages set read_failures = 2 where project_id = ${projectId} and page_key = '/blog/a'`,
    );
    try {
      const h = await groupHealth(s(), projectId, "Blog", { range: "last_30_days", now });
      expect(h.site).toMatchObject({ ok: 0, redirects: 0, notFound: 0, errors: 1, blocked: 0 });
      const site = h.site as NonNullable<typeof h.site>;
      expect(
        site.ok + site.redirects + site.notFound + site.errors + site.blocked + site.notRead,
      ).toBe(h.pages.total);
    } finally {
      await db.db.execute(
        sql`update site_pages set read_failures = 0 where project_id = ${projectId} and page_key = '/blog/a'`,
      );
    }
  });

  it("answers every group's card at once, from one source, with its series", async () => {
    const list = await groupCards(s(), {
      projectId,
      range: "last_30_days",
      compare: "previous",
      now,
      pages: new Map([[blogId, 1]]),
    });
    expect(list).toMatchObject({
      total: 2,
      more: false,
      source: { connectorId: umamiId, type: "umami" },
      step: "day",
    });
    const blog = list.groups.find((g) => g.id === blogId);
    expect(blog).toMatchObject({
      name: "Blog",
      pages: 1,
      visitors: { value: 3, previous: 2, change: 50, label: "Umami" },
      revenue: null,
    });
    expect(blog?.series).toHaveLength(30);
    expect(blog?.series.reduce((n, p) => n + (p.visitors ?? 0), 0)).toBe(3);
    // Today, still going on, is the one incomplete step; finished days leave it out.
    expect(blog?.series.at(-1)?.incomplete).toBe(true);
    expect(blog?.series.slice(0, -1).some((p) => "incomplete" in p)).toBe(false);
    const past = await groupCards(s(), { projectId, range: "last_month", now });
    for (const g of past.groups) expect(g.series.some((p) => "incomplete" in p)).toBe(false);
    // No search engine connected: no search clicks on the card.
    expect(blog?.searchClicks).toBeNull();
    const none = list.groups.find((g) => g.id === emptyId);
    expect(none?.visitors).toMatchObject({ value: 0, previous: 0, change: null, label: "Umami" });
    // Paged by name.
    const first = await groupCards(s(), { projectId, limit: 1, now });
    expect(first).toMatchObject({ more: true, total: 2 });
    expect(first.groups.map((g) => g.name)).toEqual(["Blog"]);
    // All time has no days before it: nothing is compared, whatever is asked.
    for (const compare of ["previous", "year"] as const) {
      const all = await groupCards(s(), { projectId, range: "all_time", compare, now });
      for (const g of all.groups) expect(g.visitors?.previous ?? null).toBeNull();
      const tiles = await glance(s(), {
        projectId,
        scope: { site: true },
        range: "all_time",
        compare,
        now,
      });
      expect(JSON.stringify(tiles)).not.toMatch(/to compare with/);
    }
  });

  it("adds Google's and Bing's clicks (labelled), and takes the position from Google alone", async () => {
    const gsc = await addTestConnector(db.db, projectId, {
      type: "gsc",
      name: "SC",
      config: { siteUrl: "https://example.com/" },
    });
    const date = "2026-11-19";
    await db.db.insert(schema.gscDaily).values({
      connectorId: gsc.id,
      searchType: "web",
      date,
      clicks: 20,
      impressions: 200,
      position: 4,
    });
    await db.db
      .insert(schema.gscDayState)
      .values({ connectorId: gsc.id, searchType: "web", date, state: "final", hiddenClicks: 0 });
    await db.db.insert(schema.gscPages).values({
      connectorId: gsc.id,
      searchType: "web",
      date,
      page: "https://example.com/blog/a",
      pageKey: "/blog/a",
      clicks: 5,
      impressions: 50,
      position: 3,
    });
    const bing = await addTestConnector(db.db, projectId, {
      type: "bing",
      name: "Bing 2",
      config: { siteUrl: "https://example.com/" },
    });
    await db.db.insert(schema.bingDaily).values([
      { connectorId: bing.id, day: "2026-11-01", clicks: 10, impressions: 100 },
      { connectorId: bing.id, day: "2026-11-19", clicks: 10, impressions: 100 },
    ]);
    await db.db.insert(schema.bingPages).values({
      connectorId: bing.id,
      week: "2026-11-13",
      page: "https://example.com/blog/a",
      pageKey: "/blog/a",
      clicks: 2,
      impressions: 20,
      position: 8,
    });
    try {
      const g = await glance(s(), {
        projectId,
        scope: { group: blogId },
        range: "last_30_days",
        now,
      });
      expect(g.metrics.searchClicks).toMatchObject({
        value: 7,
        label: "Google + Bing",
        parts: [
          { source: "google", value: 5 },
          { source: "bing", value: 2 },
        ],
      });
      expect(g.metrics.searchClicks.sources.map((x) => x.type)).toEqual(["gsc", "bing"]);
      // Never an average of the two engines' positions.
      expect(g.metrics.position).toMatchObject({
        value: 3,
        label: "Google",
        sources: [{ type: "gsc" }],
      });
    } finally {
      await db.db.execute(
        sql`delete from project_connectors where connector_id in (${gsc.id}::uuid, ${bing.id}::uuid)`,
      );
    }
  });

  // -------------------------------------------------------------------------
  // Exact or honest: bounds, unknown parts, unequal periods (review findings)
  // -------------------------------------------------------------------------

  /** A website project with one group "All" (every page) or "Blog" (/blog), and nothing else. */
  const project = async (name: string) => {
    const [p] = await db.db.insert(schema.projects).values({ name, timeZone: "UTC" }).returning();
    const id = p?.id as string;
    await createGroup(db.db, id, "All");
    await addRule(db.db, id, "All", "starts_with", "/");
    await createGroup(db.db, id, "Blog");
    await addRule(db.db, id, "Blog", "starts_with", "/blog");
    return id;
  };

  /** A Search Console connector with one page row a day for /blog/a (and site rows). */
  const googleDays = async (
    id: string,
    days: { date: string; clicks: number; cap?: boolean }[],
  ) => {
    const gsc = await addTestConnector(db.db, id, {
      type: "gsc",
      name: "SC",
      config: { siteUrl: "https://example.com/" },
    });
    for (const d of days) {
      await db.db.insert(schema.gscDaily).values({
        connectorId: gsc.id,
        searchType: "web",
        date: d.date,
        clicks: d.clicks,
        impressions: d.clicks * 10,
        position: 4,
      });
      await db.db.insert(schema.gscDayState).values({
        connectorId: gsc.id,
        searchType: "web",
        date: d.date,
        state: "final",
        hiddenClicks: 0,
        rowCap: d.cap ? ["page"] : [],
      });
      await db.db.insert(schema.gscPages).values({
        connectorId: gsc.id,
        searchType: "web",
        date: d.date,
        page: "https://example.com/blog/a",
        pageKey: "/blog/a",
        clicks: d.clicks,
        impressions: d.clicks * 10,
        position: 3,
      });
    }
    return gsc.id;
  };

  it("keeps Google's at-least clicks a lower bound, never compared", async () => {
    const id = await project("Google at least");
    const gscId = await googleDays(id, [
      { date: "2026-09-01", clicks: 1 },
      { date: "2026-10-15", clicks: 2 },
      // Google's row limit cut the page rows this day: the pages' clicks are at least these.
      { date: "2026-11-19", clicks: 5, cap: true },
    ]);
    const ask = () =>
      glance(s(), {
        projectId: id,
        scope: { group: "Blog" },
        range: "last_30_days",
        compare: "previous",
        now,
      });
    const capped = (await ask()).metrics.searchClicks;
    expect(capped).toMatchObject({ value: 5, previous: 2, atLeast: true, change: null });
    expect(capped.previousAtLeast).toBeUndefined();
    expect(capped.parts[0]).toMatchObject({ source: "google", value: 5, atLeast: true });
    expect(capped.note).toMatch(/^Google left some pages out of its reports/);
    // The bound on the compared side instead: still no change.
    await db.db.execute(sql`update gsc_day_state set row_cap = case date
      when '2026-10-15' then '{page}'::text[] else '{}'::text[] end where connector_id = ${gscId}`);
    const before = (await ask()).metrics.searchClicks;
    expect(before).toMatchObject({ value: 5, previous: 2, previousAtLeast: true, change: null });
    expect(before.atLeast).toBeUndefined();
    expect(before.note).toMatch(/earlier period's reports, so no change is shown/);
  });

  /** A Bing connector with site days and its weekly top 100 rows (week ending Friday `week`). */
  const bingWeeks = async (id: string, rows: { week: string; page: string; clicks: number }[]) => {
    const bing = await addTestConnector(db.db, id, {
      type: "bing",
      name: "Bing",
      config: { siteUrl: "https://example.com/" },
    });
    await db.db.insert(schema.bingDaily).values(
      ["2026-09-01", "2026-10-01", "2026-11-01", "2026-11-19"].map((day) => ({
        connectorId: bing.id,
        day,
        clicks: 10,
        impressions: 100,
      })),
    );
    await db.db.insert(schema.bingPages).values(
      rows.map((r) => ({
        connectorId: bing.id,
        week: r.week,
        page: `https://example.com${r.page}`,
        pageKey: r.page,
        clicks: r.clicks,
        impressions: r.clicks * 10,
        position: 8,
      })),
    );
    return bing.id;
  };

  it("keeps Bing's unknown clicks unknown, never 0, in the sum and in the compared period", async () => {
    // Bing only: no group page in its weekly top 100 (another page is).
    const bingOnly = await project("Bing unknown");
    await bingWeeks(bingOnly, [{ week: "2026-11-13", page: "/docs", clicks: 4 }]);
    const alone = (
      await glance(s(), {
        projectId: bingOnly,
        scope: { group: "Blog" },
        range: "last_30_days",
        now,
      })
    ).metrics.searchClicks;
    expect(alone).toMatchObject({ value: null, label: null });
    expect(alone.reason).toMatch(/^None of these pages was in Bing's top 100 pages/);
    expect(alone.parts).toMatchObject([{ source: "bing", value: null }]);

    // Google + Bing: the sum is Google's, labelled so, with Bing's part unknown.
    const both = await project("Google and unknown Bing");
    await googleDays(both, [
      { date: "2026-09-01", clicks: 1 },
      { date: "2026-11-19", clicks: 5 },
    ]);
    await bingWeeks(both, [{ week: "2026-11-13", page: "/docs", clicks: 4 }]);
    const sum = (
      await glance(s(), { projectId: both, scope: { group: "Blog" }, range: "last_30_days", now })
    ).metrics.searchClicks;
    expect(sum).toMatchObject({ value: 5, label: "Google", sources: [{ type: "gsc" }] });
    expect(sum.parts).toMatchObject([
      { source: "google", value: 5 },
      { source: "bing", value: null, previous: null },
    ]);
    expect(sum.parts[1]?.reason).toMatch(/^None of these pages was in Bing's top 100/);
    expect(sum.note).toMatch(/These are Google's clicks only\.$/);

    // Bing has the group's page now but not in the compared weeks: previous unknown, not 0.
    const earlier = await project("Bing earlier unknown");
    await bingWeeks(earlier, [
      { week: "2026-11-13", page: "/blog/a", clicks: 2 },
      { week: "2026-10-16", page: "/docs", clicks: 4 },
    ]);
    const was = (
      await glance(s(), {
        projectId: earlier,
        scope: { group: "Blog" },
        range: "last_30_days",
        compare: "previous",
        now,
      })
    ).metrics.searchClicks;
    expect(was).toMatchObject({ value: 2, previous: null, change: null, label: "Bing" });
    expect(was.parts[0]).toMatchObject({ source: "bing", value: 2, previous: null });
  });

  /** Mediavine-like networks with page rows (every day's page list complete). */
  const networks = async (id: string, names: string[]) => {
    const made: Record<string, string> = {};
    for (const name of names)
      made[name] = (
        await addTestConnector(db.db, id, { type: "mediavine", name, config: { siteId: name } })
      ).id;
    return made;
  };
  const adDays = async (
    connectorId: string,
    rows: { date: string; revenue: string; currency?: string }[],
  ) => {
    await db.db.insert(schema.adDaily).values(
      rows.map((r) => ({
        connectorId,
        date: r.date,
        currency: r.currency ?? "USD",
        revenue: r.revenue,
        impressions: null,
        clicks: null,
        pageviews: 100,
      })),
    );
    await db.db
      .insert(schema.adDayState)
      .values(
        rows.map((r) => ({ connectorId, date: r.date, state: "final" as const, pages: true })),
      );
    await db.db.insert(schema.adPages).values(
      rows.map((r) => ({
        connectorId,
        date: r.date,
        page: "/blog/a",
        pageKey: "/blog/a",
        currency: r.currency ?? "USD",
        revenue: r.revenue,
        impressions: null,
        clicks: null,
        pageviews: 0,
      })),
    );
  };
  const revenueOf = (projectId: string) =>
    glance(s(), {
      projectId,
      scope: { group: "All" },
      from: "2026-11-18",
      to: "2026-11-20",
      compare: "previous",
      now,
    }).then((g) => g.metrics);

  it("doesn't compare revenue when the two periods have data for different numbers of days", async () => {
    const id = await project("Revenue partial");
    const { MV } = await networks(id, ["MV"]);
    // One earlier day (the network's first) against three now.
    await adDays(MV as string, [
      { date: "2026-11-17", revenue: "1" },
      { date: "2026-11-18", revenue: "1" },
      { date: "2026-11-19", revenue: "1" },
      { date: "2026-11-20", revenue: "1" },
    ]);
    const m = await revenueOf(id);
    expect(m.revenue).toMatchObject({
      value: "3",
      previous: "1",
      change: null,
      label: "Mediavine",
    });
    expect(m.revenue.note).toMatch(/^Revenue isn't compared: the ad networks have data for 3 days/);
    expect(m.rpm.change).toBeNull();
  });

  it("compares revenue only from the same networks the label names", async () => {
    const id = await project("Revenue networks");
    const { A, B } = await networks(id, ["A", "B"]);
    await adDays(
      A as string,
      ["15", "16", "17", "18", "19", "20"].map((d) => ({ date: `2026-11-${d}`, revenue: "1" })),
    );
    // B had revenue only in the compared period.
    await adDays(B as string, [{ date: "2026-11-16", revenue: "5" }]);
    const m = await revenueOf(id);
    expect(m.revenue).toMatchObject({
      value: "3",
      previous: null,
      change: null,
      label: "Mediavine",
      sources: [{ connectorId: A }],
    });
    expect(m.revenue.note).toMatch(/^Different ad networks had revenue in the earlier period/);
    expect(m.rpm).toMatchObject({ previous: null, change: null });
    // The same networks in both periods: compared.
    await adDays(B as string, [{ date: "2026-11-19", revenue: "5" }]);
    const same = await revenueOf(id);
    expect(same.revenue).toMatchObject({
      value: "8",
      previous: "8",
      change: 0,
      label: "2 networks",
    });
  });

  it("says revenue in more than one currency isn't added up, never 'no revenue'", async () => {
    const id = await project("Revenue currencies");
    const { USD, EUR } = await networks(id, ["USD", "EUR"]);
    await adDays(USD as string, [{ date: "2026-11-19", revenue: "3" }]);
    await adDays(EUR as string, [{ date: "2026-11-19", revenue: "2", currency: "EUR" }]);
    const m = await revenueOf(id);
    expect(m.revenue).toMatchObject({
      value: null,
      currency: null,
      reason: "Revenue comes in more than one currency, so it isn't added up.",
    });
    expect(m.rpm.reason).toBe("Revenue comes in more than one currency, so it isn't added up.");
  });

  it("gives no RPM when the site's pageviews start partway through the range", async () => {
    const id = await project("RPM late primary");
    const primary = (
      await addTestConnector(db.db, id, { name: "U", type: "umami", hostnames: RULES.hostnames })
    ).id;
    // The primary's first pageviews are on 19 Nov: 2 that day, 2 on 20 Nov.
    for (const day of ["2026-11-19", "2026-11-20"])
      await db.db.transaction((tx) =>
        ingestBatch(tx, { connectorId: primary, pageKeys: RULES }, visits("r", 2, day, "/blog/a")),
      );
    await refreshAllAnalytics(db, { dir });
    const { MV } = await networks(id, ["MV"]);
    await adDays(
      MV as string,
      ["15", "16", "17", "18", "19", "20"].map((d) => ({ date: `2026-11-${d}`, revenue: "1" })),
    );
    // 18–20 Nov: 3 of revenue over only 19–20 Nov's 4 pageviews would be a wrong RPM.
    const before = await revenueOf(id);
    expect(before.revenue).toMatchObject({ value: "3" });
    expect(before.rpm).toMatchObject({
      value: null,
      change: null,
      reason: "Your site's pageviews start partway through this range, so RPM can't be worked out.",
    });
    const site = await glance(s(), {
      projectId: id,
      scope: { site: true },
      from: "2026-11-18",
      to: "2026-11-20",
      now,
    });
    expect(site.metrics.rpm.value).toBeNull();
    // 19–20 Nov: covered, 2 over 4 pageviews; the compared 17–18 Nov is not.
    const ask = { projectId: id, from: "2026-11-19", to: "2026-11-20", now };
    const covered = (await glance(s(), { ...ask, scope: { group: "All" } })).metrics;
    expect(covered.rpm.value).toBe("500.00");
    const compared = (await glance(s(), { ...ask, scope: { group: "All" }, compare: "previous" }))
      .metrics;
    expect(compared.revenue).toMatchObject({ value: "2", previous: "2", change: 0 });
    expect(compared.rpm).toMatchObject({ value: "500.00", previous: null, change: null });
    expect(compared.rpm.note).toMatch(
      /RPM isn't compared: your site's pageviews don't cover the earlier period\.$/,
    );
  });

  it("says links are incomplete when a page's links couldn't all be kept", async () => {
    const id = await project("Links left out");
    await addTestConnector(db.db, id, { name: "U", type: "umami", hostnames: ["example.net"] });
    const page = (key: string, leftOut: number) => ({
      projectId: id,
      pageKey: key,
      url: `https://example.net${key}`,
      inSitemap: true,
      readAt: now,
      linksReadAt: now,
      status: 200,
      linksLeftOut: leftOut,
    });
    await db.db.insert(schema.sitePages).values([page("/", 1), page("/docs", 0)]);
    const c = await linksCoverage(db.db, id);
    expect(c).toMatchObject({ state: "partial", pages: 2, read: 2, leftOut: 1 });
    expect(c.note).toMatch(/^On 1 page Pragnatics couldn't keep every link/);
    await db.db.execute(sql`update site_pages set links_left_out = 0 where project_id = ${id}`);
    expect(await linksCoverage(db.db, id)).toMatchObject({ state: "done", leftOut: 0, note: null });
  });

  it("gives a source that started inside the range only its own days", async () => {
    const id = await project("Started late");
    const late = (
      await addTestConnector(db.db, id, { name: "Late", type: "umami", hostnames: RULES.hostnames })
    ).id;
    await db.db.transaction((tx) =>
      ingestBatch(
        tx,
        { connectorId: late, pageKeys: RULES },
        visits("l", 2, "2026-11-15", "/blog/a"),
      ),
    );
    await refreshAllAnalytics(db, { dir });
    const g = await glance(s(), {
      projectId: id,
      scope: { group: "Blog" },
      range: "last_30_days",
      now,
    });
    expect(g.metrics.visitors).toMatchObject({ value: 2, days: { from: "2026-11-15" } });
    expect(g.metrics.visitors.note).toBeUndefined();
  });

  it("never takes another tool's numbers when the source has none; another only when asked", async () => {
    // The primary (GA4) can't answer; the tag started on 15 Nov; Umami
    // covers the whole 1–20 Nov range.
    const id = await project("Groups coverage");
    const ga4 = (
      await addTestConnector(db.db, id, { name: "G", type: "ga4", hostnames: RULES.hostnames })
    ).id;
    const tag = (
      await addTestConnector(db.db, id, {
        name: "T",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    const umami = (
      await addTestConnector(db.db, id, { name: "U", type: "umami", hostnames: RULES.hostnames })
    ).id;
    const ingest = (connectorId: string, batch: RawBatch) =>
      db.db.transaction((tx) => ingestBatch(tx, { connectorId, pageKeys: RULES }, batch));
    await ingest(tag, visits("t", 2, "2026-11-15", "/blog/a"));
    await ingest(umami, visits("u", 1, "2026-10-01", "/docs"));
    await ingest(umami, visits("u", 6, "2026-11-05", "/blog/a"));
    await refreshAllAnalytics(db, { dir });
    // The primary's counting copy isn't ready: it can't answer.
    await rm(join(dir, ga4, "manifest.json"), { force: true });
    const days = { from: "2026-11-01", to: "2026-11-20", now };
    const primary = await glance(s(), { projectId: id, scope: { group: "Blog" }, ...days });
    expect(primary.source).toMatchObject({ connectorId: ga4 });
    for (const m of ["visitors", "pageviews", "bounceRate", "avgVisitDuration"] as const)
      expect(primary.metrics[m]).toMatchObject({ value: null, sources: [] });
    const primaryList = await groupCards(s(), { projectId: id, ...days });
    expect(primaryList.source).toBeNull();
    expect(primaryList.groups.find((g) => g.name === "Blog")?.visitors).toMatchObject({
      value: null,
      sources: [],
    });
    // Asked for Umami: Umami's, in the tile and the list alike.
    const tile = (
      await glance(s(), { projectId: id, scope: { group: "Blog" }, ...days, source: umami })
    ).metrics.visitors;
    const list = await groupCards(s(), { projectId: id, ...days, source: `connector:${umami}` });
    const card = list.groups.find((g) => g.name === "Blog")?.visitors;
    expect(tile).toMatchObject({ value: 6, label: "Umami", sources: [{ connectorId: umami }] });
    expect(card).toMatchObject({ value: tile.value, label: tile.label, days: tile.days });
    expect(list.source).toMatchObject({ connectorId: umami });
    // Asked for the tag: its own days only (from 15 Nov), never Umami's for the rest.
    const fromTag = (
      await glance(s(), { projectId: id, scope: { group: "Blog" }, ...days, source: tag })
    ).metrics.visitors;
    expect(fromTag).toMatchObject({
      value: 2,
      label: "Pragnatics tag",
      days: { from: "2026-11-15", to: "2026-11-20" },
    });
    expect(fromTag.note).toBeUndefined();
    // An unknown source is an error, never another tool.
    await expect(
      glance(s(), { projectId: id, scope: { group: "Blog" }, ...days, source: "nope" }),
    ).rejects.toThrow(/No website analytics connector "nope"/);
  });

  it("keeps a primary that started inside the range, in every scope, never another tool", async () => {
    // The tag (primary) was added on 19 Nov; Umami has the whole range and the one before.
    const id = await project("Primary started late");
    const tag = (
      await addTestConnector(db.db, id, {
        name: "T",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    const umami = (
      await addTestConnector(db.db, id, { name: "U", type: "umami", hostnames: RULES.hostnames })
    ).id;
    const ingest = (connectorId: string, batch: RawBatch) =>
      db.db.transaction((tx) => ingestBatch(tx, { connectorId, pageKeys: RULES }, batch));
    await ingest(tag, visits("pt", 2, "2026-11-19", "/blog/a"));
    await ingest(umami, visits("pu", 1, "2026-09-01", "/docs"));
    await ingest(umami, visits("pu", 4, "2026-10-10", "/blog/a"));
    await ingest(umami, visits("pu", 8, "2026-11-05", "/blog/a"));
    await ingest(umami, visits("pu", 1, "2026-11-20", "/docs"));
    await refreshAllAnalytics(db, { dir });
    const ask = {
      projectId: id,
      range: "last_30_days" as const,
      compare: "previous" as const,
      now,
    };
    for (const scope of [{ site: true as const }, { group: "Blog" }, { page: "/blog/a" }]) {
      const v = (await glance(s(), { ...ask, scope })).metrics.visitors;
      expect(v).toMatchObject({
        value: 2,
        label: "Pragnatics tag",
        sources: [{ connectorId: tag }],
        days: { from: "2026-11-19" },
      });
      expect(v.note).toBeUndefined();
    }
    const card = (await groupCards(s(), ask)).groups.find((g) => g.name === "Blog")?.visitors;
    expect(card).toMatchObject({ value: 2, label: "Pragnatics tag" });
    // Asked for Umami: its whole range, compared with its own period before.
    for (const [scope, value, change] of [
      [{ site: true as const }, 9, 125],
      [{ group: "Blog" }, 8, 100],
      [{ page: "/blog/a" }, 8, 100],
    ] as const) {
      const v = (await glance(s(), { ...ask, scope, source: umami })).metrics.visitors;
      expect(v).toMatchObject({
        value,
        previous: 4,
        change,
        label: "Umami",
        sources: [{ connectorId: umami }],
      });
      expect(v.note).toBeUndefined();
    }
    const umamiCard = (await groupCards(s(), { ...ask, source: umami })).groups.find(
      (g) => g.name === "Blog",
    )?.visitors;
    expect(umamiCard).toMatchObject({ value: 8, previous: 4, label: "Umami" });
  });

  it("gives a group without visitors now its compared visitors, not 0", async () => {
    const quietId = (await createGroup(db.db, projectId, "Quiet")).id;
    await addRule(db.db, projectId, "Quiet", "starts_with", "/quiet");
    await db.db.transaction((tx) =>
      ingestBatch(
        tx,
        { connectorId: umamiId, pageKeys: RULES },
        visits("q", 4, "2026-10-12", "/quiet"),
      ),
    );
    await refreshAllAnalytics(db, { dir });
    const list = await groupCards(s(), {
      projectId,
      range: "last_30_days",
      compare: "previous",
      now,
    });
    expect(list.groups.find((g) => g.id === quietId)?.visitors).toMatchObject({
      value: 0,
      previous: 4,
      change: -100,
      label: "Umami",
    });
    // Groups with visitors now keep their own compare.
    expect(list.groups.find((g) => g.id === blogId)?.visitors).toMatchObject({
      value: 3,
      previous: 2,
    });
  });
  it("never shows a 0 in the groups list for a primary whose numbers aren't in yet", async () => {
    // GA4 (primary) has sent its numbers up to the end of yesterday; today
    // isn't in yet. The tag has 1 visitor today. Neither the Quick glance nor
    // the groups list shows an exact "0 · GA4", nor the tag's number unasked.
    const id = await project("GA4 late");
    const ga4 = (
      await addTestConnector(db.db, id, {
        name: "G",
        type: "ga4",
        config: { propertyId: "1", timeZone: "UTC", currency: "USD", splitLimit: 0 },
        hostnames: RULES.hostnames,
      })
    ).id;
    const tag = (
      await addTestConnector(db.db, id, {
        name: "T",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    const zero = { engagedVisits: 0, events: 0, visitSeconds: 0, engagementSeconds: 0 };
    const sent = ["2026-11-19", "2026-11-20"];
    await db.db.insert(schema.totalsDays).values(
      sent.map((date) => ({
        connectorId: ga4,
        date,
        visitors: 4,
        visits: 4,
        pageviews: 4,
        newVisitors: 0,
        keyEvents: 0,
        revenue: 0,
        ...zero,
      })),
    );
    await db.db.insert(schema.totalsBreakdowns).values(
      sent.map((date) => ({
        connectorId: ga4,
        date,
        kind: "page" as const,
        path: "/blog/a",
        pageKey: "/blog/a",
        visitors: 4,
        visits: 4,
        pageviews: 4,
      })),
    );
    await db.db
      .insert(schema.totalsDayState)
      .values(
        sent.map((start) => ({ connectorId: ga4, period: "day" as const, start, kind: "site" })),
      );
    await db.db.transaction((tx) =>
      ingestBatch(
        tx,
        { connectorId: tag, pageKeys: RULES },
        visits("late", 1, "2026-11-21", "/blog/a"),
      ),
    );
    await markAllAnalytics(db, ga4);
    await refreshAllAnalytics(db, { dir });
    const today = { range: "today" as const, compare: "previous" as const, now };
    const tile = (await glance(s(), { projectId: id, scope: { group: "Blog" }, ...today })).metrics
      .visitors;
    expect(tile).toMatchObject({ value: null, sources: [] });
    const list = await groupCards(s(), { projectId: id, ...today });
    const card = list.groups.find((g) => g.name === "Blog")?.visitors;
    expect(card).toMatchObject({ value: null, sources: [] });
    expect(list.source).toBeNull();
    // Asked for the tag: its own number.
    const tagCard = (await groupCards(s(), { projectId: id, ...today, source: tag })).groups.find(
      (g) => g.name === "Blog",
    )?.visitors;
    expect(tagCard).toMatchObject({ value: 1, label: "Pragnatics tag" });
  });

  // -------------------------------------------------------------------------
  // The whole website (`{ site: true }`): each source's own site numbers
  // -------------------------------------------------------------------------

  /** The four analytics numbers of a connector's own overview (no filter), as glance must give them. */
  const ownOverview = async (
    id: string,
    connector: string,
    span: { range?: "last_30_days" | "today"; from?: string; to?: string },
    compare: "previous" | "none" = "none",
  ) => {
    const o = await overview(s(), {
      projectId: id,
      connector,
      range: span.from
        ? { from: span.from, to: span.to ?? span.from }
        : (span.range ?? "last_30_days"),
      compare,
      filters: [],
      now,
    });
    return {
      visitors: o.current.visitors,
      pageviews: o.current.pageviews,
      bounceRate: o.current.bounceRate,
      avgVisitDuration: o.current.avgVisitDuration,
      previousVisitors: o.previous?.visitors ?? null,
      visitorsAtLeast: o.current.visitorsAtLeast,
      visitorsAtMost: o.current.visitorsAtMost ?? null,
    };
  };

  it("answers the whole website with the primary's own site numbers (Umami only)", async () => {
    const id = await project("Site Umami");
    const umami = (
      await addTestConnector(db.db, id, { name: "U", type: "umami", hostnames: RULES.hostnames })
    ).id;
    const ingest = (batch: RawBatch) =>
      db.db.transaction((tx) => ingestBatch(tx, { connectorId: umami, pageKeys: RULES }, batch));
    await ingest(visits("su", 1, "2026-09-01", "/"));
    await ingest(visits("su", 3, "2026-11-10", "/blog/a"));
    await ingest(visits("su", 2, "2026-11-12", "/docs"));
    await ingest(visits("su", 4, "2026-10-10", "/"));
    await refreshAllAnalytics(db, { dir });
    const g = await glance(s(), {
      projectId: id,
      scope: { site: true },
      range: "last_30_days",
      compare: "previous",
      now,
    });
    const own = await ownOverview(id, umami, { range: "last_30_days" }, "previous");
    expect(g.scope).toEqual({ site: true });
    expect(g.primary).toMatchObject({ connectorId: umami, type: "umami" });
    // Every page of the site, not one group's: 5 now, 4 before.
    expect(own).toMatchObject({ visitors: 5, previousVisitors: 4 });
    expect(g.metrics.visitors).toMatchObject({
      value: own.visitors,
      previous: own.previousVisitors,
      change: 25,
      label: "Umami",
      sources: [{ connectorId: umami }],
    });
    expect(g.metrics.pageviews.value).toBe(own.pageviews);
    expect(g.metrics.bounceRate).toMatchObject({ value: own.bounceRate, label: "Umami" });
    expect(g.metrics.avgVisitDuration.value).toBe(own.avgVisitDuration);
    // Nothing else connected: null with what to connect, never 0.
    expect(g.metrics.searchClicks).toMatchObject({ value: null, sources: [], parts: [] });
    expect(g.metrics.position.reason).toMatch(/^Connect Google Search Console or Bing/);
    expect(g.metrics.revenue).toMatchObject({ value: null, currency: null });
    expect(g.metrics.revenue.reason).toMatch(/^Connect an ad network/);
  });

  it("answers the whole website from the Pragnatics tag alone", async () => {
    const id = await project("Site tag");
    const tag = (
      await addTestConnector(db.db, id, {
        name: "T",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    const ingest = (batch: RawBatch) =>
      db.db.transaction((tx) => ingestBatch(tx, { connectorId: tag, pageKeys: RULES }, batch));
    await ingest(visits("st", 1, "2026-09-01", "/"));
    await ingest(visits("st", 6, "2026-11-15", "/docs"));
    await ingest(visits("st", 2, "2026-11-16", "/blog/a"));
    await refreshAllAnalytics(db, { dir });
    const g = await glance(s(), {
      projectId: id,
      scope: { site: true },
      range: "last_30_days",
      now,
    });
    const own = await ownOverview(id, tag, { range: "last_30_days" });
    expect(own.visitors).toBe(8);
    expect(g.metrics.visitors).toMatchObject({
      value: own.visitors,
      previous: null,
      change: null,
      label: "Pragnatics tag",
    });
    expect(g.metrics.pageviews.value).toBe(own.pageviews);
    expect(g.metrics.bounceRate.value).toBe(own.bounceRate);
    expect(g.metrics.avgVisitDuration.value).toBe(own.avgVisitDuration);
  });

  it("answers the whole website from GA4 (primary), never from Umami when GA4 has nothing yet", async () => {
    const id = await project("Site GA4");
    const ga4 = (
      await addTestConnector(db.db, id, {
        name: "G",
        type: "ga4",
        config: { propertyId: "1", timeZone: "UTC", currency: "USD", splitLimit: 0 },
        hostnames: RULES.hostnames,
      })
    ).id;
    const umami = (
      await addTestConnector(db.db, id, { name: "U", type: "umami", hostnames: RULES.hostnames })
    ).id;
    const sent = ["2026-11-19", "2026-11-20"];
    await db.db.insert(schema.totalsDays).values(
      sent.map((date) => ({
        connectorId: ga4,
        date,
        visitors: 7,
        visits: 8,
        pageviews: 12,
        newVisitors: 0,
        keyEvents: 0,
        revenue: 0,
        engagedVisits: 4,
        events: 0,
        visitSeconds: 400,
        engagementSeconds: 0,
      })),
    );
    await db.db
      .insert(schema.totalsDayState)
      .values(
        sent.map((start) => ({ connectorId: ga4, period: "day" as const, start, kind: "site" })),
      );
    await db.db.transaction((tx) =>
      ingestBatch(
        tx,
        { connectorId: umami, pageKeys: RULES },
        visits("sg", 3, "2026-11-21", "/blog/a"),
      ),
    );
    await markAllAnalytics(db, ga4);
    await refreshAllAnalytics(db, { dir });
    // GA4's days: its own site numbers.
    const days = { from: "2026-11-19", to: "2026-11-20" };
    const g = await glance(s(), { projectId: id, scope: { site: true }, ...days, now });
    const own = await ownOverview(id, ga4, days);
    expect(g.primary).toMatchObject({ connectorId: ga4, type: "ga4" });
    // Two days of GA4's daily visitors can't be added exactly: the same lowest
    // number its own overview gives, marked not exact.
    expect(own).toMatchObject({ visitors: null, visitorsAtLeast: 7, pageviews: 24 });
    expect(g.metrics.visitors).toMatchObject({
      value: own.visitorsAtLeast,
      atLeast: true,
      atMost: own.visitorsAtMost,
      label: "GA4",
    });
    expect(g.metrics.bounceRate).toMatchObject({ value: own.bounceRate, label: "GA4" });
    expect(g.metrics.avgVisitDuration).toMatchObject({ value: own.avgVisitDuration, label: "GA4" });
    expect(g.metrics.pageviews).toMatchObject({ value: own.pageviews, label: "GA4" });
    // Today GA4 hasn't sent: unknown, never a 0 from GA4 nor Umami's number.
    const today = await glance(s(), { projectId: id, scope: { site: true }, range: "today", now });
    expect(today.metrics.visitors).toMatchObject({ value: null, sources: [] });
    // Source Umami: Umami's own site numbers.
    const umamiOwn = await ownOverview(id, umami, { range: "today" });
    const asked = await glance(s(), {
      projectId: id,
      scope: { site: true },
      range: "today",
      now,
      source: umami,
    });
    expect(asked.source).toMatchObject({ connectorId: umami });
    expect(asked.metrics.visitors).toMatchObject({ value: umamiOwn.visitors, label: "Umami" });
    expect(umamiOwn.visitors).toBe(3);
  });

  it("adds Google's and Bing's whole-site clicks, each as its own page counts them", async () => {
    // Search only: no analytics, no ads.
    const id = await project("Site search");
    await googleDays(id, [
      { date: "2026-09-01", clicks: 1 },
      { date: "2026-10-15", clicks: 2 },
      // A capped page-rows day: the site's own numbers are still exact.
      { date: "2026-11-19", clicks: 5, cap: true },
    ]);
    // Bing: 10 clicks a day on 1 Nov and 19 Nov (site days), a weekly top page at position 8.
    await bingWeeks(id, [{ week: "2026-11-13", page: "/docs", clicks: 4 }]);
    const ask = {
      projectId: id,
      range: "last_30_days" as const,
      compare: "previous" as const,
      now,
    };
    const g = await glance(s(), { ...ask, scope: { site: true } });
    const google = await gscTotals(db.db, { ...ask, filters: [] });
    const bing = await bingTotals(db.db, { ...ask, filters: [] });
    expect(google.totals?.clicks).toBe(5);
    expect(bing.totals?.clicks).toBe(20);
    expect(g.primary).toBeNull();
    expect(g.metrics.visitors.reason).toMatch(/^Connect the Pragnatics tag, Umami or Google/);
    expect(g.metrics.searchClicks).toMatchObject({
      value: 25,
      label: "Google + Bing",
      parts: [
        { source: "google", value: 5, days: { from: google.meta.from, to: google.meta.to } },
        { source: "bing", value: 20, days: { from: bing.meta.from, to: bing.meta.to } },
      ],
    });
    // The site's numbers are exact: never "at least", and no note about Bing's weeks.
    expect(g.metrics.searchClicks.atLeast).toBeUndefined();
    expect(g.metrics.searchClicks.note).toBeUndefined();
    // Compared: Google 2 and Bing 10 (1 Oct) in the period before.
    expect(g.metrics.searchClicks.previous).toBe(
      (google.previous?.clicks ?? 0) + (bing.previous?.clicks ?? 0),
    );
    // The position is Google's alone, as its page shows it.
    expect(g.metrics.position).toMatchObject({
      value: google.totals?.position,
      label: "Google",
    });

    // Bing alone: its site clicks and its own position.
    const bingOnly = await project("Site Bing only");
    await bingWeeks(bingOnly, [{ week: "2026-11-13", page: "/docs", clicks: 4 }]);
    const b = await glance(s(), {
      projectId: bingOnly,
      scope: { site: true },
      range: "last_30_days",
      now,
    });
    const bOwn = await bingTotals(db.db, {
      projectId: bingOnly,
      range: "last_30_days",
      filters: [],
      now,
    });
    expect(b.metrics.searchClicks).toMatchObject({
      value: bOwn.totals?.clicks,
      label: "Bing",
      days: { from: bOwn.meta.from, to: bOwn.meta.to },
    });
    expect(b.metrics.position).toMatchObject({ value: bOwn.totals?.position, label: "Bing" });
    expect(b.metrics.position.value).toBe(8);
  });

  it("adds the whole website's ad revenue in one currency, as the ads page does", async () => {
    const id = await project("Site ads");
    const { A, B } = await networks(id, ["A", "B"]);
    for (const n of [A, B])
      await adDays(
        n as string,
        ["15", "16", "17", "18", "19", "20"].map((d) => ({ date: `2026-11-${d}`, revenue: "2" })),
      );
    const span = { from: "2026-11-18", to: "2026-11-20", compare: "previous" as const, now };
    const g = await glance(s(), { projectId: id, scope: { site: true }, ...span });
    const own = await adsTotals(s(), { projectId: id, ...span, filters: [] });
    expect(own.totals?.revenue).toBe("12");
    expect(g.metrics.revenue).toMatchObject({
      value: own.totals?.revenue,
      previous: own.previous?.revenue,
      change: 0,
      currency: "USD",
      label: "2 networks",
    });
    expect(g.metrics.revenue.atLeast).toBeUndefined();
    // No revenue in the range: said for the site, never 0.
    const quiet = await glance(s(), {
      projectId: id,
      scope: { site: true },
      from: "2026-11-01",
      to: "2026-11-03",
      now,
    });
    expect(quiet.metrics.revenue).toMatchObject({
      value: null,
      reason: "No ad revenue in this range.",
    });
  });

  it("counts the whole website's internal links and orphans", async () => {
    // A link to a page outside the sitemap: a link to the rest of the site.
    await db.db.insert(schema.siteLinks).values({ projectId, fromKey: "/", toKey: "/contact" });
    try {
      const l = await siteLinks(db.db, { projectId });
      // Sitemap pages that open fine or aren't read yet: /, /docs, /blog/a, /blog/b, /blog/unread.
      expect(l).toMatchObject({
        scope: { site: true },
        coverage: { state: "reading", pages: 6, read: 5 },
        pages: 5,
        withLinksIn: 2,
        orphans: {
          count: 2,
          pages: [
            { pageKey: "/", url: "https://example.com/" },
            { pageKey: "/blog/b", url: "https://example.com/blog/b" },
          ],
        },
        linksWithin: 3,
        linksToSite: 1,
      });
      // A group's answer is the same over its own pages.
      expect(await groupLinks(db.db, { projectId, group: blogId })).toMatchObject({
        pages: 3,
        withLinksIn: 1,
        linksToSite: 1,
      });
    } finally {
      await db.db.execute(
        sql`delete from site_links where project_id = ${projectId} and to_key = '/contact'`,
      );
    }
    // A site that can't be read: off, nothing called an orphan.
    const [bare] = await db.db
      .insert(schema.projects)
      .values({ name: "Site no domain" })
      .returning();
    const off = await siteLinks(db.db, { projectId: bare?.id as string });
    expect(off).toMatchObject({ coverage: { state: "off" }, withLinksIn: null, orphans: null });
  });

  it("sums the whole website's Bing backlinks, each link to a page once", async () => {
    const id = await project("Site backlinks");
    expect((await siteBacklinks(db.db, { projectId: id })).reason).toMatch(
      /^Connect Bing to see the sites that link to this site/,
    );
    const bing = await addTestConnector(db.db, id, { name: "Bing", type: "bing" });
    expect(await siteBacklinks(db.db, { projectId: id })).toMatchObject({
      scope: { site: true },
      label: "Bing",
      links: null,
      reason: "Bing hasn't reported any backlinks for this site yet.",
    });
    const link = (page: string, from: string, day: string, gone = false) => ({
      connectorId: bing.id,
      page: `https://example.com${page}`,
      pageKey: page,
      sourceUrl: from,
      day,
      gone,
    });
    await db.db
      .insert(schema.bingBacklinks)
      .values([
        link("/blog/a", "https://news.example.org/1", "2026-11-01"),
        link("/blog/a", "https://news.example.org/2", "2026-11-01"),
        link("/blog/b", "https://www.blog.example.net/x", "2026-11-01"),
        link("/blog/b", "https://old.example.net/y", "2026-11-01"),
        link("/blog/b", "https://old.example.net/y", "2026-11-08", true),
        link("/docs", "https://news.example.org/3", "2026-11-01"),
      ]);
    expect(await siteBacklinks(db.db, { projectId: id })).toMatchObject({
      source: { connectorId: bing.id, type: "bing" },
      links: 4,
      sites: 2,
      topSites: [
        { domain: "news.example.org", links: 3 },
        { domain: "blog.example.net", links: 1 },
      ],
      topPages: [
        { pageKey: "/blog/a", links: 2, sites: 1 },
        { pageKey: "/blog/b", links: 1, sites: 1 },
        { pageKey: "/docs", links: 1, sites: 1 },
      ],
    });
    // The group still counts only its own pages.
    expect((await groupBacklinks(db.db, { projectId: id, group: "Blog" })).links).toBe(3);
  });
});

describe("the compare parameter", () => {
  it("reads periods as they are and connector:ID as another tool", () => {
    expect(compareParam("previous")).toEqual({ compare: "previous" });
    expect(compareParam(null)).toEqual({});
    expect(compareParam("connector:abc-123")).toEqual({ compare: "none", compareWith: "abc-123" });
    expect(compareParam("connector:")).toEqual({ compare: "none" });
  });
});
