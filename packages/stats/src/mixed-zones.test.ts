import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyEvents, overTime, overview } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-11-25T12:00:00Z");

// A UTC project whose GA4 property is in India (UTC+05:30) and reports in
// rupees. Totals days (the Data API): 20 and 21 November, India days. Raw
// days (the BigQuery copy, revenue in US dollars): 22 and 23 November.
describe.skipIf(!url)("raw and totals days in two time zones and two currencies", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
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
    dir = await mkdtemp(join(tmpdir(), "pragnatics-zones-"));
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
        timeZone: "Asia/Kolkata",
        currency: "INR",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays: [["2026-11-22", "2026-11-23"]] },
      },
      hostnames: ["site.com"],
    });
    for (const date of ["2026-11-20", "2026-11-21"])
      await db.insert(schema.totalsDays).values({
        connectorId: connector.id,
        date,
        visitors: 10,
        newVisitors: 0,
        visits: 10,
        engagedVisits: 5,
        pageviews: 10,
        events: 1,
        engagementSeconds: 0,
        visitSeconds: 0,
        keyEvents: 1,
        revenue: 100,
      });
    for (const date of ["2026-11-20", "2026-11-21"])
      await db.insert(schema.totalsBreakdowns).values({
        connectorId: connector.id,
        date,
        kind: "event",
        event: "purchase",
        events: 1,
        visitors: 1,
        keyEvents: 1,
        revenue: 100,
      });
    // Raw rows at exact instants. India's 22 November starts at 18:30 UTC on 21 November.
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    const view = (id: string, iso: string) => {
      const at = new Date(iso);
      batch.visitors.push({ sourceVisitorId: id, firstSeenAt: at, lastSeenAt: at });
      batch.visits.push({ sourceVisitId: id, sourceVisitorId: id, startedAt: at, endedAt: at });
      batch.pageviews.push({
        sourcePageviewId: id,
        sourceVisitId: id,
        sourceVisitorId: id,
        viewedAt: at,
        hostname: "site.com",
        urlPath: "/",
      });
      batch.events.push({
        sourceEventId: `${id}-buy`,
        sourceVisitId: id,
        sourceVisitorId: id,
        occurredAt: at,
        name: "purchase",
        hasProperties: false,
        isKeyEvent: true,
        revenue: 2,
        currency: "USD",
      });
    };
    // 23:30 on 21 November in India: a totals day, never counted from raw rows.
    view("in-totals-day", "2026-11-21T18:00:00Z");
    // 00:30 on 22 November in India: raw, though it is still 21 November in UTC.
    view("first-raw", "2026-11-21T19:00:00Z");
    view("raw", "2026-11-22T20:00:00Z");
    // 23 November in UTC: after the asked range.
    view("after", "2026-11-23T01:00:00Z");
    // 01:30 on 24 November in India, a day not copied whole: never counted.
    view("not-copied", "2026-11-23T20:00:00Z");
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: connector.id,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
    await markAllAnalytics(conn, connector.id);
    await refreshAnalytics(conn, connector.id, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("meets at the exact end of the last totals day, with no hour lost or counted twice", async () => {
    // UTC days 21 and 22: totals day 21 (India), then raw instants to the end of 22 UTC.
    const both = await overview(s(), q("2026-11-21", "2026-11-22"));
    expect(both.meta.days).toBe("mixed");
    expect(both.meta.parts).toEqual([
      {
        days: "totals",
        start: "2026-11-21",
        end: "2026-11-21",
        from: "2026-11-20T18:30:00.000Z",
        to: "2026-11-21T18:30:00.000Z",
        // GA4's own days.
        timeZone: "Asia/Kolkata",
      },
      {
        days: "raw",
        start: "2026-11-21",
        end: "2026-11-22",
        from: "2026-11-21T18:30:00.000Z",
        to: "2026-11-23T00:00:00.000Z",
        timeZone: "UTC",
      },
    ]);
    // Totals day 21 (10 pageviews), and the two raw pageviews inside the raw part.
    expect(both.current).toMatchObject({ pageviews: 12, visits: 12, events: 3, keyEvents: 3 });
    expect(both.meta.notes?.join(" ")).toMatch(/exact times between the totals days/);
  });

  it("leaves out, and names, the hours of a connector day not copied whole", async () => {
    // UTC's 23 November ends at 05:30 on India's 24 November, which is not copied.
    const raw = await overview(s(), q("2026-11-23", "2026-11-23"));
    expect(raw.meta.days).toBe("raw");
    expect(raw.meta.range).toMatchObject({
      from: "2026-11-23T00:00:00.000Z",
      to: "2026-11-23T18:30:00.000Z",
    });
    expect(raw.current).toMatchObject({ pageviews: 1, revenue: 2 });
    expect(raw.meta.notes?.join(" ")).toMatch(
      /2026-11-23: the hours from 23 Nov 18:30 to 24 Nov 00:00 \(UTC\) are left out\. They belong to the connector's day 2026-11-24/,
    );
    expect(raw.meta.unavailable).toEqual([
      {
        start: "2026-11-23",
        end: "2026-11-23",
        reason:
          "The hours from 23 Nov 18:30 to 24 Nov 00:00 are left out: that day of the connector is one daily total until its hours are copied.",
        detail: expect.stringMatching(/2026-11-24/),
      },
    ]);
    // A range with totals days too: the raw part ends at the same instant.
    const both = await overview(s(), q("2026-11-21", "2026-11-23"));
    expect(both.meta.parts?.at(-1)).toMatchObject({
      days: "raw",
      to: "2026-11-23T18:30:00.000Z",
    });
    expect(both.current.pageviews).toBe(13);
    expect(both.meta.unavailable).toHaveLength(1);
    expect(both.meta.notes?.[0]).toMatch(/are left out/);
    // The compared day (22 November, copied around it) leaves nothing out.
    const compared = await overview(s(), q("2026-11-23", "2026-11-23", { compare: "previous" }));
    expect(compared.meta.previous).toMatchObject({
      from: "2026-11-22T00:00:00.000Z",
      to: "2026-11-23T00:00:00.000Z",
    });
    expect(compared.meta.unavailable).toHaveLength(1);
    // A totals day compared with that raw day (answered on its own): the
    // compared period's left-out hours stay in meta.unavailable, marked as its own.
    const separate = await overview(s(), q("2026-11-24", "2026-11-24", { compare: "previous" }));
    expect(separate.meta.days).toBe("totals");
    expect(separate.meta.previous).toMatchObject({ to: "2026-11-23T18:30:00.000Z" });
    expect(separate.meta.unavailable).toEqual([
      {
        start: "2026-11-23",
        end: "2026-11-23",
        reason: expect.stringMatching(/^Compared period: The hours from 23 Nov 18:30/),
        detail: expect.stringMatching(/^Compared period, the hours from 23 Nov 18:30/),
      },
    ]);
  });

  it("asks GA4 for the whole range in its own days, and says which days that covers", async () => {
    const asked: { start: string; end: string }[] = [];
    const both = await overview(
      {
        db,
        analytics,
        rangeVisitors: async (a) => {
          asked.push({ start: a.start, end: a.end });
          return { visitors: 21, saved: false };
        },
      },
      q("2026-11-21", "2026-11-23"),
    );
    expect(both.meta.days).toBe("mixed");
    // Hours left out at the edge do not stop it.
    expect(both.meta.unavailable).toHaveLength(1);
    expect(both.current).toMatchObject({ visitors: 21, pageviews: 13 });
    expect(asked).toEqual([{ start: "2026-11-21", end: "2026-11-24" }]);
    expect(both.meta.notes?.join(" ")).toMatch(
      /its days, in Asia\/Kolkata.*The connector's days are in Asia\/Kolkata and the project's in UTC: visitors covers the connector's whole days 2026-11-21 to 2026-11-23, while the other numbers cover the parts' exact times/,
    );
  });

  it("never adds revenue in two currencies", async () => {
    const both = await overview(s(), q("2026-11-21", "2026-11-22"));
    expect(both.current.revenue).toBeNull();
    expect(both.meta.currency).toBeNull();
    expect(both.meta.notes?.join(" ")).toMatch(/revenue in INR and USD/);
    // Each kind alone has its own currency.
    const raw = await overview(s(), q("2026-11-22", "2026-11-22"));
    expect(raw.meta).toMatchObject({ days: "raw", currency: "USD" });
    expect(raw.current.revenue).toBe(2);
    const totals = await overview(s(), q("2026-11-20", "2026-11-21"));
    expect(totals.meta).toMatchObject({ days: "totals", currency: "INR" });
    expect(totals.current.revenue).toBe(200);
    // Key events too.
    const keys = await keyEvents(s(), q("2026-11-21", "2026-11-22"));
    expect(keys.rows.every((r) => r.revenue === null)).toBe(true);
    // A compared period in another currency has no change in revenue.
    const compared = await overview(s(), q("2026-11-22", "2026-11-22", { compare: "previous" }));
    expect(compared.previous?.revenue).toBe(100);
    expect(compared.change?.revenue).toBeNull();
    expect(compared.meta.notes?.join(" ")).toMatch(/revenue is in USD and the compared/);
  });
});

// An Indian project whose GA4 property is in New York: India's 24 November
// starts at 18:30 UTC on 23 November, New York's at 05:00 UTC (10:30 in
// India). Only New York's 24 and 25 November are copied, so a raw range on
// India's 24 November reads from 10:30.
describe.skipIf(!url)("hourly charts of a raw range cut mid-hour", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  const s = () => ({ db, analytics });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-cut-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "Asia/Kolkata" })
      .returning();
    projectId = project?.id as string;
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: "America/New_York",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays: [["2026-11-24", "2026-11-25"]] },
      },
      hostnames: ["site.com"],
    });
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    const view = (id: string, iso: string) => {
      const at = new Date(iso);
      batch.visitors.push({ sourceVisitorId: id, firstSeenAt: at, lastSeenAt: at });
      batch.visits.push({ sourceVisitId: id, sourceVisitorId: id, startedAt: at, endedAt: at });
      batch.pageviews.push({
        sourcePageviewId: id,
        sourceVisitId: id,
        sourceVisitorId: id,
        viewedAt: at,
        hostname: "site.com",
        urlPath: "/",
      });
    };
    // 10:15 in India, 23:45 on 23 November in New York (not copied): never counted.
    view("before-cut", "2026-11-24T04:45:00Z");
    // 10:40 in India: in the 10:00 hour.
    view("first", "2026-11-24T05:10:00Z");
    // 15:30 in India.
    view("later", "2026-11-24T10:00:00Z");
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: connector.id,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
    await markAllAnalytics(conn, connector.id);
    await refreshAnalytics(conn, connector.id, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const ask = (step: "hour" | "day" | "week" | "month") =>
    overTime(s(), {
      projectId,
      range: { from: "2026-11-24", to: "2026-11-24" },
      now: NOW,
      step,
    });

  it("starts at the project's hour that holds the cut, and counts each row in its hour", async () => {
    const hours = await ask("hour");
    expect(hours.meta.range).toMatchObject({ from: "2026-11-24T05:00:00.000Z" });
    expect(hours.points.map((p) => p.time)).toEqual(
      Array.from(
        { length: 14 },
        (_, i) => `2026-11-24T${String(10 + i).padStart(2, "0")}:00+05:30`,
      ),
    );
    const views = Object.fromEntries(hours.points.map((p) => [p.time, p.current.pageviews]));
    expect(views["2026-11-24T10:00+05:30"]).toBe(1);
    expect(views["2026-11-24T15:00+05:30"]).toBe(1);
    expect(hours.points.reduce((n, p) => n + (p.current.pageviews ?? 0), 0)).toBe(2);
  });

  it("puts the rows in the project's day, week and month", async () => {
    for (const step of ["day", "week", "month"] as const) {
      const chart = await ask(step);
      expect(chart.points).toHaveLength(1);
      expect(chart.points[0]?.current.pageviews).toBe(2);
    }
  });
});

// A project in India (UTC+05:30) whose GA4 property is in UTC. Totals days
// 17 and 18 November without hours, raw days 19 and 20 (copied whole), then
// totals day 21 with hours (1 pageview an hour). India's 21 November starts
// at 18:30 UTC on the 20th, a raw day.
describe.skipIf(!url)("totals days after raw days, the project ahead of the connector", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  const s = () => ({ db, analytics });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-zones-after-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "Asia/Kolkata" })
      .returning();
    projectId = project?.id as string;
    const { id } = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: "UTC",
        currency: "USD",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays: [["2026-11-19", "2026-11-20"]] },
      },
      hostnames: ["site.com"],
    });
    const zero = {
      newVisitors: 0,
      engagedVisits: 0,
      events: 0,
      engagementSeconds: 0,
      visitSeconds: 0,
      keyEvents: 0,
      revenue: 0,
    };
    for (const [date, pageviews] of [
      ["2026-11-17", 10],
      ["2026-11-18", 10],
      ["2026-11-21", 24],
    ] as const) {
      await db.insert(schema.totalsDays).values({
        connectorId: id,
        date,
        visitors: pageviews,
        visits: pageviews,
        pageviews,
        ...zero,
      });
      await db
        .insert(schema.totalsDayState)
        .values({ connectorId: id, period: "day", start: date, kind: "site", final: true });
    }
    await db.insert(schema.totalsHours).values(
      Array.from({ length: 24 }, (_, h) => ({
        connectorId: id,
        date: "2026-11-21",
        kind: "site" as const,
        startsAt: new Date(Date.parse("2026-11-21T00:00:00Z") + h * 3_600_000),
        minutes: 60,
        visits: 1,
        pageviews: 1,
        ...zero,
      })),
    );
    await db.insert(schema.totalsDayState).values({
      connectorId: id,
      period: "day",
      start: "2026-11-21",
      kind: "hours:site",
      final: true,
      complete: true,
    });
    // 19 November 12:00 UTC, and 20 November 20:00 UTC (India's 21 November).
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    for (const [key, iso] of [
      ["a", "2026-11-19T12:00:00Z"],
      ["b", "2026-11-20T20:00:00Z"],
    ] as const) {
      const at = new Date(iso);
      batch.visitors.push({ sourceVisitorId: key, firstSeenAt: at, lastSeenAt: at });
      batch.visits.push({ sourceVisitId: key, sourceVisitorId: key, startedAt: at, endedAt: at });
      batch.pageviews.push({
        sourcePageviewId: key,
        sourceVisitId: key,
        sourceVisitorId: key,
        viewedAt: at,
        hostname: "site.com",
        urlPath: "/",
      });
    }
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId: id,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
    await markAllAnalytics(conn, id);
    await refreshAnalytics(conn, id, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("never reads the raw hours again in the totals part after them", async () => {
    // India's 18th starts in GA4's 17th, which has no hours: the range is
    // counted in GA4's whole days. The last totals part (India's 21st) is
    // GA4's whole 21st, never the raw hours of the 20th before it again.
    const o = await overview(s(), {
      projectId,
      range: { from: "2026-11-18", to: "2026-11-21" },
      now: NOW,
    });
    expect(o.meta.parts?.map((p) => [p.days, p.from, p.to, p.timeZone])).toEqual([
      ["totals", "2026-11-18T00:00:00.000Z", "2026-11-19T00:00:00.000Z", "UTC"],
      ["raw", "2026-11-19T00:00:00.000Z", "2026-11-21T00:00:00.000Z", "Asia/Kolkata"],
      ["totals", "2026-11-21T00:00:00.000Z", "2026-11-22T00:00:00.000Z", "UTC"],
    ]);
    // 10 + the two raw pageviews + 24.
    expect(o.current.pageviews).toBe(36);
  });

  it("leaves blank the chart steps where two parts meet in two time zones", async () => {
    const q = { projectId, range: { from: "2026-11-18", to: "2026-11-21" }, now: NOW };
    const days = await overTime(s(), { ...q, step: "day" });
    // GA4's whole UTC 18th; India's 19th from 05:30 only (18.5 hours) and
    // India's 21st up to 05:30 with GA4's whole UTC 21st (29.5 hours): blank.
    expect(days.points.map((p) => [p.time, p.current.pageviews])).toEqual([
      ["2026-11-18T00:00", 10],
      ["2026-11-19T00:00", null],
      ["2026-11-20T00:00", 0],
      ["2026-11-21T00:00", null],
    ]);
    expect(days.meta.notes?.join(" ")).toMatch(
      /Chart steps 2026-11-19, 2026-11-21 have no numbers/,
    );
    // The totals still count every hour once.
    const o = await overview(s(), q);
    expect(o.current.pageviews).toBe(36);
    // The week is the whole range: 18 November 00:00 to 22 November 00:00 UTC.
    const week = await overTime(s(), { ...q, step: "week" });
    expect(week.points.map((p) => p.current.pageviews)).toEqual([36]);
  });
});
