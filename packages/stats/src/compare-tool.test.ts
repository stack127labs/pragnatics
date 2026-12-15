// compare=connector:ID (compare-tool.ts): the compared tool's numbers cover
// the same instants as the asked connector's, and both tools have all of
// them; otherwise no compared totals (null, never a different window or a
// part of one). Chart steps the compared tool lacks are gaps; steps the
// asked tool lacks are not.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAllAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, resetDatabase, schema } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { glance } from "./cards.ts";
import { toolOverTime, toolOverview } from "./compare-tool.ts";
import type {
  RangeVisitorsAnswer,
  RangeVisitorsAsk,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./range-visitors.ts";
import type { StatsQuery } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const RULES = { hostnames: ["example.com"], lowercasePaths: false, queryAllowlist: [] };
const ZERO = {
  engagedVisits: 0,
  events: 0,
  visitSeconds: 0,
  engagementSeconds: 0,
  newVisitors: 0,
  keyEvents: 0,
  revenue: 0,
};
const addDay = (day: string, n = 1) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysFrom = (a: string, b: string) => {
  const out: string[] = [];
  for (let d = a; d <= b; d = addDay(d)) out.push(d);
  return out;
};

/** Two visits of one pageview each on `day`, at 10:00 and 10:01 UTC. */
const visits = (day: string): RawBatch => {
  const at = (i: number) => new Date(`${day}T10:0${i}:00Z`);
  const ids = [0, 1].map((i) => `t-${day}-${i}`);
  return {
    visitors: ids.map((id, i) => ({ sourceVisitorId: id, firstSeenAt: at(i), lastSeenAt: at(i) })),
    visits: ids.map((id, i) => ({
      sourceVisitId: id,
      sourceVisitorId: id,
      startedAt: at(i),
      endedAt: at(i),
    })),
    pageviews: ids.map((id, i) => ({
      sourcePageviewId: id,
      sourceVisitId: id,
      sourceVisitorId: id,
      viewedAt: at(i),
      hostname: "example.com",
      urlPath: "/",
    })),
    events: [],
  };
};

// A project in UTC with the Pragnatics tag (2 pageviews a day, 1 to 21 Nov),
// and two GA4 properties without hours: one in UTC, one in New York. GA4 has
// sent 1 to 20 Nov (48 pageviews a day); the 21st was read with no rows.
describe.skipIf(!url)("comparing with another tool", () => {
  let db: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let tagId = "";
  let ga4Utc = "";
  let ga4NewYork = "";
  const now = new Date("2026-11-22T10:00:00Z");
  const s = () => ({ db: db.db, analytics });

  const ga4 = async (name: string, timeZone: string) => {
    const days = daysFrom("2026-11-01", "2026-11-20");
    const { id } = await addTestConnector(db.db, projectId, {
      type: "ga4",
      name,
      config: { propertyId: name, timeZone, currency: "USD", splitLimit: 0, firstDay: days[0] },
      hostnames: RULES.hostnames,
    });
    await db.db.insert(schema.totalsDays).values([
      ...days.map((date) => ({
        connectorId: id,
        date,
        visitors: 48,
        visits: 48,
        pageviews: 48,
        ...ZERO,
      })),
      { connectorId: id, date: "2026-11-21", visitors: 0, visits: 0, pageviews: 0, ...ZERO },
    ]);
    await db.db.insert(schema.totalsDayState).values(
      [...days, "2026-11-21"].map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "site",
        final: start < "2026-11-19",
      })),
    );
    // Its history is copied.
    await db.db.insert(schema.syncRuns).values({
      connectorId: id,
      trigger: "schedule",
      status: "success",
      finishedAt: now,
      stats: { dataCaughtUp: true },
    });
    await markAllAnalytics(db, id);
    return id;
  };

  beforeAll(async () => {
    db = createDb(url as string, { max: 2 });
    dir = await mkdtemp(join(tmpdir(), "pragnatics-compare-tool-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db.db);
    const [project] = await db.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC" })
      .returning();
    projectId = project?.id as string;
    tagId = (
      await addTestConnector(db.db, projectId, {
        name: "Tag",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    for (const day of daysFrom("2026-11-01", "2026-11-21"))
      await db.db.transaction((tx) =>
        ingestBatch(tx, { connectorId: tagId, pageKeys: RULES }, visits(day)),
      );
    ga4Utc = await ga4("GA4 UTC", "UTC");
    ga4NewYork = await ga4("GA4 New York", "America/New_York");
    await refreshAllAnalytics(db, { dir });
  });

  afterAll(async () => {
    await db?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const week = { from: "2026-11-05", to: "2026-11-10" };

  it("compares a tool whose days are the project's days", async () => {
    const q = { projectId, connector: tagId, range: week, compareWith: ga4Utc, now };
    const o = await toolOverview(s(), q);
    expect(o.current.pageviews).toBe(12);
    expect(o.previous?.pageviews).toBe(288);
    expect(o.change?.pageviews).toBe(-95.8);
    expect(o.meta.previous).toMatchObject({
      from: "2026-11-05T00:00:00.000Z",
      to: "2026-11-11T00:00:00.000Z",
      connector: { connectorId: ga4Utc },
    });
    expect(o.meta.previous?.noData).toBeUndefined();
    const t = await toolOverTime(s(), { ...q, step: "day" });
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([48, 48, 48, 48, 48, 48]);
  });

  it("draws the chart in GA4's days when they are in another zone, and compares every day", async () => {
    // The project's days run from 00:00 UTC; GA4's New York days from 05:00
    // UTC: GA4 can't count the project's days.
    const q = { projectId, connector: tagId, range: week, compareWith: ga4NewYork, now };
    const o = await toolOverview(s(), q);
    expect(o.current.pageviews).toBe(12);
    expect(o.previous?.pageviews).toBeNull();
    expect(o.change?.pageviews).toBeNull();
    expect(o.meta.previous).toMatchObject({
      noData: true,
      from: o.meta.range.from,
      to: o.meta.range.to,
      connector: { connectorId: ga4NewYork },
    });
    // The chart: both tools over GA4's New York days, on the same dates.
    const t = await toolOverTime(s(), { ...q, step: "day" });
    expect(t.meta.chartTimeZone).toBe("America/New_York");
    expect(t.meta.timeZone).toBe("America/New_York");
    expect(t.points.map((p) => p.time.slice(0, 10))).toEqual(daysFrom("2026-11-05", "2026-11-10"));
    expect(t.points.map((p) => [p.current.pageviews, p.previous?.pageviews])).toEqual(
      Array(6).fill([2, 48]),
    );
    expect(t.meta.previous).toMatchObject({
      from: "2026-11-05T05:00:00.000Z",
      to: "2026-11-11T05:00:00.000Z",
      connector: { connectorId: ga4NewYork },
    });
    expect(t.meta.previous?.noData).toBeUndefined();
    // GA4's 20th is its last day in: the 21st is a gap.
    const late = await toolOverTime(s(), {
      ...q,
      range: { from: "2026-11-19", to: "2026-11-21" },
      step: "day",
    });
    expect(late.points.map((p) => p.previous?.pageviews)).toEqual([48, 48, null]);
    // Hours are the same instants in every zone: the project's.
    const hours = await toolOverTime(s(), {
      ...q,
      range: { from: "2026-11-05", to: "2026-11-05" },
      step: "hour",
    });
    expect(hours.meta.chartTimeZone).toBeUndefined();
    expect(hours.meta.timeZone).toBe("UTC");
  });

  it("draws two GA4 properties in two zones in days the Source can count, and says why the other is blank", async () => {
    const ask = (connector: string, compareWith: string) =>
      toolOverTime(s(), { projectId, connector, compareWith, range: week, now, step: "day" });
    // The Source in New York: its own days; the UTC property's days are other instants.
    const ny = await ask(ga4NewYork, ga4Utc);
    expect(ny.meta.chartTimeZone).toBe("America/New_York");
    expect(ny.points.map((p) => p.current.pageviews)).toEqual(Array(6).fill(48));
    expect(ny.points.map((p) => p.previous?.pageviews)).toEqual(Array(6).fill(null));
    expect(ny.meta.previous).toMatchObject({ noData: true, timeZone: "UTC" });
    // The Source in the project's zone can't count New York days (no
    // hours): the project's days, as without a GA4 in another zone.
    const utc = await ask(ga4Utc, ga4NewYork);
    expect(utc.meta.chartTimeZone).toBeUndefined();
    expect(utc.meta.timeZone).toBe("UTC");
    expect(utc.points.map((p) => p.current.pageviews)).toEqual(Array(6).fill(48));
    expect(utc.points.map((p) => p.previous?.pageviews)).toEqual(Array(6).fill(null));
    expect(utc.meta.previous).toMatchObject({ noData: true, timeZone: "America/New_York" });
  });

  it("counts the tag over GA4's own instants, its New York days", async () => {
    const back = await toolOverview(s(), {
      projectId,
      connector: ga4NewYork,
      range: week,
      compareWith: tagId,
      now,
    });
    expect(back.current.pageviews).toBe(288);
    expect(back.meta.range.from).toBe("2026-11-05T05:00:00.000Z");
    expect(back.previous?.pageviews).toBe(12);
    expect(back.change?.pageviews).toBe(2300);
    expect(back.meta.previous).toMatchObject({
      start: "2026-11-05",
      end: "2026-11-10",
      from: "2026-11-05T05:00:00.000Z",
      to: "2026-11-11T05:00:00.000Z",
      connector: { connectorId: tagId },
    });
    expect(back.meta.previous?.noData).toBeUndefined();
    const t = await toolOverTime(s(), {
      projectId,
      connector: ga4NewYork,
      range: week,
      compareWith: tagId,
      now,
      step: "day",
    });
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([2, 2, 2, 2, 2, 2]);
    expect(t.meta.previous?.noData).toBeUndefined();
  });

  it("counts each chart step over the asked tool's own instants", async () => {
    // An Umami copy: one pageview a day at 10:00 UTC (1 to 21 Nov), and one
    // at 03:00 UTC on the 8th, still the 7th in New York. Copied up to now.
    const { id: umamiId } = await addTestConnector(db.db, projectId, {
      type: "umami",
      name: "Umami steps",
      saltPeriod: "month",
      hostnames: RULES.hostnames,
    });
    const one = (iso: string): RawBatch => {
      const at = new Date(iso);
      const key = `u-${iso}`;
      return {
        visitors: [{ sourceVisitorId: key, firstSeenAt: at, lastSeenAt: at }],
        visits: [{ sourceVisitId: key, sourceVisitorId: key, startedAt: at, endedAt: at }],
        pageviews: [
          {
            sourcePageviewId: key,
            sourceVisitId: key,
            sourceVisitorId: key,
            viewedAt: at,
            hostname: "example.com",
            urlPath: "/",
          },
        ],
        events: [],
      };
    };
    for (const iso of [
      ...daysFrom("2026-11-01", "2026-11-21").map((d) => `${d}T10:00:00Z`),
      "2026-11-08T03:00:00Z",
    ])
      await db.db.transaction((tx) =>
        ingestBatch(tx, { connectorId: umamiId, pageKeys: RULES }, one(iso)),
      );
    await db.db.insert(schema.syncRuns).values({
      connectorId: umamiId,
      trigger: "schedule",
      status: "success",
      finishedAt: now,
      stats: { dataCaughtUp: true },
    });
    await db.db
      .insert(schema.syncState)
      .values({ connectorId: umamiId, stream: "data", cursor: now });
    await markAllAnalytics(db, umamiId);
    await refreshAllAnalytics(db, { dir });
    const q = { projectId, connector: ga4NewYork, range: week, compareWith: umamiId, now };
    // GA4's New York days, 05:00 UTC on the 5th to 05:00 UTC on the 11th: 7 pageviews.
    const o = await toolOverview(s(), q);
    expect(o.previous?.pageviews).toBe(7);
    expect(o.meta.previous?.noData).toBeUndefined();
    // By day, the 03:00 UTC pageview is in New York's 7th (by UTC days it would be the 8th's).
    const t = await toolOverTime(s(), { ...q, step: "day" });
    expect(t.points.map((p) => p.time.slice(0, 10))).toEqual(daysFrom("2026-11-05", "2026-11-10"));
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([1, 1, 2, 1, 1, 1]);
    expect(t.points.map((p) => p.previous?.visitors)).toEqual([1, 1, 2, 1, 1, 1]);
    // Weeks cut to the range: 5 to 8 Nov (Monday weeks start on the 2nd), then 9 and 10.
    const w = await toolOverTime(s(), { ...q, step: "week" });
    expect(w.points.map((p) => p.previous?.pageviews)).toEqual([5, 2]);
    // Two tools that hold every visit: the project's own (UTC) days.
    const utc = await toolOverTime(s(), {
      ...q,
      connector: tagId,
      compareWith: umamiId,
      step: "day",
    });
    expect(utc.meta.chartTimeZone).toBeUndefined();
    expect(utc.points.map((p) => p.previous?.pageviews)).toEqual([1, 1, 1, 2, 1, 1]);
  });

  it("does the same on the cards", async () => {
    const card = (compareWith: string) =>
      glance(s(), {
        projectId,
        scope: { site: true },
        from: week.from,
        to: week.to,
        compare: "none",
        compareWith,
        now,
      }).then((g) => g.metrics.pageviews);
    expect(await card(ga4Utc)).toMatchObject({ value: 12, previous: 288, change: -95.8 });
    expect(await card(ga4NewYork)).toMatchObject({ value: 12, previous: null, change: null });
    const late = await glance(s(), {
      projectId,
      scope: { site: true },
      from: "2026-11-19",
      to: "2026-11-21",
      compare: "none",
      compareWith: ga4Utc,
      now,
    });
    expect(late.metrics.pageviews).toMatchObject({ value: 6, previous: null, change: null });
  });

  it("gives no compared totals when the tool's data ends before the range does", async () => {
    // GA4 has sent up to the 20th: the 21st is not in yet.
    const q = {
      projectId,
      connector: tagId,
      range: { from: "2026-11-19", to: "2026-11-21" },
      compareWith: ga4Utc,
      now,
    };
    const o = await toolOverview(s(), q);
    expect(o.current.pageviews).toBe(6);
    expect(o.previous?.pageviews).toBeNull();
    expect(o.change?.pageviews).toBeNull();
    expect(o.meta.previous?.noData).toBe(true);
    // The chart keeps GA4's days that are in; the 21st is a gap.
    const t = await toolOverTime(s(), { ...q, step: "day" });
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([48, 48, null]);
    expect(t.points.map((p) => p.current.pageviews)).toEqual([2, 2, 2]);
    // The same when GA4 is the asked tool: the tag's numbers aren't set against part of GA4's.
    const back = await toolOverview(s(), { ...q, connector: ga4Utc, compareWith: tagId });
    expect(back.previous?.pageviews).toBeNull();
    expect(back.change?.pageviews).toBeNull();
    // Its chart: the tag's line shows all of its own days, the 21st too,
    // though GA4's 21st isn't in (the tag has all of it).
    const backChart = await toolOverTime(s(), {
      ...q,
      connector: ga4Utc,
      compareWith: tagId,
      step: "day",
    });
    expect(backChart.points.map((p) => p.previous?.pageviews)).toEqual([2, 2, 2]);
    expect(backChart.points.map((p) => p.current.pageviews)).toEqual([48, 48, null]);
  });

  it("compares a synced copy only up to its copy cursor, however recent", async () => {
    // An Umami copy (2 pageviews a day, 18 to 21 Nov), last copied up to `cursor`.
    const { id: umamiId } = await addTestConnector(db.db, projectId, {
      type: "umami",
      name: "Umami",
      saltPeriod: "month",
      hostnames: RULES.hostnames,
    });
    for (const day of daysFrom("2026-11-18", "2026-11-21"))
      await db.db.transaction((tx) =>
        ingestBatch(tx, { connectorId: umamiId, pageKeys: RULES }, visits(day)),
      );
    await db.db.insert(schema.syncRuns).values({
      connectorId: umamiId,
      trigger: "schedule",
      status: "success",
      finishedAt: new Date("2026-11-22T00:00:00Z"),
      stats: { dataCaughtUp: true },
    });
    const cursorAt = (at: string) =>
      db.db
        .insert(schema.syncState)
        .values({ connectorId: umamiId, stream: "data", cursor: new Date(at) })
        .onConflictDoUpdate({
          target: [schema.syncState.connectorId, schema.syncState.stream],
          set: { cursor: new Date(at) },
        });
    await markAllAnalytics(db, umamiId);
    await refreshAllAnalytics(db, { dir });
    // Five minutes into the 22nd; Umami's copy reaches 23:55 on the 21st.
    const at = new Date("2026-11-22T00:05:00Z");
    const yesterday = { from: "2026-11-21", to: "2026-11-21" };
    const q = { projectId, connector: tagId, range: yesterday, compareWith: umamiId, now: at };
    await cursorAt("2026-11-21T23:55:00Z");
    const short = await toolOverview(s(), q);
    expect(short.current.pageviews).toBe(2);
    expect(short.previous?.pageviews).toBeNull();
    expect(short.change?.pageviews).toBeNull();
    expect(short.meta.previous?.noData).toBe(true);
    expect((await toolOverTime(s(), { ...q, step: "day" })).points[0]?.previous?.pageviews).toBe(
      null,
    );
    // And the other way round, Umami as the asked tool.
    const shortBack = await toolOverview(s(), { ...q, connector: umamiId, compareWith: tagId });
    expect(shortBack.previous?.pageviews).toBeNull();
    // Copied past the day's end: compared.
    await cursorAt("2026-11-22T00:01:00Z");
    const whole = await toolOverview(s(), q);
    expect(whole.previous?.pageviews).toBe(2);
    expect(whole.change?.pageviews).toBe(0);
    expect((await toolOverTime(s(), { ...q, step: "day" })).points[0]?.previous?.pageviews).toBe(2);
    // A range that is still going on (it ends today): the copy is behind now,
    // so no compared totals; the chart keeps the copied days, today is a gap.
    const ongoing = { ...q, range: { from: "2026-11-20", to: "2026-11-22" } };
    expect((await toolOverview(s(), ongoing)).previous?.pageviews).toBeNull();
    const chart = await toolOverTime(s(), { ...ongoing, step: "day" });
    expect(chart.points.map((p) => p.previous?.pageviews)).toEqual([2, 2, null]);
    // Steps before the copy's first data are gaps too, and so is its first
    // day: it starts at 10:00 (its first pageview), not all of the day.
    const early = { ...q, range: { from: "2026-11-16", to: "2026-11-19" } };
    const earlyChart = await toolOverTime(s(), { ...early, step: "day" });
    expect(earlyChart.points.map((p) => p.previous?.pageviews)).toEqual([null, null, null, 2]);
    expect((await toolOverview(s(), early)).previous?.pageviews).toBeNull();
    expect(
      (await toolOverview(s(), { ...q, range: { from: "2026-11-18", to: "2026-11-19" } })).previous
        ?.pageviews,
    ).toBeNull();
    expect(
      (await toolOverview(s(), { ...q, range: { from: "2026-11-19", to: "2026-11-20" } })).previous
        ?.pageviews,
    ).toBe(4);
    // Umami as the asked tool, its data only from the 18th: the tag's line
    // shows every day the tag has whole, not only Umami's days. The totals
    // still need both tools whole: none.
    const wider = {
      projectId,
      connector: umamiId,
      range: { from: "2026-11-14", to: "2026-11-19" },
      compareWith: tagId,
      now: at,
    };
    const widerChart = await toolOverTime(s(), { ...wider, step: "day" });
    expect(widerChart.points.map((p) => p.current.pageviews)).toEqual([
      null,
      null,
      null,
      null,
      2,
      2,
    ]);
    expect(widerChart.points.map((p) => p.previous?.pageviews)).toEqual([2, 2, 2, 2, 2, 2]);
    expect((await toolOverview(s(), wider)).previous?.pageviews).toBeNull();
  });
});

// A page's numbers: GA4's page report is copied apart from the site's
// numbers (not-in-yet.ts, pagesNotIn). A project in UTC with the tag (2
// pageviews a day on "/", 15 to 21 Nov) and a GA4 property in UTC whose
// site numbers are all in up to the 21st, and whose page report of "/" (48
// pageviews a day) is copied whole except the 20th's (`until`).
describe.skipIf(!url)("comparing a page with another tool", () => {
  let db: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let tagId = "";
  let ga4Id = "";
  const now = new Date("2026-11-22T10:00:00Z");
  const s = () => ({ db: db.db, analytics });
  const PAGE = [{ field: "page" as const, values: ["/"] }];
  const days = daysFrom("2026-11-15", "2026-11-21");

  beforeAll(async () => {
    db = createDb(url as string, { max: 2 });
    dir = await mkdtemp(join(tmpdir(), "pragnatics-compare-page-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db.db);
    const [project] = await db.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC" })
      .returning();
    projectId = project?.id as string;
    tagId = (
      await addTestConnector(db.db, projectId, {
        name: "Tag",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    for (const day of days)
      await db.db.transaction((tx) =>
        ingestBatch(tx, { connectorId: tagId, pageKeys: RULES }, visits(day)),
      );
    const { id } = await addTestConnector(db.db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "p",
        timeZone: "UTC",
        currency: "USD",
        splitLimit: 0,
        firstDay: days[0],
      },
      hostnames: RULES.hostnames,
    });
    ga4Id = id;
    await db.db.insert(schema.totalsDays).values(
      days.map((date) => ({
        connectorId: id,
        date,
        visitors: 48,
        visits: 48,
        pageviews: 48,
        ...ZERO,
      })),
    );
    await db.db.insert(schema.totalsBreakdowns).values(
      days.map((date) => ({
        connectorId: id,
        date,
        kind: "page" as const,
        path: "/",
        pageKey: "/",
        visitors: 24,
        visits: 24,
        pageviews: 48,
      })),
    );
    await db.db.insert(schema.totalsDayState).values([
      ...days.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "site",
        final: start < "2026-11-20",
      })),
      ...days.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "read:page",
        final: start < "2026-11-20",
        complete: true,
        inUntil: new Date(Date.parse(`${addDay(start)}T00:00:00Z`)),
      })),
    ]);
    await db.db.insert(schema.syncRuns).values({
      connectorId: id,
      trigger: "schedule",
      status: "success",
      finishedAt: now,
      stats: { dataCaughtUp: true },
    });
    await markAllAnalytics(db, id);
    await refreshAllAnalytics(db, { dir });
  });

  afterAll(async () => {
    await db?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** The 20th's page report: copied up to `until` (not whole), or whole (null). */
  const pageReportOf20th = (until: string | null) =>
    db.db
      .update(schema.totalsDayState)
      .set(
        until
          ? { complete: false, inUntil: new Date(until) }
          : { complete: true, inUntil: new Date("2026-11-21T00:00:00Z") },
      )
      .where(
        and(
          eq(schema.totalsDayState.connectorId, ga4Id),
          eq(schema.totalsDayState.kind, "read:page"),
          eq(schema.totalsDayState.start, "2026-11-20"),
        ),
      );

  const day20 = { from: "2026-11-20", to: "2026-11-20" };
  const ask = (connector: string, compareWith: string, range = day20) => ({
    projectId,
    connector,
    compareWith,
    range,
    filters: PAGE,
    now,
  });
  const card = (compareWith: string) =>
    glance(s(), {
      projectId,
      scope: { page: "/" },
      from: day20.from,
      to: day20.to,
      compare: "none",
      compareWith,
      now,
    }).then((g) => g.metrics.pageviews);

  it("compares a page whose report is copied whole", async () => {
    await pageReportOf20th(null);
    const o = await toolOverview(s(), ask(tagId, ga4Id));
    expect(o.current.pageviews).toBe(2);
    expect(o.previous?.pageviews).toBe(48);
    expect((await toolOverview(s(), ask(ga4Id, tagId))).previous?.pageviews).toBe(2);
    expect(await card(ga4Id)).toMatchObject({ value: 2, previous: 48 });
  });

  it("gives no compared numbers when the page report misses its last hour", async () => {
    // 1 hour of 24: too little for a change between periods to drop, but
    // the two tools wouldn't count the same instants.
    await pageReportOf20th("2026-11-20T23:00:00Z");
    const o = await toolOverview(s(), ask(tagId, ga4Id));
    expect(o.current.pageviews).toBe(2);
    expect(o.previous?.pageviews).toBeNull();
    expect(o.change?.pageviews).toBeNull();
    expect(o.meta.previous?.noData).toBe(true);
    // GA4 as the asked tool: its part of the day isn't set against the tag's whole day.
    const back = await toolOverview(s(), ask(ga4Id, tagId));
    expect(back.previous?.pageviews).toBeNull();
    expect(back.change?.pageviews).toBeNull();
    expect(await card(ga4Id)).toMatchObject({ value: 2, previous: null, change: null });
    const t = await toolOverTime(s(), { ...ask(tagId, ga4Id), step: "day" });
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([null]);
  });

  it("leaves a chart step whose page report is half copied a gap", async () => {
    await pageReportOf20th("2026-11-20T12:00:00Z");
    const range = { from: "2026-11-19", to: "2026-11-20" };
    const t = await toolOverTime(s(), { ...ask(tagId, ga4Id, range), step: "day" });
    expect(t.points.map((p) => p.current.pageviews)).toEqual([2, 2]);
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([48, null]);
    // GA4 asked: the tag has all of the 20th, so its line shows it.
    const back = await toolOverTime(s(), { ...ask(ga4Id, tagId, range), step: "day" });
    expect(back.points.map((p) => p.previous?.pageviews)).toEqual([2, 2]);
    expect((await toolOverview(s(), ask(tagId, ga4Id, range))).previous?.pageviews).toBeNull();
  });
});

// A project in Los Angeles with the tag (1 visitor a day, at 20:00 UTC) and a
// GA4 property in UTC whose hours are copied (1 pageview and visit an hour,
// 18 to 24 Nov). GA4 can't count the project's exact hours for visitors, so
// its visitors are its whole UTC days (40), while its other numbers are the
// project's hours: visitors are not compared, pageviews are.
describe.skipIf(!url)("comparing a tool whose visitors cover other hours", () => {
  let db: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let tagId = "";
  let ga4Id = "";
  const now = new Date("2026-11-25T12:00:00Z");
  const rangeVisitors = Object.assign(
    async (x: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> =>
      x.window ? { reason: 'GA4 grouped some rows into "(other)"' } : { visitors: 40, saved: true },
    {
      steps: async (x: StepVisitorsAsk): Promise<StepVisitorsAnswer> =>
        x.windows
          ? { visitors: {}, saved: false, missing: 'GA4 grouped some rows into "(other)"' }
          : { visitors: Object.fromEntries(x.steps.map((k) => [k, 40])), saved: false },
    },
  );
  const s = () => ({ db: db.db, analytics, rangeVisitors });
  const days = daysFrom("2026-11-18", "2026-11-24");

  /** One visit of one pageview at `iso`. */
  const one = (iso: string): RawBatch => {
    const at = new Date(iso);
    const id = `v-${iso}`;
    return {
      visitors: [{ sourceVisitorId: id, firstSeenAt: at, lastSeenAt: at }],
      visits: [{ sourceVisitId: id, sourceVisitorId: id, startedAt: at, endedAt: at }],
      pageviews: [
        {
          sourcePageviewId: id,
          sourceVisitId: id,
          sourceVisitorId: id,
          viewedAt: at,
          hostname: "example.com",
          urlPath: "/",
        },
      ],
      events: [],
    };
  };

  beforeAll(async () => {
    db = createDb(url as string, { max: 2 });
    dir = await mkdtemp(join(tmpdir(), "pragnatics-compare-zone-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db.db);
    const [project] = await db.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "America/Los_Angeles" })
      .returning();
    projectId = project?.id as string;
    tagId = (
      await addTestConnector(db.db, projectId, {
        name: "Tag",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    for (const day of days)
      await db.db.transaction((tx) =>
        ingestBatch(tx, { connectorId: tagId, pageKeys: RULES }, one(`${day}T20:00:00Z`)),
      );
    const { id } = await addTestConnector(db.db, projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "p",
        timeZone: "UTC",
        currency: "USD",
        splitLimit: 0,
        firstDay: days[0],
      },
      hostnames: RULES.hostnames,
    });
    ga4Id = id;
    await db.db.insert(schema.totalsDays).values(
      days.map((date) => ({
        connectorId: id,
        date,
        visitors: 40,
        visits: 24,
        pageviews: 24,
        ...ZERO,
      })),
    );
    for (const date of days)
      await db.db.insert(schema.totalsHours).values(
        Array.from({ length: 24 }, (_, h) => ({
          connectorId: id,
          date,
          kind: "site" as const,
          startsAt: new Date(Date.parse(`${date}T00:00:00Z`) + h * 3_600_000),
          minutes: 60,
          visits: 1,
          pageviews: 1,
          ...ZERO,
        })),
      );
    await db.db.insert(schema.totalsDayState).values([
      ...days.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "site",
        final: true,
      })),
      ...days.map((start) => ({
        connectorId: id,
        period: "day" as const,
        start,
        kind: "hours:site",
        final: true,
        complete: true,
      })),
    ]);
    await db.db.insert(schema.syncRuns).values({
      connectorId: id,
      trigger: "schedule",
      status: "success",
      finishedAt: now,
      stats: { dataCaughtUp: true },
    });
    await markAllAnalytics(db, id);
    await refreshAllAnalytics(db, { dir });
  });

  afterAll(async () => {
    await db?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const day20 = { from: "2026-11-20", to: "2026-11-20" };
  const ask = (connector: string, compareWith: string, range = day20) => ({
    projectId,
    connector,
    compareWith,
    range,
    now,
  });
  const primary = (connectorId: string) =>
    db.db
      .update(schema.projectConnectors)
      .set({ isPrimary: sql`${schema.projectConnectors.connectorId} = ${connectorId}` })
      .where(eq(schema.projectConnectors.projectId, projectId));

  it("compares the tag's visitors with nothing in the totals, and with GA4's UTC days on the chart", async () => {
    const o = await toolOverview(s(), ask(tagId, ga4Id));
    expect(o.current.visitors).toBe(1);
    expect(o.previous?.visitors).toBeNull();
    expect(o.previous).not.toHaveProperty("visitorsAtLeast");
    expect(o.change?.visitors).toBeNull();
    // The same instants for pageviews: compared.
    expect(o.current.pageviews).toBe(1);
    expect(o.previous?.pageviews).toBe(24);
    const t = await toolOverTime(s(), {
      ...ask(tagId, ga4Id, { from: "2026-11-19", to: "2026-11-21" }),
      step: "day",
    });
    // The chart is GA4's UTC days: its own visitors, the tag over the same instants.
    expect(t.meta.chartTimeZone).toBe("UTC");
    expect(t.points.map((p) => p.current.visitors)).toEqual([1, 1, 1]);
    expect(t.points.map((p) => p.previous?.visitors)).toEqual([40, 40, 40]);
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([24, 24, 24]);
    await primary(tagId);
    const g = await glance(s(), {
      projectId,
      scope: { site: true },
      from: day20.from,
      to: day20.to,
      compare: "none",
      compareWith: ga4Id,
      now,
    });
    expect(g.metrics.visitors).toMatchObject({ value: 1, previous: null, change: null });
    expect(g.metrics.visitors).not.toHaveProperty("previousAtLeast");
    expect(g.metrics.pageviews).toMatchObject({ value: 1, previous: 24 });
  });

  it("does the same the other way round", async () => {
    const o = await toolOverview(s(), ask(ga4Id, tagId));
    expect(o.meta.otherWindow).toContain("visitors");
    expect(o.current.visitors).toBe(40);
    expect(o.previous?.visitors).toBeNull();
    expect(o.change?.visitors).toBeNull();
    expect(o.current.pageviews).toBe(24);
    expect(o.previous?.pageviews).toBe(1);
    const t = await toolOverTime(s(), {
      ...ask(ga4Id, tagId, { from: "2026-11-19", to: "2026-11-21" }),
      step: "day",
    });
    expect(t.points.map((p) => p.current.visitors)).toEqual([40, 40, 40]);
    expect(t.points.map((p) => p.previous?.visitors)).toEqual([1, 1, 1]);
    expect(t.points.map((p) => p.previous?.pageviews)).toEqual([1, 1, 1]);
    await primary(ga4Id);
    const g = await glance(s(), {
      projectId,
      scope: { site: true },
      from: day20.from,
      to: day20.to,
      compare: "none",
      compareWith: tagId,
      now,
    });
    expect(g.metrics.visitors).toMatchObject({ value: 40, previous: null, change: null });
    expect(g.metrics.pageviews).toMatchObject({ value: 24, previous: 1 });
  });
});

// A project in India (UTC+05:30) with the tag (one pageview a day at 12:00
// UTC, 16 to 22 Nov) and GA4 in UTC without hours: totals days 17, 18 and
// 21, raw days 19 and 20 (copied whole). India's 19th starts at 18:30 UTC
// on the 18th, a totals day: GA4's raw part starts at 00:00 UTC on the
// 19th, so India's 19th in it is 18.5 hours, and India's 21st (up to 00:00
// UTC, then GA4's whole UTC 21st) 29.5 hours.
describe.skipIf(!url)("comparing where GA4's parts meet in two time zones", () => {
  let db: ReturnType<typeof createDb>;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let tagId = "";
  let ga4Id = "";
  const now = new Date("2026-11-25T12:00:00Z");
  const s = () => ({ db: db.db, analytics });
  const range = { from: "2026-11-18", to: "2026-11-21" };

  const one = (key: string, iso: string): RawBatch => {
    const at = new Date(iso);
    return {
      visitors: [{ sourceVisitorId: key, firstSeenAt: at, lastSeenAt: at }],
      visits: [{ sourceVisitId: key, sourceVisitorId: key, startedAt: at, endedAt: at }],
      pageviews: [
        {
          sourcePageviewId: key,
          sourceVisitId: key,
          sourceVisitorId: key,
          viewedAt: at,
          hostname: "example.com",
          urlPath: "/",
        },
      ],
      events: [],
    };
  };

  beforeAll(async () => {
    db = createDb(url as string, { max: 2 });
    dir = await mkdtemp(join(tmpdir(), "pragnatics-compare-parts-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db.db);
    const [project] = await db.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "Asia/Kolkata" })
      .returning();
    projectId = project?.id as string;
    tagId = (
      await addTestConnector(db.db, projectId, {
        name: "Tag",
        type: "pragnatics",
        hostnames: RULES.hostnames,
      })
    ).id;
    for (const day of daysFrom("2026-11-16", "2026-11-22"))
      await db.db.transaction((tx) =>
        ingestBatch(
          tx,
          { connectorId: tagId, pageKeys: RULES },
          one(`t-${day}`, `${day}T12:00:00Z`),
        ),
      );
    ga4Id = (
      await addTestConnector(db.db, projectId, {
        type: "ga4",
        name: "GA4",
        config: {
          propertyId: "1",
          timeZone: "UTC",
          currency: "USD",
          splitLimit: 0,
          firstDay: "2026-11-17",
          bigQuery: { status: "ready", rawDays: [["2026-11-19", "2026-11-20"]] },
        },
        hostnames: RULES.hostnames,
      })
    ).id;
    for (const [date, pageviews] of [
      ["2026-11-17", 10],
      ["2026-11-18", 10],
      ["2026-11-21", 24],
    ] as const) {
      await db.db.insert(schema.totalsDays).values({
        connectorId: ga4Id,
        date,
        visitors: pageviews,
        visits: pageviews,
        pageviews,
        ...ZERO,
      });
      await db.db
        .insert(schema.totalsDayState)
        .values({ connectorId: ga4Id, period: "day", start: date, kind: "site", final: true });
    }
    for (const [key, iso] of [
      ["a", "2026-11-19T12:00:00Z"],
      ["b", "2026-11-20T12:00:00Z"],
      // India's 21st.
      ["c", "2026-11-20T20:00:00Z"],
    ] as const)
      await db.db.transaction((tx) =>
        ingestBatch(tx, { connectorId: ga4Id, pageKeys: RULES }, one(`g-${key}`, iso)),
      );
    await db.db.insert(schema.syncRuns).values({
      connectorId: ga4Id,
      trigger: "schedule",
      status: "success",
      finishedAt: now,
      stats: { dataCaughtUp: true },
    });
    await markAllAnalytics(db, ga4Id);
    await refreshAllAnalytics(db, { dir });
  });

  afterAll(async () => {
    await db?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("draws both tools in GA4's days: no step where its parts meet", async () => {
    const t = await toolOverTime(s(), {
      projectId,
      connector: tagId,
      range,
      compareWith: ga4Id,
      now,
      step: "day",
    });
    expect(t.meta.chartTimeZone).toBe("UTC");
    // GA4's UTC days: 18th totals, 19th and 20th raw (the 20th's 20:00 UTC
    // pageview is India's 21st, but GA4's 20th), 21st totals.
    expect(t.points.map((p) => [p.current.pageviews, p.previous?.pageviews])).toEqual([
      [1, 10],
      [1, 1],
      [1, 2],
      [1, 24],
    ]);
    expect(t.points.every((p) => !p.seam)).toBe(true);
  });

  it("does the same the other way round, and keeps the totals exact", async () => {
    const q = { projectId, connector: ga4Id, range, compareWith: tagId, now };
    const t = await toolOverTime(s(), { ...q, step: "day" });
    expect(t.points.map((p) => [p.current.pageviews, p.previous?.pageviews])).toEqual([
      // The tag over GA4's UTC days.
      [10, 1],
      [1, 1],
      [2, 1],
      [24, 1],
    ]);
    // 10 + the three raw pageviews + 24; the tag over the same instants
    // (18 Nov 00:00 to 22 Nov 00:00 UTC): its 18th to 21st at 12:00 UTC.
    const o = await toolOverview(s(), q);
    expect(o.current.pageviews).toBe(37);
    expect(o.previous?.pageviews).toBe(4);
  });
});

// A project in India (UTC+05:30) with the tag (one pageview a day at 12:00
// UTC, 2 to 22 Nov) and GA4 in New York without hours: totals days 2 to 11
// Nov (10 a day), raw days 12 to 22 (one pageview a day at 12:00 UTC). GA4
// answers each week's visitors as its own New York week (50). By week: the
// 2nd is GA4's whole New York week, the 9th is a week where its parts meet
// (New York's 9th to India's 15th, 10.5 hours short), the 16th India's week.
describe.skipIf(!url)(
  "comparing visitors step by step where GA4's days are in another zone",
  () => {
    let db: ReturnType<typeof createDb>;
    let dir = "";
    let analytics: AnalyticsEngine;
    let projectId = "";
    let tagId = "";
    let ga4Id = "";
    const now = new Date("2026-11-25T12:00:00Z");
    const rangeVisitors = Object.assign(
      async (): Promise<RangeVisitorsAnswer> => ({ visitors: 99, saved: true }),
      {
        steps: async (x: StepVisitorsAsk): Promise<StepVisitorsAnswer> =>
          x.windows
            ? { visitors: {}, saved: false, missing: "not asked" }
            : { visitors: Object.fromEntries(x.steps.map((k) => [k, 50])), saved: false },
      },
    );
    const s = () => ({ db: db.db, analytics, rangeVisitors });
    const range = { from: "2026-11-02", to: "2026-11-22" };

    const one = (key: string, iso: string): RawBatch => {
      const at = new Date(iso);
      return {
        visitors: [{ sourceVisitorId: key, firstSeenAt: at, lastSeenAt: at }],
        visits: [{ sourceVisitId: key, sourceVisitorId: key, startedAt: at, endedAt: at }],
        pageviews: [
          {
            sourcePageviewId: key,
            sourceVisitId: key,
            sourceVisitorId: key,
            viewedAt: at,
            hostname: "example.com",
            urlPath: "/",
          },
        ],
        events: [],
      };
    };

    beforeAll(async () => {
      db = createDb(url as string, { max: 2 });
      dir = await mkdtemp(join(tmpdir(), "pragnatics-compare-steps-"));
      analytics = new AnalyticsEngine(dir);
      await resetDatabase(db.db);
      const [project] = await db.db
        .insert(schema.projects)
        .values({ name: "Site", timeZone: "Asia/Kolkata" })
        .returning();
      projectId = project?.id as string;
      tagId = (
        await addTestConnector(db.db, projectId, {
          name: "Tag",
          type: "pragnatics",
          hostnames: RULES.hostnames,
        })
      ).id;
      for (const day of daysFrom("2026-11-01", "2026-11-23"))
        await db.db.transaction((tx) =>
          ingestBatch(
            tx,
            { connectorId: tagId, pageKeys: RULES },
            one(`t-${day}`, `${day}T12:00:00Z`),
          ),
        );
      ga4Id = (
        await addTestConnector(db.db, projectId, {
          type: "ga4",
          name: "GA4",
          config: {
            propertyId: "1",
            timeZone: "America/New_York",
            currency: "USD",
            splitLimit: 0,
            firstDay: "2026-11-01",
            bigQuery: { status: "ready", rawDays: [["2026-11-12", "2026-11-23"]] },
          },
          hostnames: RULES.hostnames,
        })
      ).id;
      for (const date of daysFrom("2026-11-01", "2026-11-11")) {
        await db.db
          .insert(schema.totalsDays)
          .values({ connectorId: ga4Id, date, visitors: 10, visits: 10, pageviews: 10, ...ZERO });
        await db.db
          .insert(schema.totalsDayState)
          .values({ connectorId: ga4Id, period: "day", start: date, kind: "site", final: true });
      }
      for (const day of daysFrom("2026-11-12", "2026-11-23"))
        await db.db.transaction((tx) =>
          ingestBatch(
            tx,
            { connectorId: ga4Id, pageKeys: RULES },
            one(`g-${day}`, `${day}T12:00:00Z`),
          ),
        );
      await db.db.insert(schema.syncRuns).values({
        connectorId: ga4Id,
        trigger: "schedule",
        status: "success",
        finishedAt: now,
        stats: { dataCaughtUp: true },
      });
      await markAllAnalytics(db, ga4Id);
      await refreshAllAnalytics(db, { dir });
    });

    afterAll(async () => {
      await db?.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    });

    const chart = (connector: string, compareWith: string, step: "day" | "week" | "month") =>
      toolOverTime(s(), { projectId, connector, compareWith, range, now, step });
    const weeks = (connector: string, compareWith: string) => chart(connector, compareWith, "week");

    it("draws both tools in GA4's New York days, weeks and months, every step compared", async () => {
      const t = await weeks(ga4Id, tagId);
      expect(t.meta.chartTimeZone).toBe("America/New_York");
      expect(t.points.map((p) => p.time.slice(0, 10))).toEqual([
        "2026-11-02",
        "2026-11-09",
        "2026-11-16",
      ]);
      // GA4's own New York weeks (its totals, its export rows); the tag over
      // the same instants.
      expect(t.points.map((p) => [p.current.visitors, p.previous?.visitors])).toEqual([
        [50, 7],
        [50, 7],
        [7, 7],
      ]);
      expect(t.points.map((p) => p.previous?.pageviews)).toEqual([7, 7, 7]);
      const days = await chart(ga4Id, tagId, "day");
      expect(days.points).toHaveLength(21);
      expect(days.points.map((p) => [p.current.visitors, p.previous?.visitors])).toEqual([
        ...Array(10).fill([10, 1]),
        ...Array(11).fill([1, 1]),
      ]);
      const month = await chart(ga4Id, tagId, "month");
      expect(month.points.map((p) => [p.current.pageviews, p.previous?.pageviews])).toEqual([
        [111, 21],
      ]);
      expect(month.points[0]?.previous?.visitors).toBe(21);
      expect(month.points[0]?.current.visitors).not.toBeNull();
      // The totals stay the project's: India's days.
      const o = await toolOverview(s(), {
        projectId,
        connector: ga4Id,
        compareWith: tagId,
        range,
        now,
      });
      expect(o.meta.timeZone).toBe("Asia/Kolkata");
      expect(o.meta.chartTimeZone).toBeUndefined();
      expect(o.meta.otherWindow).toContain("visitors");
      expect(o.previous?.visitors).toBeNull();
    });

    it("does the same the other way round", async () => {
      const t = await weeks(tagId, ga4Id);
      expect(t.meta.chartTimeZone).toBe("America/New_York");
      expect(t.meta.previous?.noData).toBeUndefined();
      expect(t.points.map((p) => [p.current.visitors, p.previous?.visitors])).toEqual([
        [7, 50],
        [7, 50],
        [7, 7],
      ]);
      expect(t.points.map((p) => p.previous?.pageviews)).toEqual([70, 34, 7]);
      const days = await chart(tagId, ga4Id, "day");
      expect(days.points.map((p) => [p.current.visitors, p.previous?.visitors])).toEqual([
        ...Array(10).fill([1, 10]),
        ...Array(11).fill([1, 1]),
      ]);
      const month = await chart(tagId, ga4Id, "month");
      expect(month.points.map((p) => [p.current.pageviews, p.previous?.pageviews])).toEqual([
        [21, 111],
      ]);
      expect(month.points[0]?.previous?.visitors).not.toBeNull();
    });

    it("ends the chart at today in GA4's zone: no empty last day", async () => {
      // 07:30 on the 23rd in India, still the 22nd (21:00) in New York.
      const early = new Date("2026-11-23T02:00:00Z");
      const ask = (range: StatsQuery["range"]) =>
        toolOverTime(s(), { projectId, connector: tagId, compareWith: ga4Id, range, now: early });
      // A rolling range keeps its 7 days, moved back by one.
      const last7 = await ask("last_7_days");
      expect(last7.meta.chartTimeZone).toBe("America/New_York");
      expect(last7.points.map((p) => p.time.slice(0, 10))).toEqual(
        daysFrom("2026-11-16", "2026-11-22"),
      );
      expect(last7.points.map((p) => p.current.pageviews)).toEqual(Array(7).fill(1));
      // Fixed dates lose only the day not started there.
      const fixed = await ask({ from: "2026-11-20", to: "2026-11-23" });
      expect(fixed.points.map((p) => p.time.slice(0, 10))).toEqual(
        daysFrom("2026-11-20", "2026-11-22"),
      );
      expect(fixed.points.at(-1)?.current.pageviews).toBe(1);
    });

    it("compares raw days with a tool whose saved days are in the project's zone", async () => {
      // Umami: days before the 12th saved as daily totals by raw data
      // retention (India's days, 5 a day), then one pageview a day at 12:00 UTC.
      const { id: umamiId } = await addTestConnector(db.db, projectId, {
        type: "umami",
        name: "Umami kept",
        saltPeriod: "month",
        config: { timeZone: "Asia/Kolkata" },
        hostnames: RULES.hostnames,
      });
      for (const date of daysFrom("2026-11-01", "2026-11-11"))
        await db.db
          .insert(schema.totalsDays)
          .values({ connectorId: umamiId, date, visitors: 5, visits: 5, pageviews: 5, ...ZERO });
      for (const day of daysFrom("2026-11-12", "2026-11-23"))
        await db.db.transaction((tx) =>
          ingestBatch(
            tx,
            { connectorId: umamiId, pageKeys: RULES },
            one(`u-${day}`, `${day}T12:00:00Z`),
          ),
        );
      await db.db.insert(schema.syncRuns).values({
        connectorId: umamiId,
        trigger: "schedule",
        status: "success",
        finishedAt: now,
        stats: { dataCaughtUp: true },
      });
      await db.db
        .insert(schema.syncState)
        .values({ connectorId: umamiId, stream: "data", cursor: now });
      await db.db
        .update(schema.connectors)
        .set({ rawKeptFrom: "2026-11-12" })
        .where(eq(schema.connectors.id, umamiId));
      await markAllAnalytics(db, umamiId);
      await refreshAllAnalytics(db, { dir });
      const t = await chart(ga4Id, umamiId, "day");
      expect(t.meta.chartTimeZone).toBe("America/New_York");
      // India's saved days are not New York's days: gaps, said once; the
      // raw days count New York's days, the same instants: compared.
      expect(t.meta.previous?.timeZone).toBe("Asia/Kolkata");
      expect(t.points.map((p) => [p.current.pageviews, p.previous?.pageviews])).toEqual([
        ...Array(10).fill([10, null]),
        ...Array(11).fill([1, 1]),
      ]);
      expect(t.meta.previous?.noData).toBe(true);
      // The other way round, the Source's saved days are India's: it can't
      // count every day as New York's, so the chart keeps the project's days
      // (never a "Days in New York time" chart with India days in it).
      const back = await chart(umamiId, ga4Id, "day");
      expect(back.meta.chartTimeZone).toBeUndefined();
      // Notes never name New York as the project's time zone (India).
      const notes = (back.meta.notes ?? []).join(" ");
      expect(notes).not.toMatch(/project's (days |time zone is |in )?\(?America\/New_York/);
    });

    it("compares every step when GA4's days are the project's", async () => {
      await db.db
        .update(schema.projects)
        .set({ timeZone: "America/New_York" })
        .where(eq(schema.projects.id, projectId));
      try {
        const t = await weeks(ga4Id, tagId);
        expect(t.points.map((p) => [p.current.visitors, p.previous?.visitors])).toEqual([
          [50, 7],
          [50, 7],
          [7, 7],
        ]);
        expect(t.meta.chartTimeZone).toBeUndefined();
      } finally {
        await db.db
          .update(schema.projects)
          .set({ timeZone: "Asia/Kolkata" })
          .where(eq(schema.projects.id, projectId));
      }
    });
  },
);
