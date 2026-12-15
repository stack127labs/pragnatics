import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dayStart, hourKey, hoursOf, planDays, projectWindow } from "./hours.ts";
import type {
  RangeVisitorsAnswer,
  RangeVisitorsAsk,
  StepVisitorsAnswer,
  StepVisitorsAsk,
} from "./range-visitors.ts";
import { overTime, overview } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-11-25T12:00:00Z");
const KOLKATA = "Asia/Kolkata";
const NEW_YORK = "America/New_York";

/** Pieces of every hour of a connector day, cut at `cut` minutes, each with `n` pageviews and visits. */
function pieces(day: string, tz: string, cut: number, n: number) {
  const out: { at: Date; minutes: number; n: number }[] = [];
  const from = dayStart(day, tz);
  const to = dayStart(
    new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10),
    tz,
  );
  for (let h = from; h < to; h += 3_600_000) {
    if (cut) {
      out.push({ at: new Date(h), minutes: cut, n });
      out.push({ at: new Date(h + cut * 60_000), minutes: 60 - cut, n });
    } else out.push({ at: new Date(h), minutes: 60, n });
  }
  return out;
}

describe("hours of totals days, worked out in code (hours.ts)", () => {
  it("cuts a connector day at the project's midnight, 30 and 45 minutes off the hour", () => {
    // Kathmandu is UTC+05:45, the property UTC.
    const spans = { site: [["2026-11-20", "2026-11-21"]] as [string, string][] };
    const zoneOn = () => "UTC";
    for (const [ptz, from] of [
      [KOLKATA, "2026-11-20T18:30:00.000Z"],
      ["Asia/Kathmandu", "2026-11-20T18:15:00.000Z"],
    ] as const) {
      const w = { from: dayStart("2026-11-21", ptz), to: dayStart("2026-11-22", ptz) };
      expect(new Date(w.from).toISOString()).toBe(from);
      const plan = planDays(
        { ptz, zoneOn, spans, windows: [w] },
        [{ start: "2026-11-21", end: "2026-11-22" }],
        "site",
      );
      expect(plan.uses.map((u) => [u.day, u.mode, new Date(u.from).toISOString()])).toEqual([
        ["2026-11-20", "cut", from],
        ["2026-11-21", "cut", "2026-11-21T00:00:00.000Z"],
      ]);
      expect(plan.left).toEqual([]);
      expect(plan.cover).toEqual([w]);
    }
  });

  it("keeps a whole day whole when the zones line up, dated on its own date", () => {
    const w = { from: dayStart("2026-11-21", "UTC"), to: dayStart("2026-11-22", "UTC") };
    const plan = planDays(
      {
        ptz: "UTC",
        zoneOn: () => "UTC",
        spans: { site: [["2026-11-21", "2026-11-21"]] },
        windows: [w],
      },
      [{ start: "2026-11-21", end: "2026-11-22" }],
      "site",
    );
    expect(plan.uses).toEqual([
      { day: "2026-11-21", period: 0, mode: "whole", date: "2026-11-21", from: w.from, to: w.to },
    ]);
  });

  it("counts a period as before when an edge day has no hours", () => {
    const w = { from: dayStart("2026-11-21", KOLKATA), to: dayStart("2026-11-22", KOLKATA) };
    const plan = planDays(
      { ptz: KOLKATA, zoneOn: () => "UTC", spans: {}, windows: [w] },
      [{ start: "2026-11-21", end: "2026-11-22" }],
      "site",
    );
    // The connector's own day 21, whole, on its own date: what it was before hours.
    expect(plan.uses.map((u) => [u.day, u.mode, u.date])).toEqual([
      ["2026-11-21", "whole", "2026-11-21"],
    ]);
    expect(plan.left).toEqual([]);
    expect(plan.fallback).toEqual([
      {
        period: 0,
        missing: ["2026-11-20", "2026-11-21"],
        days: ["2026-11-21", "2026-11-21"],
        tz: "UTC",
      },
    ]);
  });

  it("falls back for both edges together, so a range never loses hours", () => {
    // Hours of 21 and 22 only: India's 21-22 needs the 20th's last hours too.
    const spans = { site: [["2026-11-21", "2026-11-22"]] as [string, string][] };
    const w = { from: dayStart("2026-11-21", KOLKATA), to: dayStart("2026-11-23", KOLKATA) };
    const plan = planDays(
      { ptz: KOLKATA, zoneOn: () => "UTC", spans, windows: [w] },
      [{ start: "2026-11-21", end: "2026-11-23" }],
      "site",
    );
    // Not 20 left out and 22 cut (fewer hours than before): 21 and 22 whole.
    expect(plan.uses.map((u) => [u.day, u.mode])).toEqual([
      ["2026-11-21", "whole"],
      ["2026-11-22", "whole"],
    ]);
    expect(plan.fallback[0]?.missing).toEqual(["2026-11-20"]);
  });

  it("falls back to the connector's day on its own date when the zones are a day or more apart", () => {
    // Kiritimati (UTC+14) and Pago Pago (UTC-11) are 25 hours apart: the
    // project's 24th never touches the connector's 24th.
    for (const [ptz, ctz] of [
      ["Pacific/Kiritimati", "Pacific/Pago_Pago"],
      ["Pacific/Pago_Pago", "Pacific/Kiritimati"],
    ] as const) {
      const dates = { start: "2026-11-24", end: "2026-11-27" };
      const plan = planDays(
        { ptz, zoneOn: () => ctz, spans: {}, windows: [projectWindow(dates, ptz)] },
        [dates],
        "site",
      );
      // As before hours existed: the connector's 24th, 25th and 26th, none dropped.
      expect(plan.uses.map((u) => [u.day, u.mode, u.date])).toEqual([
        ["2026-11-24", "whole", "2026-11-24"],
        ["2026-11-25", "whole", "2026-11-25"],
        ["2026-11-26", "whole", "2026-11-26"],
      ]);
      expect(plan.fallback[0]?.days).toEqual(["2026-11-24", "2026-11-26"]);
      const one = { start: "2026-11-24", end: "2026-11-25" };
      const single = planDays(
        { ptz, zoneOn: () => ctz, spans: {}, windows: [projectWindow(one, ptz)] },
        [one],
        "site",
      );
      expect(single.uses.map((u) => u.day)).toEqual(["2026-11-24"]);
    }
  });

  it("needs no hours for a connector day that has not started yet", () => {
    // A project behind the property: New York's 21st ends in Kolkata's 22nd (10:30).
    const spans = { site: [["2026-11-21", "2026-11-21"]] as [string, string][] };
    const w = { from: dayStart("2026-11-21", NEW_YORK), to: dayStart("2026-11-22", NEW_YORK) };
    const plan = planDays(
      {
        ptz: NEW_YORK,
        zoneOn: () => KOLKATA,
        spans,
        windows: [w],
        now: Date.parse("2026-11-21T15:00:00Z"),
      },
      [{ start: "2026-11-21", end: "2026-11-22" }],
      "site",
    );
    expect(plan.fallback).toEqual([]);
    expect(plan.uses.map((u) => [u.day, u.mode])).toEqual([
      ["2026-11-21", "cut"],
      ["2026-11-22", "cut"],
    ]);
  });

  it("lists the project's hours once each, also on a day the clocks go back", () => {
    // New York, 1 November 2026: 01:00 to 02:00 happens twice (EDT, then EST).
    const w = { from: dayStart("2026-11-01", NEW_YORK), to: dayStart("2026-11-02", NEW_YORK) };
    const hours = hoursOf(w, NEW_YORK);
    expect(hours).toHaveLength(25);
    expect(hours.slice(1, 3).map((h) => h.key)).toEqual([
      "2026-11-01T01:00|-240",
      "2026-11-01T01:00|-300",
    ]);
    expect(hourKey(Date.parse("2026-11-21T18:30:00Z"), KOLKATA)).toBe("2026-11-22T00:00|330");
  });
});

// A project in India (UTC+05:30) whose GA4 property is in UTC. Totals days
// (the Data API): 19, 20 and 21 November (UTC days), with hours read for 20
// and 21 only. Raw days (the BigQuery copy): 22 and 23 November.
describe.skipIf(!url)("totals days cut into the project's days by their hours", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let sameId = "";
  let connectorId = "";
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
    dir = await mkdtemp(join(tmpdir(), "pragnatics-hours-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: KOLKATA })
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
        bigQuery: { status: "ready", rawDays: [["2026-11-22", "2026-11-23"]] },
      },
      hostnames: ["site.com"],
    });
    connectorId = connector.id;
    // Day 19: 24 a day, 20: 1 per half hour (48), 21: 2 per half hour (96).
    const per = { "2026-11-19": 0.5, "2026-11-20": 1, "2026-11-21": 2 } as Record<string, number>;
    for (const [date, n] of Object.entries(per)) {
      await db.insert(schema.totalsDays).values({
        connectorId,
        date,
        visitors: 40,
        newVisitors: 0,
        visits: 48 * n,
        engagedVisits: 0,
        pageviews: 48 * n,
        events: 0,
        engagementSeconds: 0,
        visitSeconds: 0,
        keyEvents: 0,
        revenue: 0,
      });
      await db.insert(schema.totalsDayState).values({
        connectorId,
        period: "day",
        start: date,
        kind: "site",
        final: true,
      });
      if (date === "2026-11-19") continue;
      await db.insert(schema.totalsHours).values(
        pieces(date, "UTC", 30, n).map((p) => ({
          connectorId,
          date,
          kind: "site" as const,
          startsAt: p.at,
          minutes: p.minutes,
          visits: p.n,
          engagedVisits: 0,
          pageviews: p.n,
          events: 0,
          visitSeconds: 0,
          engagementSeconds: 0,
          newVisitors: 0,
          keyEvents: 0,
          revenue: 0,
        })),
      );
      await db.insert(schema.totalsDayState).values({
        connectorId,
        period: "day",
        start: date,
        kind: "hours:site",
        final: true,
        complete: true,
      });
    }
    // Raw rows: 22 November 01:00 UTC (India's 22nd), and 20:00 UTC (India's 23rd).
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    for (const [id, iso] of [
      ["a", "2026-11-22T01:00:00Z"],
      ["b", "2026-11-22T20:00:00Z"],
    ] as const) {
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
    }
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        batch,
      ),
    );
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
    // The same rows read by a UTC project: nothing is cut.
    const [same] = await db
      .insert(schema.projects)
      .values({ name: "Same zone", timeZone: "UTC" })
      .returning();
    sameId = same?.id as string;
    await db.insert(schema.projectConnectors).values({
      projectId: sameId,
      connectorId,
      isPrimary: true,
    });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("counts a project day as the sum of its hours", async () => {
    // India's 21 November: 20 Nov 18:30 to 21 Nov 18:30 UTC = 11 half hours of
    // day 20 (1 each) and 37 of day 21 (2 each).
    const a = await overview(s(), q("2026-11-21", "2026-11-21"));
    expect(a.meta.days).toBe("totals");
    expect(a.meta.timeZone).toBe(KOLKATA);
    expect(a.meta.range).toMatchObject({
      from: "2026-11-20T18:30:00.000Z",
      to: "2026-11-21T18:30:00.000Z",
    });
    expect(a.current).toMatchObject({ pageviews: 11 + 37 * 2, visits: 11 + 37 * 2 });
    const notes = a.meta.notes?.join(" ") ?? "";
    expect(notes).toMatch(/Days are the project's days \(Asia\/Kolkata\)/);
    expect(notes).not.toMatch(/Days are not moved/);
    expect(notes).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });

  it("asks GA4 for exactly the project's hours", async () => {
    const asked: RangeVisitorsAsk[] = [];
    const a = await overview(
      {
        db,
        analytics,
        rangeVisitors: async (x) => {
          asked.push(x);
          return { visitors: 33, saved: false };
        },
      },
      q("2026-11-21", "2026-11-21"),
    );
    expect(a.current.visitors).toBe(33);
    expect(asked.map((x) => [x.start, x.end, x.window])).toEqual([
      [
        "2026-11-20",
        "2026-11-22",
        { from: "2026-11-20T18:30:00.000Z", to: "2026-11-21T18:30:00.000Z" },
      ],
    ]);
    expect(a.meta.notes?.join(" ")).toMatch(
      /visitors for 2026-11-21 is the connector's own number of visitors for exactly those days \(the project's days, in Asia\/Kolkata, counted from the connector's hours\)/,
    );
  });

  it("falls back to GA4's whole days when the exact hours can't be counted", async () => {
    const asked: RangeVisitorsAsk[] = [];
    const a = await overview(
      {
        db,
        analytics,
        rangeVisitors: async (x) => {
          asked.push(x);
          return x.window
            ? { reason: 'GA4 grouped some rows into "(other)"' }
            : { visitors: 40, saved: true };
        },
      },
      q("2026-11-21", "2026-11-21"),
    );
    // Never a range where the whole days give one number.
    expect(a.current.visitors).toBe(40);
    expect(a.current).not.toHaveProperty("visitorsAtLeast");
    expect(asked.map((x) => [x.start, x.end, x.window?.from ?? null])).toEqual([
      ["2026-11-20", "2026-11-22", "2026-11-20T18:30:00.000Z"],
      ["2026-11-21", "2026-11-22", null],
    ]);
    const notes = a.meta.notes?.join(" ") ?? "";
    expect(notes).toMatch(
      /Visitors cover GA4's whole days \(UTC time\), as GA4 couldn't count your exact hours for a range this long\./,
    );
    expect(notes).not.toMatch(/visitors for 2026-11-21 is null/);
    // Both asks failing: the stored visitors of GA4's own 21st (exact, as
    // before hours), never a range.
    const b = await overview(
      {
        db,
        analytics,
        rangeVisitors: async () => ({ reason: "GA4 did not answer within 4 seconds" }),
      },
      q("2026-11-21", "2026-11-21"),
    );
    expect(b.current.visitors).toBe(40);
    expect(b.current).not.toHaveProperty("visitorsAtLeast");
    expect(b.meta.notes?.join(" ")).toMatch(
      /Visitors cover GA4's whole days \(UTC time\), as GA4 couldn't count your exact hours just now\./,
    );
  });

  it("falls back to GA4's whole days for chart steps it can't count by the hour", async () => {
    const stepAsks: { windows: boolean; steps: string[] }[] = [];
    const rangeVisitors = Object.assign(
      async (): Promise<RangeVisitorsAnswer> => ({ visitors: 1, saved: false }),
      {
        steps: async (x: StepVisitorsAsk): Promise<StepVisitorsAnswer> => {
          stepAsks.push({ windows: !!x.windows, steps: x.steps });
          if (x.windows)
            return { visitors: {}, saved: false, missing: 'GA4 grouped some rows into "(other)"' };
          return { visitors: Object.fromEntries(x.steps.map((k) => [k, 7])), saved: false };
        },
      },
    );
    const a = await overTime(
      { db, analytics, rangeVisitors },
      { ...q("2026-11-21", "2026-11-22"), step: "day" },
    );
    expect(stepAsks).toEqual([
      { windows: true, steps: ["2026-11-21", "2026-11-22"] },
      { windows: false, steps: ["2026-11-21", "2026-11-22"] },
    ]);
    expect(a.points.map((p) => p.current.visitors)).toEqual([7, 7]);
    expect(a.meta.notes?.join(" ")).toMatch(
      /Visitors of 2 chart steps cover GA4's whole days \(UTC time\), as GA4 couldn't count your exact hours for them\./,
    );
  });

  it("charts the project's hours of totals days", async () => {
    const a = await overTime(s(), { ...q("2026-11-21", "2026-11-21"), step: "hour" });
    expect(a.step).toBe("hour");
    expect(a.points).toHaveLength(24);
    // 00:00 India = 18:30 to 19:30 UTC on the 20th: two half hours of day 20.
    expect(a.points[0]).toMatchObject({
      time: "2026-11-21T00:00+05:30",
      current: { pageviews: 2 },
    });
    // 06:00 India = 00:30 to 01:30 UTC on the 21st: two half hours of day 21.
    expect(a.points[6]).toMatchObject({
      time: "2026-11-21T06:00+05:30",
      current: { pageviews: 4 },
    });
    const sum = a.points.reduce((n, p) => n + (p.current.pageviews ?? 0), 0);
    expect(sum).toBe(11 + 37 * 2);
  });

  it("puts each hour in the right day step", async () => {
    const a = await overTime(s(), { ...q("2026-11-20", "2026-11-21"), step: "day" });
    // India's 20th starts in the connector's 19th, which has no hours: the
    // range counts the connector's whole days 20 and 21 on their own dates, as before.
    expect(a.points.map((p) => [p.time, p.current.pageviews])).toEqual([
      ["2026-11-20T00:00", 48],
      ["2026-11-21T00:00", 96],
    ]);
    expect(a.meta.notes?.join(" ")).toMatch(
      /Hours for 19 Nov \(the connector's time zone, UTC\) aren't copied yet, so this range counts the connector's whole days 20 Nov to 21 Nov \(UTC\) on their own dates, as before hours were copied\./,
    );
    expect(a.meta.notes?.join(" ")).not.toMatch(/left out/);
    // Cut by hours instead once the edge day has them (India's 21st-22nd).
    const b = await overTime(s(), { ...q("2026-11-21", "2026-11-21"), step: "day" });
    expect(b.points.map((p) => [p.time, p.current.pageviews])).toEqual([
      ["2026-11-21T00:00", 11 + 37 * 2],
    ]);
  });

  it("says plainly when a day's hours are not copied yet", async () => {
    // India's 19th: the connector's 18th (nothing stored) and 19th (no hours).
    const a = await overview(s(), q("2026-11-19", "2026-11-19"));
    const notes = a.meta.notes?.join(" ") ?? "";
    expect(notes).toMatch(
      /Hours for 19 Nov \(the connector's time zone, UTC\) aren't copied yet, so this range counts the connector's whole day 19 Nov \(UTC\) on its own date/,
    );
    expect(a.meta.timeZone).toBe("UTC");
    expect(a.current.pageviews).toBe(24);
    expect(notes).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });

  it("gives no number for an hour whose day has no hours yet", async () => {
    // India's 19th is the connector's 18th (nothing stored) and 19th (no hours).
    const a = await overTime(s(), { ...q("2026-11-19", "2026-11-19"), step: "hour" });
    expect(a.points).toHaveLength(24);
    expect(a.points.every((p) => p.current.pageviews === null)).toBe(true);
    expect(a.meta.notes?.join(" ")).toMatch(
      /The hours from 19 Nov 00:00 to 20 Nov 00:00 \(Asia\/Kolkata\) have no numbers: the connector's days 18 Nov and 19 Nov have no hours copied yet\./,
    );
  });

  it("leaves no gap where totals days meet raw days", async () => {
    // India's 21st and 22nd: totals hours from 20 Nov 18:30 UTC to 22 Nov
    // 00:00 UTC (11 + 96), then the raw day's instants to 22 Nov 18:30 UTC (1 pageview).
    const a = await overview(s(), q("2026-11-21", "2026-11-22"));
    expect(a.meta.days).toBe("mixed");
    expect(a.meta.parts?.map((p) => [p.days, p.from, p.to])).toEqual([
      ["totals", "2026-11-20T18:30:00.000Z", "2026-11-22T00:00:00.000Z"],
      ["raw", "2026-11-22T00:00:00.000Z", "2026-11-22T18:30:00.000Z"],
    ]);
    expect(a.current.pageviews).toBe(11 + 96 + 1);
    expect(a.meta.unavailable ?? []).toEqual([]);
    expect(a.meta.notes?.join(" ")).not.toMatch(/left out/);
  });

  it("answers as before when the project's days are the connector's", async () => {
    const a = await overview(s(), { ...q("2026-11-20", "2026-11-21"), projectId: sameId });
    expect(a.meta.timeZone).toBe("UTC");
    expect(a.current).toMatchObject({ pageviews: 48 + 96 });
    expect(a.meta.notes?.join(" ")).not.toMatch(/project's days|hours/);
    const day = await overview(s(), { ...q("2026-11-21", "2026-11-21"), projectId: sameId });
    // One stored day: the connector's own visitors, not asked.
    expect(day.current.visitors).toBe(40);
  });
});
