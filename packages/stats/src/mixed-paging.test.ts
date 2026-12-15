import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keyEvents, type TopList, top } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-11-11T12:00:00Z");
const PAGES = 1500;
const paths = Array.from({ length: PAGES }, (_, i) => `/p${String(i).padStart(4, "0")}`);
/** Key events, as many as pages: one of each on 7 November (totals) and 9 November (raw). */
const names = paths.map((p) => `e${p.slice(2)}`);

// More values than one page of 1,000 rows, every one tied: a mixed range
// ranks every value of both parts as one list, paging must be stable and end
// cleanly, and a compared period answered on its own must give each shown
// row its own numbers.
describe.skipIf(!url)("top lists past 1,000 rows", () => {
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
    by: "page" as const,
    ...over,
  });

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    dir = await mkdtemp(join(tmpdir(), "pragnatics-paging-"));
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
        bigQuery: { status: "ready", rawDays: [["2026-11-09", "2026-11-10"]] },
      },
      hostnames: ["site.com"],
    });
    const c = { connectorId: connector.id };
    // Totals days 2 to 8 November; every page on the 3rd (5 views) and the 7th (2 views).
    for (const day of ["02", "03", "04", "05", "06", "07", "08"]) {
      const date = `2026-11-${day}`;
      const views = day === "03" ? 5 : day === "07" ? 2 : 0;
      await db.insert(schema.totalsDays).values({
        ...c,
        date,
        visitors: views ? PAGES : 0,
        newVisitors: 0,
        visits: views ? PAGES : 0,
        engagedVisits: 0,
        pageviews: views * PAGES,
        events: 0,
        engagementSeconds: 0,
        visitSeconds: 0,
        keyEvents: 0,
        revenue: 0,
      });
      if (views)
        await db.insert(schema.totalsBreakdowns).values(
          paths.map((path) => ({
            ...c,
            date,
            kind: "page" as const,
            path,
            pageKey: path,
            title: path,
            pageviews: views,
            visitors: 1,
            visits: 1,
          })),
        );
      if (day === "07")
        await db.insert(schema.totalsBreakdowns).values(
          names.map((event) => ({
            ...c,
            date,
            kind: "event" as const,
            event,
            events: 1,
            keyEvents: 1,
            visitors: 1,
          })),
        );
    }
    // Raw days: one view of every page on 9 November.
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    const start = new Date("2026-11-09T10:00:00Z");
    batch.visitors.push({ sourceVisitorId: "u1", firstSeenAt: start, lastSeenAt: start });
    batch.visits.push({
      sourceVisitId: "v1",
      sourceVisitorId: "u1",
      startedAt: start,
      endedAt: new Date(start.getTime() + PAGES * 1000),
    });
    for (const [i, path] of paths.entries())
      batch.pageviews.push({
        sourcePageviewId: `pv${i}`,
        sourceVisitId: "v1",
        sourceVisitorId: "u1",
        viewedAt: new Date(start.getTime() + i * 1000),
        hostname: "site.com",
        urlPath: path,
      });
    for (const [i, name] of names.entries())
      batch.events.push({
        sourceEventId: `ev${i}`,
        sourceVisitId: "v1",
        sourceVisitorId: "u1",
        occurredAt: new Date(start.getTime() + i * 1000),
        name,
        hasProperties: false,
        isKeyEvent: true,
      });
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
  }, 120_000);

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const values = (list: TopList) => list.rows.map((r) => r.value);

  it("pages a mixed range over every value of both parts, never an empty page with more", async () => {
    const mixed = q("2026-11-07", "2026-11-10");
    // One ranking of the whole range: all 1,500 pages, none left out.
    const first = await top(s(), { ...mixed, limit: 1000 });
    expect(first.meta.days).toBe("mixed");
    expect(values(first)).toEqual(paths.slice(0, 1000));
    expect(first.rows[0]).toMatchObject({ value: "/p0000", pageviews: 3 });
    expect(first.more).toBe(true);
    expect(first.meta.notes?.some((n) => n.includes("not listed"))).toBe(false);
    const middle = await top(s(), { ...mixed, limit: 400, offset: 800 });
    expect(values(middle)).toEqual(paths.slice(800, 1200));
    expect(middle.more).toBe(true);
    const last = await top(s(), { ...mixed, limit: 400, offset: 1200 });
    expect(values(last)).toEqual(paths.slice(1200, 1500));
    expect(last.rows.at(-1)).toMatchObject({ value: "/p1499", pageviews: 3 });
    expect(last.more).toBe(false);
    expect(await top(s(), { ...mixed, offset: 1500 })).toMatchObject({ rows: [], more: false });
    // Every page in turn, under a sort: no row twice or missed.
    const seen: (string | null)[] = [];
    for (let offset = 0, more = true; more; offset += 300) {
      const page = await top(s(), { ...mixed, limit: 300, offset, sort: "value", dir: "desc" });
      expect(page.rows.length).toBeGreaterThan(0);
      seen.push(...values(page));
      more = page.more;
    }
    expect(seen).toEqual([...paths].reverse());
    // Searched and sorted by a number the cheap ranking doesn't count.
    const found = await top(s(), { ...mixed, search: "p149", sort: "visits", dir: "asc" });
    expect(values(found)).toEqual(paths.slice(1490, 1500));
    expect(found.rows[0]).toMatchObject({ pageviews: 3, visits: 2 });
  });

  it("pages mixed key events over every event of both parts, never an empty page with more", async () => {
    const mixed = q("2026-11-07", "2026-11-10");
    const events = (list: { rows: { event: string | null }[] }) => list.rows.map((r) => r.event);
    const first = await keyEvents(s(), { ...mixed, limit: 1000 });
    expect(first.meta.days).toBe("mixed");
    expect(events(first)).toEqual(names.slice(0, 1000));
    expect(first.rows[0]).toMatchObject({ event: "e0000", keyEvents: 2 });
    expect(first.more).toBe(true);
    expect(first.meta.notes?.some((n) => n.includes("not listed"))).toBe(false);
    const last = await keyEvents(s(), { ...mixed, limit: 400, offset: 1200 });
    expect(events(last)).toEqual(names.slice(1200, 1500));
    expect(last.rows.at(-1)).toMatchObject({ event: "e1499", keyEvents: 2 });
    expect(last.more).toBe(false);
    expect(await keyEvents(s(), { ...mixed, offset: 1500 })).toMatchObject({
      rows: [],
      more: false,
    });
  });

  it("gives a shown row its compared numbers past the first 1,000 rows", async () => {
    // Raw days compared with totals days (7 and 8 November): 2 views each then.
    const raw = await top(
      s(),
      q("2026-11-09", "2026-11-10", { compare: "previous", sort: "value", offset: 1000, limit: 3 }),
    );
    expect(raw.meta.days).toBe("raw");
    expect(raw.rows.map((r) => [r.value, r.pageviews, r.previous?.pageviews])).toEqual([
      ["/p1000", 1, 2],
      ["/p1001", 1, 2],
      ["/p1002", 1, 2],
    ]);
    // A mixed range compared with 3 to 6 November (5 views each then), at the
    // end of its listed rows.
    const mixed = await top(
      s(),
      q("2026-11-07", "2026-11-10", {
        compare: "previous",
        sort: "value",
        offset: 998,
        limit: 2,
      }),
    );
    expect(mixed.meta.days).toBe("mixed");
    expect(mixed.rows.map((r) => [r.value, r.pageviews, r.previous?.pageviews])).toEqual([
      ["/p0998", 3, 5],
      ["/p0999", 3, 5],
    ]);
    expect(mixed.rows[0]?.change?.pageviews).toBe(-40);
  });
});
