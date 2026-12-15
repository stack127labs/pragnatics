// Hours of totals days copied only for recent days (the back-fill still
// running): a chart step whose days have no
// hours counts the connector's whole days on their own dates, as before
// hours existed. Never 0 where daily rows exist.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dayStart } from "./hours.ts";
import { overTime, overview } from "./stats.ts";
import { firstInstantOf, notSentYet } from "./totals.ts";

const url = process.env.TEST_DATABASE_URL;
const KOLKATA = "Asia/Kolkata";
const NEW_YORK = "America/New_York";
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

/**
 * Daily rows of 48 pageviews and visits; hours of 1 per half hour on `hours`
 * days only, though every day's hours are marked read.
 */
async function days(
  db: Database,
  connectorId: string,
  list: string[],
  hours: string[],
  tz: string,
  /** The last day is still coming in (not final): its hours only up to this instant. */
  sentUntil?: number,
  /** Days from this one on are not final (default: the last day, when `sentUntil`). */
  openFrom?: string,
) {
  const last = list.at(-1);
  const opened = (day: string) => sentUntil !== undefined && day >= (openFrom ?? (last as string));
  await db
    .insert(schema.totalsDays)
    .values(
      list.map((date) => ({ connectorId, date, visitors: 40, visits: 48, pageviews: 48, ...ZERO })),
    );
  await db.insert(schema.totalsDayState).values(
    list.map((start) => ({
      connectorId,
      period: "day" as const,
      start,
      kind: "site",
      final: !opened(start),
    })),
  );
  for (const date of hours) {
    const rows = [];
    const end =
      sentUntil !== undefined && date === last
        ? Math.min(sentUntil, dayStart(addDay(date), tz))
        : dayStart(addDay(date), tz);
    for (let at = dayStart(date, tz); at < end; at += 1_800_000)
      rows.push({
        connectorId,
        date,
        kind: "site" as const,
        startsAt: new Date(at),
        minutes: 30,
        visits: 1,
        pageviews: 1,
        ...ZERO,
      });
    await db.insert(schema.totalsHours).values(rows);
  }
  // As the back-fill left them live: every day read is marked complete,
  // also the older days GA4 answered with no hours at all.
  await db.insert(schema.totalsDayState).values(
    list.map((start) => ({
      connectorId,
      period: "day" as const,
      start,
      kind: "hours:site",
      final: true,
      complete: true,
    })),
  );
}

async function raw(db: Database, connectorId: string, times: string[]) {
  const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
  for (const iso of times) {
    const at = new Date(iso);
    const id = `v${iso}`;
    batch.visitors.push({ sourceVisitorId: id, firstSeenAt: at, lastSeenAt: at });
    batch.visits.push({ sourceVisitId: id, sourceVisitorId: id, startedAt: at, endedAt: at });
    batch.pageviews.push({
      sourcePageviewId: id,
      sourceVisitId: id,
      sourceVisitorId: id,
      viewedAt: at,
      hostname: "site.com",
      urlPath: "/a",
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
}

const notesOf = (a: { meta: { notes?: string[] } }) => a.meta.notes?.join(" ") ?? "";
const sum = (a: { points: { current: { pageviews?: number | null } }[] }) =>
  a.points.reduce((n, p) => n + (p.current.pageviews ?? 0), 0);

function setup(
  name: string,
  bigQuery: unknown,
  totals: string[],
  hours: string[],
  rawTimes: string[],
  zones = { project: KOLKATA, connector: NEW_YORK },
  sentUntil?: number,
  openFrom?: string,
) {
  const ctx = {
    conn: undefined as ReturnType<typeof createDb> | undefined,
    db: undefined as unknown as Database,
    dir: "",
    analytics: undefined as unknown as AnalyticsEngine,
    projectId: "",
  };
  beforeAll(async () => {
    ctx.conn = createDb(url as string, { max: 2 });
    ctx.db = ctx.conn.db;
    ctx.dir = await mkdtemp(join(tmpdir(), `pragnatics-hours-gaps-${name}-`));
    ctx.analytics = new AnalyticsEngine(ctx.dir);
    await resetDatabase(ctx.db);
    const [project] = await ctx.db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: zones.project })
      .returning();
    ctx.projectId = project?.id as string;
    const connector = await addTestConnector(ctx.db, ctx.projectId, {
      type: "ga4",
      name: "GA4",
      config: {
        propertyId: "1",
        timeZone: zones.connector,
        currency: "USD",
        splitLimit: 0,
        firstDay: totals[0],
        ...(bigQuery ? { bigQuery } : {}),
      },
      hostnames: ["site.com"],
    });
    await days(ctx.db, connector.id, totals, hours, zones.connector, sentUntil, openFrom);
    if (rawTimes.length) await raw(ctx.db, connector.id, rawTimes);
    await markAllAnalytics(ctx.conn, connector.id);
    await refreshAnalytics(ctx.conn, connector.id, { dir: ctx.dir });
  });
  afterAll(async () => {
    await ctx.conn?.close();
    if (ctx.dir) await rm(ctx.dir, { recursive: true, force: true });
  });
  return ctx;
}

// A project in India, its GA4 property in New York. Daily rows from 1 Aug;
// hours only for the last 10 days (the back-fill has not reached the rest).
const NOW = new Date("2026-11-26T12:00:00Z");
describe.skipIf(!url)("hours only for recent days: totals only", () => {
  const totals = daysFrom("2026-08-01", "2026-11-26");
  const ctx = setup("totals", null, totals, daysFrom("2026-11-16", "2026-11-26"), []);
  const q = { range: "last_90_days" as const, now: NOW };

  for (const step of ["day", "week", "month"] as const)
    it(`has no zero ${step} where daily rows exist, and adds up to the tiles`, async () => {
      const s = { db: ctx.db, analytics: ctx.analytics };
      const a = await overTime(s, { projectId: ctx.projectId, ...q, step });
      const zero = a.points.filter((p) => !p.current.pageviews);
      expect(zero.map((p) => p.time)).toEqual([]);
      const o = await overview(s, { projectId: ctx.projectId, ...q });
      expect(sum(a)).toBe(o.current.pageviews);
      // As before hours, with one note.
      expect(notesOf(a)).toMatch(
        /Hours for 28 Aug \(the connector's time zone, America\/New_York\) aren't copied yet, so this range counts the connector's whole days 29 Aug to 26 Nov/,
      );
    });

  it("leaves out an hour step's hours of days without hours, never 0", async () => {
    const s = { db: ctx.db, analytics: ctx.analytics };
    const a = await overTime(s, {
      projectId: ctx.projectId,
      range: { from: "2026-11-10", to: "2026-11-11" },
      now: NOW,
      step: "hour",
    });
    expect(a.points.some((p) => p.current.pageviews === 0)).toBe(false);
    expect(notesOf(a)).toMatch(/no hours copied yet/);
  });
});

// The same with raw (BigQuery) days 20 to 24 Nov, totals days around them:
// a mixed range.
describe.skipIf(!url)("hours only for recent days: a mixed range", () => {
  const totals = [...daysFrom("2026-08-01", "2026-11-19"), "2026-11-25", "2026-11-26"];
  const ctx = setup(
    "mixed",
    { status: "ready", rawDays: [["2026-11-20", "2026-11-24"]] },
    totals,
    [...daysFrom("2026-11-10", "2026-11-19"), "2026-11-25", "2026-11-26"],
    ["2026-11-21T15:00:00Z", "2026-11-22T15:00:00Z"],
  );
  const q = { range: "last_90_days" as const, now: NOW };

  // Where the parts meet in two time zones (India's 20th from 10:30, New
  // York's 19th before it; India's 25th up to 10:30 with New York's whole
  // 25th) a day is more or less than one day: blank (null), never 0, and
  // the tiles still count every hour. The blank days held New York's 25th
  // (48). The week of 16 Nov (New York's 16th to India's 23rd, 10.5 hours
  // short) is drawn: its number counts exactly those instants.
  const blank = {
    day: { times: ["2026-11-20T00:00", "2026-11-25T00:00"], held: 48, seams: [] as string[] },
    week: { times: [], held: 0, seams: ["2026-11-16T00:00"] },
    month: { times: [], held: 0, seams: [] },
  };
  for (const step of ["day", "week", "month"] as const)
    it(`has no zero ${step} on totals days`, async () => {
      const s = { db: ctx.db, analytics: ctx.analytics };
      const a = await overTime(s, { projectId: ctx.projectId, ...q, step });
      const zero = a.points.filter(
        (p) => p.current.pageviews === 0 && p.time.slice(0, 10) < "2026-11-19",
      );
      expect(zero.map((p) => p.time)).toEqual([]);
      const none = a.points.filter((p) => p.current.pageviews === null);
      expect(none.map((p) => p.time)).toEqual(blank[step].times);
      // Drawn steps a few hours off say which instants they count.
      expect(
        a.points.filter((p) => p.seam && p.current.pageviews !== null).map((p) => p.time),
      ).toEqual(blank[step].seams);
      const o = await overview(s, { projectId: ctx.projectId, ...q });
      expect(sum(a) + blank[step].held).toBe(o.current.pageviews);
    });
});

// A UTC property, a New York project: the property's first day (20 Nov) starts
// at 19:00 on New York's 19th, so New York's 19th holds its first hours.
describe.skipIf(!url)("comparing with the day the property's first hours are in", () => {
  const ctx = setup(
    "first",
    null,
    daysFrom("2026-11-20", "2026-11-25"),
    daysFrom("2026-11-20", "2026-11-25"),
    [],
    { project: NEW_YORK, connector: "UTC" },
  );
  const at = new Date("2026-11-25T12:00:00Z");

  it("compares with a project day that holds the property's first hours (not vs —)", async () => {
    const s = { db: ctx.db, analytics: ctx.analytics };
    const a = await overview(s, {
      projectId: ctx.projectId,
      range: { from: "2026-11-20", to: "2026-11-20" },
      compare: "previous",
      now: at,
    });
    // New York's 19th: UTC's 20th from 00:00 to 05:00, 10 half hours of 1.
    const before = (a as unknown as { previous: { pageviews: number | null } }).previous;
    expect(before.pageviews).toBe(10);
    expect(a.meta.previous?.noData).toBeUndefined();
    // Only 5 of its hours can have data: kept, but no change against them.
    expect(a.meta.previous?.partial).toBe(true);
    expect(a.meta.notes?.[0]).toBe(
      "No data before 19 Nov 2026, so the earlier period is only partly covered and no change is shown.",
    );
  });

  it("says no data when the compared day ends before the first hours", async () => {
    const s = { db: ctx.db, analytics: ctx.analytics };
    const a = await overview(s, {
      projectId: ctx.projectId,
      range: { from: "2026-11-19", to: "2026-11-19" },
      compare: "previous",
      now: at,
    });
    expect(a.current.pageviews).toBe(10);
    const before = (a as unknown as { previous: { pageviews: number | null } }).previous;
    expect(before.pageviews).toBeNull();
    expect(a.meta.notes?.[0]).toBe("No data before 19 Nov 2026 to compare with.");
  });
});

// GA4 sends a day's hours as they pass, hours late: today's hours after the
// last one sent are not in yet. An hourly chart leaves them out (unknown),
// never 0; a final day's hour without rows had nothing.
describe.skipIf(!url)("hours of a day still coming in", () => {
  // New York's 26th: hours sent up to 12:00 New York (22:30 in India).
  const sent = Date.parse("2026-11-26T17:00:00Z");
  const ctx = setup(
    "sent",
    null,
    daysFrom("2026-11-20", "2026-11-26"),
    daysFrom("2026-11-20", "2026-11-26"),
    [],
    { project: KOLKATA, connector: NEW_YORK },
    sent,
  );

  it("leaves out the hours after the last one sent, never 0", async () => {
    const s = { db: ctx.db, analytics: ctx.analytics };
    const a = await overTime(s, {
      projectId: ctx.projectId,
      range: { from: "2026-11-26", to: "2026-11-27" },
      now: new Date("2026-11-27T02:00:00Z"),
      step: "hour",
    });
    const at = (t: string) => a.points.find((p) => p.time.startsWith(t))?.current.pageviews;
    // 21:00 to 22:00 in India is 10:30 to 11:30 in New York: sent (2 half hours of 1).
    expect(at("2026-11-26T21:00")).toBe(2);
    // 22:00 to 23:00 is 11:30 to 12:30 New York: half of it not sent yet.
    expect(at("2026-11-26T22:00")).toBeNull();
    expect(at("2026-11-27T05:00")).toBeNull();
    expect(a.points.filter((p) => p.current.pageviews === 0).map((p) => p.time)).toEqual([]);
    // A final day's hours stay as they are.
    expect(at("2026-11-26T05:00")).toBe(2);
  });
});

// A project hour that crosses the property's midnight while both days are
// still coming in: the part before midnight is the earlier day's (all sent),
// the part after it the next day's. Both parts count; the earlier day's last
// hour sent says nothing about the next day's part.
// New York's 25th is whole; its 26th sent up to 12:00 New York. Neither final.
const SENT_26 = Date.parse("2026-11-26T17:00:00Z");
const hourOf = async (ctx: ReturnType<typeof setup>, day: string, t: string) => {
  const s = { db: ctx.db, analytics: ctx.analytics };
  const a = await overTime(s, {
    projectId: ctx.projectId,
    range: { from: day, to: addDay(day) },
    now: new Date("2026-11-27T02:00:00Z"),
    step: "hour",
  });
  return a.points.find((p) => p.time.startsWith(t))?.current;
};

describe.skipIf(!url)(
  "an hour across the property's midnight: zones a part of an hour apart",
  () => {
    // India is 10.5 hours ahead of New York: New York's midnight is 10:30 in India.
    const half = setup(
      "midnight-half",
      null,
      daysFrom("2026-11-20", "2026-11-26"),
      daysFrom("2026-11-20", "2026-11-26"),
      [],
      { project: KOLKATA, connector: NEW_YORK },
      SENT_26,
      "2026-11-25",
    );
    it("adds both pieces when the zones are a part of an hour apart", async () => {
      // 10:00 to 11:00 in India: 23:30 on the 25th to 00:30 on the 26th in New York.
      const p = await hourOf(half, "2026-11-26", "2026-11-26T10:00");
      expect(p?.pageviews).toBe(2);
      expect(p?.visits).toBe(2);
      // The hours before and after it too.
      expect((await hourOf(half, "2026-11-26", "2026-11-26T09:00"))?.pageviews).toBe(2);
      expect((await hourOf(half, "2026-11-26", "2026-11-26T11:00"))?.pageviews).toBe(2);
      // An hour of the 26th after the last one sent is still unknown.
      expect((await hourOf(half, "2026-11-26", "2026-11-26T22:00"))?.pageviews).toBeNull();
    });
  },
);

describe.skipIf(!url)("an hour across the property's midnight: zones whole hours apart", () => {
  // UTC is 5 hours ahead of New York: New York's midnight starts an hour.
  const whole = setup(
    "midnight-whole",
    null,
    daysFrom("2026-11-20", "2026-11-26"),
    daysFrom("2026-11-20", "2026-11-26"),
    [],
    { project: "UTC", connector: NEW_YORK },
    SENT_26,
    "2026-11-25",
  );
  it("counts the hour that starts at the property's midnight when the zones are whole hours apart", async () => {
    // 05:00 to 06:00 UTC: New York's first hour of the 26th.
    const first = await hourOf(whole, "2026-11-26", "2026-11-26T05:00");
    expect(first?.pageviews).toBe(2);
    expect(first?.visits).toBe(2);
    // 04:00 to 05:00 UTC: New York's last hour of the 25th.
    expect((await hourOf(whole, "2026-11-26", "2026-11-26T04:00"))?.pageviews).toBe(2);
    // 16:00 to 17:00 UTC is sent; 17:00 to 18:00 is not.
    expect((await hourOf(whole, "2026-11-26", "2026-11-26T16:00"))?.pageviews).toBe(2);
    expect((await hourOf(whole, "2026-11-26", "2026-11-26T17:00"))?.pageviews).toBeNull();
  });
});

describe("an hour before a midnight the clocks jump past", () => {
  // America/Santiago, 6 September 2026: 23:59 on the 5th is followed by
  // 01:00 on the 6th, so the 6th starts at 04:00 UTC, not at 03:00.
  const zone = "America/Santiago";
  const at = (iso: string) => Date.parse(iso);

  it("starts the day at the jump", () => {
    expect(firstInstantOf("2026-09-06", zone)).toBe(at("2026-09-06T04:00:00Z"));
    expect(firstInstantOf("2026-09-05", zone)).toBe(dayStart("2026-09-05", zone));
  });

  it("leaves the 5th's last hour not in yet until it is sent", () => {
    // Hours of the 5th sent until 23:00 local (03:00 UTC on the 6th).
    const sent = new Map([["2026-09-05", at("2026-09-06T03:00:00Z")]]);
    const last = { from: at("2026-09-06T03:00:00Z"), to: at("2026-09-06T04:00:00Z") };
    expect(notSentYet(last, sent, () => zone, zone)).toBe(true);
    const all = new Map([["2026-09-05", at("2026-09-06T04:00:00Z")]]);
    expect(notSentYet(last, all, () => zone, zone)).toBe(false);
  });
});
