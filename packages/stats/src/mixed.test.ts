import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addParts } from "./mixed.ts";
import type {
  RangeVisitorsAnswer,
  RangeVisitorsAsk,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./range-visitors.ts";
import { detail, keyEvents, type Metrics, overTime, overview, type TopRow, top } from "./stats.ts";
import { compareText, orderRows, topOrder, topSorts } from "./top-order.ts";

const url = process.env.TEST_DATABASE_URL;

describe("adding up two parts", () => {
  it("adds counts, never visitors, and works rates out again", () => {
    const totals: Metrics = {
      visitors: null,
      visitorsAtLeast: 10,
      visitorsAtMost: 70,
      visits: 84,
      pageviews: 140,
      pagesPerVisit: 1.67,
      bounceRate: 50,
      avgVisitDuration: 100,
      events: 35,
      engagedVisits: 42,
      engagementRate: 50,
      newVisitors: 28,
      keyEvents: 7,
      revenue: 0,
    };
    const raw: Metrics = {
      ...totals,
      visitors: 3,
      visits: 4,
      pageviews: 6,
      engagedVisits: 4,
      avgVisitDuration: 30,
      events: 2,
      newVisitors: 3,
      keyEvents: 1,
      revenue: 0.5,
    };
    const both = addParts(totals, raw);
    expect(both).toMatchObject({
      visitors: null,
      visitorsAtLeast: 10,
      visitorsAtMost: 73,
      visits: 88,
      pageviews: 146,
      pagesPerVisit: 1.66,
      engagedVisits: 46,
      bounceRate: 47.7,
      engagementRate: 52.3,
      avgVisitDuration: Math.round((100 * 84 + 30 * 4) / 88),
      events: 37,
      newVisitors: 31,
      keyEvents: 8,
      revenue: 0.5,
    });
    // A number one part lacks stays unknown.
    expect(addParts({ ...totals, events: null }, raw).events).toBeNull();
    // Unknown visitors in one part leave no upper bound.
    expect(addParts({ ...totals, visitorsAtMost: null }, raw).visitorsAtMost).toBeNull();
  });
});

const TOTALS_DAYS = ["02", "03", "04", "05", "06", "07", "08"].map((d) => `2026-11-${d}`);
const NOW = new Date("2026-11-11T12:00:00Z");

describe.skipIf(!url)("a range with totals days and raw days", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let ga4Id = "";
  const s = () => ({ db, analytics });
  const q = (from: string, to: string, over: Record<string, unknown> = {}) => ({
    projectId,
    range: { from, to },
    now: NOW,
    ...over,
  });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-mixed-"));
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
        // 9 and 10 November are copied whole from BigQuery (raw).
        bigQuery: { status: "ready", rawDays: [["2026-11-09", "2026-11-10"]] },
      },
      hostnames: ["site.com"],
    });
    ga4Id = connector.id;
    const c = { connectorId: ga4Id };
    // Totals days (the Data API): 2 to 8 November.
    for (const date of TOTALS_DAYS) {
      await db.insert(schema.totalsDays).values({
        ...c,
        date,
        visitors: 10,
        newVisitors: 4,
        visits: 12,
        engagedVisits: 6,
        pageviews: 20,
        events: 5,
        engagementSeconds: 300,
        visitSeconds: 1200,
        keyEvents: 1,
        revenue: 0,
      });
      await db.insert(schema.totalsBreakdowns).values([
        {
          ...c,
          date,
          kind: "page",
          path: "/a",
          pageKey: "/a",
          title: "A",
          pageviews: 15,
          visitors: 8,
          visits: 9,
        },
        {
          ...c,
          date,
          kind: "page",
          path: "/b",
          pageKey: "/b",
          title: "B",
          pageviews: 5,
          visitors: 3,
          visits: 3,
        },
        { ...c, date, kind: "event", event: "ad_click", events: 5, visitors: 2, keyEvents: 1 },
      ]);
    }
    // 11 November: a day whose table is not copied yet (the newest day, or a
    // day after the export link was removed): the Data API's totals.
    await db.insert(schema.totalsDays).values({
      ...c,
      date: "2026-11-11",
      visitors: 30,
      newVisitors: 0,
      visits: 50,
      engagedVisits: 25,
      pageviews: 70,
      events: 0,
      engagementSeconds: 0,
      visitSeconds: 0,
      keyEvents: 0,
      revenue: 0,
    });
    await db.insert(schema.totalsPeriodVisitors).values({
      ...c,
      kind: "site",
      period: "week",
      start: "2026-11-02",
      visitors: 40,
    });
    // Raw days (the BigQuery copy): 9 and 10 November, three visitors.
    const at = (day: string, minute: number) =>
      new Date(`2026-11-${day}T10:${String(minute).padStart(2, "0")}:00Z`);
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    const visit = (id: string, visitor: string, day: string, pages: string[], browser: string) => {
      batch.visitors.push({
        sourceVisitorId: visitor,
        firstSeenAt: at(day, 0),
        lastSeenAt: at(day, 9),
        browser,
        country: "US",
      });
      batch.visits.push({
        sourceVisitId: id,
        sourceVisitorId: visitor,
        startedAt: at(day, 0),
        endedAt: at(day, 9),
      });
      for (const [i, path] of pages.entries())
        batch.pageviews.push({
          sourcePageviewId: `${id}-${i}`,
          sourceVisitId: id,
          sourceVisitorId: visitor,
          viewedAt: at(day, i),
          hostname: "site.com",
          urlPath: path,
        });
      batch.events.push({
        sourceEventId: `${id}-e`,
        sourceVisitId: id,
        sourceVisitorId: visitor,
        occurredAt: at(day, 5),
        name: "ad_click",
        hasProperties: false,
        isKeyEvent: true,
      });
    };
    visit("v1", "u1", "09", ["/a", "/b"], "Chrome");
    visit("v2", "u2", "09", ["/a"], "Safari");
    visit("v3", "u1", "10", ["/a"], "Chrome");
    visit("v4", "u3", "10", ["/b"], "Chrome");
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: ga4Id,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
    await markAllAnalytics(conn, ga4Id);
    await refreshAnalytics(conn, ga4Id, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("adds visits, pageviews and events across both parts, and gives visitors as a range", async () => {
    const both = await overview(s(), q("2026-11-02", "2026-11-10"));
    expect(both.meta.days).toBe("mixed");
    expect(both.meta.parts).toEqual([
      {
        days: "totals",
        start: "2026-11-02",
        end: "2026-11-08",
        from: "2026-11-02T00:00:00.000Z",
        to: "2026-11-09T00:00:00.000Z",
        timeZone: "UTC",
      },
      {
        days: "raw",
        start: "2026-11-09",
        end: "2026-11-10",
        from: "2026-11-09T00:00:00.000Z",
        to: "2026-11-11T00:00:00.000Z",
        timeZone: "UTC",
      },
    ]);
    expect(both.current).toMatchObject({
      // Totals: 7 × 12 visits, 7 × 20 pageviews, 7 × 5 events; raw: 4, 5, 4.
      visits: 88,
      pageviews: 145,
      events: 39,
      keyEvents: 11,
      visitors: null,
      // The week's own 40 visitors; at most 40 + 3.
      visitorsAtLeast: 40,
      visitorsAtMost: 43,
    });
    expect(both.meta.notes?.[0]).toMatch(/visitors are never added/);
    // Each part alone keeps its own kind and exact visitors.
    expect((await overview(s(), q("2026-11-02", "2026-11-08"))).current.visitors).toBe(40);
    const raw = await overview(s(), q("2026-11-09", "2026-11-10"));
    expect(raw.meta.days).toBe("raw");
    expect(raw.current.visitors).toBe(3);
  });

  it("compares with a period of any kind", async () => {
    const both = await overview(s(), q("2026-11-06", "2026-11-10", { compare: "previous" }));
    expect(both.meta.days).toBe("mixed");
    // 1 to 5 November: totals days 2 to 5 (the connector has no 1 November).
    expect(both.previous).toMatchObject({ visits: 48, pageviews: 80, visitors: null });
    expect(both.current).toMatchObject({ visits: 36 + 4, pageviews: 60 + 5 });
    // The connector's first day (2 November) is inside the compared days: no change.
    expect(both.change?.visits).toBeNull();
    expect(both.meta.previous).toMatchObject({
      start: "2026-11-01",
      end: "2026-11-05",
      partial: true,
    });
    const later = await overview(s(), q("2026-11-07", "2026-11-10", { compare: "previous" }));
    // 3 to 6 November: every day has data, so the change is given.
    expect(later.meta.previous?.partial).toBeUndefined();
    expect(typeof later.change?.pageviews).toBe("number");
  });

  it("answers a compared period of totals days on its own when the asked days are raw", async () => {
    // 9 and 10 November are raw; the previous period, 7 and 8, is totals.
    const asked = q("2026-11-09", "2026-11-10", { compare: "previous" });
    const both = await overview(s(), asked);
    expect(both.meta.days).toBe("raw");
    expect(both.current).toMatchObject({ visits: 4, pageviews: 5, visitors: 3 });
    expect(both.previous).toMatchObject({ visits: 24, pageviews: 40 });
    expect(both.change?.pageviews).toBe(-87.5);
    expect(both.meta.previous).toMatchObject({ start: "2026-11-07", end: "2026-11-08" });
    expect(both.meta.notes?.join(" ")).toMatch(
      /compared period \(2026-11-07 to 2026-11-08\) has totals days/,
    );
    // The chart and the top list too.
    const chart = await overTime(s(), { ...asked, step: "day" });
    expect(
      chart.points.map((p) => [p.time, p.current.pageviews, p.previousTime, p.previous?.pageviews]),
    ).toEqual([
      ["2026-11-09T00:00", 3, "2026-11-07T00:00", 20],
      ["2026-11-10T00:00", 2, "2026-11-08T00:00", 20],
    ]);
    // Totals days have no hours: the hour chart says the compared period cannot answer.
    const hours = await overTime(s(), asked);
    expect(hours.step).toBe("hour");
    expect(hours.meta.notes?.[0]).toMatch(/compared period cannot be answered.*no hour step/);
    const pages = await top(s(), { ...asked, by: "page" });
    expect(pages.rows.map((r) => [r.value, r.pageviews, r.previous?.pageviews])).toEqual([
      ["/a", 3, 30],
      ["/b", 2, 10],
    ]);
  });

  it("answers the newest days, whose tables are not copied yet, from totals", async () => {
    const both = await overview(s(), q("2026-11-09", "2026-11-11"));
    expect(both.meta.parts?.map((p) => [p.days, p.start, p.end])).toEqual([
      ["raw", "2026-11-09", "2026-11-10"],
      ["totals", "2026-11-11", "2026-11-11"],
    ]);
    expect(both.current).toMatchObject({ visits: 4 + 50, pageviews: 5 + 70 });
    // Totals days on both sides of raw days (a link removed later): three parts.
    const three = await overview(s(), q("2026-11-08", "2026-11-11"));
    expect(three.meta.parts?.map((p) => p.days)).toEqual(["totals", "raw", "totals"]);
    expect(three.current).toMatchObject({ visits: 12 + 4 + 50, pageviews: 20 + 5 + 70 });
  });

  it("charts both parts, one point per day", async () => {
    const chart = await overTime(s(), q("2026-11-07", "2026-11-10"));
    expect(chart.step).toBe("day");
    expect(chart.points.map((p) => [p.time, p.current.pageviews])).toEqual([
      ["2026-11-07T00:00", 20],
      ["2026-11-08T00:00", 20],
      ["2026-11-09T00:00", 3],
      ["2026-11-10T00:00", 2],
    ]);
    // A week across the switch is one point with both parts added.
    const weeks = await overTime(s(), q("2026-11-02", "2026-11-10", { step: "week" }));
    expect(weeks.points.map((p) => [p.time, p.current.pageviews])).toEqual([
      ["2026-11-02T00:00", 140],
      ["2026-11-09T00:00", 5],
    ]);
  });

  it("ranks top pages over both parts", async () => {
    const pages = await top(s(), { ...q("2026-11-02", "2026-11-10"), by: "page" });
    expect(pages.rows.map((r) => [r.value, r.pageviews, r.visits])).toEqual([
      ["/a", 108, 66],
      ["/b", 37, 23],
    ]);
    expect(pages.rows[0]).toMatchObject({ visitors: null, visitorsAtLeast: 8, visitorsAtMost: 58 });
  });

  it("searches and sorts top pages over both parts", async () => {
    const range = q("2026-11-02", "2026-11-10");
    const values = async (extra: Record<string, unknown>) =>
      (await top(s(), { ...range, by: "page", ...extra })).rows.map((r) => [r.value, r.visits]);
    expect(await values({ sort: "visits", dir: "asc" })).toEqual([
      ["/b", 23],
      ["/a", 66],
    ]);
    expect(await values({ search: "/A" })).toEqual([["/a", 66]]);
    expect(await values({ sort: "value", dir: "desc", limit: 1 })).toEqual([["/b", 23]]);
  });

  it("orders a mixed list in one ranking exactly as its added-up rows sort, for every sort", async () => {
    const range = q("2026-11-02", "2026-11-10");
    const rank = (r: TopRow) => r.pageviews ?? r.events ?? r.visits ?? 0;
    const fallback = (a: TopRow, b: TopRow) =>
      rank(b) - rank(a) || compareText(String(a.value), String(b.value));
    let checked = 0;
    for (const by of ["page", "channel", "country", "device", "event", "entry_page"] as const)
      for (const sort of [undefined, ...topSorts(by)])
        for (const dir of ["asc", "desc"] as const) {
          const list = await top(s(), { ...range, by, sort, dir, limit: 1000 });
          if (list.meta.days !== "mixed") continue;
          const got = list.rows.map((r) => r.value);
          const order = topOrder({ by, sort, dir });
          const want = orderRows([...list.rows], order, fallback).map((r) => r.value);
          expect({ by, sort, dir, got }).toEqual({ by, sort, dir, got: want });
          if (got.length > 1) checked++;
          // Paged: the same rows.
          const second = await top(s(), { ...range, by, sort, dir, limit: 1, offset: 1 });
          expect(second.rows.map((r) => r.value)).toEqual(got.slice(1, 2));
          expect(second.more).toBe(got.length > 2);
        }
    // Lists of more than one row, so the order means something.
    expect(checked).toBeGreaterThan(40);
  }, 120_000);

  it("says which days are unavailable when the totals part cannot answer a filter", async () => {
    const chrome = await overview(
      s(),
      q("2026-11-02", "2026-11-10", { filters: [{ field: "browser", values: ["Chrome"] }] }),
    );
    expect(chrome.meta.unavailable).toMatchObject([{ start: "2026-11-02", end: "2026-11-08" }]);
    expect(chrome.meta.unavailable?.[0]?.reason).toBe(
      "GA4's daily reports have no browsers. Browsers show only for days from your BigQuery export (9 – 10 Nov 2026).",
    );
    expect(chrome.meta.unavailable?.[0]?.detail).toMatch(/cannot answer browser/);
    expect(chrome.meta.notes?.[0]).toMatch(
      /^Days 2026-11-02 to 2026-11-08 are left out of these numbers .*: GA4.s daily reports have no browsers\..* Why: This connector cannot answer browser/,
    );
    // The raw days' numbers only: u1's two visits and u3's.
    expect(chrome.current).toMatchObject({ visits: 3, pageviews: 4, visitors: 2 });
  });

  it("lists key events and gives the detail of a page across both parts", async () => {
    const keys = await keyEvents(s(), q("2026-11-02", "2026-11-10"));
    expect(keys.meta.days).toBe("mixed");
    expect(keys.rows).toEqual([
      expect.objectContaining({ event: "ad_click", keyEvents: 11, events: 39, visitors: null }),
    ]);
    expect(keys.days).toHaveLength(9);
    const page = await detail(s(), {
      ...q("2026-11-02", "2026-11-10"),
      item: { field: "page", values: ["/a"] },
    });
    expect(page.meta.days).toBe("mixed");
    expect(page.overview.current).toMatchObject({ pageviews: 108 });
  });

  it("gives a page's detail when the compared days are of another kind, leaving out lists the totals can't give", async () => {
    // As "today" against yesterday when yesterday's start is copied from
    // BigQuery: here 5 and 6 November are the raw days, so 7 and 8 (totals)
    // are compared with raw days, and each part is answered on its own.
    const config = (
      await db.select().from(schema.connectors).where(eq(schema.connectors.id, ga4Id))
    )[0]?.config as Record<string, unknown>;
    const set = async (rawDays: string[][]) => {
      await db
        .update(schema.connectors)
        .set({ config: { ...config, bigQuery: { status: "ready", rawDays } } })
        .where(eq(schema.connectors.id, ga4Id));
      await markAllAnalytics(conn, ga4Id);
      await refreshAnalytics(conn, ga4Id, { dir });
    };
    await set([["2026-11-05", "2026-11-06"]]);
    try {
      const page = await detail(s(), {
        ...q("2026-11-07", "2026-11-08"),
        compare: "previous",
        item: { field: "page", values: ["/a"] },
      });
      expect(page.meta.days).toBe("totals");
      expect(page.overview.current.pageviews).toBeGreaterThan(0);
      // Every list is there; those GA4's daily reports can't give for one page say why.
      const top = page.top as Record<string, { rows: unknown[]; unavailable?: string }>;
      expect(Object.keys(top).sort()).toEqual(
        ["browser", "channel", "country", "device", "event", "os", "referrer"].sort(),
      );
      expect(top.referrer?.unavailable).toMatch(/^GA4's daily reports have no referrers\./);
      expect(top.referrer?.rows).toEqual([]);
      expect(top.event?.unavailable).toMatch(
        /^GA4's daily reports can't combine pages with events\./,
      );
    } finally {
      await set([["2026-11-09", "2026-11-10"]]);
    }
  });

  it("gives the connector's own visitors for the whole range: a stored week, or asked", async () => {
    const asked: { start: string; end: string; filters: unknown[] }[] = [];
    const withAsk = (answer: RangeVisitorsAnswer | null) => ({
      db,
      analytics,
      rangeVisitors: async (a: RangeVisitorsAsk) => {
        asked.push({ start: a.start, end: a.end, filters: a.filters });
        if (!answer) throw new Error("not expected");
        return answer;
      },
    });
    // Totals 2 to 8 November and raw 9 and 10: GA4's number for all nine days.
    const both = await overview(
      withAsk({ visitors: 41, saved: true }),
      q("2026-11-02", "2026-11-10"),
    );
    expect(both.meta.days).toBe("mixed");
    expect(both.current).toMatchObject({ visitors: 41, visits: 88, pageviews: 145 });
    expect(both.current).not.toHaveProperty("visitorsAtLeast");
    expect(asked).toEqual([{ start: "2026-11-02", end: "2026-11-11", filters: [] }]);
    expect(both.meta.notes?.join(" ")).toMatch(
      /visitors for 2026-11-02 to 2026-11-10 is the connector's own number of visitors for exactly those days \(its days, in UTC\)/,
    );
    // GA4 cannot answer: the parts' range, as before, and why.
    const kept = await overview(
      withAsk({ reason: "GA4 refused the connector's key" }),
      q("2026-11-02", "2026-11-10"),
    );
    expect(kept.current).toMatchObject({ visitors: null, visitorsAtLeast: 40, visitorsAtMost: 43 });
    expect(kept.meta.notes?.join(" ")).toMatch(/could not give its own number.*refused/);
    // GA4's own week of 9 to 15 November (raw 9 and 10, totals 11): stored, not asked.
    await db.insert(schema.totalsPeriodVisitors).values({
      connectorId: ga4Id,
      kind: "site",
      period: "week",
      start: "2026-11-09",
      visitors: 33,
    });
    // Read through today (11 November), the week still running.
    await db.insert(schema.totalsDayState).values({
      connectorId: ga4Id,
      kind: "site",
      period: "week",
      start: "2026-11-09",
      through: "2026-11-11",
      complete: true,
    });
    await markAllAnalytics(conn, ga4Id);
    await refreshAnalytics(conn, ga4Id, { dir });
    asked.length = 0;
    const week = await overview(withAsk(null), q("2026-11-09", "2026-11-15"));
    expect(week.meta.days).toBe("mixed");
    expect(week.current.visitors).toBe(33);
    expect(week.meta.notes?.join(" ")).toMatch(/own number for this ISO week or month/);
    // Chart steps that are a whole week across both kinds use it too.
    const chart = await overTime(withAsk(null), { ...q("2026-11-02", "2026-11-15"), step: "week" });
    expect(chart.points.map((p) => [p.time, p.current.visitors])).toEqual([
      ["2026-11-02T00:00", 40],
      ["2026-11-09T00:00", 33],
    ]);
    expect(asked).toEqual([]);
  });

  it("asks the connector for chart steps with totals days, once over the whole range", async () => {
    const asked: StepVisitorsAsk[] = [];
    const ranges: string[] = [];
    const st = {
      db,
      analytics,
      rangeVisitors: Object.assign(
        async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
          ranges.push(`${a.start} ${a.end}`);
          return { reason: "not asked", quiet: true };
        },
        {
          steps: async (a: StepVisitorsAsk): Promise<StepVisitorsAnswer> => {
            asked.push(a);
            return { visitors: Object.fromEntries(a.steps.map((x) => [x, 70])), saved: false };
          },
        },
      ),
    };
    // Week 9 to 15 November cut at the 11th: raw 9 and 10, totals 11, asked whole.
    // The week before is a whole stored week on totals days: exact, not asked.
    const weeks = await overTime(st, { ...q("2026-11-02", "2026-11-11"), step: "week" });
    expect(weeks.meta.days).toBe("mixed");
    expect(weeks.points.map((p) => [p.time, p.current.visitors])).toEqual([
      ["2026-11-02T00:00", 40],
      ["2026-11-09T00:00", 70],
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      start: "2026-11-02",
      end: "2026-11-12",
      step: "week",
      steps: ["2026-11-09"],
    });
    expect(weeks.meta.notes?.join(" ")).toMatch(
      /visitors of 1 chart step is the connector's own number/,
    );
    // Days with two pages: totals days are asked, raw days keep their exact count.
    asked.length = 0;
    const two = [{ field: "page" as const, values: ["/a", "/b"] }];
    const days = await overTime(st, {
      ...q("2026-11-07", "2026-11-10"),
      filters: two,
      step: "day",
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ steps: ["2026-11-07", "2026-11-08"], filters: two });
    const raw = days.points.slice(2).map((p) => p.current.visitors);
    expect(days.points.slice(0, 2).map((p) => p.current.visitors)).toEqual([70, 70]);
    expect(raw.every((v) => typeof v === "number" && v !== 70)).toBe(true);
    // The parts never ask on their own.
    expect(ranges).toEqual([]);
  });

  it("gives the connector's own visits of several pages over the whole range, and per chart step", async () => {
    const two = [{ field: "page" as const, values: ["/a", "/b"] }];
    const asked: string[] = [];
    let answer: RangeVisitorsAnswer = { visitors: 20, visits: 15, saved: false };
    const st = {
      db,
      analytics,
      rangeVisitors: Object.assign(
        async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
          asked.push(`${a.start} ${a.end}`);
          return answer;
        },
        {
          steps: async (a: StepVisitorsAsk): Promise<StepVisitorsAnswer> => ({
            visitors: Object.fromEntries(a.steps.map((x) => [x, 7])),
            visits: Object.fromEntries(a.steps.map((x) => [x, 6])),
            saved: false,
          }),
        },
      ),
    };
    // Without the connector: the totals part's visits of two pages are a
    // range, so the whole range's are too.
    const parts = await overview(
      { db, analytics },
      { ...q("2026-11-02", "2026-11-10"), filters: two },
    );
    expect(parts.meta.days).toBe("mixed");
    expect(parts.current).toMatchObject({ visits: null, pagesPerVisit: null });
    const lowest = (parts.current as unknown as { visitsAtLeast: number }).visitsAtLeast;
    expect(lowest).toEqual(expect.any(Number));
    // Asked once for the whole range (GA4 counts raw days too): its visits.
    const o = await overview(st, { ...q("2026-11-02", "2026-11-10"), filters: two });
    expect(asked).toEqual(["2026-11-02 2026-11-11"]);
    const pageviews = o.current.pageviews as number;
    expect(o.current).toMatchObject({
      visitors: 20,
      visits: 15,
      pagesPerVisit: Math.round((pageviews / 15) * 100) / 100,
      bounceRate: null,
    });
    expect(o.current).not.toHaveProperty("visitsAtLeast");
    expect(o.meta.notes?.join(" ")).toMatch(
      /visits for 2026-11-02 to 2026-11-10 is the connector's own number of visits for exactly those days \(its days, in UTC\)/,
    );
    // The connector cannot answer: the parts' range stays, and why.
    answer = { reason: "GA4 refused the connector's key" };
    const kept = await overview(st, { ...q("2026-11-02", "2026-11-10"), filters: two });
    expect(kept.current).toMatchObject({ visits: null, visitsAtLeast: lowest });
    expect(kept.meta.notes?.join(" ")).toMatch(
      /visits for 2026-11-02 to 2026-11-10 is null: the connector could not give its own number for this range just now \(GA4 refused the connector's key\)/,
    );
    // Chart steps: totals days take the connector's visits; raw days keep their exact count.
    const days = await overTime(st, {
      ...q("2026-11-07", "2026-11-10"),
      filters: two,
      step: "day",
    });
    expect(days.points.slice(0, 2).map((p) => p.current.visits)).toEqual([6, 6]);
    expect(days.points.slice(0, 2).map((p) => p.current.pagesPerVisit)).toEqual(
      days.points
        .slice(0, 2)
        .map((p) => Math.round(((p.current.pageviews as number) / 6) * 100) / 100),
    );
    const raw = days.points.slice(2).map((p) => p.current.visits);
    expect(raw.every((v) => typeof v === "number" && v !== 6)).toBe(true);
    expect(days.meta.notes?.join(" ")).toMatch(
      /visits of 2 chart steps are the connector's own number/,
    );
  });

  it("asks the connector once for the whole range, never for its parts", async () => {
    const asked: string[] = [];
    const st = {
      db,
      analytics,
      rangeVisitors: async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        asked.push(`${a.start} ${a.end}`);
        return { visitors: 50, saved: true };
      },
    };
    // Totals 3 to 8 November (not a day, week or month) and raw 9 and 10.
    const o = await overview(st, q("2026-11-03", "2026-11-10"));
    expect(o.meta.days).toBe("mixed");
    expect(o.current.visitors).toBe(50);
    expect(asked).toEqual(["2026-11-03 2026-11-11"]);
  });

  it("uses a stored month only when its read covers the raw days too", async () => {
    const asked: string[] = [];
    const st = {
      db,
      analytics,
      rangeVisitors: async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        asked.push(`${a.start} ${a.end} ${a.filters.length}`);
        return { visitors: 77, saved: true };
      },
    };
    // The newest totals day is 8 November (11 November is not read yet), the
    // raw days 9 and 10 are newer. November's users were read through 8 November.
    const eleventh = and(
      eq(schema.totalsDays.connectorId, ga4Id),
      eq(schema.totalsDays.date, "2026-11-11"),
    );
    const [saved] = await db.select().from(schema.totalsDays).where(eleventh);
    await db.delete(schema.totalsDays).where(eleventh);
    const c = { connectorId: ga4Id, period: "month" as const, start: "2026-11-01" };
    await db.insert(schema.totalsPeriodVisitors).values([
      { ...c, kind: "site", visitors: 12 },
      { ...c, kind: "page", value: "/a", pageKey: "/a", visitors: 9 },
    ]);
    await db.insert(schema.totalsDayState).values([
      { ...c, kind: "site", through: "2026-11-08", complete: true },
      { ...c, kind: "page", through: "2026-11-08", complete: true },
    ]);
    const refresh = async () => {
      await markAllAnalytics(conn, ga4Id);
      await refreshAnalytics(conn, ga4Id, { dir });
    };
    try {
      await refresh();
      const site = await overview(st, q("2026-11-01", "2026-11-30"));
      expect(site.meta.days).toBe("mixed");
      // Not 12 (users of 1 to 8 November only): GA4's number for the range.
      expect(site.current.visitors).toBe(77);
      const page = await overview(
        st,
        q("2026-11-01", "2026-11-30", { filters: [{ field: "page", values: ["/a"] }] }),
      );
      expect(page.current.visitors).toBe(77);
      expect(asked).toEqual(["2026-11-01 2026-12-01 0", "2026-11-01 2026-12-01 1"]);
    } finally {
      if (saved) await db.insert(schema.totalsDays).values(saved);
      await db
        .delete(schema.totalsPeriodVisitors)
        .where(
          and(
            eq(schema.totalsPeriodVisitors.connectorId, ga4Id),
            eq(schema.totalsPeriodVisitors.period, "month"),
          ),
        );
      await db
        .delete(schema.totalsDayState)
        .where(
          and(
            eq(schema.totalsDayState.connectorId, ga4Id),
            eq(schema.totalsDayState.period, "month"),
          ),
        );
      await refresh();
    }
  });
});
