import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import {
  addTestConnector,
  createDb,
  type Database,
  markAnalytics,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capabilities } from "./capabilities.ts";
import { glance, groupCards } from "./cards.ts";
import { addPages, addRule, createGroup, deleteGroup, groupPages, previewGroup } from "./groups.ts";
import { gscPages } from "./gsc.ts";
import type {
  RangeVisitors,
  RangeVisitorsAnswer,
  RangeVisitorsAsk,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./range-visitors.ts";
import {
  daysOf,
  detail,
  eventProperties,
  keyEvents,
  overTime,
  overview,
  type StatsQuery,
  top,
} from "./stats.ts";
import { usersOf } from "./totals.ts";

const url = process.env.TEST_DATABASE_URL;

const WEEK = ["02", "03", "04", "05", "06", "07", "08"].map((d) => `2026-11-${d}`);
const DAYS = [...WEEK, "2026-11-09"];
const NOW = new Date("2026-11-10T17:00:00Z");

type Rows = Record<string, unknown>[];
type Answer = {
  meta: { days: string; timeZone: string; breakdown: string; notes: string[] };
  current: Record<string, unknown>;
  change: Record<string, unknown>;
  rows: Rows;
  more: boolean;
};

describe("which days a question reads", () => {
  const totals = {
    from: "2025-01-01",
    to: "2026-10-31",
    firstData: "2025-01-01",
    numbers: [],
    kinds: {},
    periodKinds: [],
  };
  const q = (from: string, to: string): StatsQuery => ({ projectId: "p", range: { from, to } });
  it("reads raw days, totals days, and both (mixed)", () => {
    expect(
      daysOf(
        { raw: { from: "2026-11-01", to: null, keyEvents: false, revenue: false }, totals: null },
        q("2026-11-01", "2026-11-02"),
        "UTC",
      ),
    ).toBe("raw");
    const both = {
      raw: {
        from: "2026-11-01",
        to: "2026-11-20",
        keyEvents: false,
        revenue: false,
        // Copied whole from an export: raw. Every other day is totals.
        days: [["2026-11-01", "2026-11-20"]] as [string, string][],
      },
      totals,
    };
    expect(daysOf(both, q("2026-11-03", "2026-11-04"), "UTC")).toBe("raw");
    expect(daysOf(both, q("2026-10-01", "2026-10-31"), "UTC")).toBe("totals");
    expect(daysOf(both, q("2026-10-20", "2026-11-05"), "UTC")).toBe("mixed");
    expect(daysOf(both, q("2026-10-31", "2026-11-01"), "UTC")).toBe("mixed");
    expect(daysOf(both, q("2026-11-01", "2026-11-01"), "UTC")).toBe("raw");
    const only = { raw: { from: null, to: null, keyEvents: false, revenue: false }, totals };
    expect(daysOf(only, q("2026-11-03", "2026-11-04"), "UTC")).toBe("totals");
  });
});

describe.skipIf(!url)("answers from totals days", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let totalsId = "";
  const s = () => ({ db, analytics });
  const q = (over: Record<string, unknown> = {}) => ({
    projectId,
    range: { from: WEEK[0] as string, to: WEEK[6] as string },
    now: NOW,
    ...over,
  });
  /** Rows were written straight to Postgres: copy them all to the counting copy again. */
  const copy = async () => {
    await markAllAnalytics(conn, totalsId);
    await refreshAnalytics(conn, totalsId, { dir });
  };
  const ask = async (p: Promise<unknown>) => (await p) as Answer;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-totals-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "Totals",
      config: { propertyId: "1", timeZone: "America/New_York", currency: "USD", splitLimit: 2 },
    });
    totalsId = connector.id;
    const c = { connectorId: totalsId };
    await db.insert(schema.totalsDays).values(
      DAYS.map((date) => ({
        ...c,
        date,
        visitors: 10,
        newVisitors: 4,
        visits: 12,
        engagedVisits: 6,
        pageviews: 20,
        events: 50,
        engagementSeconds: 300,
        visitSeconds: 1200,
        keyEvents: 1,
        revenue: 0,
      })),
    );
    const day = (start: string, kind: string, flags: Record<string, unknown>) => ({
      ...c,
      period: "day" as const,
      start,
      kind,
      ...flags,
    });
    await db
      .insert(schema.totalsDayState)
      .values([
        day("2026-11-03", "page_split", { rowLimit: true }),
        day("2026-11-04", "entry_page", { otherRows: true }),
      ]);
    await db.insert(schema.totalsPeriodVisitors).values([
      { ...c, kind: "site", period: "week", start: "2026-11-02", visitors: 40 },
      { ...c, kind: "site", period: "month", start: "2026-11-01", visitors: 90 },
    ]);
    const row = (kind: schema.TotalsKind, values: Record<string, unknown>) =>
      values as typeof schema.totalsBreakdowns.$inferInsert & { kind: typeof kind };
    for (const date of DAYS) {
      const d = { ...c, date };
      await db.insert(schema.totalsBreakdowns).values([
        row("page", {
          ...d,
          kind: "page",
          path: "/a",
          pageKey: "/a",
          title: "A",
          pageviews: 15,
          visitors: 8,
          visits: 9,
          engagementSeconds: 1,
          keyEvents: 1,
        }),
        row("page", {
          ...d,
          kind: "page",
          path: "/b/",
          pageKey: "/b",
          title: "B",
          pageviews: 5,
          visitors: 3,
          visits: 3,
          engagementSeconds: 1,
          keyEvents: 0,
        }),
        row("place", {
          ...d,
          kind: "place",
          country: "IN",
          region: "Delhi",
          city: "New Delhi",
          visits: 7,
          visitors: 6,
          pageviews: 12,
        }),
        row("place", {
          ...d,
          kind: "place",
          country: "IN",
          region: "Maharashtra",
          city: "Mumbai",
          visits: 2,
          visitors: 2,
          pageviews: 3,
        }),
        row("place", {
          ...d,
          kind: "place",
          country: "US",
          region: "Ohio",
          city: "Columbus",
          visits: 3,
          visitors: 2,
          pageviews: 5,
        }),
        row("page_split", {
          ...d,
          kind: "page_split",
          path: "/a",
          pageKey: "/a",
          channel: "Organic search",
          country: "IN",
          device: "mobile",
          pageviews: 10,
          visits: 6,
          events: 20,
        }),
        row("page_split", {
          ...d,
          kind: "page_split",
          path: "/b/",
          pageKey: "/b",
          channel: "Direct",
          country: "US",
          device: "desktop",
          pageviews: 5,
          visits: 3,
          events: 9,
        }),
        row("traffic", {
          ...d,
          kind: "traffic",
          utmSource: "google",
          utmMedium: "organic",
          utmCampaign: "(organic)",
          channel: "Organic search",
          visits: 9,
          engagedVisits: 5,
          visitors: 8,
          newVisitors: 4,
          keyEvents: 1,
          revenue: 0,
        }),
        row("traffic", {
          ...d,
          kind: "traffic",
          utmSource: "(direct)",
          utmMedium: "(none)",
          utmCampaign: "(direct)",
          channel: "Direct",
          visits: 3,
          engagedVisits: 1,
          visitors: 3,
          newVisitors: 0,
          keyEvents: 0,
          revenue: 0,
        }),
        row("entry_page", {
          ...d,
          kind: "entry_page",
          path: "/a",
          pageKey: "/a",
          visits: 9,
          engagedVisits: 5,
          visitors: 8,
          keyEvents: 1,
        }),
        ...(date === "2026-11-04"
          ? [
              row("entry_page", {
                ...d,
                kind: "entry_page",
                path: "(other)",
                pageKey: "(other)",
                visits: 1,
                engagedVisits: 0,
                visitors: 1,
                keyEvents: 0,
              }),
            ]
          : []),
        row("event", {
          ...d,
          kind: "event",
          event: "page_view",
          events: 20,
          visitors: 10,
          keyEvents: 0,
        }),
        row("event", {
          ...d,
          kind: "event",
          event: "ad_click",
          events: 2,
          visitors: 1,
          keyEvents: 2,
        }),
      ]);
    }
    const [group] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "A pages" })
      .returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: group?.id as string, kind: "starts_with", value: "/a" });
    await copy();
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("works out visitors from the connector's own day, week and month numbers", () => {
    const book = {
      days: new Map(DAYS.map((d) => [d, 10])),
      weeks: new Map([["2026-11-02", 40]]),
      months: new Map([["2026-11-01", 90]]),
    };
    expect(usersOf(book, "2026-11-02", "2026-11-09")).toEqual({ atLeast: 40, atMost: 40 });
    expect(usersOf(book, "2026-11-05", "2026-11-06")).toEqual({ atLeast: 10, atMost: 10 });
    expect(usersOf(book, "2026-11-02", "2026-11-10")).toEqual({ atLeast: 40, atMost: 50 });
    // A range inside a stored week: at most that week's visitors.
    expect(usersOf(book, "2026-11-03", "2026-11-08")).toEqual({ atLeast: 10, atMost: 40 });
  });

  it("answers the overview from the day totals, visitors exact for an ISO week", async () => {
    const result = await ask(overview(s(), q()));
    expect(result.current).toEqual({
      visitors: 40,
      visits: 84,
      pageviews: 140,
      pagesPerVisit: 1.67,
      bounceRate: 50,
      avgVisitDuration: 100,
      events: 350,
      engagedVisits: 42,
      engagementRate: 50,
      newVisitors: 28,
      keyEvents: 7,
      revenue: 0,
    });
    expect(result.meta.days).toBe("totals");
    expect(result.meta.timeZone).toBe("America/New_York");
    expect(result.meta.notes[0]).toMatch(
      /connector's own days in its time zone \(America\/New_York\).*UTC/,
    );
    expect(result.meta.notes.join(" ")).toMatch(/still copying this connector's history/);
  });

  it("compares with nothing (null, not 0) when the compared period is before the first day", async () => {
    const result = await ask(
      overview(s(), q({ range: { from: "2026-11-02", to: "2026-11-08" }, compare: "previous" })),
    );
    expect(result.current.pageviews).toBeGreaterThan(0);
    const before = (result as unknown as { previous: Record<string, unknown> }).previous;
    expect(before).toMatchObject({ visitors: null, visits: null, pageviews: null });
    expect(before).not.toHaveProperty("visitorsAtLeast");
    expect(Object.values(result.change).every((v) => v === null)).toBe(true);
    expect(result.meta.notes[0]).toBe("No data before 2 Nov 2026 to compare with.");
    expect((result.meta as unknown as { previous: { noData?: boolean } }).previous.noData).toBe(
      true,
    );
    const chart = (await overTime(s(), {
      ...q({ range: { from: "2026-11-02", to: "2026-11-08" }, compare: "previous" }),
      step: "day",
    })) as unknown as { points: { previous?: { pageviews: number | null } }[] };
    expect(chart.points.every((p) => p.previous?.pageviews === null)).toBe(true);
    // A compared period with one day of data keeps its numbers.
    const some = await ask(
      overview(s(), q({ range: { from: "2026-11-03", to: "2026-11-09" }, compare: "previous" })),
    );
    expect(
      (some as unknown as { previous: { pageviews: number } }).previous.pageviews,
    ).toBeGreaterThan(0);
    // It is the connector's first day: kept, but no change against part of a week.
    expect(some.meta.notes[0]).toBe(
      "No data before 2 Nov 2026, so the earlier period is only partly covered and no change is shown.",
    );
    expect(Object.values(some.change).every((v) => v === null)).toBe(true);
  });

  it("never uses a stored week read before a later write of one of its days", async () => {
    const asked: string[] = [];
    const withAsk = {
      db,
      analytics,
      rangeVisitors: async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        asked.push(`${a.start}..${a.end}`);
        return { visitors: 120, saved: false };
      },
    };
    const at = (iso: string) => new Date(iso);
    // The week was read on Sunday 8 November, after every one of its days.
    await db
      .update(schema.totalsDays)
      .set({ readAt: at("2026-11-08T19:00:00Z") })
      .where(sql`connector_id = ${totalsId}`);
    await db.insert(schema.totalsDayState).values({
      connectorId: totalsId,
      period: "week",
      start: "2026-11-02",
      kind: "site",
      through: "2026-11-08",
      complete: true,
      readAt: at("2026-11-08T20:00:00Z"),
    });
    try {
      const fresh = await ask(overview(withAsk, q()));
      expect(fresh.current.visitors).toBe(40);
      expect(asked).toEqual([]);
      // A later job (GA4's 15-minute today job) writes Sunday again, not the week.
      await db
        .update(schema.totalsDays)
        .set({ readAt: at("2026-11-08T21:00:00Z") })
        .where(sql`connector_id = ${totalsId} and date = '2026-11-08'`);
      const later = await ask(overview(withAsk, q()));
      expect(later.current.visitors).toBe(120);
      expect(asked).toEqual(["2026-11-02..2026-11-09"]);
      // Without anyone to ask: at least and at most, never the old 40 as exact.
      const bounds = await ask(overview(s(), q()));
      expect(bounds.current.visitors).toBeNull();
    } finally {
      await db.execute(
        sql`delete from totals_day_state where connector_id = ${totalsId} and period = 'week'`,
      );
    }
  });

  it("never pairs a stored week's new read time with the copy's older visitors", async () => {
    const asked: string[] = [];
    const withAsk = {
      db,
      analytics,
      rangeVisitors: async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        asked.push(`${a.start}..${a.end}`);
        return { visitors: 60, saved: false };
      },
    };
    const at = (iso: string) => new Date(iso);
    await db
      .update(schema.totalsDays)
      .set({ readAt: at("2026-11-08T19:00:00Z") })
      .where(sql`connector_id = ${totalsId}`);
    await db.insert(schema.totalsDayState).values({
      connectorId: totalsId,
      period: "week",
      start: "2026-11-02",
      kind: "site",
      through: "2026-11-08",
      complete: true,
      readAt: at("2026-11-08T20:00:00Z"),
    });
    await copy();
    const site = sql`connector_id = ${totalsId} and kind = 'site' and period = 'week'`;
    try {
      expect((await ask(overview(withAsk, q()))).current.visitors).toBe(40);
      // The today job writes Sunday again: the week is asked.
      await db
        .update(schema.totalsDays)
        .set({ readAt: at("2026-11-08T21:00:00Z") })
        .where(sql`connector_id = ${totalsId} and date = '2026-11-08'`);
      expect((await ask(overview(withAsk, q()))).current.visitors).toBe(60);
      // The daily job reads the week again (60) in Postgres; the counting copy
      // still has 40 until its part is rewritten: never that 40 as exact.
      await db.execute(sql`update totals_period_visitors set visitors = 60 where ${site}`);
      await db.execute(
        sql`update totals_day_state set read_at = '2026-11-08T22:00:00Z' where ${site}`,
      );
      await markAnalytics(db, totalsId, "totals_period_visitors", ["2026-11"]);
      asked.length = 0;
      expect((await ask(overview(withAsk, q()))).current.visitors).toBe(60);
      expect(asked).toEqual(["2026-11-02..2026-11-09"]);
      expect((await ask(overview(s(), q()))).current.visitors).toBeNull();
      // Once the copy has the new week: its 60, not asked.
      await copy();
      asked.length = 0;
      expect((await ask(overview(withAsk, q()))).current.visitors).toBe(60);
      expect(asked).toEqual([]);
    } finally {
      await db.execute(sql`update totals_period_visitors set visitors = 40 where ${site}`);
      await db.execute(sql`delete from totals_day_state where ${site}`);
      await copy();
    }
  });

  it("never adds visitors up: a range that is no day, week or month gets bounds", async () => {
    const result = await ask(
      overview(s(), q({ range: { from: "2026-11-03", to: "2026-11-09" }, compare: "previous" })),
    );
    expect(result.current).toMatchObject({
      visitors: null,
      visitorsAtLeast: 10,
      visitorsAtMost: 70,
      visits: 84,
    });
    expect(result.change.visitors).toBeNull();
    expect(result.change).not.toHaveProperty("visitorsAtLeast");
  });

  it("asks the connector for its own visitors of any other range, else keeps the bounds", async () => {
    const asked: { start: string; end: string; filters: unknown[] }[] = [];
    const answer = (a: RangeVisitorsAsk): RangeVisitorsAnswer => {
      asked.push({ start: a.start, end: a.end, filters: a.filters });
      return { visitors: a.start === "2026-11-03" ? 55 : 44, saved: false };
    };
    const withAsk = (rangeVisitors: RangeVisitors) => ({ db, analytics, rangeVisitors });
    const result = await ask(
      overview(
        withAsk(async (a) => answer(a)),
        q({ range: { from: "2026-11-03", to: "2026-11-09" }, compare: "previous" }),
      ),
    );
    expect(result.current).toMatchObject({ visitors: 55, visits: 84 });
    expect(result.current).not.toHaveProperty("visitorsAtLeast");
    const previous = (result as unknown as { previous: Record<string, unknown> }).previous;
    // The compared days have one stored day (2 November): exact, not asked.
    expect(previous).toMatchObject({ visitors: 10 });
    // 2 November is the connector's first day: the compared days are only partly covered.
    expect(result.change.visitors).toBeNull();
    // The connector's own days (end is the day after the last).
    expect(asked).toEqual([{ start: "2026-11-03", end: "2026-11-10", filters: [] }]);
    expect(result.meta.notes.join(" ")).toMatch(
      /visitors for 2026-11-03 to 2026-11-09 is the connector's own number of visitors for exactly those days \(its days, in America\/New_York\)/,
    );
    // A compared period that needs asking is asked too, and its note says so.
    asked.length = 0;
    const later = await ask(
      overview(
        withAsk(async (a) => answer(a)),
        q({ range: { from: "2026-11-06", to: "2026-11-09" }, compare: "previous" }),
      ),
    );
    expect(asked.map((a) => a.start)).toEqual(["2026-11-06", "2026-11-02"]);
    expect((later as unknown as { previous: { visitors: number } }).previous.visitors).toBe(44);
    expect(later.meta.notes.join(" ")).toMatch(
      /Compared period: visitors for 2026-11-02 to 2026-11-05/,
    );
    // A stored ISO week answers itself: not asked.
    asked.length = 0;
    expect(
      (
        await ask(
          overview(
            withAsk(async (a) => answer(a)),
            q(),
          ),
        )
      ).current.visitors,
    ).toBe(40);
    expect(asked).toEqual([]);
    // Filters go with the question, as the stats layer has them.
    const india = await ask(
      overview(
        withAsk(async (a) => answer(a)),
        q({
          range: { from: "2026-11-03", to: "2026-11-09" },
          filters: [{ field: "country", values: ["IN"] }],
        }),
      ),
    );
    expect(india.current.visitors).toBe(55);
    expect(asked.at(-1)?.filters).toEqual([{ field: "country", values: ["IN"] }]);
    // The connector cannot answer: the bounds stay, and a note says why.
    for (const failing of [
      async () => ({ reason: "GA4 did not answer within 4 seconds" }),
      async () => {
        throw new Error("GA4 did not answer within 4 seconds");
      },
    ]) {
      const kept = await ask(
        overview(withAsk(failing), q({ range: { from: "2026-11-03", to: "2026-11-09" } })),
      );
      expect(kept.current).toMatchObject({
        visitors: null,
        visitorsAtLeast: 10,
        visitorsAtMost: 70,
      });
      expect(kept.meta.notes.join(" ")).toMatch(
        /visitors for 2026-11-03 to 2026-11-09 is null: the connector could not give its own number for this range just now \(GA4 did not answer within 4 seconds\)/,
      );
    }
    // Nothing to tell (no connector to ask): no note.
    const quiet = await ask(
      overview(
        withAsk(async () => ({ reason: "not asked", quiet: true })),
        q({ range: { from: "2026-11-03", to: "2026-11-09" } }),
      ),
    );
    expect(quiet.current.visitorsAtLeast).toBe(10);
    expect(quiet.meta.notes.join(" ")).not.toMatch(/could not give/);
  });

  it("asks the connector for visitors also when the stored breakdown has none", async () => {
    // Page and country together: the page split, which stores no visitors.
    const filters = [
      { field: "page" as const, values: ["/a"] },
      { field: "country" as const, values: ["IN"] },
    ];
    const asked: { start: string; end: string }[] = [];
    const answered = await ask(
      overview(
        {
          db,
          analytics,
          rangeVisitors: async (a) => {
            asked.push({ start: a.start, end: a.end });
            return { visitors: 17, saved: false };
          },
        },
        q({ filters }),
      ),
    );
    expect(answered.meta.breakdown).toMatch(/page split/);
    expect(asked).toEqual([{ start: "2026-11-02", end: "2026-11-09" }]);
    expect(answered.current).toMatchObject({ visitors: 17, visits: 42 });
    expect(answered.current).not.toHaveProperty("visitorsAtLeast");
    const notes = answered.meta.notes.join(" ");
    expect(notes).toMatch(/visitors for 2026-11-02 to 2026-11-08 is the connector's own number/);
    expect(notes).not.toMatch(/They have no visitors,/);
    expect(notes).toMatch(
      /They have no visitors either: the headline visitors are the connector's own number/,
    );
    // The connector cannot answer: visitors stays null, without bounds, and a note says why.
    const failed = await ask(
      overview(
        {
          db,
          analytics,
          rangeVisitors: async () => ({ reason: "GA4 did not answer within 4 seconds" }),
        },
        q({ filters }),
      ),
    );
    expect(failed.current).toMatchObject({ visitors: null });
    expect(failed.current).not.toHaveProperty("visitorsAtLeast");
    expect(failed.meta.notes.join(" ")).toMatch(
      /visitors for 2026-11-02 to 2026-11-08 is null: the connector could not give its own number for this range just now \(GA4 did not answer within 4 seconds\), and the stored rows for these filters have no visitors/,
    );
  });

  it("never turns a number some day lacks into 0 or a partial sum", async () => {
    const lacking = sql`connector_id = ${totalsId} and date = '2026-11-04'`;
    await db.execute(
      sql`update totals_days set visit_seconds = null, events = null, new_visitors = null where ${lacking}`,
    );
    await copy();
    try {
      const week = await ask(overview(s(), q()));
      expect(week.current).toMatchObject({
        visits: 84,
        pageviews: 140,
        bounceRate: 50,
        avgVisitDuration: null,
        events: null,
        newVisitors: null,
        keyEvents: 7,
      });
      const chart = (await overTime(s(), { ...q(), step: "day" })) as unknown as {
        points: { time: string; current: Record<string, unknown> }[];
      };
      const byDay = Object.fromEntries(
        chart.points.map((p) => [p.time.slice(0, 10), p.current.avgVisitDuration]),
      );
      expect(byDay["2026-11-04"]).toBeNull();
      expect(byDay["2026-11-05"]).toBe(100);
      expect(chart.points.find((p) => p.time.startsWith("2026-11-04"))?.current).toMatchObject({
        visits: 12,
        events: null,
        newVisitors: null,
      });
    } finally {
      await db.execute(
        sql`update totals_days set visit_seconds = 1200, events = 50, new_visitors = 4 where ${lacking}`,
      );
      await copy();
    }
  });

  it("never turns unknown visitors into 0: no upper bound unless a stored week or month holds the day", () => {
    const book = {
      days: new Map<string, number | null>([
        ...DAYS.map((d) => [d, 10] as [string, number]),
        ["2026-11-04", null],
        ["2026-11-09", null],
      ]),
      weeks: new Map([["2026-11-02", 40]]),
      months: new Map<string, number>(),
    };
    expect(usersOf(book, "2026-11-09", "2026-11-10")).toEqual({ atLeast: 0, atMost: null });
    expect(usersOf(book, "2026-11-08", "2026-11-10")).toEqual({ atLeast: 10, atMost: null });
    // The stored week holds the unknown 4 November.
    expect(usersOf(book, "2026-11-03", "2026-11-06")).toEqual({ atLeast: 10, atMost: 40 });
    expect(usersOf(book, "2026-11-02", "2026-11-09")).toEqual({ atLeast: 40, atMost: 40 });
    expect(usersOf(book, "2026-11-02", "2026-11-10")).toEqual({ atLeast: 40, atMost: null });
  });

  it("keeps unknown visitors unknown in overviews, compared ranges, chart steps and breakdowns", async () => {
    const day9 = sql`connector_id = ${totalsId} and date = '2026-11-09'`;
    await db.execute(sql`update totals_days set visitors = null where ${day9}`);
    await db.execute(
      sql`update totals_breakdowns set visitors = null where ${day9} and kind = 'place' and city = 'Mumbai'`,
    );
    await copy();
    const month = sql`connector_id = ${totalsId} and kind = 'site' and period = 'month'`;
    try {
      const two = { range: { from: "2026-11-08", to: "2026-11-09" } };
      // The stored month (90) holds the unknown day: at most 90.
      expect((await ask(overview(s(), q(two)))).current).toMatchObject({
        visitors: null,
        visitorsAtLeast: 10,
        visitorsAtMost: 90,
        visits: 24,
      });
      await db.execute(sql`delete from totals_period_visitors where ${month}`);
      await copy();
      expect((await ask(overview(s(), q(two)))).current).toMatchObject({
        visitors: null,
        visitorsAtLeast: 10,
        visitorsAtMost: null,
        visits: 24,
      });
      const after = await ask(
        overview(s(), q({ range: { from: "2026-11-10", to: "2026-11-10" }, compare: "previous" })),
      );
      expect((after as unknown as { previous: Record<string, unknown> }).previous).toMatchObject({
        visitors: null,
        visitorsAtLeast: 0,
        visitorsAtMost: null,
        visits: 12,
      });
      const chart = (await overTime(s(), { ...q(two), step: "day" })) as unknown as {
        points: { current: Record<string, unknown> }[];
      };
      expect(chart.points.map((p) => [p.current.visitors, p.current.visitorsAtMost])).toEqual([
        [10, undefined],
        [null, null],
      ]);
      // One Mumbai row of 9 November has no visitors: India's upper bound is unknown.
      const india = await ask(
        overview(s(), q({ ...two, filters: [{ field: "country", values: ["IN"] }] })),
      );
      expect(india.current).toMatchObject({
        visitors: null,
        visitorsAtLeast: 6,
        visitorsAtMost: null,
      });
      const cities = await ask(top(s(), { ...q(two), by: "city" }));
      expect(cities.rows.find((r) => r.value === "Mumbai")).toMatchObject({
        visitors: null,
        visitorsAtLeast: 2,
        visitorsAtMost: null,
      });
      expect(cities.rows.find((r) => r.value === "Columbus")).toMatchObject({
        visitors: null,
        visitorsAtLeast: 2,
        visitorsAtMost: 4,
      });
    } finally {
      await db
        .insert(schema.totalsPeriodVisitors)
        .values({
          connectorId: totalsId,
          kind: "site",
          period: "month",
          start: "2026-11-01",
          visitors: 90,
        })
        .onConflictDoNothing();
      await db.execute(sql`update totals_days set visitors = 10 where ${day9}`);
      await db.execute(
        sql`update totals_breakdowns set visitors = 2 where ${day9} and kind = 'place' and city = 'Mumbai'`,
      );
      await copy();
    }
  });

  it("has no event numbers for days the events report has not read yet", async () => {
    // 9 November is new: the day totals are read, the events report not yet
    // (its events are null), and only one of its event names is stored so far.
    const day9 = sql`connector_id = ${totalsId} and date = '2026-11-09'`;
    await db.execute(sql`update totals_days set events = null where ${day9}`);
    await db.execute(
      sql`delete from totals_breakdowns where ${day9} and kind = 'event' and event = 'ad_click'`,
    );
    await copy();
    try {
      const two = { range: { from: "2026-11-08", to: "2026-11-09" } };
      const adClick = [{ field: "event", values: ["ad_click"] }];
      expect((await ask(overview(s(), q({ ...two, filters: adClick })))).current).toMatchObject({
        events: null,
        keyEvents: null,
      });
      const pageView = [{ field: "event", values: ["page_view"] }];
      expect((await ask(overview(s(), q({ ...two, filters: pageView })))).current).toMatchObject({
        events: null,
      });
      // The day before is read: its numbers stay.
      expect(
        (
          await ask(
            overview(s(), q({ range: { from: "2026-11-08", to: "2026-11-08" }, filters: adClick })),
          )
        ).current,
      ).toMatchObject({ events: 2, keyEvents: 2 });
      const chart = (await overTime(s(), {
        ...q({ ...two, filters: adClick }),
        step: "day",
      })) as unknown as {
        points: { current: Record<string, unknown> }[];
      };
      expect(chart.points.map((p) => p.current.events)).toEqual([2, null]);
      const names = await ask(top(s(), { ...q(two), by: "event" }));
      expect(names.rows.map((r) => [r.value, r.events])).toEqual([
        ["page_view", null],
        ["ad_click", null],
      ]);
      // Compared with the unread day: the previous numbers are unknown too.
      const later = (await overview(
        s(),
        q({
          range: { from: "2026-11-10", to: "2026-11-10" },
          compare: "previous",
          filters: adClick,
        }),
      )) as unknown as { previous: Record<string, unknown> };
      expect(later.previous).toMatchObject({ events: null, keyEvents: null });
      const keys = await keyEvents(s(), q({ ...two, filters: adClick }));
      expect(keys.days).toEqual([
        { date: "2026-11-08", keyEvents: 2 },
        { date: "2026-11-09", keyEvents: null },
      ]);
      expect(keys.rows).toMatchObject([{ event: "ad_click", keyEvents: null, events: null }]);
      // The whole site's events: null for the day, as before.
      expect((await ask(overview(s(), q(two)))).current).toMatchObject({
        events: null,
        visits: 24,
      });
    } finally {
      await db.execute(sql`update totals_days set events = 50 where ${day9}`);
      await db.insert(schema.totalsBreakdowns).values({
        connectorId: totalsId,
        date: "2026-11-09",
        kind: "event",
        event: "ad_click",
        events: 2,
        visitors: 1,
        keyEvents: 2,
      });
      await copy();
    }
  });

  it("answers a filter from the one breakdown that has it, with null for what it lacks", async () => {
    const india = await ask(overview(s(), q({ filters: [{ field: "country", values: ["IN"] }] })));
    expect(india.current).toEqual({
      visitors: null,
      visitorsAtLeast: 6,
      visitorsAtMost: 56,
      visits: 63,
      pageviews: 105,
      pagesPerVisit: 1.67,
      bounceRate: null,
      avgVisitDuration: null,
      events: null,
      engagedVisits: null,
      engagementRate: null,
      newVisitors: null,
      keyEvents: null,
      revenue: null,
    });
    expect(india.meta.breakdown).toBe("places");
    expect(india.meta.notes.join(" ")).toMatch(
      /They have no bounceRate, engagedVisits, engagementRate, avgVisitDuration, events/,
    );
    // Page and country together: the page split.
    const split = await ask(
      overview(
        s(),
        q({
          filters: [
            { field: "page", values: ["/a"] },
            { field: "country", values: ["IN"] },
          ],
        }),
      ),
    );
    expect(split.current).toMatchObject({ visitors: null, visits: 42, pageviews: 70, events: 140 });
    expect(split.current).not.toHaveProperty("visitorsAtLeast");
    expect(split.meta.notes.join(" ")).toMatch(
      /On 1 day\(s\) the page split .* reached the connector's row limit \(2026-11-03\)/,
    );
  });

  it("filters by no value (the empty value) exactly as the stored Unknown row counts", async () => {
    // A US place with no region or city (GA4 gave empty text) every day of the week.
    await db.insert(schema.totalsBreakdowns).values(
      WEEK.map((date) => ({
        connectorId: totalsId,
        date,
        kind: "place" as const,
        country: "US",
        region: "",
        city: "",
        visits: 1,
        visitors: 1,
        pageviews: 2,
      })),
    );
    await copy();
    try {
      const rows = (await ask(top(s(), { ...q(), by: "region" }))).rows as {
        value: string | null;
        visits: number;
        pageviews: number;
      }[];
      const empty = rows.find((r) => r.value === "");
      expect(empty).toMatchObject({ visits: 7, pageviews: 14 });
      const all = rows.reduce((n, r) => n + r.pageviews, 0);
      const filtered = async (filter: Record<string, unknown>) =>
        (await ask(overview(s(), q({ filters: [{ field: "region", ...filter }] })))).current;
      expect(await filtered({ values: [""] })).toMatchObject({ visits: 7, pageviews: 14 });
      expect((await filtered({ values: [""], not: true })).pageviews).toBe(all - 14);
      // With another value: Ohio (5 a day) or no region (2 a day).
      expect((await filtered({ values: ["Ohio", ""] })).pageviews).toBe(49);
      // The empty value is the same in a list filtered by it.
      const cities = (
        await ask(top(s(), { ...q({ filters: [{ field: "region", values: [""] }] }), by: "city" }))
      ).rows as { value: string | null; pageviews: number }[];
      expect(cities.map((r) => [r.value, r.pageviews])).toEqual([["", 14]]);
    } finally {
      await db.execute(sql`delete from totals_breakdowns where kind = 'place' and region = ''`);
      await copy();
    }
  });

  it("refuses filters the stored breakdowns cannot answer, instead of guessing", async () => {
    await expect(
      overview(s(), q({ filters: [{ field: "referrer", values: ["x.com"] }] })),
    ).rejects.toThrow(/This connector cannot answer referrer/);
    await expect(
      overview(
        s(),
        q({
          filters: [
            { field: "browser", values: ["Chrome"] },
            { field: "country", values: ["IN"] },
          ],
        }),
      ),
    ).rejects.toThrow(/cannot answer browser with country together/);
    await expect(overTime(s(), { ...q(), step: "hour" })).rejects.toThrow(/no hour step/);
    await expect(eventProperties(s(), { ...q(), event: "ad_click" })).rejects.toThrow(
      /no event properties/,
    );
  });

  it("charts days, and weeks with the connector's own week visitors", async () => {
    const days = (await overTime(s(), q())) as unknown as {
      step: string;
      points: { time: string; current: { visitors: number; visits: number } }[];
    };
    expect(days.step).toBe("day");
    expect(days.points).toHaveLength(7);
    expect(days.points[0]).toMatchObject({
      time: "2026-11-02T00:00",
      current: { visitors: 10, visits: 12 },
    });
    const weeks = (await overTime(s(), {
      ...q({ range: { from: "2026-11-02", to: "2026-11-09" } }),
      step: "week",
    })) as unknown as { points: { time: string; current: { visitors: number | null } }[] };
    expect(weeks.points.map((p) => [p.time, p.current.visitors])).toEqual([
      ["2026-11-02T00:00", 40],
      ["2026-11-09T00:00", 10],
    ]);
  });

  it("asks the connector for every chart step without exact visitors, one question per period", async () => {
    const asked: StepVisitorsAsk[] = [];
    let reply: (a: StepVisitorsAsk) => StepVisitorsAnswer = (a) => ({
      visitors: Object.fromEntries(a.steps.map((x, i) => [x, 100 + i])),
      saved: false,
    });
    const rangeVisitors: RangeVisitors = Object.assign(
      async (): Promise<RangeVisitorsAnswer> => ({ reason: "not asked", quiet: true }),
      {
        steps: async (a: StepVisitorsAsk) => {
          asked.push(a);
          return reply(a);
        },
      },
    );
    type Chart = {
      points: { time: string; current: Record<string, unknown> }[];
      meta: { notes: string[] };
    };
    // Week steps cut by the range: the first one is asked; the last, one stored day, is exact.
    const cut = (await overTime(
      { db, analytics, rangeVisitors },
      { ...q({ range: { from: "2026-11-03", to: "2026-11-09" } }), step: "week" },
    )) as unknown as Chart;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      start: "2026-11-03",
      end: "2026-11-10",
      step: "week",
      steps: ["2026-11-02"],
      filters: [],
    });
    expect(cut.points.map((p) => p.current.visitors)).toEqual([100, 10]);
    expect(cut.points[0]?.current).not.toHaveProperty("visitorsAtLeast");
    expect(cut.meta.notes.join(" ")).toMatch(
      /visitors of 1 chart step is the connector's own number for each week's days \(its days, in America\/New_York; a step at the range's edge only its days inside the range\)/,
    );
    // Two pages together, by day: every day is asked, in one question with the filter.
    asked.length = 0;
    const two = [{ field: "page" as const, values: ["/a", "/b"] }];
    const days = (await overTime(
      { db, analytics, rangeVisitors },
      { ...q({ filters: two }), step: "day" },
    )) as unknown as Chart;
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ step: "day", filters: two, start: "2026-11-02" });
    expect(asked[0]?.steps).toHaveLength(7);
    expect(days.points.map((p) => p.current.visitors)).toEqual([100, 101, 102, 103, 104, 105, 106]);
    expect(days.meta.notes.join(" ")).toMatch(/with this question's filters/);
    // The connector cannot answer: every step keeps its range, and a note says how many.
    reply = () => ({ reason: "GA4 did not answer within 4 seconds" });
    const kept = (await overTime(
      { db, analytics, rangeVisitors },
      { ...q({ filters: two }), step: "day" },
    )) as unknown as Chart;
    expect(kept.points[0]?.current).toMatchObject({
      visitors: null,
      visitorsAtLeast: expect.any(Number),
    });
    expect(kept.meta.notes.join(" ")).toMatch(
      /visitors of 7 chart steps are null: the connector could not give its own numbers for them just now \(GA4 did not answer within 4 seconds\), so visitorsAtLeast and visitorsAtMost/,
    );
    // A detail answer keeps the chart's notes (why its steps are a range), once each.
    reply = () => ({ reason: "GA4 withheld some rows (thresholding)" });
    const one = (await detail(
      { db, analytics, rangeVisitors },
      { ...q({ filters: two }), item: { field: "country", values: ["IN"] } },
    )) as unknown as { meta: { notes: string[] } };
    const chartNote = one.meta.notes.filter((n) => /chart steps? (is|are) null/.test(n));
    expect(chartNote).toHaveLength(1);
    expect(chartNote[0]).toMatch(/\(GA4 withheld some rows \(thresholding\)\)/);
    expect(new Set(one.meta.notes).size).toBe(one.meta.notes.length);
    // Some steps only (thresholding): those are exact; the others keep their range, with why.
    reply = (a) => ({
      visitors: { [a.steps[0] as string]: 50, [a.steps[2] as string]: 52 },
      saved: false,
      missing: "GA4 may have withheld small numbers (thresholding)",
    });
    const part = (await overTime(
      { db, analytics, rangeVisitors },
      { ...q({ filters: two }), step: "day" },
    )) as unknown as Chart;
    expect(part.points.map((p) => p.current.visitors)).toEqual([
      50,
      null,
      52,
      null,
      null,
      null,
      null,
    ]);
    expect(part.points[1]?.current).toMatchObject({ visitorsAtLeast: expect.any(Number) });
    expect(part.points[0]?.current).not.toHaveProperty("visitorsAtLeast");
    expect(part.meta.notes.join(" ")).toMatch(/visitors of 2 chart steps are the connector's own/);
    expect(part.meta.notes.join(" ")).toMatch(
      /visitors of 5 chart steps are null: the connector could not give its own numbers for them just now \(GA4 may have withheld small numbers \(thresholding\)\), so visitorsAtLeast and visitorsAtMost/,
    );
    // Nothing to ask (the steps are exact): no question.
    asked.length = 0;
    await overTime({ db, analytics, rangeVisitors }, { ...q(), step: "day" });
    expect(asked).toHaveLength(0);
  });

  it("gives the connector's own visits for several pages together, else keeps their range", async () => {
    // Two pages together: a visit that saw both is in both rows, so the stored
    // days give visits only as a range; the connector counts each visit once.
    const two = [{ field: "page" as const, values: ["/a", "/b"] }];
    let reply: () => RangeVisitorsAnswer = () => ({ visitors: 30, visits: 25, saved: false });
    const asked: RangeVisitorsAsk[] = [];
    const stepAsks: StepVisitorsAsk[] = [];
    let stepReply: (a: StepVisitorsAsk) => StepVisitorsAnswer = (a) => ({
      visitors: Object.fromEntries(a.steps.map((x) => [x, 5])),
      visits: Object.fromEntries(a.steps.map((x, i) => [x, 4 + i])),
      saved: false,
    });
    const rangeVisitors: RangeVisitors = Object.assign(
      async (a: RangeVisitorsAsk) => {
        asked.push(a);
        return reply();
      },
      {
        steps: async (a: StepVisitorsAsk) => {
          stepAsks.push(a);
          return stepReply(a);
        },
      },
    );
    const withAsk = { db, analytics, rangeVisitors };
    const stored = await ask(overview(s(), q({ filters: two })));
    expect(stored.current).toMatchObject({ visits: null, pagesPerVisit: null });
    expect(stored.current.visitsAtLeast).toEqual(expect.any(Number));
    const pageviews = stored.current.pageviews as number;
    // Asked: exact visits, and pages per visit from them; the engagement
    // numbers stay null (the connector was not asked for them).
    const result = await ask(overview(withAsk, q({ filters: two })));
    expect(asked).toHaveLength(1);
    expect(result.current).toMatchObject({
      visitors: 30,
      visits: 25,
      pageviews,
      pagesPerVisit: Math.round((pageviews / 25) * 100) / 100,
      bounceRate: null,
      engagedVisits: null,
      engagementRate: null,
      avgVisitDuration: null,
    });
    expect(result.current).not.toHaveProperty("visitsAtLeast");
    expect(result.current).not.toHaveProperty("visitsAtMost");
    expect(result.meta.notes.join(" ")).toMatch(
      /visits for 2026-11-02 to 2026-11-08 is the connector's own number of visits for exactly those days \(its days, in America\/New_York\), with this question's filters, counted by the connector over the whole range, not added up: each visit counts once, however many matching pages or events it had \(with a page or page group filter, the visits that viewed a matching page/,
    );
    // One page alone has exact visits from its rows: only visitors is asked for, visits kept.
    asked.length = 0;
    const one = await ask(
      overview(withAsk, q({ filters: [{ field: "page" as const, values: ["/a"] }] })),
    );
    const oneStored = await ask(
      overview(s(), q({ filters: [{ field: "page" as const, values: ["/a"] }] })),
    );
    expect(one.current.visits).toBe(oneStored.current.visits);
    expect(one.meta.notes.join(" ")).not.toMatch(/visits for 2026-11-02/);
    // The connector cannot answer: the range stays, and a note says why.
    reply = () => ({ reason: "GA4 did not answer within 4 seconds" });
    const failed = await ask(overview(withAsk, q({ filters: two })));
    expect(failed.current).toMatchObject({
      visits: null,
      visitsAtLeast: stored.current.visitsAtLeast,
      pagesPerVisit: null,
    });
    expect(failed.meta.notes.join(" ")).toMatch(
      /visits for 2026-11-02 to 2026-11-08 is null: the connector could not give its own number for this range just now \(GA4 did not answer within 4 seconds\), so visitsAtLeast and visitsAtMost give the range/,
    );
    // A connector that gives visitors only: visits keeps its range, quietly.
    reply = () => ({ visitors: 30, saved: false });
    const usersOnly = await ask(overview(withAsk, q({ filters: two })));
    expect(usersOnly.current).toMatchObject({ visitors: 30, visits: null });
    expect(usersOnly.current.visitsAtLeast).toEqual(expect.any(Number));
    expect(usersOnly.meta.notes.join(" ")).not.toMatch(/visits for 2026-11-02/);
    // Chart steps: each step's own visits, from the same question as its visitors.
    type Chart = {
      points: { time: string; current: Record<string, unknown> }[];
      meta: { notes: string[] };
    };
    const chart = (await overTime(withAsk, {
      ...q({ filters: two }),
      step: "day",
    })) as unknown as Chart;
    expect(stepAsks).toHaveLength(1);
    expect(chart.points.map((p) => p.current.visits)).toEqual([4, 5, 6, 7, 8, 9, 10]);
    for (const p of chart.points) {
      expect(p.current).not.toHaveProperty("visitsAtLeast");
      const views = p.current.pageviews as number;
      expect(p.current.pagesPerVisit).toBe(
        Math.round((views / (p.current.visits as number)) * 100) / 100,
      );
    }
    expect(chart.meta.notes.join(" ")).toMatch(
      /visits of 7 chart steps are the connector's own number for each day's days/,
    );
    // Steps the connector gave no visits for keep their range, with why.
    stepReply = () => ({ reason: "GA4 did not answer within 4 seconds" });
    const kept = (await overTime(withAsk, {
      ...q({ filters: two }),
      step: "day",
    })) as unknown as Chart;
    expect(kept.points[0]?.current).toMatchObject({
      visits: null,
      visitsAtLeast: expect.any(Number),
    });
    expect(kept.meta.notes.join(" ")).toMatch(
      /visits of 7 chart steps are null: the connector could not give its own numbers for them just now \(GA4 did not answer within 4 seconds\), so visitsAtLeast and visitsAtMost/,
    );
  });

  it("lists top pages, channels within a country, and page groups", async () => {
    const pages = await ask(top(s(), { ...q(), by: "page" }));
    expect(pages.rows[0]).toEqual({
      value: "/a",
      visitors: null,
      visitorsAtLeast: 8,
      visitorsAtMost: 56,
      visits: 63,
      pageviews: 105,
      newVisitors: null,
      keyEvents: 7,
      revenue: null,
    });
    expect(pages.rows.map((r) => r.value)).toEqual(["/a", "/b"]);
    const channels = await ask(
      top(s(), { ...q({ filters: [{ field: "country", values: ["IN"] }] }), by: "channel" }),
    );
    expect(channels.meta.breakdown).toMatch(/page split/);
    expect(channels.rows).toEqual([
      {
        value: "Organic search",
        visitors: null,
        visits: 42,
        pageviews: 70,
        events: 140,
        newVisitors: null,
        keyEvents: null,
        revenue: null,
      },
    ]);
    const groups = await ask(top(s(), { ...q(), by: "group" }));
    expect(groups.rows[0]).toMatchObject({
      value: expect.stringMatching(/^[0-9a-f-]{36}$/),
      label: "A pages",
      pageviews: 105,
    });
    await expect(top(s(), { ...q(), by: "hostname" })).rejects.toThrow(/cannot answer hostname/);
  });

  it("gives the cards a group's exact visitors from GA4's own answer, as the group page reads it", async () => {
    const { id } = await createGroup(db, projectId, "Cards A");
    await addRule(db, projectId, id, "starts_with", "/a");
    const asked: string[] = [];
    // GA4's answer for the group, as the sync keeps it (totals_range_visitors) and reads it back.
    const stored = {
      db,
      analytics,
      rangeVisitors: async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        asked.push(`${a.start}..${a.end}`);
        return { visitors: 33, saved: true };
      },
    };
    const days = { from: WEEK[0] as string, to: WEEK[6] as string, now: NOW };
    const group = [{ field: "group" as const, values: [id] }];
    try {
      // The group page's own number (stats/overview with the group filter): exact.
      expect((await ask(overview(stored, { ...q(), filters: group }))).current.visitors).toBe(33);
      const tile = (await glance(stored, { projectId, scope: { group: id }, ...days })).metrics
        .visitors;
      expect(tile).toMatchObject({ value: 33, label: "GA4" });
      expect(tile.atLeast).toBeUndefined();
      const card = (await groupCards(stored, { projectId, ...days })).groups.find(
        (g) => g.id === id,
      )?.visitors;
      expect(card).toMatchObject({ value: 33, label: "GA4" });
      expect(card?.atLeast).toBeUndefined();
      // Nobody to ask: the group page and both cards say "at least", alike.
      expect((await ask(overview(s(), { ...q(), filters: group }))).current.visitors).toBeNull();
      expect(
        (await glance(s(), { projectId, scope: { group: id }, ...days })).metrics.visitors,
      ).toMatchObject({ atLeast: true });
      expect(
        (await groupCards(s(), { projectId, ...days })).groups.find((g) => g.id === id)?.visitors,
      ).toMatchObject({ atLeast: true });
    } finally {
      await deleteGroup(db, projectId, id);
    }
  });

  it("matches page groups by ID and leaves out pages exclude rules match", async () => {
    const pages = await ask(top(s(), { ...q(), by: "page" }));
    const b = pages.rows.find((r) => r.value === "/b")?.pageviews;
    expect(b).toBeGreaterThan(0);
    const { id } = await createGroup(db, projectId, "Not A");
    await addRule(db, projectId, id, "starts_with", "/");
    await addRule(db, projectId, id, "exclude_exact", "/a");
    await addPages(db, projectId, id, ["/a"]);
    const only = await ask(overview(s(), { ...q(), filters: [{ field: "group", values: [id] }] }));
    expect(only.current.pageviews).toBe(b);
    const byGroup = await ask(top(s(), { ...q(), by: "group" }));
    expect(byGroup.rows).toContainEqual(
      expect.objectContaining({ value: id, label: "Not A", pageviews: b }),
    );
    const listed = await groupPages(s(), projectId, id, { now: NOW });
    expect(listed).toMatchObject({
      total: 1,
      pages: [{ page: "/b", how: ["rule: starts_with /"] }],
      excluded: { count: 1, sample: [{ page: "/a" }] },
    });
    const preview = await previewGroup(s(), projectId, {
      rules: [
        { kind: "starts_with", value: "/" },
        { kind: "exclude_starts_with", value: "/a" },
      ],
      now: NOW,
    });
    expect(preview).toMatchObject({ pages: 1, sample: [{ page: "/b" }], excluded: { count: 1 } });
    expect(preview.pageviews).toBe(listed.pageviews);
    await deleteGroup(db, projectId, id);
  });

  it("searches and sorts top lists on totals days, nulls last", async () => {
    const values = async (extra: Record<string, unknown>) =>
      (await ask(top(s(), { ...q(), by: "page", ...extra }))).rows.map((r) => r.value);
    expect(await values({ search: "B" })).toEqual(["/b"]);
    expect(await values({ sort: "pageviews", dir: "asc" })).toEqual(["/b", "/a"]);
    expect(await values({ sort: "value", dir: "desc" })).toEqual(["/b", "/a"]);
    // Visitors are null for this range: every row ties, in the default order.
    expect(await values({ sort: "visitors", dir: "asc" })).toEqual(["/a", "/b"]);
    const paged = await ask(
      top(s(), { ...q(), by: "page", sort: "pageviews", dir: "asc", limit: 1, offset: 1 }),
    );
    expect(paged).toMatchObject({ rows: [{ value: "/a", pageviews: 105 }], more: false });
  });

  it("lists a connector's own page with no pageviews and no visits (GA4 key events only)", async () => {
    // GA4's own totals: a page with 2 visitors and 2 key events but no views
    // or visits is a real row and listed, as before raw data retention.
    await db.insert(schema.totalsBreakdowns).values({
      connectorId: totalsId,
      date: "2026-11-05",
      kind: "page",
      path: "/event-only",
      pageKey: "/event-only",
      title: "Event only",
      pageviews: 0,
      visitors: 2,
      visits: 0,
      engagementSeconds: 0,
      keyEvents: 2,
    } as typeof schema.totalsBreakdowns.$inferInsert);
    await copy();
    try {
      const values = async (extra: Record<string, unknown>) =>
        (await ask(top(s(), { ...q(), by: "page", ...extra }))).rows.map((r) => r.value);
      expect(await values({})).toEqual(["/a", "/b", "/event-only"]);
      expect(await values({ sort: "keyEvents", dir: "desc" })).toEqual(["/a", "/event-only", "/b"]);
      const one = await ask(top(s(), { ...q(), by: "page", values: ["/event-only"] }));
      expect(one.rows).toEqual([
        {
          value: "/event-only",
          visitors: 2,
          visits: 0,
          pageviews: 0,
          newVisitors: null,
          keyEvents: 2,
          revenue: null,
        },
      ]);
    } finally {
      await db.execute(
        sql`delete from totals_breakdowns where connector_id = ${totalsId} and path = '/event-only'`,
      );
      await copy();
    }
  });

  it("gives everything about one page, saying which lists the stored data has not", async () => {
    const result = (await detail(s(), {
      ...q(),
      item: { field: "page", values: ["/a"] },
    })) as unknown as {
      overview: { current: Record<string, unknown> };
      top: Record<string, { rows: { value: string }[]; unavailable?: string }>;
    };
    expect(result.overview.current).toMatchObject({ visits: 63, pageviews: 105 });
    expect(result.top.country?.rows.map((r) => r.value)).toEqual(["IN"]);
    expect(result.top.referrer?.unavailable).toMatch(/cannot answer/);
    expect(result.top.browser?.unavailable).toMatch(/cannot answer page with browser/);
  });

  it("answers landing pages, traffic sources and key events with the general questions", async () => {
    const landing = await ask(top(s(), { ...q(), by: "entry_page" }));
    expect(landing.rows[0]).toMatchObject({
      value: "/a",
      visits: 63,
      engagedVisits: 35,
      bounceRate: 44.4,
      engagementRate: 55.6,
      keyEvents: 7,
    });
    expect(landing.meta.notes.join(" ")).toMatch(
      /On 1 day\(s\) the connector grouped .*\(2026-11-04\)/,
    );
    const channels = await ask(top(s(), { ...q(), by: "channel" }));
    expect(channels.rows.map((r) => [r.value, r.visits, r.newVisitors])).toEqual([
      ["Organic search", 63, 28],
      ["Direct", 21, 0],
    ]);
    const sources = await ask(top(s(), { ...q(), by: "utm_source" }));
    expect(sources.rows[0]).toMatchObject({ value: "google", revenue: 0 });
    const keys = await keyEvents(s(), q());
    expect(keys.rows).toEqual([
      {
        event: "ad_click",
        keyEvents: 14,
        events: 14,
        visitors: null,
        visitorsAtLeast: 1,
        visitorsAtMost: 7,
        revenue: null,
      },
    ]);
    expect(keys.days).toHaveLength(7);
  });

  /** Marks every stored week and month of period visitors as read in full. */
  const completeReads = () =>
    db.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, through, complete, read_id)
      select distinct connector_id, period, start, kind,
        case when period = 'week' then start + 6
          else (start + interval '1 month' - interval '1 day')::date end, true, 'test'
      from totals_period_visitors where connector_id = ${totalsId} and kind <> 'site'`);
  const clearPeriods = async () => {
    await db.execute(
      sql`delete from totals_period_visitors where connector_id = ${totalsId} and kind <> 'site'`,
    );
    await db.execute(
      sql`delete from totals_day_state where connector_id = ${totalsId} and period <> 'day'`,
    );
    await copy();
  };

  it("gives a channel's week visitors only when they are known, else the range", async () => {
    const week = { connectorId: totalsId, period: "week" as const, start: "2026-11-02" };
    await db.insert(schema.totalsPeriodVisitors).values([
      { ...week, kind: "channel", value: "Organic search", visitors: 40 },
      // Several of the connector's own groups in one channel (GA4's Referral
      // and Unassigned): their visitors cannot be added, so they are unknown.
      { ...week, kind: "channel", value: "Direct", visitors: null },
    ]);
    await completeReads();
    await copy();
    try {
      const channels = await ask(top(s(), { ...q(), by: "channel" }));
      expect(channels.rows.map((r) => [r.value, r.visitors, r.visits])).toEqual([
        ["Organic search", 40, 63],
        ["Direct", null, 21],
      ]);
      expect(channels.rows[1]).toMatchObject({ visitorsAtLeast: 3, visitorsAtMost: 21 });
      const organic = await ask(
        overview(s(), q({ filters: [{ field: "channel", values: ["Organic search"] }] })),
      );
      expect(organic.current).toMatchObject({ visitors: 40, visits: 63 });
      // Both together: Direct's visitors are unknown, so the days' range, never 40.
      const both = await ask(
        overview(s(), q({ filters: [{ field: "channel", values: ["Organic search", "Direct"] }] })),
      );
      expect(both.current).toMatchObject({ visitors: null, visits: 84 });
    } finally {
      await clearPeriods();
    }
  });

  it("never uses a breakdown's stored week read before a later write of one of its days", async () => {
    const asked: string[] = [];
    const withAsk = {
      db,
      analytics,
      rangeVisitors: async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        asked.push(`${a.start}..${a.end}`);
        return { visitors: 40, saved: false };
      },
    };
    const at = (iso: string) => new Date(iso);
    const us = q({ filters: [{ field: "country", values: ["US"] }] });
    await db.insert(schema.totalsPeriodVisitors).values({
      connectorId: totalsId,
      period: "week",
      start: "2026-11-02",
      kind: "country",
      value: "US",
      visitors: 32,
    });
    await completeReads();
    await db
      .update(schema.totalsDays)
      .set({ readAt: at("2026-11-08T19:00:00Z") })
      .where(sql`connector_id = ${totalsId}`);
    await db.execute(sql`update totals_day_state set read_at = '2026-11-08T20:00:00Z'
      where connector_id = ${totalsId} and kind = 'country'`);
    await copy();
    try {
      expect((await ask(overview(withAsk, us))).current.visitors).toBe(32);
      expect(asked).toEqual([]);
      // The today job writes Sunday again, not the week: GA4 is asked, as for the site.
      await db
        .update(schema.totalsDays)
        .set({ readAt: at("2026-11-08T21:00:00Z") })
        .where(sql`connector_id = ${totalsId} and date = '2026-11-08'`);
      expect((await ask(overview(withAsk, us))).current.visitors).toBe(40);
      expect(asked).toEqual(["2026-11-02..2026-11-09"]);
      // Without anyone to ask: at least and at most, never the old 32 as exact.
      expect((await ask(overview(s(), us))).current.visitors).toBeNull();
      const countries = await ask(top(s(), { ...q(), by: "country" }));
      expect(countries.rows.find((r) => r.value === "US")?.visitors).toBeNull();
    } finally {
      await clearPeriods();
    }
  });

  it("gives the connector's own visitors of a breakdown value for one ISO week or month", async () => {
    const c = { connectorId: totalsId };
    const week = { ...c, period: "week" as const, start: "2026-11-02" };
    const month = { ...c, period: "month" as const, start: "2026-11-01" };
    await db.insert(schema.totalsPeriodVisitors).values([
      { ...week, kind: "page", value: "/a", pageKey: "/a", visitors: 30 },
      { ...week, kind: "page", value: "/b/", pageKey: "/b", visitors: 12 },
      { ...month, kind: "page", value: "/a", pageKey: "/a", visitors: 50 },
      { ...week, kind: "entry_page", value: "/a", pageKey: "/a", visitors: 25 },
      { ...week, kind: "utm_source", value: "google", visitors: 33 },
      { ...week, kind: "utm_source", value: "(direct)", visitors: 9 },
      { ...month, kind: "utm_source", value: "google", visitors: 44 },
      { ...week, kind: "utm_source_medium", value: "google", value2: "organic", visitors: 31 },
      { ...week, kind: "country", value: "IN", visitors: 20 },
      { ...week, kind: "event", value: "ad_click", visitors: 6 },
    ]);
    // Every read finished: weeks to their Sunday, the month to the newest stored day.
    await completeReads();
    await copy();
    try {
      // Top pages of an ISO week: exact, no range.
      const pages = await ask(top(s(), { ...q(), by: "page" }));
      expect(pages.rows).toEqual([
        {
          value: "/a",
          visitors: 30,
          visits: 63,
          pageviews: 105,
          newVisitors: null,
          keyEvents: 7,
          revenue: null,
        },
        {
          value: "/b",
          visitors: 12,
          visits: 21,
          pageviews: 35,
          newVisitors: null,
          keyEvents: 0,
          revenue: null,
        },
      ]);
      // One page in a calendar month, and in its detail for the week.
      const monthRange = { from: "2026-11-01", to: "2026-11-30" };
      const page = await ask(
        overview(s(), q({ range: monthRange, filters: [{ field: "page", values: ["/a"] }] })),
      );
      expect(page.current).toMatchObject({ visitors: 50, visits: 72 });
      expect(page.current).not.toHaveProperty("visitorsAtLeast");
      const detailed = (await detail(s(), {
        ...q(),
        item: { field: "page", values: ["/a"] },
      })) as unknown as { overview: { current: Record<string, unknown> } };
      expect(detailed.overview.current.visitors).toBe(30);
      // Charted by week: the whole stored week is exact, the next one a range.
      const chart = (await overTime(s(), {
        ...q({
          range: { from: "2026-11-02", to: "2026-11-15" },
          filters: [{ field: "page", values: ["/a"] }],
        }),
        step: "week",
      })) as unknown as { points: { current: Record<string, unknown> }[] };
      expect(chart.points.map((p) => p.current.visitors)).toEqual([30, 8]);
      // Two pages together are never added up: the connector's own numbers give a range.
      const both = await ask(
        overview(s(), q({ filters: [{ field: "page", values: ["/a", "/b"] }] })),
      );
      expect(both.current).toMatchObject({
        visitors: null,
        visitorsAtLeast: 30,
        visitorsAtMost: 42,
      });
      // A range that is no week or month keeps the range from the days.
      const days = await ask(
        top(s(), { ...q({ range: { from: "2026-11-03", to: "2026-11-09" } }), by: "page" }),
      );
      expect(days.rows[0]).toMatchObject({
        visitors: null,
        visitorsAtLeast: 8,
        visitorsAtMost: 56,
      });
      // Countries within a region: no stored week numbers for that pair.
      const delhi = await ask(
        top(s(), { ...q({ filters: [{ field: "region", values: ["Delhi"] }] }), by: "country" }),
      );
      expect(delhi.rows[0]).toMatchObject({ value: "IN", visitors: null, visitorsAtMost: 42 });
      const countries = await ask(top(s(), { ...q(), by: "country" }));
      expect(countries.rows[0]).toMatchObject({ value: "IN", visitors: 20 });
      // Sources, in the week and in the month; a source with a medium; channels have none stored.
      const sources = await ask(top(s(), { ...q(), by: "utm_source" }));
      expect(sources.rows.map((r) => [r.value, r.visitors])).toEqual([
        ["google", 33],
        ["(direct)", 9],
      ]);
      expect(sources.rows[0]).not.toHaveProperty("visitorsAtLeast");
      const monthSources = await ask(top(s(), { ...q({ range: monthRange }), by: "utm_source" }));
      expect(monthSources.rows[0]).toMatchObject({ value: "google", visitors: 44 });
      const organic = await ask(
        top(s(), {
          ...q({ filters: [{ field: "utm_medium", values: ["organic"] }] }),
          by: "utm_source",
        }),
      );
      expect(organic.rows.map((r) => [r.value, r.visitors])).toEqual([["google", 31]]);
      const channels = await ask(top(s(), { ...q(), by: "channel" }));
      expect(channels.rows[0]).toMatchObject({ visitors: null, visitorsAtLeast: 8 });
      // Landing pages and key events.
      const landing = await ask(top(s(), { ...q(), by: "entry_page" }));
      expect(landing.rows[0]).toMatchObject({ value: "/a", visitors: 25 });
      const keys = await keyEvents(s(), q());
      expect(keys.rows).toEqual([
        { event: "ad_click", keyEvents: 14, events: 14, visitors: 6, revenue: null },
      ]);
      // Compared with the week before (nothing stored for it): a range there.
      const compared = (await top(s(), {
        ...q({ compare: "previous" }),
        by: "page",
      })) as unknown as {
        rows: { visitors: unknown; previous: Record<string, unknown> }[];
      };
      expect(compared.rows[0]?.visitors).toBe(30);
      expect(compared.rows[0]?.previous).toMatchObject({ visitors: 0 });
    } finally {
      await clearPeriods();
    }
  });

  it("uses a breakdown's own week visitors only for a finished read of the whole period", async () => {
    // The connector gives /A and /a as two rows of page key /a; the read stopped
    // after the page with /A, so the stored 5 is not /a's visitors (the days say at least 8).
    const week = { connectorId: totalsId, period: "week" as const, start: "2026-11-02" };
    await db
      .insert(schema.totalsPeriodVisitors)
      .values({ ...week, kind: "page", value: "/A", pageKey: "/a", visitors: 5 });
    const state = { ...week, kind: "page", readId: "r1" };
    const pageA = async () =>
      (await ask(overview(s(), q({ filters: [{ field: "page", values: ["/a"] }] })))).current;
    const lane = sql`connector_id = ${totalsId} and period = 'week'`;
    try {
      await db
        .insert(schema.totalsDayState)
        .values({ ...state, through: "2026-11-08", complete: false });
      await copy();
      expect(await pageA()).toMatchObject({ visitors: null, visitorsAtLeast: 8 });
      // Finished, but read only to Wednesday (a later day is stored): not the whole week.
      await db.execute(
        sql`update totals_day_state set complete = true, through = '2026-11-04' where ${lane}`,
      );
      await copy();
      expect(await pageA()).toMatchObject({ visitors: null, visitorsAtLeast: 8 });
      // Finished over the whole week: the connector's own number.
      await db.execute(sql`update totals_day_state set through = '2026-11-08' where ${lane}`);
      await copy();
      expect(await pageA()).toMatchObject({ visitors: 5 });
    } finally {
      await clearPeriods();
    }
  });

  it("applies the filters to every number of a traffic source", async () => {
    // Two campaigns under google / cpc on a day no other test reads.
    const c = { connectorId: totalsId, date: "2026-11-09", kind: "traffic" as const };
    const paid = { ...c, utmSource: "google", utmMedium: "cpc", channel: "Paid Search" };
    await db.insert(schema.totalsBreakdowns).values([
      {
        ...paid,
        utmCampaign: "A",
        visits: 1,
        engagedVisits: 1,
        visitors: 1,
        newVisitors: 1,
        keyEvents: 1,
        revenue: 1,
      },
      {
        ...paid,
        utmCampaign: "B",
        visits: 100,
        engagedVisits: 50,
        visitors: 90,
        newVisitors: 100,
        keyEvents: 100,
        revenue: 100,
      },
    ]);
    await copy();
    try {
      const result = await ask(
        top(s(), {
          ...q({
            range: { from: "2026-11-09", to: "2026-11-09" },
            filters: [{ field: "utm_campaign", values: ["A"] }],
          }),
          by: "utm_source",
        }),
      );
      expect(result.rows).toEqual([
        expect.objectContaining({
          value: "google",
          visits: 1,
          newVisitors: 1,
          keyEvents: 1,
          revenue: 1,
        }),
      ]);
    } finally {
      await db.execute(
        sql`delete from totals_breakdowns where connector_id = ${totalsId} and utm_medium = 'cpc'`,
      );
      await copy();
    }
  });

  it("pages key events only among events that have key events", async () => {
    // page_view has more events, but no key events: it must not take the one place.
    const keys = await keyEvents(
      s(),
      q({ range: { from: "2026-11-09", to: "2026-11-09" }, limit: 1 }),
    );
    expect(keys.rows.map((r) => r.event)).toEqual(["ad_click"]);
    expect(keys.more).toBe(false);
  });

  it("charts the key events of the filtered events, not the whole site", async () => {
    const keys = await keyEvents(s(), q({ filters: [{ field: "event", values: ["ad_click"] }] }));
    // ad_click has 2 key events a day; the site's day totals say 1.
    expect(keys.days).toHaveLength(7);
    expect(keys.days.every((d) => d.keyEvents === 2)).toBe(true);
    const none = await keyEvents(s(), q({ filters: [{ field: "event", values: ["page_view"] }] }));
    expect(none.days.every((d) => d.keyEvents === 0)).toBe(true);
    await expect(
      keyEvents(s(), q({ filters: [{ field: "country", values: ["IN"] }] })),
    ).rejects.toThrow(/filtered only by event/);
  });

  it("refuses title filters and breakdowns: one title per page and day cannot split the numbers", async () => {
    await expect(
      overview(s(), q({ filters: [{ field: "title", values: ["A"] }] })),
    ).rejects.toThrow(/cannot answer title.*one title is kept per page and day/);
    await expect(top(s(), { ...q(), by: "title" })).rejects.toThrow(/cannot answer title/);
  });

  it("says what each connector can show", async () => {
    const result = await capabilities(s(), projectId);
    expect(result.connectors).toHaveLength(1);
    const [one] = result.connectors;
    expect(one).toMatchObject({ name: "Totals", ready: true, raw: null });
    expect(one?.totals).toMatchObject({
      from: "2026-11-02",
      to: "2026-11-09",
      timeZone: "America/New_York",
      steps: ["day", "week", "month"],
      eventProperties: false,
    });
    expect(one?.totals?.numbers).toContain("keyEvents");
    expect(one?.totals?.breakdowns.map((b) => b.name)).toContain("traffic sources");
    expect(one?.totals?.breakdowns.find((b) => b.name === "places")?.numbers).toEqual([
      "visitors",
      "visits",
      "pageviews",
      "pagesPerVisit",
    ]);
    expect(one?.totals?.filters).not.toContain("referrer");
  });

  it("matches Search Console pages with the primary connector's stored pages", async () => {
    const gsc = await addTestConnector(db, projectId, {
      type: "gsc",
      name: "Search Console",
      config: { siteUrl: "sc-domain:site.com" },
    });
    await db.insert(schema.gscPages).values({
      connectorId: gsc.id,
      searchType: "web",
      date: "2026-11-03",
      page: "https://site.com/a",
      pageKey: "/a",
      clicks: 4,
      impressions: 40,
      position: 3,
    });
    const result = await gscPages(s(), { projectId, from: "2026-11-03", to: "2026-11-04" });
    expect(result.pages[0]).toMatchObject({ pageKey: "/a", clicks: 4, visits: 18, pageviews: 30 });
    expect(result.meta.notes.join(" ")).toMatch(/whose days are its own totals per day/);
    await db.execute(sql`delete from connectors where id = ${gsc.id}`);
  });

  it("supports performance filters on daily totals and refuses inexact visitors ranges", async () => {
    // Over 2026-11-02..2026-11-08: /a has 105 pageviews (15/day), /b has 35 (5/day).
    const over50 = await ask(
      overview(s(), q({ metricFilters: [{ metric: "pageviews", op: "gte", value: 50 }] })),
    );
    expect(over50.current).toMatchObject({ pageviews: 105, visits: 63 });

    const topPages = await ask(
      top(s(), { ...q(), by: "page", having: [{ metric: "pageviews", op: "gte", value: 50 }] }),
    );
    expect(topPages.rows.map((r) => r.value)).toEqual(["/a"]);

    const none = await ask(
      overview(s(), q({ metricFilters: [{ metric: "pageviews", op: "gt", value: 500 }] })),
    );
    expect(none.current).toMatchObject({ pageviews: 0 });

    // Multi-day custom range without stored period visitors refuses visitors performance filters.
    const custom = { from: "2026-11-03", to: "2026-11-06" };
    await expect(
      overview(
        s(),
        q({ range: custom, metricFilters: [{ metric: "visitors", op: "gte", value: 5 }] }),
      ),
    ).rejects.toThrow(/exact per-page visitors/);
    await expect(
      top(s(), {
        ...q({ range: custom }),
        by: "page",
        having: [{ metric: "visitors", op: "gte", value: 5 }],
      }),
    ).rejects.toThrow(/exact visitors per row/);

    // Single day allows visitors performance filters cleanly (8/day for /a, 4/day for /b).
    const oneDay = { from: "2026-11-03", to: "2026-11-03" };
    const oneDayFiltered = await ask(
      top(s(), {
        ...q({ range: oneDay }),
        by: "page",
        having: [{ metric: "visitors", op: "gte", value: 6 }],
      }),
    );
    expect(oneDayFiltered.rows.map((r) => r.value)).toEqual(["/a"]);

    // detail() with item=group and metricFilters loads page_groups cleanly without crashing.
    const { id: grpId } = await createGroup(db, projectId, "Perf Group");
    await addPages(db, projectId, grpId, ["/a", "/b"]);
    try {
      const grpDetail = await detail(s(), {
        ...q({ metricFilters: [{ metric: "pageviews", op: "gte", value: 50 }] }),
        item: { field: "group", values: [grpId] },
      });
      expect(grpDetail.overview.current).toMatchObject({ pageviews: 105 });
    } finally {
      await db.execute(sql`delete from page_groups where id = ${grpId}`);
    }
  });
});
