// Ad revenue answers: totals with exact
// revenue, RPM and Pragnatics RPM, a combined total only in one currency,
// pages by page key, one page, and the notes.

import { type AnalyticsEngine, CountingCopyNotReady } from "@pragnatics/analytics";
import { AD_METRICS_VERSION } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdsCurrencyMixed, adsOverTime, adsPage, adsPages, adsTotals, viewRuns } from "./ads.ts";
import { addRule, createGroup } from "./groups.ts";
import type { StatsStores } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const dialect = new PgDialect();

/**
 * A primary analytics connector with raw days: 1,000 pageviews a day, 400 of
 * them on /a and 100 on /b. Answers by the shape of the question asked.
 */
const fakeAnalytics = {
  profile: async () => ({ raw: { from: "2026-01-01", to: "2026-12-31" }, totals: null }),
  query: async (_id: string, q: SQL) => {
    const text = dialect.sqlToQuery(q).sql;
    const byDay = text.includes("strftime");
    const days = ["2026-11-01", "2026-11-02"];
    if (text.includes("page_key in")) {
      const rows = [
        { key: "/a", views: 400 },
        { key: "/b", views: 100 },
      ];
      return byDay
        ? days.flatMap((day) => rows.map((r) => ({ day, key: r.key, views: r.views })))
        : rows.map((r) => ({ day: null, key: r.key, views: r.views * days.length }));
    }
    return byDay
      ? days.map((day) => ({ day, key: null, views: 1000 }))
      : [{ day: null, key: null, views: 2000 }];
  },
} as unknown as AnalyticsEngine;

/**
 * A GA4-like primary (UTC days) with both kinds of days: 2026-11-01 is a
 * totals day (1,000 pageviews), 2026-11-02 is copied whole from the export
 * (1 pageview, at 12:00Z). 2026-11-03's export is not committed yet, but one
 * of its rows (02:00Z) is already stored: it must never be counted.
 */
const rawRows = ["2026-11-02T12:00:00Z", "2026-11-03T02:00:00Z"].map((t) => new Date(t));
const mixedAsked: { text: string; ranges?: [Date, Date][] }[] = [];
const mixedAnalytics = {
  profile: async () => ({
    raw: { from: "2026-11-02", to: "2026-11-02", days: [["2026-11-02", "2026-11-02"]] },
    totals: { from: "2026-10-01", to: "2026-11-01", firstData: "2026-10-01" },
  }),
  query: async (_id: string, q: SQL, options?: { ranges?: [Date, Date][] }) => {
    const { sql: text, params } = dialect.sqlToQuery(q);
    mixedAsked.push({ text, ranges: options?.ranges });
    if (text.includes("totals_days"))
      return params.includes("2026-11-01") ? [{ day: null, key: null, views: 1000 }] : [];
    const [start, end] = options?.ranges?.[0] ?? [];
    const views = rawRows.filter((t) => start && end && t >= start && t < end).length;
    return [{ day: null, key: null, views }];
  },
} as unknown as AnalyticsEngine;

/**
 * A primary whose data starts partway: raw days (no export), its first
 * pageview at 2026-11-02 15:00Z (10:00 in New York), then 1,000 pageviews
 * on 2026-11-02, 400 on /a and 100 on /b. Nothing before.
 */
const lateFirst = new Date("2026-11-02T15:00:00Z");
const lateAnalytics = {
  profile: async () => ({
    raw: { from: "2026-11-02", to: "2026-11-02", keyEvents: false, revenue: false },
    totals: null,
  }),
  query: async (_id: string, q: SQL, options?: { ranges?: [Date, Date][] }) => {
    const text = dialect.sqlToQuery(q).sql;
    if (text.includes("epoch_ms(min("))
      return [{ first: text.includes("viewed_at") ? String(lateFirst.getTime()) : null }];
    const [start, end] = options?.ranges?.[0] ?? [];
    if (!start || !end || lateFirst < start || lateFirst >= end) return [];
    const byDay = text.includes("strftime");
    const day = byDay ? "2026-11-02" : null;
    if (text.includes("page_key in"))
      return [
        { day, key: "/a", views: 400 },
        { day, key: "/b", views: 100 },
      ];
    return [{ day, key: null, views: 1000 }];
  },
} as unknown as AnalyticsEngine;

/** A totals-only primary (GA4 without an export) whose first day with data is 2026-11-02. */
const lateTotals = {
  profile: async () => ({
    raw: { from: null, to: null, keyEvents: false, revenue: false },
    totals: { from: "2026-10-01", to: "2026-11-04", firstData: "2026-11-02" },
  }),
  query: async (_id: string, q: SQL) => {
    const { params } = dialect.sqlToQuery(q);
    return params.includes("2026-11-02") || params.includes("2026-11-01")
      ? [{ day: null, key: null, views: params.includes("2026-11-02") ? 1000 : 0 }]
      : [];
  },
} as unknown as AnalyticsEngine;

describe("ad revenue answers: the primary's kinds of days", () => {
  it("splits a range into raw and totals runs, as splitRange does", () => {
    const profile = {
      raw: { from: "2026-11-02", to: "2026-11-03", days: [["2026-11-02", "2026-11-03"]] },
      totals: { from: "2026-10-01", to: "2026-11-05" },
    } as never;
    expect(viewRuns(profile, "2026-11-01", "2026-11-05")).toEqual([
      { days: "totals", start: "2026-11-01", end: "2026-11-01" },
      { days: "raw", start: "2026-11-02", end: "2026-11-03" },
      { days: "totals", start: "2026-11-04", end: "2026-11-05" },
    ]);
    expect(
      viewRuns({ raw: { from: null, to: null }, totals: {} } as never, "2026-11-01", "2026-11-02"),
    ).toEqual([{ days: "totals", start: "2026-11-01", end: "2026-11-02" }]);
    expect(
      viewRuns({ raw: { from: "2026-01-01" }, totals: null } as never, "2026-11-01", "2026-11-02"),
    ).toEqual([{ days: "raw", start: "2026-11-01", end: "2026-11-02" }]);
  });
});

describe.skipIf(!url)("ad revenue answers", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let s: StatsStores;
  let projectId = "";
  let mv = "";
  let adsense = "";
  const now = new Date("2026-11-04T12:00:00Z");

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    s = { db, analytics: fakeAnalytics };
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "America/New_York" })
      .returning();
    projectId = project?.id as string;
    await addTestConnector(db, projectId, { type: "umami", name: "Umami", saltPeriod: "month" });
    mv = (
      await addTestConnector(db, projectId, {
        type: "mediavine",
        name: "Mediavine",
        config: { siteId: "1", domain: "example.com" },
      })
    ).id;
    adsense = (
      await addTestConnector(db, projectId, {
        type: "adsense",
        name: "AdSense",
        config: { accountId: "pub-1", siteId: null, timeZone: "America/New_York" },
      })
    ).id;
    const day = (connectorId: string, date: string, revenue: string, currency = "USD") => ({
      connectorId,
      date,
      currency,
      revenue,
      impressions: 1000,
      clicks: connectorId === adsense ? 5 : null,
      pageviews: 900,
    });
    await db
      .insert(schema.adDaily)
      .values([
        day(mv, "2026-11-01", "0.1"),
        day(mv, "2026-11-02", "0.2"),
        day(adsense, "2026-11-01", "1.005"),
        day(adsense, "2026-11-02", "2"),
      ]);
    await db.insert(schema.adDayState).values(
      [mv, adsense].flatMap((connectorId) => [
        { connectorId, date: "2026-11-01", state: "final" as const, pages: true },
        {
          connectorId,
          date: "2026-11-02",
          state: "fresh" as const,
          pages: true,
          pagesCapped: connectorId === mv,
        },
      ]),
    );
    const page = (connectorId: string, date: string, path: string, revenue: string) => ({
      connectorId,
      date,
      page: `https://example.com${path}`,
      pageKey: path,
      currency: "USD",
      revenue,
      impressions: 100,
      clicks: null,
      pageviews: 200,
    });
    await db
      .insert(schema.adPages)
      .values([
        page(mv, "2026-11-01", "/a", "0.06"),
        page(mv, "2026-11-02", "/a", "0.1"),
        page(mv, "2026-11-02", "/b", "0.05"),
        page(adsense, "2026-11-01", "/a", "0.8"),
      ]);
  });
  afterAll(async () => {
    await conn?.close();
  });

  it("adds up connectors in one currency, exactly, with RPM and Pragnatics RPM", async () => {
    const a = await adsTotals(s, { projectId, from: "2026-11-01", to: "2026-11-02", now });
    expect(a.currency).toBe("USD");
    // 0.1 + 0.2 + 1.005 + 2, exact (a float would give 3.3049999…).
    expect(a.totals?.revenue).toBe("3.305");
    expect(a.totals?.networkPageviews).toBe(3600);
    expect(a.totals?.rpm).toBe(Math.round((3.305 / 3600) * 1000 * 10_000) / 10_000);
    // The primary connector's 2,000 pageviews over the two days.
    expect(a.totals?.pageviews).toBe(2000);
    expect(a.totals?.pragnaticsRpm).toBe(1.6525);
    // Clicks: only AdSense gives them; Mediavine's are null, not 0.
    const byId = new Map(a.connectors.map((c) => [c.id, c]));
    expect(byId.get(mv)?.totals?.clicks).toBeNull();
    expect(byId.get(adsense)?.totals?.clicks).toBe(10);
    expect(byId.get(mv)?.totals?.revenue).toBe("0.3");
    expect(a.days.map((d) => [d.date, d.revenue, d.fresh])).toEqual([
      ["2026-11-01", "1.105", false],
      ["2026-11-02", "2.2", true],
    ]);
    expect(a.meta.freshDays).toEqual(["2026-11-02"]);
    expect(a.meta.cappedDays).toEqual(["2026-11-02"]);
    expect(a.meta.pageviewsTimeZone).toBe("America/New_York");
    expect(a.meta.primary?.name).toBe("Umami");
    expect(a.meta.notes.join(" ")).toMatch(/close, not exact/);
    expect(a.meta.copy.firstCopyDone).toBe(false);
    expect(a.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
  });

  it("names the capped days in pageNotes, and says Pragnatics RPM is there", async () => {
    const a = await adsPages(s, { projectId, from: "2026-11-01", to: "2026-11-02", now });
    expect(a.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
    expect(a.meta.pageNotes).toContain(
      "On 2026-11-02 the network listed more pages than Pragnatics could read, so the smallest pages of that day may be missing.",
    );
    expect(a.meta.pageNotes.join(" ")).not.toMatch(/primary analytics connector|not ready/);
  });

  it("says in pageNotes and meta.pragnaticsRpm when the pageview copy is not ready", async () => {
    const notReady = {
      profile: async (id: string) => {
        throw new CountingCopyNotReady(id);
      },
      query: async (id: string) => {
        throw new CountingCopyNotReady(id);
      },
    } as unknown as AnalyticsEngine;
    const q = { projectId, from: "2026-11-01", to: "2026-11-02", now };
    const copying = "your site's pageview copy is not ready yet for these days";
    const pages = await adsPages({ db, analytics: notReady }, q);
    expect(pages.pages[0]?.pragnaticsRpm).toBeNull();
    expect(pages.meta.pragnaticsRpm).toEqual({ available: false, reason: "copying" });
    expect(pages.meta.pageNotes.filter((n) => n.includes(copying))).toHaveLength(1);
    // Just before the RPM note, so it reads next to it.
    const at = pages.meta.pageNotes.findIndex((n) => n.includes(copying));
    expect(pages.meta.pageNotes[at + 1]).toMatch(/^RPM is revenue per 1,000/);
    const page = await adsPage({ db, analytics: notReady }, { ...q, page: "/a" });
    expect(page.meta.pragnaticsRpm).toEqual({ available: false, reason: "copying" });
    expect(page.meta.pageNotes.join(" ")).toContain(copying);
    const totals = await adsTotals({ db, analytics: notReady }, { ...q, compare: "previous" });
    expect(totals.meta.pragnaticsRpm).toEqual({ available: false, reason: "copying" });
    // A range without ad data still says it.
    const empty = await adsTotals(
      { db, analytics: notReady },
      { ...q, from: "2026-10-01", to: "2026-10-02" },
    );
    expect(empty.meta.range.noData).toBe(true);
    expect(empty.meta.pragnaticsRpm).toEqual({ available: false, reason: "copying" });
  });

  it("answers one connector by name, and over time", async () => {
    const a = await adsOverTime(s, {
      projectId,
      connector: "mediavine",
      from: "2026-11-01",
      to: "2026-11-03",
      now,
    });
    expect(a.meta.connectors.map((c) => c.name)).toEqual(["Mediavine"]);
    expect(a.days.map((d) => d.revenue)).toEqual(["0.1", "0.2", null]);
  });

  it("lists pages by revenue with Pragnatics RPM", async () => {
    const a = await adsPages(s, { projectId, from: "2026-11-01", to: "2026-11-02", now });
    expect(a.pages.map((p) => [p.pageKey, p.revenue, p.pageviews])).toEqual([
      ["/a", "0.96", 800],
      ["/b", "0.05", 200],
    ]);
    expect(a.pages[0]?.pragnaticsRpm).toBe(1.2);
    // A capped day in the range: /b has a row on it, /a too, so neither is "at least".
    expect(a.pages.map((p) => p.atLeast)).toEqual([false, false]);
    expect(a.total).toBe(2);
    const sorted = await adsPages(s, {
      projectId,
      from: "2026-11-01",
      to: "2026-11-02",
      sort: "page",
      now,
    });
    expect(sorted.pages.map((p) => p.pageKey)).toEqual(["/a", "/b"]);
  });

  it("answers one page by key or address", async () => {
    const a = await adsPage(s, {
      projectId,
      page: "https://example.com/a",
      from: "2026-11-01",
      to: "2026-11-02",
      now,
    });
    expect(a.page).toBe("/a");
    expect(a.totals?.revenue).toBe("0.96");
    expect(a.days.map((d) => d.revenue)).toEqual(["0.86", "0.1"]);
  });

  it("withholds site RPM when a mixed range ends five hours short", async () => {
    mixedAsked.length = 0;
    const a = await adsTotals(
      { db, analytics: mixedAnalytics },
      { projectId, connector: "Mediavine", from: "2026-11-01", to: "2026-11-02", now },
    );
    expect(a.totals?.pageviews).toBeNull();
    expect(a.meta.pragnaticsRpm).toEqual({ available: false, reason: "incomplete_hours" });
    expect(a.connectors[0]?.totals?.pragnaticsRpm).toBeNull();
    expect(a.days.at(-1)?.pageviews).toBeNull();
    expect(a.totals?.rpm).not.toBeNull();
    expect(a.totals?.revenue).toBe("0.3");
    const page = await adsPage(
      { db, analytics: mixedAnalytics },
      { projectId, connector: "Mediavine", page: "/a", from: "2026-11-01", to: "2026-11-02", now },
    );
    expect(page.totals?.pragnaticsRpm).toBeNull();
    expect(page.days.at(-1)?.pageviews).toBeNull();
    // The raw day starts where the totals day before it ends (the primary's
    // days, UTC here). It ends where the copied days end: the networks' day
    // (New York) runs to 05:00Z, but 2026-11-03 (UTC) is not committed, so
    // its row at 02:00Z is not counted and a note names the hours left out.
    const raw = mixedAsked.find((x) => x.text.includes("from pageviews"));
    expect(raw?.ranges?.[0]?.map((d) => d.toISOString())).toEqual([
      "2026-11-02T00:00:00.000Z",
      "2026-11-03T00:00:00.000Z",
    ]);
    expect(a.meta.notes).toContainEqual(
      expect.stringMatching(
        /^Pragnatics RPM's site pageviews, 2026-11-02: the hours from 2 Nov 19:00 to 3 Nov 00:00 \(America\/New_York\) are left out\. They belong to the connector's day 2026-11-03/,
      ),
    );
  });

  it("gives no Pragnatics RPM for a range that starts before the primary's first day", async () => {
    const late = { db, analytics: lateAnalytics };
    const q = { projectId, from: "2026-11-01", to: "2026-11-02", now };
    const a = await adsTotals(late, q);
    // All revenue (3.305) over only 2026-11-02's pageviews would be a wrong RPM.
    expect(a.totals?.revenue).toBe("3.305");
    expect(a.totals?.pageviews).toBeNull();
    expect(a.totals?.pragnaticsRpm).toBeNull();
    expect(a.connectors.map((c) => c.totals?.pragnaticsRpm)).toEqual([null, null]);
    expect(a.meta.pragnaticsRpm).toEqual({ available: false, reason: "not_covered" });
    const note =
      "Pragnatics RPM is empty for this range: your site's pageviews start partway through it.";
    expect(a.meta.pageNotes.filter((n) => n === note)).toHaveLength(1);
    expect(a.meta.notes.join(" ")).toMatch(/first day of data \(2026-11-02\)/);
    // Days before the first one have no pageviews (missing, not 0); later days keep theirs.
    expect(a.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-01", null, null],
      ["2026-11-02", 1000, 2.2],
    ]);
    const pages = await adsPages(late, q);
    expect(pages.pages.map((p) => [p.pageKey, p.pageviews, p.pragnaticsRpm])).toEqual([
      ["/a", null, null],
      ["/b", null, null],
    ]);
    expect(pages.meta.pragnaticsRpm?.reason).toBe("not_covered");
    const page = await adsPage(late, { ...q, page: "/a" });
    expect(page.totals?.pragnaticsRpm).toBeNull();
    expect(page.meta.pragnaticsRpm?.reason).toBe("not_covered");
    // A group filter too.
    await createGroup(db, projectId, "Late A");
    await addRule(db, projectId, "Late A", "starts_with", "/a");
    const grouped = await adsTotals(late, {
      ...q,
      filters: [{ field: "group" as const, values: ["Late A"] }],
    });
    expect(grouped.totals?.pragnaticsRpm).toBeNull();
    expect(grouped.meta.pragnaticsRpm?.reason).toBe("not_covered");
  });

  it("keeps Pragnatics RPM for a range from the primary's first day on", async () => {
    const a = await adsTotals(
      { db, analytics: lateAnalytics },
      { projectId, from: "2026-11-02", to: "2026-11-02", now },
    );
    expect(a.totals?.pageviews).toBe(1000);
    expect(a.totals?.pragnaticsRpm).toBe(2.2);
    expect(a.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
    expect(a.meta.pageNotes.join(" ")).not.toMatch(/start partway|isn't compared/);
  });

  it("does not compare with a compared period before the primary's first day", async () => {
    const a = await adsTotals(
      { db, analytics: lateAnalytics },
      { projectId, from: "2026-11-02", to: "2026-11-02", compare: "previous", now },
    );
    expect(a.totals?.pragnaticsRpm).toBe(2.2);
    expect(a.previous?.revenue).toBe("1.105");
    expect(a.previous?.pageviews).toBeNull();
    expect(a.previous?.pragnaticsRpm).toBeNull();
    // The range's own RPM stands.
    expect(a.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
    expect(a.meta.pageNotes).toContain(
      "Pragnatics RPM isn't compared: your site's pageviews start after the earlier period begins.",
    );
  });

  it("reads a totals primary's first day by its own dates", async () => {
    const late = { db, analytics: lateTotals };
    const before = await adsTotals(late, { projectId, from: "2026-11-01", to: "2026-11-02", now });
    expect(before.totals?.pragnaticsRpm).toBeNull();
    expect(before.meta.pragnaticsRpm?.reason).toBe("not_covered");
    const from = await adsTotals(late, { projectId, from: "2026-11-02", to: "2026-11-02", now });
    expect(from.totals?.pageviews).toBe(1000);
    expect(from.totals?.pragnaticsRpm).toBe(2.2);
  });

  it("reads an export's first day in the revenue's time zone", async () => {
    // The primary's export starts 2 Nov in Pago Pago (UTC-11): 11:00Z, which
    // is 3 Nov 01:00 in Kiritimati (UTC+14), the network's time zone. Its
    // pageviews (cut in Kiritimati) start 3 Nov, so a range from 2 Nov would
    // divide 2 Nov's revenue by no pageviews.
    const [far] = await db
      .insert(schema.projects)
      .values({ name: "Far", timeZone: "Pacific/Kiritimati" })
      .returning();
    const farId = far?.id as string;
    await addTestConnector(db, farId, {
      type: "ga4",
      name: "GA4",
      config: { propertyId: "1", timeZone: "Pacific/Pago_Pago" },
    });
    const net = await addTestConnector(db, farId, {
      type: "adsense",
      name: "AdSense",
      config: { accountId: "pub-2", siteId: null, timeZone: "Pacific/Kiritimati" },
    });
    await db.insert(schema.adDaily).values(
      ["2026-11-02", "2026-11-03", "2026-11-04"].map((date) => ({
        connectorId: net.id,
        date,
        currency: "USD",
        revenue: "1",
        impressions: 100,
        clicks: 1,
        pageviews: 100,
      })),
    );
    await db.insert(schema.adDayState).values(
      ["2026-11-02", "2026-11-03", "2026-11-04"].map((date) => ({
        connectorId: net.id,
        date,
        state: "final" as const,
        pages: true,
      })),
    );
    const exportAnalytics = {
      profile: async () => ({
        raw: { from: "2026-11-02", to: "2026-11-05", days: [["2026-11-02", "2026-11-05"]] },
        totals: null,
      }),
      query: async (_id: string, q: SQL) =>
        dialect.sqlToQuery(q).sql.includes("strftime")
          ? [{ day: "2026-11-04", key: null, views: 1000 }]
          : [{ day: null, key: null, views: 1000 }],
    } as unknown as AnalyticsEngine;
    const farNow = new Date("2026-11-06T12:00:00Z");
    const ask = (from: string) =>
      adsTotals(
        { db, analytics: exportAnalytics },
        { projectId: farId, from, to: "2026-11-03", now: farNow },
      );
    const before = await ask("2026-11-02");
    expect(before.meta.pageviewsTimeZone).toBe("Pacific/Kiritimati");
    expect(before.totals?.pragnaticsRpm).toBeNull();
    expect(before.meta.pragnaticsRpm).toEqual({ available: false, reason: "not_covered" });
    const from = await ask("2026-11-03");
    expect(from.meta.pragnaticsRpm?.reason).toBe("incomplete_hours");
    expect(from.totals?.pragnaticsRpm).toBeNull();
    const full = await adsTotals(
      { db, analytics: exportAnalytics },
      { projectId: farId, from: "2026-11-04", to: "2026-11-04", now: farNow },
    );
    expect(full.totals?.pragnaticsRpm).toBe(1);
    expect(full.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
  });

  it("reads an export's first day where its pageviews are read whole", async () => {
    // The primary's export starts 2 Nov in UTC: 00:00Z, which is 1 Nov 20:00
    // in New York, the network's time zone. 1 Nov has no copied pageviews (it
    // is not a copied day), so a range from 1 Nov would divide 1 Nov's revenue
    // by no pageviews.
    const [west] = await db
      .insert(schema.projects)
      .values({ name: "West", timeZone: "America/New_York" })
      .returning();
    const westId = west?.id as string;
    await addTestConnector(db, westId, {
      type: "ga4",
      name: "GA4",
      config: { propertyId: "1", timeZone: "UTC" },
    });
    const net = await addTestConnector(db, westId, {
      type: "adsense",
      name: "AdSense",
      config: { accountId: "pub-3", siteId: null, timeZone: "America/New_York" },
    });
    await db.insert(schema.adDaily).values(
      ["2026-11-01", "2026-11-02"].map((date) => ({
        connectorId: net.id,
        date,
        currency: "USD",
        revenue: "1",
        impressions: 100,
        clicks: 1,
        pageviews: 100,
      })),
    );
    await db.insert(schema.adDayState).values(
      ["2026-11-01", "2026-11-02"].map((date) => ({
        connectorId: net.id,
        date,
        state: "final" as const,
        pages: true,
      })),
    );
    const exportAnalytics = {
      profile: async () => ({
        raw: { from: "2026-11-02", to: "2026-11-05", days: [["2026-11-02", "2026-11-05"]] },
        totals: null,
      }),
      query: async (_id: string, q: SQL) =>
        dialect.sqlToQuery(q).sql.includes("strftime")
          ? [{ day: "2026-11-02", key: null, views: 1000 }]
          : [{ day: null, key: null, views: 1000 }],
    } as unknown as AnalyticsEngine;
    const westNow = new Date("2026-11-06T12:00:00Z");
    const ask = (from: string) =>
      adsTotals(
        { db, analytics: exportAnalytics },
        { projectId: westId, from, to: "2026-11-02", now: westNow },
      );
    const before = await ask("2026-11-01");
    expect(before.meta.pageviewsTimeZone).toBe("America/New_York");
    expect(before.totals?.pragnaticsRpm).toBeNull();
    expect(before.meta.pragnaticsRpm).toEqual({ available: false, reason: "not_covered" });
    const from = await ask("2026-11-02");
    expect(from.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
    expect(from.totals?.pragnaticsRpm).toBe(1);
  });

  it("leaves out a compared period's hours in an export day not committed", async () => {
    // The compared period 2026-11-01..02 ends in UTC's 2026-11-03 too.
    const a = await adsTotals(
      { db, analytics: mixedAnalytics },
      {
        projectId,
        connector: "Mediavine",
        from: "2026-11-03",
        to: "2026-11-04",
        compare: "previous",
        now: new Date("2026-11-06T12:00:00Z"),
      },
    );
    expect(a.previous?.pageviews).toBeNull();
    expect(a.previous?.pragnaticsRpm).toBeNull();
    expect(a.previousDays?.at(-1)?.pageviews).toBeNull();
    expect(a.meta.pragnaticsRpm?.reason).not.toBe("incomplete_hours");
    expect(a.meta.notes).toContainEqual(
      expect.stringMatching(
        /^Compared period, Pragnatics RPM's site pageviews, 2026-11-02: the hours/,
      ),
    );
  });

  it("withholds affected daily and range RPM at internal raw/totals boundaries in both time-zone directions", async () => {
    const boundNow = new Date("2026-11-06T12:00:00Z");

    // 1. Ad time zone behind analytics (America/New_York vs UTC):
    //    2026-11-02 copied raw, 2026-11-01 and 2026-11-03 stored as UTC totals.
    const [nyProject] = await db
      .insert(schema.projects)
      .values({ name: "Mixed NY", timeZone: "America/New_York" })
      .returning();
    const nyId = nyProject?.id as string;
    await addTestConnector(db, nyId, {
      type: "ga4",
      name: "GA4 UTC",
      config: { propertyId: "10", timeZone: "UTC" },
    });
    const nyNet = await addTestConnector(db, nyId, {
      type: "mediavine",
      name: "MV NY",
      config: { siteId: "10", domain: "example.com" },
    });
    const nyDays = ["2026-11-01", "2026-11-02", "2026-11-03"];
    await db.insert(schema.adDaily).values(
      nyDays.map((date) => ({
        connectorId: nyNet.id,
        date,
        currency: "USD",
        revenue: "24",
        impressions: 2400,
        clicks: null,
        pageviews: 2400,
      })),
    );
    await db.insert(schema.adPages).values(
      nyDays.map((date) => ({
        connectorId: nyNet.id,
        date,
        page: "https://example.com/a",
        pageKey: "/a",
        currency: "USD",
        revenue: "24",
        impressions: 2400,
        clicks: null,
        pageviews: 2400,
      })),
    );
    await db.insert(schema.adDayState).values(
      nyDays.map((date) => ({
        connectorId: nyNet.id,
        date,
        state: "final" as const,
        pages: true,
      })),
    );
    const nyAsked: [Date, Date][] = [];
    const nyAnalytics = {
      profile: async () => ({
        raw: { from: "2026-11-02", to: "2026-11-02", days: [["2026-11-02", "2026-11-02"]] },
        totals: { from: "2026-10-01", to: "2026-11-03", firstData: "2026-10-01" },
      }),
      query: async (_id: string, q: SQL, options?: { ranges?: [Date, Date][] }) => {
        const { sql: text, params } = dialect.sqlToQuery(q);
        const byDay = text.includes("strftime") || text.includes("date::varchar");
        const key = text.includes("page_key in") ? "/a" : null;
        if (text.includes("totals_days") || text.includes("totals_breakdowns")) {
          const matched = nyDays.filter((d) => params.includes(d));
          return byDay
            ? matched.map((day) => ({ day, key, views: 2400 }))
            : [{ day: null, key, views: matched.length * 2400 }];
        }
        const range = options?.ranges?.[0];
        if (range) nyAsked.push(range);
        // Simulate 100 views/hour across the queried raw window (19h -> 1,900 on 11-02,
        // plus 500 spillover onto 11-01 when the raw run starts at 11-02T00:00Z = 11-01 19:00 NY).
        const startIso = range?.[0]?.toISOString();
        const spillover = startIso === "2026-11-02T00:00:00.000Z";
        if (!byDay) return [{ day: null, key, views: spillover ? 2400 : 1900 }];
        return spillover
          ? [
              { day: "2026-11-01", key, views: 500 },
              { day: "2026-11-02", key, views: 1900 },
            ]
          : [{ day: "2026-11-02", key, views: 1900 }];
      },
    } as unknown as AnalyticsEngine;

    // 2 Nov (raw, 19h) + 3 Nov (totals, 24h): 2 Nov and range total RPM must be withheld.
    const nyRawToTotals = await adsTotals(
      { db, analytics: nyAnalytics },
      { projectId: nyId, from: "2026-11-02", to: "2026-11-03", now: boundNow },
    );
    expect(nyAsked[0]?.map((d) => d.toISOString())).toEqual([
      "2026-11-02T05:00:00.000Z",
      "2026-11-03T00:00:00.000Z",
    ]);
    expect(nyRawToTotals.totals?.pageviews).toBeNull();
    expect(nyRawToTotals.totals?.pragnaticsRpm).toBeNull();
    expect(nyRawToTotals.meta.pragnaticsRpm).toEqual({
      available: false,
      reason: "incomplete_hours",
    });
    expect(nyRawToTotals.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-02", null, null],
      ["2026-11-03", 2400, 10],
    ]);
    expect(nyRawToTotals.meta.notes).toContainEqual(
      expect.stringMatching(
        /^Pragnatics RPM's site pageviews, 2026-11-02: the hours from 2 Nov 19:00 to 3 Nov 00:00 \(America\/New_York\) are left out\. They belong to the connector's day 2026-11-03/,
      ),
    );
    const nyPage = await adsPage(
      { db, analytics: nyAnalytics },
      { projectId: nyId, page: "/a", from: "2026-11-02", to: "2026-11-03", now: boundNow },
    );
    expect(nyPage.totals?.pragnaticsRpm).toBeNull();
    expect(nyPage.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-02", null, null],
      ["2026-11-03", 2400, 10],
    ]);

    // 1 Nov (totals) + 2 Nov (raw) + 3 Nov (totals): 72h UTC total stands,
    // while both distorted boundary days (1 Nov 29h spillover, 2 Nov 19h short) are withheld.
    const nySandwich = await adsTotals(
      { db, analytics: nyAnalytics },
      { projectId: nyId, from: "2026-11-01", to: "2026-11-03", now: boundNow },
    );
    expect(nySandwich.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
    expect(nySandwich.totals?.pageviews).toBe(7200);
    expect(nySandwich.totals?.pragnaticsRpm).toBe(10);
    expect(nySandwich.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-01", null, null],
      ["2026-11-02", null, null],
      ["2026-11-03", 2400, 10],
    ]);

    // 2. Ad time zone ahead of analytics (Asia/Kolkata vs UTC):
    //    (a) 1 Nov totals + 2 Nov raw (with 3 Nov copied raw): 2 Nov misses 00:00..05:30 IST.
    const [istProject] = await db
      .insert(schema.projects)
      .values({ name: "Mixed IST", timeZone: "Asia/Kolkata" })
      .returning();
    const istId = istProject?.id as string;
    await addTestConnector(db, istId, {
      type: "ga4",
      name: "GA4 UTC",
      config: { propertyId: "11", timeZone: "UTC" },
    });
    const istNet = await addTestConnector(db, istId, {
      type: "adsense",
      name: "AdSense IST",
      config: { accountId: "pub-11", siteId: null, timeZone: "Asia/Kolkata" },
    });
    await db.insert(schema.adDaily).values(
      nyDays.map((date) => ({
        connectorId: istNet.id,
        date,
        currency: "USD",
        revenue: "24",
        impressions: 2400,
        clicks: 5,
        pageviews: 2400,
      })),
    );
    await db.insert(schema.adDayState).values(
      nyDays.map((date) => ({
        connectorId: istNet.id,
        date,
        state: "final" as const,
        pages: true,
      })),
    );
    const istTotalsToRawAnalytics = {
      profile: async () => ({
        raw: { from: "2026-11-02", to: "2026-11-03", days: [["2026-11-02", "2026-11-03"]] },
        totals: { from: "2026-10-01", to: "2026-11-01", firstData: "2026-10-01" },
      }),
      query: async (_id: string, q: SQL) => {
        const { sql: text } = dialect.sqlToQuery(q);
        const byDay = text.includes("strftime") || text.includes("date::varchar");
        if (text.includes("totals_days"))
          return [{ day: byDay ? "2026-11-01" : null, key: null, views: 2400 }];
        // 18.5 hours on 2026-11-02 IST -> 1,850 views.
        return [{ day: byDay ? "2026-11-02" : null, key: null, views: 1850 }];
      },
    } as unknown as AnalyticsEngine;
    const istTotalsToRaw = await adsTotals(
      { db, analytics: istTotalsToRawAnalytics },
      { projectId: istId, from: "2026-11-01", to: "2026-11-02", now: boundNow },
    );
    expect(istTotalsToRaw.totals?.pageviews).toBeNull();
    expect(istTotalsToRaw.totals?.pragnaticsRpm).toBeNull();
    expect(istTotalsToRaw.meta.pragnaticsRpm).toEqual({
      available: false,
      reason: "incomplete_hours",
    });
    expect(istTotalsToRaw.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-01", 2400, 10],
      ["2026-11-02", null, null],
    ]);
    expect(istTotalsToRaw.meta.notes).toContainEqual(
      expect.stringMatching(
        /^Pragnatics RPM's site pageviews, 2026-11-02: the hours from 2 Nov 00:00 to 2 Nov 05:30 \(Asia\/Kolkata\) are left out\. They belong to the connector's day 2026-11-01/,
      ),
    );

    //    (b) 1-2 Nov raw + 3 Nov totals in IST: raw spills 5.5h onto 3 Nov totals (29.5h).
    const istRawToTotalsAnalytics = {
      profile: async () => ({
        raw: { from: "2026-11-01", to: "2026-11-02", days: [["2026-11-01", "2026-11-02"]] },
        totals: { from: "2026-10-01", to: "2026-11-03", firstData: "2026-10-01" },
      }),
      query: async (_id: string, q: SQL) => {
        const { sql: text } = dialect.sqlToQuery(q);
        const byDay = text.includes("strftime") || text.includes("date::varchar");
        if (text.includes("totals_days"))
          return [{ day: byDay ? "2026-11-03" : null, key: null, views: 2400 }];
        return byDay
          ? [
              { day: "2026-11-02", key: null, views: 2400 },
              { day: "2026-11-03", key: null, views: 550 },
            ]
          : [{ day: null, key: null, views: 2950 }];
      },
    } as unknown as AnalyticsEngine;
    const istRawToTotals = await adsTotals(
      { db, analytics: istRawToTotalsAnalytics },
      { projectId: istId, from: "2026-11-02", to: "2026-11-03", now: boundNow },
    );
    expect(istRawToTotals.totals?.pageviews).toBeNull();
    expect(istRawToTotals.totals?.pragnaticsRpm).toBeNull();
    expect(istRawToTotals.meta.pragnaticsRpm).toEqual({
      available: false,
      reason: "incomplete_hours",
    });
    expect(istRawToTotals.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-02", 2400, 10],
      ["2026-11-03", null, null],
    ]);

    // 3. Same time zone (UTC analytics + UTC ads): mixed raw + totals has zero boundary loss.
    const [utcProject] = await db
      .insert(schema.projects)
      .values({ name: "Mixed UTC", timeZone: "UTC" })
      .returning();
    const utcId = utcProject?.id as string;
    await addTestConnector(db, utcId, {
      type: "ga4",
      name: "GA4 UTC",
      config: { propertyId: "12", timeZone: "UTC" },
    });
    const utcNet = await addTestConnector(db, utcId, {
      type: "adsense",
      name: "AdSense UTC",
      config: { accountId: "pub-12", siteId: null, timeZone: "UTC" },
    });
    await db.insert(schema.adDaily).values(
      ["2026-11-02", "2026-11-03"].map((date) => ({
        connectorId: utcNet.id,
        date,
        currency: "USD",
        revenue: "24",
        impressions: 2400,
        clicks: 5,
        pageviews: 2400,
      })),
    );
    await db.insert(schema.adDayState).values(
      ["2026-11-02", "2026-11-03"].map((date) => ({
        connectorId: utcNet.id,
        date,
        state: "final" as const,
        pages: true,
      })),
    );
    const utcMixed = await adsTotals(
      {
        db,
        analytics: {
          profile: async () => ({
            raw: { from: "2026-11-02", to: "2026-11-02", days: [["2026-11-02", "2026-11-02"]] },
            totals: { from: "2026-10-01", to: "2026-11-03", firstData: "2026-10-01" },
          }),
          query: async (_id: string, q: SQL) => {
            const { sql: text } = dialect.sqlToQuery(q);
            const byDay = text.includes("strftime") || text.includes("date::varchar");
            if (text.includes("totals_days"))
              return [{ day: byDay ? "2026-11-03" : null, key: null, views: 2400 }];
            return [{ day: byDay ? "2026-11-02" : null, key: null, views: 2400 }];
          },
        } as unknown as AnalyticsEngine,
      },
      { projectId: utcId, from: "2026-11-02", to: "2026-11-03", now: boundNow },
    );
    expect(utcMixed.meta.pragnaticsRpm).toEqual({ available: true, reason: null });
    expect(utcMixed.totals?.pageviews).toBe(4800);
    expect(utcMixed.totals?.pragnaticsRpm).toBe(10);
    expect(utcMixed.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-02", 2400, 10],
      ["2026-11-03", 2400, 10],
    ]);

    // 4. 26-hour offset (Etc/GMT+12 analytics vs Pacific/Kiritimati ads, 1 Nov totals -> 2 Nov raw):
    //    The raw window runs backward and is skipped; 1 Nov keeps its totals and the note never
    //    falsely claims the whole range is 0.
    const [wideProject] = await db
      .insert(schema.projects)
      .values({ name: "Mixed 26h", timeZone: "Pacific/Kiritimati" })
      .returning();
    const wideId = wideProject?.id as string;
    await addTestConnector(db, wideId, {
      type: "ga4",
      name: "GA4 GMT+12",
      config: { propertyId: "13", timeZone: "Etc/GMT+12" },
    });
    const wideNet = await addTestConnector(db, wideId, {
      type: "adsense",
      name: "AdSense +14",
      config: { accountId: "pub-13", siteId: null, timeZone: "Pacific/Kiritimati" },
    });
    await db.insert(schema.adDaily).values(
      ["2026-11-01", "2026-11-02"].map((date) => ({
        connectorId: wideNet.id,
        date,
        currency: "USD",
        revenue: "24",
        impressions: 2400,
        clicks: 5,
        pageviews: 2400,
      })),
    );
    await db.insert(schema.adDayState).values(
      ["2026-11-01", "2026-11-02"].map((date) => ({
        connectorId: wideNet.id,
        date,
        state: "final" as const,
        pages: true,
      })),
    );
    const wideRes = await adsTotals(
      {
        db,
        analytics: {
          profile: async () => ({
            raw: { from: "2026-11-02", to: "2026-11-03", days: [["2026-11-02", "2026-11-03"]] },
            totals: { from: "2026-10-01", to: "2026-11-01", firstData: "2026-10-01" },
          }),
          query: async (_id: string, q: SQL) => {
            const { sql: text } = dialect.sqlToQuery(q);
            const byDay = text.includes("strftime") || text.includes("date::varchar");
            if (text.includes("totals_days"))
              return [{ day: byDay ? "2026-11-01" : null, key: null, views: 2400 }];
            throw new Error("Skipped empty raw window should not be queried");
          },
        } as unknown as AnalyticsEngine,
      },
      { projectId: wideId, from: "2026-11-01", to: "2026-11-02", now: boundNow },
    );
    expect(wideRes.totals?.pageviews).toBeNull();
    expect(wideRes.totals?.pragnaticsRpm).toBeNull();
    expect(wideRes.meta.pragnaticsRpm).toEqual({ available: false, reason: "incomplete_hours" });
    expect(wideRes.days.map((d) => [d.date, d.pageviews, d.pragnaticsRpm])).toEqual([
      ["2026-11-01", 2400, 10],
      ["2026-11-02", null, null],
    ]);
    expect(wideRes.meta.notes.join(" ")).not.toContain("numbers are 0");
    expect(wideRes.meta.notes).toContainEqual(
      expect.stringMatching(
        /^Pragnatics RPM's site pageviews, 2026-11-02: all hours from .* \(Pacific\/Kiritimati\) belong to totals day 2026-11-01, so that day's pageviews and pragnaticsRpm are null\.$/,
      ),
    );
  });

  it("never adds up two currencies", async () => {
    await db.update(schema.adDaily).set({ currency: "EUR" }).where(sql`connector_id = ${adsense}`);
    await db.update(schema.adPages).set({ currency: "EUR" }).where(sql`connector_id = ${adsense}`);
    const a = await adsTotals(s, { projectId, from: "2026-11-01", to: "2026-11-02", now });
    expect(a.currency).toBeNull();
    expect(a.totals).toBeNull();
    expect(a.connectors.map((c) => c.currency).sort()).toEqual(["EUR", "USD"]);
    expect(a.meta.notes.join(" ")).toMatch(/different currencies/);
    await expect(
      adsPages(s, { projectId, from: "2026-11-01", to: "2026-11-02", now }),
    ).rejects.toBeInstanceOf(AdsCurrencyMixed);
    const one = await adsPages(s, {
      projectId,
      connector: "AdSense",
      from: "2026-11-01",
      to: "2026-11-02",
      now,
    });
    expect(one.currency).toBe("EUR");
  });

  it("says when there is no ad connector", async () => {
    const [other] = await db.insert(schema.projects).values({ name: "Other" }).returning();
    await expect(adsTotals(s, { projectId: other?.id as string })).rejects.toThrow(
      /No ad network connector/,
    );
  });

  /** A project with two USD-or-EUR ad connectors and no primary analytics connector. */
  const twoNetworks = async (name: string) => {
    const [project] = await db.insert(schema.projects).values({ name }).returning();
    const id = project?.id as string;
    const a = await addTestConnector(db, id, {
      type: "mediavine",
      name: `${name} A`,
      config: { siteId: "2" },
    });
    const b = await addTestConnector(db, id, {
      type: "raptive",
      name: `${name} B`,
      config: { siteId: "s" },
    });
    return { id, a: a.id, b: b.id };
  };
  const daily = (connectorId: string, date: string, revenue: string, currency: string) => ({
    connectorId,
    date,
    currency,
    revenue,
    impressions: null,
    clicks: null,
    pageviews: 100,
  });
  const pageRow = (
    connectorId: string,
    date: string,
    path: string,
    revenue: string,
    currency = "USD",
  ) => ({
    connectorId,
    date,
    page: path,
    pageKey: path,
    currency,
    revenue,
    impressions: null,
    clicks: null,
    pageviews: 10,
  });

  it("works out the compared period's currency on its own", async () => {
    const p = await twoNetworks("Compare");
    await db
      .insert(schema.adDaily)
      .values([
        daily(p.a, "2026-11-08", "5", "USD"),
        daily(p.a, "2026-11-09", "5", "USD"),
        daily(p.a, "2026-11-06", "10", "USD"),
        daily(p.b, "2026-11-07", "20", "EUR"),
      ]);
    await db
      .insert(schema.adDayState)
      .values(
        ["2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09"].flatMap((date) =>
          [p.a, p.b].map((connectorId) => ({ connectorId, date, state: "final" as const })),
        ),
      );
    const a = await adsTotals(s, {
      projectId: p.id,
      from: "2026-11-08",
      to: "2026-11-09",
      compare: "previous",
      now,
    });
    expect(a.currency).toBe("USD");
    expect(a.totals?.revenue).toBe("10");
    // USD 10 and EUR 20 are never "30": the compared period has no combined total.
    expect(a.previousCurrency).toBeNull();
    expect(a.previous).toBeNull();
    const byId = new Map(a.connectors.map((c) => [c.id, c]));
    expect(byId.get(p.a)).toMatchObject({ previousCurrency: "USD", previous: { revenue: "10" } });
    // The EUR connector's previous revenue is shown, in EUR.
    expect(byId.get(p.b)).toMatchObject({ previousCurrency: "EUR", previous: { revenue: "20" } });
    expect(a.meta.notes.join(" ")).toMatch(/compared period has revenue in more than one currency/);
  });

  it("never adds up two currencies within one connector's pages", async () => {
    const p = await twoNetworks("Switch");
    await db
      .insert(schema.adPages)
      .values([
        pageRow(p.a, "2026-11-01", "/x", "10", "USD"),
        pageRow(p.a, "2026-11-02", "/x", "20", "EUR"),
      ]);
    await db
      .insert(schema.adDaily)
      .values([daily(p.a, "2026-11-01", "10", "USD"), daily(p.a, "2026-11-02", "20", "EUR")]);
    await db.insert(schema.adDayState).values([
      { connectorId: p.a, date: "2026-11-01", state: "final" as const, pages: true },
      { connectorId: p.a, date: "2026-11-02", state: "final" as const, pages: true },
    ]);
    const q = { projectId: p.id, connector: `Switch A`, from: "2026-11-01", to: "2026-11-02", now };
    await expect(adsPage(s, { ...q, page: "/x" })).rejects.toBeInstanceOf(AdsCurrencyMixed);
    await expect(adsPages(s, q)).rejects.toThrow(/different currencies \(EUR, USD\)/);
    // One currency in the range: answered.
    const one = await adsPage(s, { ...q, page: "/x", to: "2026-11-01" });
    expect(one).toMatchObject({ currency: "USD", totals: { revenue: "10" } });
  });

  it("says in pageNotes and meta.pragnaticsRpm when there is no primary", async () => {
    const p = await twoNetworks("No primary");
    await db.insert(schema.adPages).values([pageRow(p.a, "2026-11-01", "/x", "1")]);
    await db.insert(schema.adDaily).values([daily(p.a, "2026-11-01", "1", "USD")]);
    await db
      .insert(schema.adDayState)
      .values([{ connectorId: p.a, date: "2026-11-01", state: "final" as const, pages: true }]);
    const q = { projectId: p.id, from: "2026-11-01", to: "2026-11-01", now };
    const noPrimary = "this project has no primary analytics connector";
    const want = { available: false, reason: "no_primary" };
    const pages = await adsPages(s, q);
    expect(pages.pages[0]?.pragnaticsRpm).toBeNull();
    expect(pages.meta.pragnaticsRpm).toEqual(want);
    expect(pages.meta.pageNotes.join(" ")).toContain(noPrimary);
    const page = await adsPage(s, { ...q, page: "/x" });
    expect(page.meta.pragnaticsRpm).toEqual(want);
    expect(page.meta.pageNotes.join(" ")).toContain(noPrimary);
    const totals = await adsTotals(s, q);
    expect(totals.totals?.pragnaticsRpm).toBeNull();
    expect(totals.meta.pragnaticsRpm).toEqual(want);
    expect(totals.meta.pageNotes.filter((n) => n.includes(noPrimary))).toHaveLength(1);
  });

  it("says a page is at least when a connector capped a day it has no row on", async () => {
    const p = await twoNetworks("Capped");
    // A's page rows hit the limit on 11-02; /x has a row there only from B.
    await db.insert(schema.adDayState).values([
      {
        connectorId: p.a,
        date: "2026-11-02",
        state: "final" as const,
        pages: true,
        pagesCapped: true,
      },
      { connectorId: p.b, date: "2026-11-02", state: "final" as const, pages: true },
    ]);
    await db
      .insert(schema.adPages)
      .values([
        pageRow(p.a, "2026-11-02", "/y", "3"),
        pageRow(p.b, "2026-11-02", "/x", "1"),
        pageRow(p.b, "2026-11-02", "/y", "1"),
      ]);
    await db
      .insert(schema.adDaily)
      .values([daily(p.a, "2026-11-02", "4", "USD"), daily(p.b, "2026-11-02", "2", "USD")]);
    const a = await adsPages(s, { projectId: p.id, from: "2026-11-02", to: "2026-11-02", now });
    expect(a.pages.map((x) => [x.pageKey, x.atLeast])).toEqual([
      ["/y", false],
      ["/x", true],
    ]);
  });

  /** A project with the ad connectors asked (type and name) and no primary. */
  const withNetworks = async (name: string, list: { type: string; name: string }[]) => {
    const [project] = await db.insert(schema.projects).values({ name }).returning();
    const id = project?.id as string;
    const made: Record<string, string> = {};
    for (const c of list)
      made[c.name] = (
        await addTestConnector(db, id, {
          type: c.type as never,
          name: c.name,
          config: c.type === "gam" ? { networkCode: "1", timeZone: "UTC" } : { siteId: "1" },
        })
      ).id;
    return { id, made };
  };
  const dayRow = (
    connectorId: string,
    date: string,
    revenue: string,
    pageviews: number | null,
  ) => ({
    connectorId,
    date,
    currency: "USD",
    revenue,
    impressions: null,
    clicks: null,
    pageviews,
  });
  const states = (connectorIds: string[], days: string[]) =>
    connectorIds.flatMap((connectorId) =>
      days.map((date) => ({ connectorId, date, state: "final" as const, pages: true })),
    );

  it("works out a combined RPM only from networks and days with network pageviews", async () => {
    const p = await withNetworks("Combined RPM", [
      { type: "mediavine", name: "MV" },
      { type: "gam", name: "GAM" },
      { type: "sovrn", name: "Sovrn" },
    ]);
    const mvId = p.made.MV as string;
    const gamId = p.made.GAM as string;
    const sovrnId = p.made.Sovrn as string;
    await db.insert(schema.adDaily).values([
      // Mediavine: $8 per 1,000 on 11-01; 11-02 has no pageviews yet (0).
      dayRow(mvId, "2026-11-01", "8", 1000),
      dayRow(mvId, "2026-11-02", "4", 0),
      dayRow(gamId, "2026-11-01", "10", null),
      dayRow(gamId, "2026-11-02", "10", null),
      dayRow(sovrnId, "2026-11-01", "5", null),
    ]);
    await db
      .insert(schema.adDayState)
      .values(states([mvId, gamId, sovrnId], ["2026-11-01", "2026-11-02"]));
    await db.insert(schema.adPages).values([
      { ...pageRow(mvId, "2026-11-01", "/a", "2"), pageviews: 250 },
      { ...pageRow(mvId, "2026-11-02", "/a", "1"), pageviews: 0 },
    ]);
    const q = { projectId: p.id, from: "2026-11-01", to: "2026-11-02", now };
    const a = await adsTotals(s, { ...q, compare: "previous" });
    // Revenue counts everything; RPM only Mediavine's 11-01: 8 / 1,000 × 1,000.
    expect(a.totals?.revenue).toBe("37");
    expect(a.totals?.networkPageviews).toBe(1000);
    expect(a.totals?.rpm).toBe(8);
    expect(a.days.map((d) => [d.date, d.revenue, d.rpm])).toEqual([
      ["2026-11-01", "23", 8],
      ["2026-11-02", "14", null],
    ]);
    const byId = new Map(a.connectors.map((c) => [c.id, c]));
    expect(byId.get(mvId)?.totals?.rpm).toBe(8);
    expect(byId.get(gamId)?.totals?.rpm).toBeNull();
    // The compared period has no data: null, not an RPM.
    expect(a.previous).toBeNull();
    // The note names the connectors and days left out.
    expect(a.meta.notes).toContain(
      'rpm counts only the revenue of connectors and days that report network pageviews, so it leaves out the revenue of "MV" on 1 day(s) without network pageviews, "GAM" (no network pageviews), "Sovrn" (no network pageviews). revenue and pragnaticsRpm count all revenue.',
    );
    expect(a.meta.pageNotes).toContain(
      "RPM counts only networks and days that report pageviews, so it leaves out the revenue of MV on 1 day without its pageviews, GAM, Sovrn.",
    );
    const over = await adsOverTime(s, q);
    expect(over.days.map((d) => d.rpm)).toEqual([8, null]);
    // Pages: the page's RPM leaves out its day without pageviews (2 / 250 × 1,000).
    const pages = await adsPages(s, q);
    expect(pages.pages[0]).toMatchObject({ pageKey: "/a", revenue: "3", rpm: 8 });
    const page = await adsPage(s, { ...q, page: "/a" });
    expect(page.totals).toMatchObject({ revenue: "3", rpm: 8 });
    expect(page.days.map((d) => d.rpm)).toEqual([8, null]);
  });

  it("adds up, works out and averages every metric, only from connectors that give it", async () => {
    const p = await withNetworks("Metrics", [
      { type: "mediavine", name: "MV" },
      { type: "gam", name: "GAM" },
      { type: "mgid", name: "MGID" },
    ]);
    const mvId = p.made.MV as string;
    const gamId = p.made.GAM as string;
    const mgidId = p.made.MGID as string;
    const row = (
      connectorId: string,
      date: string,
      revenue: string,
      numbers: { impressions?: number; clicks?: number; pageviews?: number },
      metrics: Record<string, number | string>,
    ) => ({
      connectorId,
      date,
      currency: "USD",
      revenue,
      impressions: numbers.impressions ?? null,
      clicks: numbers.clicks ?? null,
      pageviews: numbers.pageviews ?? null,
      metrics,
    });
    await db.insert(schema.adDaily).values([
      // Mediavine: paid impressions, its own viewability % (no counts), signed adjustments.
      row(
        mvId,
        "2026-11-01",
        "10",
        { impressions: 2000, pageviews: 1000 },
        {
          sessions: 500,
          filled_impressions: 2100,
          viewability: "70",
          adjustments: "-1.5",
          non_auction_revenue: "1",
        },
      ),
      // Sessions not in yet (0): left out of session RPM, as RPM leaves out 0 pageviews.
      row(
        mvId,
        "2026-11-02",
        "6",
        { impressions: 1000, pageviews: 0 },
        {
          sessions: 0,
          filled_impressions: 1050,
          viewability: "60",
          adjustments: "0.25",
        },
      ),
      // Ad Manager: request and viewability counts.
      row(
        gamId,
        "2026-11-01",
        "20",
        { impressions: 4000, clicks: 8 },
        {
          ad_requests: 5000,
          matched_ad_requests: 4500,
          measurable_impressions: 3800,
          viewable_impressions: 2660,
          sessions: 1000,
        },
      ),
      row(
        gamId,
        "2026-11-02",
        "10",
        { impressions: 2000, clicks: 2 },
        {
          ad_requests: 2500,
          matched_ad_requests: 2000,
          measurable_impressions: 2000,
          viewable_impressions: 1000,
        },
      ),
      // MGID: only its own rates (no impressions): approximate.
      row(
        mgidId,
        "2026-11-01",
        "3",
        { pageviews: 3000 },
        {
          measurable_impressions: 6000,
          mgid_visibility_rate: "50",
          cpm: "0.5",
          ad_ctr: "0.2",
        },
      ),
    ]);
    await db.insert(schema.adDayState).values(
      states([mvId, gamId, mgidId], ["2026-11-01", "2026-11-02"]).map((x) => ({
        ...x,
        metricsVersion: AD_METRICS_VERSION,
        pagesMetricsVersion: AD_METRICS_VERSION,
      })),
    );
    await db.insert(schema.adPages).values([
      // As seen live: no paid impressions on Mediavine pages, its own CPM kept.
      {
        ...pageRow(mvId, "2026-11-01", "/a", "4"),
        pageviews: 400,
        metrics: {
          auction_cpm: "2",
          filled_impressions: 2100,
          paid_fill_rate: "90",
          monetizable_pageviews: 380,
        },
      },
      {
        ...pageRow(mvId, "2026-11-02", "/a", "2"),
        impressions: 500,
        pageviews: 100,
        metrics: { filled_impressions: 520 },
      },
      { ...pageRow(mvId, "2026-11-02", "/b", "1"), impressions: 100, pageviews: 50, metrics: {} },
    ]);
    const q = { projectId: p.id, from: "2026-11-01", to: "2026-11-02", now };
    const a = await adsTotals(s, q);
    const m = a.totals?.metrics ?? {};
    // Sums: only connectors that give them; money as exact text.
    expect(m.sessions).toBe(1500);
    expect(m.adjustments).toBe("-1.25");
    expect(m.non_auction_revenue).toBe("1");
    expect(m.filled_impressions).toBe(3150);
    // Derived from sums, only rows with both numbers: (10 + 20) / (500 + 1,000) × 1,000,
    // money as exact decimal text.
    expect(m.session_rpm).toBe("20");
    // Ad Manager's fill rate is impressions ÷ ad requests (6,000 / 7,500); its
    // coverage is matched ÷ ad requests (6,500 / 7,500).
    expect(m.fill_rate).toBe(80);
    expect(m.coverage).toBe(86.6667);
    expect(m.ctr).toBe(0.1667);
    // CPM: only rows with revenue and impressions (46 / 9,000 × 1,000), exact
    // text; MGID's own CPM (no impressions) is never mixed in.
    expect(m.cpm).toMatch(/^5\.1111111111/);
    // Viewability: only Ad Manager's counts (3,660 / 5,800); Mediavine's own
    // percentage has no measured impressions behind it.
    expect(m.viewability).toBe(63.1034);
    // Only MGID gives ad_ctr, without a real denominator: approximate.
    expect(m.ad_ctr).toBe(0.2);
    expect(a.totals?.approximate).toEqual(
      expect.arrayContaining(["ad_ctr", "mgid_visibility_rate"]),
    );
    expect(a.totals?.approximate).not.toContain("cpm");
    expect(a.totals?.approximate).not.toContain("viewability");
    // Missing metrics are absent, never 0.
    expect(m).not.toHaveProperty("funnel_rpm");
    expect(m).not.toHaveProperty("monetizable_sessions");
    // Per connector: its own metrics only.
    const byId = new Map(a.connectors.map((c) => [c.id, c]));
    expect(byId.get(mvId)?.totals?.metrics).toMatchObject({
      sessions: 500,
      session_rpm: "20",
      viewability: 66.6667,
    });
    expect(String(byId.get(mvId)?.totals?.metrics.cpm)).toMatch(/^5\.333333/);
    // Mediavine's viewability: its own percentages by impressions, approximate.
    expect(byId.get(mvId)?.totals?.approximate).toEqual(["viewability"]);
    expect(byId.get(mvId)?.totals?.metrics).not.toHaveProperty("fill_rate");
    expect(byId.get(mgidId)?.totals?.metrics).toEqual({
      measurable_impressions: 6000,
      mgid_visibility_rate: 50,
      cpm: "0.5",
      ad_ctr: 0.2,
    });
    expect(byId.get(mgidId)?.totals?.approximate.sort()).toEqual(
      ["ad_ctr", "cpm", "mgid_visibility_rate"].sort(),
    );
    // A day's own numbers.
    expect(a.days[1]?.metrics).toMatchObject({ sessions: 0, adjustments: "0.25" });
    expect(a.days[1]?.metrics).not.toHaveProperty("session_rpm");
    // meta.metrics: label, unit, how it adds up, which connectors count and how.
    const meta = new Map((a.meta.metrics ?? []).map((x) => [x.key, x]));
    expect(meta.get("session_rpm")).toMatchObject({
      label: "Session RPM",
      unit: "money",
      combine: "derived",
    });
    expect(meta.get("session_rpm")?.connectors.sort()).toEqual([gamId, mvId].sort());
    // Mediavine's day 2 has 0 sessions: it does not count.
    expect(meta.get("session_rpm")?.rows[mvId]).toEqual({ exact: 1, approximate: 0 });
    expect(meta.get("viewability")?.averaged).toEqual([mvId]);
    expect(meta.get("viewability")?.approximate).toEqual([mvId]);
    expect(meta.get("viewability")?.rows).toEqual({
      [gamId]: { exact: 2, approximate: 0 },
      [mvId]: { exact: 0, approximate: 2 },
    });
    expect(meta.get("cpm")?.approximate).toEqual([mgidId]);
    expect(meta.get("ad_ctr")).toMatchObject({
      combine: "weighted",
      unit: "unknown",
      connectors: [mgidId],
    });
    expect(meta.has("funnel_rpm")).toBe(false);
    expect(a.meta.metricsPendingDays).toBe(0);
    // Notes name the connectors a combined metric leaves out, and the approximate ones.
    const notes = a.meta.notes.join("\n");
    expect(notes).toMatch(/Combined [^\n]*fill_rate[^\n]*leave out "(MV", "MGID|MGID", "MV)"/);
    expect(notes).toMatch(/viewability[^\n]*stand-in weight/);
    expect(a.meta.pageNotes.join("\n")).toMatch(/Fill rate[^\n]*leave out (MV, MGID|MGID, MV)/);

    // Pages: Mediavine's auction CPM where paid impressions are missing is approximate.
    const pages = await adsPages(s, { ...q, sort: "cpm" });
    const pa = pages.pages.find((x) => x.pageKey === "/a");
    expect(pa?.metrics).toMatchObject({
      cpm: "4",
      auction_cpm: "2",
      monetizable_pageviews: 380,
      paid_fill_rate: 90,
      filled_impressions: 2620,
    });
    expect(String(pa?.metrics.monetizable_pageview_rpm)).toMatch(/^10\.526315/);
    expect(pa?.approximate.sort()).toEqual(["auction_cpm", "paid_fill_rate"]);
    // Sorted by CPM, highest first: /b (1 / 100 × 1,000 = 10) before /a.
    expect(pages.pages.map((x) => x.pageKey)).toEqual(["/b", "/a"]);
    expect((pages.meta.metrics ?? []).map((x) => x.key)).toContain("paid_fill_rate");
    const one = await adsPage(s, { ...q, page: "/a" });
    expect(one.totals?.metrics).toMatchObject({ paid_fill_rate: 90 });
    await expect(adsPages(s, { ...q, sort: "nope" })).rejects.toThrow(/metric key/);

    // A day not read again yet for new metrics: counted and said.
    await db.execute(sql`update ad_day_state set metrics_version = 0
      where connector_id = ${gamId} and date = '2026-11-02'`);
    const pending = await adsTotals(s, q);
    expect(pending.meta.metricsPendingDays).toBe(1);
    expect(pending.meta.pageNotes.join(" ")).toMatch(/reading older days again/);
    // Page answers count the page rows' own version, not the totals'.
    expect((await adsPages(s, q)).meta.metricsPendingDays).toBe(0);
    await db.execute(sql`update ad_day_state set pages_metrics_version = 0
      where connector_id = ${mvId} and date = '2026-11-01'`);
    expect((await adsPages(s, q)).meta.metricsPendingDays).toBe(1);
    // Out of tries: incomplete, not pending.
    await db.execute(sql`update ad_day_state set metrics_tries = 5,
      metrics_tries_version = ${AD_METRICS_VERSION}
      where connector_id = ${mvId} and date = '2026-11-01'`);
    const gaveUp = await adsPages(s, q);
    expect(gaveUp.meta).toMatchObject({ metricsPendingDays: 0, metricsIncompleteDays: 1 });
  });

  it("names only connectors whose rows count toward a metric, per period", async () => {
    const p = await withNetworks("Contributors", [
      { type: "adsense", name: "AS" },
      { type: "mediavine", name: "MV" },
    ]);
    const asId = p.made.AS as string;
    const mvId = p.made.MV as string;
    const day = (
      connectorId: string,
      date: string,
      revenue: string | null,
      impressions: number | null,
      metrics: Record<string, number | string> = {},
    ) => ({
      connectorId,
      date,
      currency: "USD",
      revenue,
      impressions,
      clicks: null,
      pageviews: null,
      metrics,
    });
    await db.insert(schema.adDaily).values([
      // AdSense: revenue one day, impressions the other: no CPM from it.
      day(asId, "2026-11-01", "5", null),
      day(asId, "2026-11-02", null, 1000),
      // Mediavine: CPM from counts on 11-02 only; 11-01 is the compared period.
      day(mvId, "2026-11-01", "1", null, { sessions: 10 }),
      day(mvId, "2026-11-02", "4", 2000, { clicks_spam_ratio: "2" }),
    ]);
    await db.insert(schema.adDayState).values(
      states([asId, mvId], ["2026-11-01", "2026-11-02"]).map((x) => ({
        ...x,
        metricsVersion: AD_METRICS_VERSION,
      })),
    );
    const a = await adsTotals(s, {
      projectId: p.id,
      from: "2026-11-02",
      to: "2026-11-02",
      compare: "previous",
      now,
    });
    const meta = new Map((a.meta.metrics ?? []).map((x) => [x.key, x]));
    expect(meta.get("cpm")?.connectors).toEqual([mvId]);
    expect(a.totals?.metrics.cpm).toBe("2");
    // A weighted metric whose real denominator (clicks) is missing: approximate.
    expect(meta.get("clicks_spam_ratio")?.approximate).toEqual([mvId]);
    // The compared period's own list: sessions there, no CPM.
    const before = new Map((a.meta.previousMetrics ?? []).map((x) => [x.key, x]));
    expect(before.get("sessions")?.connectors).toEqual([mvId]);
    expect(before.has("cpm")).toBe(false);
    expect(meta.has("sessions")).toBe(false);

    // All of a range: AdSense's split day never counts toward CPM.
    const all = await adsTotals(s, { projectId: p.id, from: "2026-11-01", to: "2026-11-02", now });
    const m = new Map((all.meta.metrics ?? []).map((x) => [x.key, x]));
    expect(m.get("cpm")?.connectors).toEqual([mvId]);
    expect(m.get("cpm")?.rows).toEqual({ [mvId]: { exact: 1, approximate: 0 } });
  });

  it("weights network averages by the real denominator, exact, never mixed with stand-ins", async () => {
    const p = await withNetworks("Weights", [
      { type: "gam", name: "GAM" },
      { type: "mediavine", name: "MV" },
    ]);
    const gamId = p.made.GAM as string;
    const mvId = p.made.MV as string;
    const row = (
      connectorId: string,
      date: string,
      impressions: number | null,
      metrics: Record<string, number | string>,
    ) => ({
      connectorId,
      date,
      currency: "USD",
      revenue: "1",
      impressions,
      clicks: null,
      pageviews: 100,
      metrics,
    });
    await db.insert(schema.adDaily).values([
      // Bid CPM averaged by bids: (2 × 100 + 4 × 300) / 400 = 3.5.
      row(gamId, "2026-11-01", 10, { bids: 100, bid_average_cpm: "2" }),
      row(gamId, "2026-11-02", 10, { bids: 300, bid_average_cpm: "4" }),
      // Mediavine's auction CPM averaged by paid impressions: (1 × 1,000 + 3 × 3,000) / 4,000.
      row(mvId, "2026-11-01", 1000, { auction_cpm: "1" }),
      row(mvId, "2026-11-02", 3000, { auction_cpm: "3" }),
    ]);
    await db.insert(schema.adDayState).values(
      states([gamId, mvId], ["2026-11-01", "2026-11-02"]).map((x) => ({
        ...x,
        metricsVersion: AD_METRICS_VERSION,
      })),
    );
    const a = await adsTotals(s, { projectId: p.id, from: "2026-11-01", to: "2026-11-02", now });
    const by = new Map(a.connectors.map((c) => [c.id, c.totals]));
    expect(by.get(gamId)?.metrics.bid_average_cpm).toBe("3.5");
    expect(by.get(mvId)?.metrics.auction_cpm).toBe("2.5");
    expect(by.get(mvId)?.approximate).toEqual([]);
  });

  it("keeps Pragnatics RPM on all revenue", async () => {
    const [project] = await db.insert(schema.projects).values({ name: "Prag RPM" }).returning();
    const id = project?.id as string;
    await addTestConnector(db, id, { type: "umami", name: "Umami", saltPeriod: "month" });
    const mvId = (
      await addTestConnector(db, id, { type: "mediavine", name: "MV", config: { siteId: "1" } })
    ).id;
    const gamId = (
      await addTestConnector(db, id, {
        type: "gam",
        name: "GAM",
        config: { networkCode: "1", timeZone: "UTC" },
      })
    ).id;
    await db
      .insert(schema.adDaily)
      .values([dayRow(mvId, "2026-11-01", "8", 1000), dayRow(gamId, "2026-11-01", "12", null)]);
    await db.insert(schema.adDayState).values(states([mvId, gamId], ["2026-11-01"]));
    const a = await adsTotals(s, { projectId: id, from: "2026-11-01", to: "2026-11-01", now });
    expect(a.totals?.rpm).toBe(8);
    // All 20 (with Ad Manager's) over the fake primary's 2,000 pageviews.
    expect(a.totals?.pageviews).toBe(2000);
    expect(a.totals?.pragnaticsRpm).toBe(10);
  });

  it("leaves out notes about RPM and pages when no network in view gives them", async () => {
    const p = await withNetworks("Per day only", [
      { type: "gam", name: "GAM" },
      { type: "sovrn", name: "Sovrn" },
    ]);
    const gamId = p.made.GAM as string;
    const sovrnId = p.made.Sovrn as string;
    await db
      .insert(schema.adDaily)
      .values([dayRow(gamId, "2026-11-01", "10", null), dayRow(sovrnId, "2026-11-01", "5", null)]);
    await db.insert(schema.adDayState).values(states([gamId, sovrnId], ["2026-11-01"]));
    const q = { projectId: p.id, from: "2026-11-01", to: "2026-11-01", now };
    const a = await adsTotals(s, q);
    expect(a.totals?.revenue).toBe("15");
    expect(a.totals?.rpm).toBeNull();
    const all = [...a.meta.notes, ...a.meta.pageNotes].join(" ");
    expect(all).not.toMatch(/rpm is revenue per 1,000|RPM is revenue per 1,000 of the network/);
    expect(all).not.toMatch(/leaves out the revenue/);
    expect(a.meta.pageNotes).toContain(
      "Pragnatics RPM is revenue per 1,000 of your site's pageviews; the network's days may be in another time zone, so it is close, not exact.",
    );
    // No primary: its note still goes just before the Pragnatics RPM line.
    const at = a.meta.pageNotes.findIndex((n) => n.startsWith("Pragnatics RPM is revenue"));
    expect(a.meta.pageNotes[at - 1]).toMatch(/no primary analytics connector/);
    const pages = await adsPages(s, q);
    expect(pages.pages).toEqual([]);
    expect(pages.meta.notes.join(" ")).not.toMatch(/Pages are grouped/);
    // With a network that gives page rows, the note is there.
    const one = await adsPages(s, { ...q, projectId: projectId, connector: "AdSense" });
    expect(one.meta.notes.join(" ")).toMatch(/Pages are grouped/);
  });

  it("says nothing is left out of a single network's RPM with pageviews every day", async () => {
    const p = await withNetworks("Single", [{ type: "mediavine", name: "MV" }]);
    const mvId = p.made.MV as string;
    await db.insert(schema.adDaily).values([dayRow(mvId, "2026-11-01", "8", 1000)]);
    await db.insert(schema.adDayState).values(states([mvId], ["2026-11-01"]));
    const a = await adsTotals(s, { projectId: p.id, from: "2026-11-01", to: "2026-11-01", now });
    expect(a.totals?.rpm).toBe(8);
    expect(a.meta.notes.join(" ")).not.toMatch(/leaves out the revenue/);
    expect(a.meta.notes).toContain(
      "rpm is revenue per 1,000 of the network's own pageviews (networkPageviews), counting only the revenue of connectors and days that report network pageviews; null when none do.",
    );
  });

  it("says how much revenue a network's partial page lists cover, and marks pages at least", async () => {
    const p = await withNetworks("Partial", [{ type: "mediavine", name: "MV" }]);
    const mvId = p.made.MV as string;
    // As Mediavine on 2026-12-01 (live): pages $12.41 of the day's $19.67
    // (has_more false); 2026-11-30 lists every page.
    await db
      .insert(schema.adDaily)
      .values([dayRow(mvId, "2026-11-30", "5", 1000), dayRow(mvId, "2026-12-01", "19.67", 0)]);
    await db.insert(schema.adDayState).values([
      { connectorId: mvId, date: "2026-11-30", state: "final" as const, pages: true },
      {
        connectorId: mvId,
        date: "2026-12-01",
        state: "final" as const,
        pages: true,
        pagesPartial: true,
      },
    ]);
    const row = (date: string, path: string, revenue: string) => ({
      connectorId: mvId,
      date,
      page: path,
      pageKey: path,
      currency: "USD",
      revenue,
      impressions: null,
      clicks: null,
      pageviews: 0,
    });
    await db
      .insert(schema.adPages)
      .values([
        row("2026-11-30", "/a", "3"),
        row("2026-11-30", "/c", "2"),
        row("2026-12-01", "/a", "10"),
        row("2026-12-01", "/b", "2.41"),
      ]);
    const q = { projectId: p.id, from: "2026-11-30", to: "2026-12-01", now };
    const a = await adsPages(s, q);
    expect(a.meta.partialDays).toEqual(["2026-12-01"]);
    expect(a.meta.cappedDays).toEqual([]);
    expect(a.meta.pageNotes).toContain(
      "Mediavine lists only its top pages for each day: on the days whose pages are read, the pages here cover $17.41 of $24.67 revenue.",
    );
    expect(a.meta.notes.join(" ")).toMatch(/"MV": on 1 day\(s\) the network listed only part/);
    // No made-up "other pages" row; a page without a row on the partial day is at least.
    expect(a.pages.map((x) => [x.pageKey, x.revenue, x.atLeast])).toEqual([
      ["/a", "13", false],
      ["/b", "2.41", false],
      ["/c", "2", true],
    ]);
    // A range without a partial day says nothing.
    const full = await adsTotals(s, { ...q, to: "2026-11-30" });
    expect(full.meta.partialDays).toEqual([]);
    expect(full.meta.pageNotes.join(" ")).not.toMatch(/top pages/);
    // One page: at least there too when it has no row on the partial day,
    // never an exact-looking amount where the list says "≥".
    const c = await adsPage(s, { ...q, page: "/c" });
    expect(c.totals).toMatchObject({ revenue: "2", atLeast: true });
    expect(c.connectors[0]?.totals.atLeast).toBe(true);
    expect(c.meta.pageNotes.join(" ")).toMatch(/numbers marked ≥ may be higher/);
    const b = await adsPage(s, { ...q, page: "/b" });
    expect(b.totals?.atLeast).toBeUndefined();
    // A page group's totals are page rows: at least on a partial day, and
    // the compared period's too; never compared as exact.
    await createGroup(db, p.id, "Some");
    await addRule(db, p.id, "Some", "starts_with", "/");
    const group = { field: "group" as const, values: ["Some"] };
    const grouped = await adsTotals(s, { ...q, filters: [group], compare: "previous" });
    expect(grouped.totals).toMatchObject({ revenue: "17.41", atLeast: true });
    expect(grouped.meta.pageNotes.join(" ")).toMatch(/group's numbers marked ≥ may be higher/);
    expect(grouped.meta.pageNotes.join(" ")).toMatch(/the whole site's pages cover/);
    const exact = await adsTotals(s, { ...q, to: "2026-11-30", filters: [group] });
    expect(exact.totals?.atLeast).toBeUndefined();
    // Site totals are the network's own day totals: never at least.
    expect((await adsTotals(s, q)).totals?.atLeast).toBeUndefined();
  });

  it("marks a compared period with fewer days of data as partial: revenue isn't compared", async () => {
    const p = await withNetworks("Short", [{ type: "raptive", name: "RS" }]);
    const id = p.made.RS as string;
    const dates = ["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"];
    await db.insert(schema.adDaily).values(dates.map((d) => dayRow(id, d, "5", 1000)));
    await db
      .insert(schema.adDayState)
      .values(dates.map((date) => ({ connectorId: id, date, state: "final" as const })));
    const ask = (from: string, to: string) =>
      adsTotals(s, { projectId: p.id, from, to, compare: "previous", now });
    // 29 – 30 Nov vs 27 – 28 Nov: 2 days each.
    const even = await ask("2026-11-29", "2026-11-30");
    expect(even.meta.range.days).toBe(2);
    expect(even.meta.previous).toMatchObject({ days: 2 });
    expect(even.meta.previous?.partial).toBeUndefined();
    // 28 Nov – 1 Dec vs 24 – 27 Nov: the days run from the 27th to the 30th, so 3 vs 1.
    const short = await ask("2026-11-28", "2026-12-01");
    expect(short.meta.range.days).toBe(3);
    expect(short.meta.previous).toMatchObject({ days: 1, partial: true });
    expect(short.meta.pageNotes).toContain(
      "Revenue isn't compared: this range has data for 3 days, the compared period for 1.",
    );
    // A compared period with no day at all is no data, not partial.
    const none = await ask("2026-11-27", "2026-11-28");
    expect(none.meta.previous).toMatchObject({ noData: true, days: 0 });
    expect(none.meta.previous?.partial).toBeUndefined();
  });

  it("says which days' page rows may be incomplete, and marks pages at least", async () => {
    const p = await withNetworks("Incomplete", [{ type: "raptive", name: "RA" }]);
    const id = p.made.RA as string;
    await db
      .insert(schema.adDaily)
      .values([dayRow(id, "2026-11-30", "5", 1000), dayRow(id, "2026-12-01", "7", 1000)]);
    await db.insert(schema.adDayState).values([
      { connectorId: id, date: "2026-11-30", state: "final" as const, pages: true },
      {
        connectorId: id,
        date: "2026-12-01",
        state: "final" as const,
        pages: true,
        pagesIncomplete: true,
        pagesTries: 1,
      },
    ]);
    const row = (date: string, path: string, revenue: string) => ({
      connectorId: id,
      date,
      page: path,
      pageKey: path,
      currency: "USD",
      revenue,
      impressions: null,
      clicks: null,
      pageviews: 0,
    });
    await db
      .insert(schema.adPages)
      .values([
        row("2026-11-30", "/a", "3"),
        row("2026-11-30", "/c", "2"),
        row("2026-12-01", "/a", "6"),
      ]);
    const q = { projectId: p.id, from: "2026-11-30", to: "2026-12-01", now };
    const a = await adsPages(s, q);
    expect(a.meta.incompleteDays).toEqual(["2026-12-01"]);
    expect(a.meta.partialDays).toEqual([]);
    expect(a.meta.pageNotes).toContain(
      "On 2026-12-01 the network's page list kept changing while Pragnatics read it, so page revenue for that day may be wrong or incomplete. Pragnatics reads it again later.",
    );
    const notes = a.meta.notes.join(" ");
    expect(notes).toMatch(/On 1 day\(s\) the network's page list kept changing/);
    // A kept read can over-count too: the notes never say only "less".
    expect(notes).toMatch(/may be wrong or incomplete/);
    expect(notes).toMatch(/may be over or under/);
    expect(notes).not.toMatch(/add up to less than it should/);
    // A page without a row on the incomplete day is at least; a page with a
    // row there is not (its row may be over or under).
    expect(a.pages.map((x) => [x.pageKey, x.atLeast])).toEqual([
      ["/a", false],
      ["/c", true],
    ]);
    const before = await adsTotals(s, { ...q, to: "2026-11-30" });
    expect(before.meta.incompleteDays).toEqual([]);
    expect(before.meta.pageNotes.join(" ")).not.toMatch(/kept changing/);
  });

  it("counts pages and revenue over the same days: only days whose pages are read", async () => {
    const p = await withNetworks("Partial unfinished", [{ type: "mediavine", name: "MV" }]);
    const mvId = p.made.MV as string;
    // Two $100 days: the first has $50 of pages read (partial), the second's
    // pages are still being read.
    await db
      .insert(schema.adDaily)
      .values([dayRow(mvId, "2026-11-01", "100", 0), dayRow(mvId, "2026-11-02", "100", 0)]);
    await db.insert(schema.adDayState).values([
      {
        connectorId: mvId,
        date: "2026-11-01",
        state: "final" as const,
        pages: true,
        pagesPartial: true,
      },
      {
        connectorId: mvId,
        date: "2026-11-02",
        state: "final" as const,
        pages: false,
        pagesCursor: "x",
      },
    ]);
    await db.insert(schema.adPages).values({
      connectorId: mvId,
      date: "2026-11-01",
      page: "/a",
      pageKey: "/a",
      currency: "USD",
      revenue: "50",
      impressions: null,
      clicks: null,
      pageviews: 0,
    });
    const a = await adsTotals(s, { projectId: p.id, from: "2026-11-01", to: "2026-11-02", now });
    expect(a.totals?.revenue).toBe("200");
    expect(a.meta.pageNotes).toContain(
      "Mediavine lists only its top pages for each day: on the days whose pages are read, the pages here cover $50.00 of $100.00 revenue.",
    );
  });

  it("starts a connector's history at its first real day; zero days before it are stored, not shown", async () => {
    const p = await withNetworks("Joined", [{ type: "mediavine", name: "MV" }]);
    const mvId = p.made.MV as string;
    // As Mediavine (live): all-zero rows for every day before the site joined
    // (here 2026-10-20 to 2026-10-25), then real days from 2026-10-26, a real
    // zero day on 2026-10-28 and no row at all for 2026-10-29.
    const zero = (date: string) => ({ ...dayRow(mvId, date, "0", 0), impressions: 0 });
    const real = ["2026-10-26", "2026-10-27", "2026-10-30", "2026-10-31"];
    await db
      .insert(schema.adDaily)
      .values([
        ...["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25"].map(
          zero,
        ),
        ...real.map((d) => dayRow(mvId, d, "2", 100)),
        zero("2026-10-28"),
      ]);
    await db
      .insert(schema.adDayState)
      .values(
        states(
          [mvId],
          [
            "2026-10-20",
            "2026-10-21",
            "2026-10-22",
            "2026-10-23",
            "2026-10-24",
            "2026-10-25",
            "2026-10-26",
            "2026-10-27",
            "2026-10-28",
            "2026-10-29",
            "2026-10-30",
            "2026-10-31",
          ],
        ),
      );
    // The zero rows are stored as sent.
    const [stored] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from ad_daily where connector_id = ${mvId}`);
    expect(stored?.n).toBe(11);
    const all = await adsTotals(s, { projectId: p.id, range: "all_time", now });
    expect(all.meta.connectors[0]?.firstDay).toBe("2026-10-26");
    expect(all.meta.firstDay).toBe("2026-10-26");
    expect(all.meta.from).toBe("2026-10-26");
    expect(all.meta.to).toBe("2026-10-31");
    expect(all.totals?.revenue).toBe("8");
    expect(all.days.map((d) => [d.date, d.revenue])).toEqual([
      ["2026-10-26", "2"],
      ["2026-10-27", "2"],
      // A zero day after the first real day stays a real 0.
      ["2026-10-28", "0"],
      // A day without a row is never turned into 0.
      ["2026-10-29", null],
      ["2026-10-30", "2"],
      ["2026-10-31", "2"],
    ]);
    // A custom range over the zero days: the days before the first real day are empty, not 0.
    const over = await adsOverTime(s, {
      projectId: p.id,
      from: "2026-10-24",
      to: "2026-10-27",
      now,
    });
    expect(over.days.map((d) => [d.date, d.revenue])).toEqual([
      ["2026-10-24", null],
      ["2026-10-25", null],
      ["2026-10-26", "2"],
      ["2026-10-27", "2"],
    ]);
    // Only zero days in the range: no data, with the real days in the note.
    const before = await adsTotals(s, {
      projectId: p.id,
      from: "2026-10-20",
      to: "2026-10-25",
      now,
    });
    expect(before.meta.range.noData).toBe(true);
    expect(before.totals).toBeNull();
    expect(before.meta.pageNotes[0]).toBe(
      "No ad revenue for this range: the days run from 2026-10-26 to 2026-10-31.",
    );
  });

  it("shows a connector with only all-zero days as no data yet", async () => {
    const p = await withNetworks("Not joined", [{ type: "mediavine", name: "MV" }]);
    const mvId = p.made.MV as string;
    await db.insert(schema.adDaily).values([
      { ...dayRow(mvId, "2026-11-01", "0", 0), impressions: 0 },
      { ...dayRow(mvId, "2026-11-02", "0", null), impressions: null },
    ]);
    await db.insert(schema.adDayState).values(states([mvId], ["2026-11-01", "2026-11-02"]));
    const a = await adsTotals(s, { projectId: p.id, range: "all_time", now });
    expect(a.meta.connectors[0]?.firstDay).toBeNull();
    expect(a.meta.firstDay).toBeNull();
    expect(a.meta.range.noData).toBe(true);
    expect(a.totals).toBeNull();
    expect(a.meta.pageNotes[0]).toBe("No ad revenue yet.");
  });
});
