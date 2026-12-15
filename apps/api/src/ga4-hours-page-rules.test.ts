// GA4's hours of totals days keep page keys:
// a change of the project's page rules re-counts them with the daily rows,
// so an answer that cuts a day by hours puts a page's hours and its whole
// days under one key. Here, as the API and worker use them together.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import {
  addTestConnector,
  createDb,
  type Database,
  resetDatabase,
  schema,
  sql,
} from "@pragnatics/db";
import { top } from "@pragnatics/stats";
import { changeProjectPageRules, recountPageKeys } from "@pragnatics/sync";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-11-26T12:00:00Z");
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
const DAYS = ["2026-11-22", "2026-11-23"];
/** New York's midnight in late November (UTC-05:00, no clock change). */
const nyMidnight = (day: string) => Date.parse(`${day}T05:00:00Z`);

describe.skipIf(!url)("GA4 hours and a change of page rules", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let dir = "";
  let analytics: AnalyticsEngine;
  let projectId = "";
  let connectorId = "";
  const s = () => ({ db, analytics });
  // India's 23rd: New York's 22nd from 13:30 and its 23rd to 13:30, both cut by hours.
  const pages = () =>
    top(s(), { projectId, range: { from: "2026-11-23", to: "2026-11-23" }, now: NOW, by: "page" });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-hours-rules-"));
    analytics = new AnalyticsEngine(dir);
    await resetDatabase(db);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Site", timeZone: KOLKATA })
      .returning();
    projectId = project?.id as string;
    // A site whose /a and /a/ are two pages, for now.
    const connector = await addTestConnector(db, projectId, {
      type: "ga4",
      name: "GA4",
      config: { propertyId: "1", timeZone: NEW_YORK, currency: "USD", splitLimit: 0 },
      hostnames: ["site.com"],
      mergeSlashes: false,
    });
    connectorId = connector.id;
    for (const date of DAYS) {
      await db.insert(schema.totalsDays).values({
        connectorId,
        date,
        visitors: 40,
        visits: 96,
        pageviews: 96,
        ...ZERO,
      });
      for (const path of ["/a", "/a/"])
        await db.insert(schema.totalsBreakdowns).values({
          connectorId,
          date,
          kind: "page",
          path,
          pageKey: path,
          title: "A",
          visitors: 10,
          visits: 48,
          pageviews: 48,
          ...ZERO,
        });
      // Each half hour: one pageview of each path, and of the site two.
      const rows = [];
      for (let at = nyMidnight(date); at < nyMidnight(date) + 86_400_000; at += 1_800_000) {
        const piece = { connectorId, date, startsAt: new Date(at), minutes: 30, ...ZERO };
        rows.push({ ...piece, kind: "site" as const, visits: 2, pageviews: 2 });
        for (const path of ["/a", "/a/"])
          rows.push({
            ...piece,
            kind: "page" as const,
            path,
            pageKey: path,
            visits: 1,
            pageviews: 1,
          });
      }
      await db.insert(schema.totalsHours).values(rows);
      await db.insert(schema.totalsDayState).values(
        ["site", "page", "hours:site", "hours:page"].map((kind) => ({
          connectorId,
          period: "day" as const,
          start: date,
          kind,
          final: true,
          ...(kind.startsWith("hours:") ? { complete: true } : {}),
        })),
      );
    }
    // A read paused between pages: its staged page rows have keys too.
    await db.insert(schema.totalsHoursStage).values({
      connectorId,
      readId: "paused",
      date: "2026-11-23",
      kind: "page",
      startsAt: new Date(nyMidnight("2026-11-23")),
      minutes: 30,
      path: "/a/",
      pageKey: "/a/",
      visits: 1,
      pageviews: 1,
      ...ZERO,
    });
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("re-keys the hours with the days, so a cut day's page is one row", async () => {
    const before = await pages();
    expect(before.rows.map((r) => r.value).sort()).toEqual(["/a", "/a/"]);
    // /a/ becomes /a.
    const changed = await changeProjectPageRules(db, projectId, { mergeSlashes: true });
    expect(changed.recount.map((c) => c.id)).toEqual([connectorId]);
    expect((await recountPageKeys(db, connectorId)).status).toBe("done");
    const keys = await db.execute<{ t: string; k: string }>(sql`
      select 'hours' as t, page_key as k from totals_hours where connector_id = ${connectorId} and kind = 'page'
      union select 'stage', page_key from totals_hours_stage where connector_id = ${connectorId}`);
    expect(keys.map((r) => `${r.t}:${r.k}`).sort()).toEqual(["hours:/a", "stage:/a"]);
    // The counting copy's hours were marked by day: refreshed without marking all.
    const dirty = await db.execute<{ part: string }>(sql`
      select part from analytics_dirty where connector_id = ${connectorId} and kind = 'totals_hours'
      order by 1`);
    expect(dirty.map((r) => r.part)).toEqual(DAYS);
    await refreshAnalytics(conn, connectorId, { dir });
    const after = await pages();
    expect(after.rows.map((r) => r.value)).toEqual(["/a"]);
    // New York's 22nd from 13:30 (21 half hours) and its 23rd to 13:30 (27), both paths.
    expect(after.rows[0]?.pageviews).toBe(2 * (21 + 27));
  });
});
