// GA4 channels on a range with totals days and raw days: the totals days'
// channels are Pragnatics' channels (GA4's clean up step maps them), so one
// channel is one row over both parts, never "Organic Search" next to
// "Organic search".

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine, markAllAnalytics, refreshAnalytics } from "@pragnatics/analytics";
import { ingestBatch, type RawBatch } from "@pragnatics/core";
import { addTestConnector, createDb, type Database, resetDatabase, schema } from "@pragnatics/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { overview, top } from "./stats.ts";

const url = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-11-11T12:00:00Z");

describe.skipIf(!url)("GA4 channels over totals days and raw days", () => {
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
    dir = await mkdtemp(join(tmpdir(), "pragnatics-mixed-channels-"));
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
        // 9 November is copied whole from BigQuery (raw).
        bigQuery: { status: "ready", rawDays: [["2026-11-09", "2026-11-09"]] },
      },
      hostnames: ["site.com"],
    });
    const c = { connectorId: connector.id };
    // Totals days (the Data API) 7 and 8 November, with channels as the sync
    // writes them now.
    for (const date of ["2026-11-07", "2026-11-08"]) {
      await db.insert(schema.totalsDays).values({ ...c, date, visitors: 9, visits: 12 });
      await db.insert(schema.totalsBreakdowns).values([
        {
          ...c,
          date,
          kind: "traffic",
          channel: "Organic search",
          utmSource: "google",
          utmMedium: "organic",
          visits: 8,
          visitors: 6,
        },
        {
          ...c,
          date,
          kind: "traffic",
          channel: "Direct",
          utmSource: "(direct)",
          utmMedium: "(none)",
          visits: 4,
          visitors: 3,
        },
      ]);
    }
    // Raw day 9 November: two visits from Google, one direct.
    const at = (minute: number) => new Date(`2026-11-09T10:${String(minute).padStart(2, "0")}:00Z`);
    const batch: RawBatch = { visitors: [], visits: [], pageviews: [], events: [] };
    for (const [id, referrer] of [
      ["v1", "www.google.com"],
      ["v2", "www.google.com"],
      ["v3", null],
    ] as const) {
      batch.visitors.push({ sourceVisitorId: id, firstSeenAt: at(0), lastSeenAt: at(1) });
      batch.visits.push({
        sourceVisitId: id,
        sourceVisitorId: id,
        startedAt: at(0),
        endedAt: at(1),
      });
      batch.pageviews.push({
        sourcePageviewId: `${id}-p`,
        sourceVisitId: id,
        sourceVisitorId: id,
        viewedAt: at(0),
        hostname: "site.com",
        urlPath: "/a",
        referrerDomain: referrer,
      });
    }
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

  it("gives one row per channel over both parts, with visits added", async () => {
    const channels = await top(s(), { ...q("2026-11-07", "2026-11-09"), by: "channel" });
    expect(channels.meta.days).toBe("mixed");
    expect(channels.rows.map((r) => [r.value, r.visits])).toEqual([
      ["Organic search", 18],
      ["Direct", 9],
    ]);
  });

  it("filters totals days by a Pragnatics channel", async () => {
    const organic = await overview(
      s(),
      q("2026-11-07", "2026-11-07", {
        filters: [{ field: "channel", values: ["Organic search"] }],
      }),
    );
    expect(organic.meta.days).toBe("totals");
    expect(organic.current).toMatchObject({ visits: 8, visitors: 6 });
    const mixed = await overview(
      s(),
      q("2026-11-07", "2026-11-09", {
        filters: [{ field: "channel", values: ["Organic search"] }],
      }),
    );
    expect(mixed.meta.unavailable ?? []).toEqual([]);
    expect(mixed.current).toMatchObject({ visits: 18 });
  });
});
