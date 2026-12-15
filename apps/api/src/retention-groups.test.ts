// Page groups on days raw data retention saved (docs/api.md, Page groups). A saved day keeps only its most
// viewed pages one by one and the rest in one (other) row: that row is many
// pages, so it is in no group, even when a group's rule (here `contains o`)
// would match its text. Whole saved months read their month rows (every
// page). The group dashboard's own answers (pages without views, health,
// reach) follow the same rules, and their presets the project's week start.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import {
  addRule,
  createGroup,
  groupHealth,
  groupPages,
  groupReach,
  overTime,
  overview,
  type StatsQuery,
  top,
} from "@pragnatics/stats";
import { RETENTION_CAPS, runRawRetention } from "@pragnatics/sync";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-05-06T12:00:00Z");

describe.skipIf(!url)("page groups on days raw data retention saved", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  const q = (range: StatsQuery["range"]): StatsQuery => ({ projectId, range, now: NOW });
  const JAN = { from: "2026-01-01", to: "2026-01-31" };
  const PART = { from: "2026-01-05", to: "2026-01-10" };
  const GROUP = [{ field: "group" as const, values: ["Docs"] }];
  const NOT_GROUP = [{ field: "group" as const, values: ["Docs"], not: true }];
  /**
   * One visit each. 5 January: /docs/a three times, /docs/b twice, /c once;
   * 6 January: /c twice, /docs/d once. With one page kept per saved day, 5
   * January keeps /docs/a (the rest, 3 views, is its (other) row) and 6
   * January /c (the rest, /docs/d's view, is its (other) row).
   */
  const VIEWS: [string, string][] = [
    ["/docs/a", "2026-01-05T10:00:00Z"],
    ["/docs/a", "2026-01-05T10:10:00Z"],
    ["/docs/a", "2026-01-05T10:20:00Z"],
    ["/docs/b", "2026-01-05T11:00:00Z"],
    ["/docs/b", "2026-01-05T11:10:00Z"],
    ["/c", "2026-01-05T12:00:00Z"],
    ["/c", "2026-01-06T12:00:00Z"],
    ["/c", "2026-01-06T12:10:00Z"],
    ["/docs/d", "2026-01-06T13:00:00Z"],
  ];

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-retention-groups-"));
    analytics = new AnalyticsEngine(dir);
    const [p] = await db
      .insert(schema.projects)
      .values({ name: "Saved groups", timeZone: "UTC", rawKeepMonths: 3 })
      .returning();
    projectId = p?.id as string;
    const c = await addTestConnector(db, projectId, {
      type: "umami",
      name: "Umami",
      config: {},
      hostnames: ["site.com"],
      saltPeriod: "month",
    });
    connectorId = c.id;
    await db
      .insert(schema.syncState)
      .values({ connectorId, stream: "data", cursor: new Date(NOW.getTime() - 3_600_000) });
    await db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["site.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: VIEWS.map(([, at], i) => ({
            sourceVisitorId: `x${i}`,
            firstSeenAt: new Date(at),
            lastSeenAt: new Date(at),
          })),
          visits: VIEWS.map(([, at], i) => ({
            sourceVisitId: `v${i}`,
            sourceVisitorId: `x${i}`,
            startedAt: new Date(at),
            endedAt: new Date(at),
          })),
          pageviews: VIEWS.map(([path, at], i) => ({
            sourcePageviewId: `p${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: `x${i}`,
            viewedAt: new Date(at),
            hostname: "site.com",
            urlPath: path,
          })),
          events: [],
        },
      ),
    );
    // "Docs": every page key with an "o" — the /docs pages, and the text of
    // an (other) row too, which must not make that row a page of the group.
    await createGroup(db, projectId, "Docs");
    await addRule(db, projectId, "Docs", "contains", "o");
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });

    // Each saved day keeps only its most viewed page one by one.
    const caps = { ...RETENTION_CAPS };
    Object.assign(RETENTION_CAPS, { pageDay: 1, splitDay: 1, weekPages: 1 });
    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now: NOW },
    ).finally(() => Object.assign(RETENTION_CAPS, caps));
    expect(done[0]).toMatchObject({ saved: ["2026-01"], more: false });
    await refreshAnalytics(conn, connectorId, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("leaves the (other) rows out of a group filter, and keeps them in a not-in-group filter", async () => {
    // The days keep (other) rows: the group has only /docs/a's 3 views kept
    // one by one; /docs/b and /docs/d are in the rows of no group.
    const days = await top(s(), { ...q(PART), by: "page" });
    expect(days.rows.map((r) => r.value).sort()).toEqual(["(other)", "/c", "/docs/a"]);
    const group = await overview(s(), { ...q(PART), filters: GROUP });
    expect(group.meta.days).toBe("totals");
    expect(group.current.pageviews).toBe(3);
    const rest = await overview(s(), { ...q(PART), filters: NOT_GROUP });
    expect(rest.current.pageviews).toBe(6);
    // A group and not that group still add up to the site.
    const site = await overview(s(), q(PART));
    expect(site.current.pageviews).toBe(9);
    // The group list says the same, and names the (other) row in its note.
    const groups = await top(s(), { ...q(PART), by: "group" });
    expect(groups.rows.map((r) => [r.label, r.pageviews])).toEqual([["Docs", 3]]);
    expect((groups.meta.notes ?? []).join(" ")).toMatch(/the \(other\) row is in no group/);
    // A day chart of the group: only the kept rows of its pages.
    const chart = await overTime(s(), { ...q(PART), step: "day", filters: GROUP });
    expect(
      chart.points.filter((p) => p.current.pageviews).map((p) => [p.time, p.current.pageviews]),
    ).toEqual([["2026-01-05T00:00", 3]]);
  });

  it("counts a whole saved month's group from its month rows: every page", async () => {
    const group = await overview(s(), { ...q(JAN), filters: GROUP });
    expect(group.current.pageviews).toBe(6);
    const groups = await top(s(), { ...q(JAN), by: "group" });
    expect(groups.rows.map((r) => [r.label, r.pageviews])).toEqual([["Docs", 6]]);
    const rest = await overview(s(), { ...q(JAN), filters: NOT_GROUP });
    expect(rest.current.pageviews).toBe(3);
  });

  it("lists the group's pages without an (other) page, and pages without views from month rows", async () => {
    const all = await groupPages(s(), projectId, "Docs", { now: NOW });
    expect(all.pages.map((p) => p.page).sort()).toEqual(["/docs/a", "/docs/b", "/docs/d"]);
    // The whole month: every page had a view.
    const month = await groupPages(s(), projectId, "Docs", { noViews: true, range: JAN, now: NOW });
    expect(month.total).toBe(0);
    // 7 to 10 January: no views at all, and no (other) row to doubt.
    const quiet = await groupPages(s(), projectId, "Docs", {
      noViews: true,
      range: { from: "2026-01-07", to: "2026-01-10" },
      now: NOW,
    });
    expect(quiet.pages.map((p) => p.page).sort()).toEqual(["/docs/a", "/docs/b", "/docs/d"]);
    // 6 to 10 January: /docs/d's view is in 6 January's (other) row. The
    // month rows count it as viewed (never listed without views when it had
    // one), and so /docs/a and /docs/b, viewed on 5 January; a note says so.
    const sixth = await groupPages(s(), projectId, "Docs", {
      noViews: true,
      range: { from: "2026-01-06", to: "2026-01-10" },
      now: NOW,
    });
    expect(sixth.pages.map((p) => p.page)).toEqual([]);
    expect(sixth.meta.notes.join(" ")).toMatch(
      /On 1 day\(s\) \(2026-01-06\) raw data retention kept only the most viewed pages one by one, in months the range covers only partly/,
    );
  });

  it("gives the group's health with views from month rows", async () => {
    const month = await groupHealth(s(), projectId, "Docs", { range: JAN, now: NOW });
    expect(month.pages.total).toBe(3);
    expect(month.views).toEqual({ withViews: 3, withoutViews: 0 });
    const quiet = await groupHealth(s(), projectId, "Docs", {
      range: { from: "2026-01-07", to: "2026-01-10" },
      now: NOW,
    });
    expect(quiet.views).toEqual({ withViews: 0, withoutViews: 3 });
  });

  it("adds entry pages of saved days to the reach: month rows for a whole month, at least elsewhere", async () => {
    // Every visit is one page, so each page's views are its entry visits.
    const month = await groupReach(s(), projectId, "Docs", { range: JAN, now: NOW });
    expect(month).toMatchObject({ visits: null, startedInGroup: 6, exact: false });
    expect(month.meta.notes.join(" ")).not.toMatch(/at least/);
    const part = await groupReach(s(), projectId, "Docs", { range: PART, now: NOW });
    // Only /docs/a's entry row is kept one by one: (other) is in no group.
    expect(part.startedInGroup).toBe(3);
    expect(part.meta.notes.join(" ")).toMatch(
      /On 2 day\(s\) \(2026-01-05, 2026-01-06\) only the most visited entry pages were kept one by one .* startedInGroup is at least/,
    );
  });

  it("starts the group answers' weeks on the project's week start", async () => {
    const weekRange = async () => [
      (await groupHealth(s(), projectId, "Docs", { range: "last_week", now: NOW })).range,
      (await groupReach(s(), projectId, "Docs", { range: "last_week", now: NOW })).range,
    ];
    // 6 May 2026 is a Wednesday: last week from Monday is 27 April to 3 May.
    expect(await weekRange()).toEqual([
      { start: "2026-04-27", end: "2026-05-04" },
      { start: "2026-04-27", end: "2026-05-04" },
    ]);
    await db.update(schema.projects).set({ weekStart: 0 }).where(eq(schema.projects.id, projectId));
    try {
      expect(await weekRange()).toEqual([
        { start: "2026-04-26", end: "2026-05-03" },
        { start: "2026-04-26", end: "2026-05-03" },
      ]);
      // Without analytics too (the range is still the project's).
      const [bare] = await db
        .insert(schema.projects)
        .values({ name: "No analytics", timeZone: "UTC", weekStart: 6 })
        .returning();
      const bareId = bare?.id as string;
      await createGroup(db, bareId, "Docs");
      const reach = await groupReach(s(), bareId, "Docs", { range: "last_week", now: NOW });
      expect(reach.range).toEqual({ start: "2026-04-25", end: "2026-05-02" });
      const health = await groupHealth(s(), bareId, "Docs", { range: "last_week", now: NOW });
      expect(health.range).toEqual({ start: "2026-04-25", end: "2026-05-02" });
    } finally {
      await db
        .update(schema.projects)
        .set({ weekStart: 1 })
        .where(eq(schema.projects.id, projectId));
    }
  });
});
