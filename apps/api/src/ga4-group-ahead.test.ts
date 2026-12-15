// Page groups asked ahead by the worker (packages/sync, ga4-group-visitors.ts)
// are the answers the group page and the groups list read (packages/stats),
// for a project whose time zone is not the GA4 property's: right after a
// today job's asks, both show GA4's exact visitors, without asking GA4 live.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { type Ga4Client, ga4Config } from "@pragnatics/connectors";
import { addDays } from "@pragnatics/core/range";
import { zoneDayStart } from "@pragnatics/core/zone-ask";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import {
  addRule,
  createGroup,
  groupCards,
  overview,
  type RangeVisitorsAnswer,
  type RangeVisitorsAsk,
} from "@pragnatics/stats";
import { askGroupVisitorsAhead, ga4RangeVisitors } from "@pragnatics/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;
/** 17:30 on 26 November in Kolkata (the project's), 07:00 in New York (the property's). */
const NOW = new Date("2026-11-26T12:00:00Z");
const FIRST = "2026-09-01";
const ZERO = {
  engagedVisits: 0,
  events: 0,
  visitSeconds: 0,
  engagementSeconds: 0,
  newVisitors: 0,
  keyEvents: 0,
  revenue: 0,
};

describe.skipIf(!url)("GA4 page groups asked ahead, read by the group page and list", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  let config: ReturnType<typeof ga4Config>;
  let groupId = "";
  /** GA4 is never asked live here: no saved key. */
  const s = () => ({
    db,
    analytics,
    rangeVisitors: ga4RangeVisitors({ db, secretKey: "0".repeat(64), now: () => NOW }),
  });
  /**
   * The ranges asked ahead (GA4's answer: 777 visitors, 900 visits each; 444
   * and 500 for exact hours, whose ranges are marked "hours"). Exact hours of
   * New York's days in `leftOut` come back incomplete.
   */
  const asked: string[] = [];
  const leftOut = new Set<string>();
  const client = {
    quota: null,
    // Step reports (the today job's days): no rows, so 0 each.
    stepUsers: async () => ({
      users: new Map(),
      sessions: new Map(),
      incomplete: null,
      thresholded: false,
      quota: null,
    }),
    batchRangeUsers: async (
      _property: string,
      asks: { startDate: string; endDate: string; filter: unknown }[],
    ) => {
      const hours = (a: { filter: unknown }) => JSON.stringify(a.filter).includes("dateHour");
      asked.push(...asks.map((a) => `${a.startDate}..${a.endDate}${hours(a) ? " hours" : ""}`));
      return Object.assign(
        asks.map((a) =>
          !hours(a)
            ? { users: 777, sessions: 900, incomplete: null }
            : leftOut.has(`${a.startDate}..${a.endDate}`)
              ? { users: 1, sessions: 1, incomplete: 'GA4 grouped some rows into "(other)"' }
              : { users: 444, sessions: 500, incomplete: null },
        ),
        { quota: null },
      );
    },
  } as unknown as Ga4Client;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-group-ahead-"));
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
      config: { propertyId: "1", timeZone: "America/New_York", currency: "USD", splitLimit: 0 },
      hostnames: ["site.com"],
    });
    connectorId = connector.id;
    config = ga4Config(connector.config);
    // Every day read two hours ago (the daily job an hour later wrote none again).
    const readAt = new Date(NOW.getTime() - 2 * 3_600_000);
    for (let date = FIRST; date <= "2026-11-26"; date = addDays(date, 1)) {
      await db
        .insert(schema.totalsDays)
        .values({ connectorId, date, visitors: 40, visits: 96, pageviews: 96, readAt, ...ZERO });
      // Two pages of the group: its visitors on GA4's totals days are a range (10 to 20).
      await db.insert(schema.totalsBreakdowns).values(
        ["/docs/a", "/docs/b", "/x"].map((path) => ({
          connectorId,
          date,
          kind: "page" as const,
          path,
          pageKey: path,
          title: path,
          visitors: 10,
          visits: 32,
          pageviews: 32,
          ...ZERO,
        })),
      );
      await db.insert(schema.totalsDayState).values(
        ["site", "page"].map((kind) => ({
          connectorId,
          period: "day" as const,
          start: date,
          kind,
          final: date < "2026-11-24",
        })),
      );
    }
    await db
      .insert(schema.syncState)
      .values({ connectorId, stream: "ga4_daily", cursor: new Date(NOW.getTime() - 3_600_000) });
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
    ({ id: groupId } = await createGroup(db, projectId, "Docs"));
    await addRule(db, projectId, groupId, "starts_with", "/docs");
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const group = () => [{ field: "group" as const, values: [groupId] }];
  const page = () => overview(s(), { projectId, filters: group(), compare: "previous", now: NOW });
  const card = async () =>
    (await groupCards(s(), { projectId, compare: "previous", now: NOW })).groups.find(
      (g) => g.id === groupId,
    )?.visitors;

  it("shows GA4's exact visitors right after a today job's asks", async () => {
    // Not asked ahead yet (and GA4 can't be asked live): at least, not exact.
    const before = await page();
    expect(before.current.visitors).toBeNull();
    expect(before.current.visitorsAtLeast).toBeGreaterThan(0);
    expect((await card())?.atLeast).toBe(true);

    const out = await askGroupVisitorsAhead({
      db,
      connectorId,
      config,
      client,
      firstDay: FIRST,
      copied: [],
      now: () => NOW,
      timeLeft: () => true,
      log: () => {},
      from: "2026-11-25",
    });
    expect(out).toMatchObject({ groups: 1, tooLarge: 0 });
    // The project's last 30 days and the 30 before them, first.
    expect(asked.slice(0, 2)).toEqual(["2026-10-28..2026-11-26", "2026-09-28..2026-10-27"]);

    const after = await page();
    expect(after.current.visitors).toBe(777);
    expect(after.previous?.visitors).toBe(777);
    const c = await card();
    expect(c).toMatchObject({ value: 777, previous: 777, label: "GA4" });
    expect(c?.atLeast).toBeUndefined();
    expect(c?.previousAtLeast).toBeUndefined();
    // Last 7 days and this month too.
    for (const range of ["last_7_days", "this_month"] as const) {
      const o = await overview(s(), { projectId, filters: group(), range, now: NOW });
      expect(o.current.visitors).toBe(777);
    }
  });

  it("asks a group's today and yesterday ahead as the project's exact hours, read with no live ask", async () => {
    // GA4's hours of New York's 22nd to 26th (to now): India's days cut them.
    const halves: { date: string; at: number }[] = [];
    for (let date = "2026-11-22"; date <= "2026-11-26"; date = addDays(date, 1))
      for (
        let at = zoneDayStart(date, "America/New_York");
        at < Math.min(zoneDayStart(addDays(date, 1), "America/New_York"), NOW.getTime());
        at += 1_800_000
      )
        halves.push({ date, at });
    const hour = (date: string, at: number) => ({
      connectorId,
      date,
      startsAt: new Date(at),
      minutes: 30,
      visits: 1,
      pageviews: 1,
      ...ZERO,
    });
    await db.insert(schema.totalsHours).values(
      halves.flatMap(({ date, at }) => [
        { ...hour(date, at), kind: "site" as const },
        ...["/docs/a", "/docs/b", "/x"].map((path) => ({
          ...hour(date, at),
          kind: "page" as const,
          path,
          pageKey: path,
        })),
      ]),
    );
    for (let date = "2026-11-22"; date <= "2026-11-26"; date = addDays(date, 1))
      await db.insert(schema.totalsDayState).values(
        ["hours:site", "hours:page"].map((kind) => ({
          connectorId,
          period: "day" as const,
          start: date,
          kind,
          final: date < "2026-11-24",
          complete: true,
        })),
      );
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
    // Nothing kept yet; GA4 leaves data out of the hours of India's 24th.
    await db.delete(schema.totalsRangeVisitors);
    asked.length = 0;
    leftOut.add("2026-11-23..2026-11-24");

    await askGroupVisitorsAhead({
      db,
      connectorId,
      config,
      client,
      firstDay: FIRST,
      copied: [],
      zoneOn: () => "America/New_York",
      now: () => NOW,
      timeLeft: () => true,
      log: () => {},
      from: "2026-11-25",
    });
    // India's 26th, 25th and 24th: New York's days that hold them, cut to
    // their hours; the 24th's incomplete hours also as GA4's whole 24th.
    expect(asked).toEqual(
      expect.arrayContaining([
        "2026-11-25..2026-11-26 hours",
        "2026-11-24..2026-11-25 hours",
        "2026-11-23..2026-11-24 hours",
        "2026-11-24..2026-11-24",
      ]),
    );

    /** Asks the stats layer could not answer from a kept answer (live). */
    const live: RangeVisitorsAsk[] = [];
    const rangeVisitors = ga4RangeVisitors({ db, secretKey: "0".repeat(64), now: () => NOW });
    const counted = Object.assign(
      async (a: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
        const r = await rangeVisitors(a);
        if (!("saved" in r && r.saved)) live.push(a);
        return r;
      },
      { steps: rangeVisitors.steps },
    );
    const read = (range: "today" | "yesterday") =>
      overview(
        { db, analytics, rangeVisitors: counted },
        { projectId, filters: group(), range, compare: "previous", now: NOW },
      );
    const today = await read("today");
    expect([today.current.visitors, today.previous?.visitors]).toEqual([444, 444]);
    expect(live).toEqual([]);
    const yesterday = await read("yesterday");
    expect(yesterday.current.visitors).toBe(444);
    // The 24th: its hours GA4 can't count (asked once more, live), then the
    // whole day kept ahead, with the usual note.
    expect(yesterday.previous?.visitors).toBe(777);
    expect(live.map((a) => [a.start, a.end, Boolean(a.window)])).toEqual([
      ["2026-11-23", "2026-11-25", true],
    ]);
    expect(yesterday.meta.notes?.join(" ")).toMatch(/GA4's whole days/);
  });
});
