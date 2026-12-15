import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnalyticsEngine,
  type CopyProfile,
  markAllAnalytics,
  refreshAnalytics,
} from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  firstDataDay,
  joinOverview,
  type LeftOut,
  leftOutMeta,
  rawEdges,
  splitRange,
} from "./mixed.ts";
import { daysOf, type Overview, overview, type StatsQuery } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-11-25T12:00:00Z");

// Days are routed from the days copied whole (the connector's committed
// `bigQuery.rawDays`), never guessed from which totals days are stored.

describe("which days are raw: the days copied whole", () => {
  const profile: CopyProfile = {
    raw: {
      from: "2026-11-19",
      to: "2026-11-25",
      keyEvents: false,
      revenue: false,
      days: [["2026-11-20", "2026-11-24"]],
    },
    totals: {
      from: "2026-11-25",
      to: "2026-11-25",
      firstData: "2026-11-25",
      spans: [["2026-11-25", "2026-11-25"]],
      numbers: [],
      kinds: {},
      periodKinds: [],
    },
  };

  it("starts all_time at the first copied day, though the totals days start later", () => {
    const split = splitRange(
      profile,
      { projectId: "p", range: "all_time", now: NOW },
      "UTC",
      "UTC",
    );
    expect(split.range).toEqual({ start: "2026-11-20", end: "2026-11-26" });
    expect(split.parts.map((p) => [p.days, p.start, p.end])).toEqual([
      ["raw", "2026-11-20", "2026-11-25"],
      ["totals", "2026-11-25", "2026-11-26"],
    ]);
  });

  it("starts all_time on the project's day when the connector's first day begins", () => {
    // India's 20 November begins at 18:30 UTC on 19 November.
    expect(firstDataDay(profile, "UTC", "Asia/Kolkata")).toBe("2026-11-19");
    // New York's 20 November begins at 05:00 UTC on 20 November.
    expect(firstDataDay(profile, "UTC", "America/New_York")).toBe("2026-11-20");
    expect(firstDataDay(profile, "Asia/Kolkata", "America/New_York")).toBe("2026-11-20");
    // A totals day before the copied days comes first.
    const older = {
      ...profile,
      totals: { ...(profile.totals as object), firstData: "2026-11-02" },
    };
    expect(firstDataDay(older as CopyProfile, "UTC", "UTC")).toBe("2026-11-02");
  });

  it("reads no raw rows of a day not copied whole, and none at all before the first copy ends", () => {
    const q = { projectId: "p", range: { from: "2026-11-19", to: "2026-11-25" }, now: NOW };
    const split = splitRange(profile, q, "UTC", "UTC");
    expect(split.parts.map((p) => p.days)).toEqual(["totals", "raw", "totals"]);
    const first = { ...profile, raw: { ...profile.raw, days: [] } };
    expect(splitRange(first, q, "UTC", "UTC").parts.map((p) => p.days)).toEqual(["totals"]);
  });
});

// The project's day and the connector's day differ at the range's edges.
// Raw rows are complete only inside the copied days' own hours.
describe("raw edges: never hours of a connector day not copied whole", () => {
  const copied = (days: [string, string][]): CopyProfile => ({
    raw: { from: "2026-11-24", to: "2026-11-26", keyEvents: false, revenue: true, days },
    totals: null,
  });
  const ask = (from: string, to: string): StatsQuery => ({
    projectId: "p",
    range: { from, to },
    now: NOW,
  });
  const KOLKATA = "Asia/Kolkata";
  const NEW_YORK = "America/New_York";

  it("starts where the copied days start when the project's day begins in a totals day", () => {
    // Kolkata's 24 November starts 2026-11-23 18:30 UTC, New York's at 05:00 UTC.
    const split = splitRange(
      copied([["2026-11-24", "2026-11-25"]]),
      ask("2026-11-24", "2026-11-24"),
      KOLKATA,
      NEW_YORK,
    );
    expect(split.parts).toEqual([
      {
        days: "raw",
        start: "2026-11-24",
        end: "2026-11-25",
        bounds: {
          start: { day: "2026-11-24", tz: NEW_YORK },
          end: { day: "2026-11-25", tz: KOLKATA },
        },
        leftOut: [
          {
            from: "2026-11-23T18:30:00.000Z",
            to: "2026-11-24T05:00:00.000Z",
            day: "2026-11-23",
            tz: NEW_YORK,
            asked: "2026-11-24",
            projectTz: KOLKATA,
          },
        ],
      },
    ]);
  });

  it("reads from the project's day start when the connector's day before is copied too", () => {
    const split = splitRange(
      copied([["2026-11-23", "2026-11-25"]]),
      ask("2026-11-24", "2026-11-24"),
      KOLKATA,
      NEW_YORK,
    );
    expect(split.parts[0]?.bounds?.start).toEqual({ day: "2026-11-24", tz: KOLKATA });
    expect(split.parts[0]?.leftOut).toBeUndefined();
  });

  it("stops where the copied days end when the project's day ends in a day not copied", () => {
    // Los Angeles' 26 November starts 08:00 UTC, New York's 26 November at 05:00 UTC.
    const split = splitRange(
      copied([["2026-11-24", "2026-11-25"]]),
      ask("2026-11-25", "2026-11-25"),
      "America/Los_Angeles",
      NEW_YORK,
    );
    expect(split.parts[0]?.bounds).toEqual({
      start: { day: "2026-11-25", tz: "America/Los_Angeles" },
      end: { day: "2026-11-26", tz: NEW_YORK },
    });
    expect(split.parts[0]?.leftOut).toEqual([
      {
        from: "2026-11-26T05:00:00.000Z",
        to: "2026-11-26T08:00:00.000Z",
        day: "2026-11-26",
        tz: NEW_YORK,
        asked: "2026-11-25",
        projectTz: "America/Los_Angeles",
      },
    ]);
  });

  it("leaves nothing out where a raw part meets a totals part", () => {
    // Totals 23 November, then raw 24 and 25: the raw part starts at New York's 24 November.
    const split = splitRange(
      copied([["2026-11-24", "2026-11-25"]]),
      ask("2026-11-23", "2026-11-24"),
      KOLKATA,
      NEW_YORK,
    );
    expect(split.parts.map((p) => [p.days, p.bounds?.start, p.leftOut])).toEqual([
      ["totals", undefined, undefined],
      ["raw", { day: "2026-11-24", tz: NEW_YORK }, undefined],
    ]);
  });

  it("reads nothing, never a start after the end, when the whole range is left out", () => {
    // Kiritimati (UTC+14) 24 November is 23 November 10:00 to 24 November 10:00 UTC;
    // Pago Pago's (UTC-11) copied 24 November starts at 11:00 UTC.
    const KIRITIMATI = "Pacific/Kiritimati";
    const PAGO = "Pacific/Pago_Pago";
    const edges = rawEdges(
      [["2026-11-24", "2026-11-24"]],
      { start: "2026-11-24", end: "2026-11-25" },
      KIRITIMATI,
      PAGO,
    );
    expect(edges.start).toEqual({ day: "2026-11-25", tz: KIRITIMATI });
    expect(edges.end).toEqual(edges.start);
    expect(edges.leftOut.start).toEqual({
      from: "2026-11-23T10:00:00.000Z",
      to: "2026-11-24T10:00:00.000Z",
      day: "2026-11-23",
      tz: PAGO,
      asked: "2026-11-24",
      projectTz: KIRITIMATI,
      none: true,
    });
    expect(leftOutMeta([edges.leftOut.start as LeftOut]).notes[0]).toMatch(
      /Nothing of the asked range is left, so its numbers are 0 because no time is counted/,
    );
    // The same at the end: Kiritimati's 24 November (not copied) starts before Pago Pago's 23 does.
    const end = rawEdges(
      [["2026-11-22", "2026-11-22"]],
      { start: "2026-11-23", end: "2026-11-24" },
      PAGO,
      KIRITIMATI,
    );
    expect(end.end).toEqual(end.start);
    expect(end.leftOut.end?.none).toBe(true);
  });

  it("keeps a separately answered compared period's unavailable hours, marked as its own", () => {
    const meta = (over: Partial<Overview["meta"]>) =>
      ({
        days: "totals",
        range: { start: "2026-11-25", end: "2026-11-25", from: "a", to: "b" },
        ...over,
      }) as Overview["meta"];
    const zero = { visitors: 0 } as Overview["current"];
    const joined = joinOverview(
      { meta: meta({}), current: zero },
      {
        ok: {
          meta: meta({
            days: "raw",
            range: { start: "2026-11-24", end: "2026-11-24", from: "c", to: "d" },
            unavailable: [{ start: "2026-11-24", end: "2026-11-24", reason: "the hours from x" }],
          }),
          current: zero,
        },
      },
    );
    expect(joined.meta.unavailable).toEqual([
      { start: "2026-11-24", end: "2026-11-24", reason: "Compared period: the hours from x" },
    ]);
  });

  it("changes nothing for one time zone or a connector without an export", () => {
    const one = splitRange(
      copied([["2026-11-24", "2026-11-25"]]),
      ask("2026-11-24", "2026-11-24"),
      NEW_YORK,
      NEW_YORK,
    );
    expect(one.parts[0]?.leftOut).toBeUndefined();
    expect(
      rawEdges(undefined, { start: "2026-11-24", end: "2026-11-25" }, KOLKATA, NEW_YORK),
    ).toEqual({
      start: { day: "2026-11-24", tz: KOLKATA },
      end: { day: "2026-11-25", tz: KOLKATA },
      leftOut: {},
    });
  });

  it("cuts a range by the zone each connector day was in, also when the zone now is the project's", () => {
    // The connector was in New York until 22 November (seen that day), UTC
    // since: the project's zone. Its copied 20 November is a New York day,
    // 05:00 UTC on the 20th to 05:00 UTC on the 21st.
    const zoneOn = (day: string) => (day < "2026-11-22" ? NEW_YORK : "UTC");
    const profile = copied([["2026-11-20", "2026-11-24"]]);
    const range = { start: "2026-11-20", end: "2026-11-25" };
    const edges = rawEdges(profile.raw.days, range, "UTC", "UTC", zoneOn);
    expect(edges.start).toEqual({ day: "2026-11-20", tz: NEW_YORK });
    expect(edges.leftOut.start).toEqual({
      from: "2026-11-20T00:00:00.000Z",
      to: "2026-11-20T05:00:00.000Z",
      day: "2026-11-19",
      tz: NEW_YORK,
      asked: "2026-11-20",
      projectTz: "UTC",
    });
    // The end is a UTC day: nothing left out.
    expect(edges.end).toEqual({ day: "2026-11-25", tz: "UTC" });
    expect(edges.leftOut.end).toBeUndefined();
    // splitRange, and so daysOf and the answers, cut it the same way.
    const split = splitRange(profile, ask("2026-11-20", "2026-11-24"), "UTC", "UTC", zoneOn);
    expect(split.parts[0]?.bounds?.start).toEqual({ day: "2026-11-20", tz: NEW_YORK });
    // Without the zone history it would read New York's 19 November hours.
    expect(rawEdges(profile.raw.days, range, "UTC", "UTC").leftOut.start).toBeUndefined();
  });

  it("starts all_time on the project's day the first copied day began, in that day's zone", () => {
    // Tokyo until 22 November, UTC since (the project's zone): Tokyo's 20
    // November began at 15:00 UTC on the 19th.
    const zoneOn = (day: string) => (day < "2026-11-22" ? "Asia/Tokyo" : "UTC");
    const profile = copied([["2026-11-20", "2026-11-25"]]);
    expect(firstDataDay(profile, "UTC", "UTC", zoneOn)).toBe("2026-11-19");
    expect(firstDataDay(profile, "UTC", "UTC")).toBe("2026-11-20");
    const all = { projectId: "p", range: "all_time" as const, now: NOW };
    expect(splitRange(profile, all, "UTC", "UTC", zoneOn).range.start).toBe("2026-11-19");
    // Its 19 November is not copied: the range is raw and totals days
    // (every day raw, read in the zone now).
    expect(daysOf(profile, all, "UTC", "UTC", zoneOn)).toBe("mixed");
    expect(daysOf(profile, all, "UTC", "UTC")).toBe("raw");
  });
});

describe.skipIf(!url)("raw days before the first totals day, and an interrupted copy", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  // Copied 20 to 24 November, totals on 25 November, partial rows of 25 November.
  let copied = "";
  // The first copy was stopped part way through 24 November: no day committed.
  let interrupted = "";
  // The same, before the Data API stored any totals.
  let bare = "";
  const s = () => ({ db, analytics });
  const q = (projectId: string, range: StatsQuery["range"]): StatsQuery => ({
    projectId,
    range,
    now: NOW,
  });

  const totalsDay = (connectorId: string, date: string, visits: number) =>
    db.insert(schema.totalsDays).values({
      connectorId,
      date,
      visitors: visits,
      newVisitors: 0,
      visits,
      engagedVisits: 0,
      pageviews: visits,
      events: 0,
      engagementSeconds: 0,
      visitSeconds: 0,
      keyEvents: 0,
      revenue: 0,
    });

  /** One visit with one pageview at each instant. */
  const views = (connectorId: string, prefix: string, times: string[]) => {
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    times.forEach((iso, i) => {
      const at = new Date(iso);
      const id = `${prefix}-${i}`;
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
    });
    return db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
  };

  const project = async (rawDays: [string, string][]) => {
    const [p] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: "UTC" })
      .returning();
    const connector = await addTestConnector(db, p?.id as string, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: "UTC",
        currency: "USD",
        splitLimit: 0,
        bigQuery: { status: "ready", rawDays },
      },
      hostnames: ["site.com"],
    });
    return { projectId: p?.id as string, connectorId: connector.id };
  };

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-copied-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);

    const a = await project([["2026-11-20", "2026-11-24"]]);
    copied = a.projectId;
    await views(
      a.connectorId,
      "raw",
      ["20", "21", "22", "23", "24"].map((d) => `2026-11-${d}T10:00:00Z`),
    );
    await totalsDay(a.connectorId, "2026-11-25", 7);
    // 25 November's table is being copied: two of its visits are written, the day is not committed.
    await views(a.connectorId, "partial", ["2026-11-25T01:00:00Z", "2026-11-25T02:00:00Z"]);

    const b = await project([]);
    interrupted = b.projectId;
    for (const d of ["22", "23", "24"]) await totalsDay(b.connectorId, `2026-11-${d}`, 3);
    await views(b.connectorId, "partial", ["2026-11-24T01:00:00Z", "2026-11-24T02:00:00Z"]);

    const c = await project([]);
    bare = c.projectId;
    await views(c.connectorId, "partial", ["2026-11-24T01:00:00Z"]);

    for (const id of [a.connectorId, b.connectorId, c.connectorId]) {
      await markAllAnalytics(conn, id);
      await refreshAnalytics(conn, id, { dir });
    }
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("counts copied days before the first totals day as raw", async () => {
    const both = await overview(s(), q(copied, { from: "2026-11-20", to: "2026-11-25" }));
    expect(both.meta.days).toBe("mixed");
    expect(both.meta.parts?.map((p) => [p.days, p.start, p.end])).toEqual([
      ["raw", "2026-11-20", "2026-11-24"],
      ["totals", "2026-11-25", "2026-11-25"],
    ]);
    // Five raw visits and 25 November's 7 totals visits; its two partial rows never count.
    expect(both.current).toMatchObject({ visits: 12, pageviews: 12 });
    const raw = await overview(s(), q(copied, { from: "2026-11-20", to: "2026-11-24" }));
    expect(raw.meta.days).toBe("raw");
    expect(raw.current).toMatchObject({ visits: 5, visitors: 5 });
    // An export's raw days carry revenue: no event with a value is 0, not unknown.
    expect(raw.current.revenue).toBe(0);
    expect(both.current.revenue).toBe(0);
    const last = await overview(s(), q(copied, { from: "2026-11-25", to: "2026-11-25" }));
    expect(last.meta.days).toBe("totals");
    expect(last.current).toMatchObject({ visits: 7 });
  });

  it("starts all_time at the first copied day", async () => {
    const all = await overview(s(), q(copied, "all_time"));
    expect(all.meta.range).toMatchObject({ start: "2026-11-20", end: "2026-11-25" });
    expect(all.current).toMatchObject({ visits: 12, pageviews: 12 });
  });

  it("never counts the rows of an interrupted first copy", async () => {
    const day = await overview(s(), q(interrupted, { from: "2026-11-24", to: "2026-11-24" }));
    expect(day.meta.days).toBe("totals");
    expect(day.current).toMatchObject({ visits: 3, pageviews: 3 });
    const all = await overview(s(), q(interrupted, "all_time"));
    expect(all.meta.days).toBe("totals");
    expect(all.current).toMatchObject({ visits: 9 });
    // No totals stored yet: the day answers empty, never from its partial rows.
    const none = await overview(s(), q(bare, { from: "2026-11-24", to: "2026-11-24" }));
    expect(none.meta.days).toBe("totals");
    expect(none.current.visits ?? 0).toBe(0);
    expect(none.current.pageviews ?? 0).toBe(0);
  });
});
