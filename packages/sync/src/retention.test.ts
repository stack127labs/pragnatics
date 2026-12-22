import { ingestBatch, ingestEventProperties } from "@pragnatics/core";
import { addTestConnector, createDb, linkConnector, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changeProjectPageRules, recountPageKeys } from "./page-rules.ts";
import {
  CHANGE_TRIES,
  diskWarning,
  estimateRetention,
  MAX_SPLIT,
  projectRetentionEstimate,
  propertyZone,
  REINDEX_MS,
  RETENTION_CAPS,
  rawFloor,
  reclaimPartitions,
  resumeRetention,
  retentionCut,
  retentionTestHooks,
  runRawRetention,
  storageStatus,
} from "./retention.ts";

describe("retention dates and disk space", () => {
  it("keeps whole months back from this month", () => {
    const now = new Date("2026-12-06T10:00:00Z");
    expect(retentionCut(3, now).toISOString()).toBe("2026-09-01T00:00:00.000Z");
    expect(retentionCut(24, now).toISOString()).toBe("2024-12-01T00:00:00.000Z");
    expect(retentionCut(12, new Date("2026-01-31T23:00:00Z")).toISOString()).toBe(
      "2025-01-01T00:00:00.000Z",
    );
  });

  it("saves a GA4 month in the zone its days are in, and no month with a zone change", () => {
    const changed = (day: string) => ({
      propertyChanges: [{ field: "timeZone", from: "Asia/Tokyo", to: "UTC", day }],
    });
    expect(propertyZone({}, "2026-08-01", "UTC")).toBe("UTC");
    expect(propertyZone(changed("2026-10-15"), "2026-08-01", "UTC")).toBe("Asia/Tokyo");
    expect(propertyZone(changed("2026-10-15"), "2026-11-01", "UTC")).toBe("UTC");
    // The change and the day before it may be in either zone.
    expect(propertyZone(changed("2026-08-20"), "2026-08-01", "UTC")).toBeNull();
    expect(propertyZone(changed("2026-09-01"), "2026-08-01", "UTC")).toBeNull();
    expect(propertyZone(changed("2026-09-02"), "2026-08-01", "UTC")).toBe("Asia/Tokyo");
  });

  it("warns when free space is under 10% or 5 GB", async () => {
    const GB = 1024 ** 3;
    expect(diskWarning(50 * GB, 100 * GB)).toBeNull();
    expect(diskWarning(8 * GB, 100 * GB)).toMatch(/Low disk space: 8.0 GB free of 100.0 GB/);
    expect(diskWarning(4 * GB, 20 * GB)).toMatch(/Low disk space/);
    // Only pointed to keeping less raw data when that would free space.
    expect(diskWarning(4 * GB, 20 * GB, true)).toMatch(/set how long projects keep raw data/);
    expect(diskWarning(4 * GB, 20 * GB, false)).toMatch(
      /Keeping less raw data would not help here/,
    );
    expect(diskWarning(4 * GB, 20 * GB, false)).not.toMatch(/set how long/);
    const low = await storageStatus(null, "/data", async () => ({
      bavail: 1024,
      blocks: 1024 * 100,
      bsize: 4096,
    }));
    expect(low).toMatchObject({ path: "/data", low: true, databaseBytes: null });
    const missing = await storageStatus(null, "/nowhere", async () => {
      throw new Error("ENOENT");
    });
    expect(missing).toMatchObject({ freeBytes: null, low: false, warning: null });
  });
});

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("raw-row retention", () => {
  let conn: ReturnType<typeof createDb>;
  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  const t = (iso: string) => new Date(iso);
  /** One visit with a pageview and an event (with a property) at each time. */
  const ingest = (connectorId: string, at: string[]) =>
    conn.db.transaction((tx) =>
      ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["example.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: [
            {
              sourceVisitorId: "x",
              firstSeenAt: t(at[0] as string),
              lastSeenAt: t(at[0] as string),
            },
          ],
          visits: at.map((iso, i) => ({
            sourceVisitId: `v${i}`,
            sourceVisitorId: "x",
            startedAt: t(iso),
            endedAt: t(iso),
          })),
          pageviews: at.map((iso, i) => ({
            sourcePageviewId: `p${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: "x",
            viewedAt: t(iso),
            hostname: "example.com",
            urlPath: "/",
          })),
          events: at.map((iso, i) => ({
            sourceEventId: `e${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: "x",
            occurredAt: t(iso),
            name: "signup",
            hasProperties: true,
            properties: [{ key: "plan", value: { type: "text" as const, value: "pro" } }],
          })),
        },
      ),
    );
  /** The import has read everything before `at`. */
  const imported = (connectorId: string, at: string) =>
    conn.db
      .insert(schema.syncState)
      .values({ connectorId, stream: "data", cursor: new Date(at) })
      .onConflictDoUpdate({
        target: [schema.syncState.connectorId, schema.syncState.stream],
        set: { cursor: new Date(at) },
      });
  const keptFrom = async (connectorId: string) =>
    (
      await conn.db.execute<{ d: string | null }>(
        sql`select raw_kept_from::text as d from connectors where id = ${connectorId}`,
      )
    )[0]?.d ?? null;
  const count = async (table: string, connectorId: string) => {
    const [row] = await conn.db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.raw(table)} where connector_id = ${connectorId}`,
    );
    return row?.n ?? 0;
  };

  it("removes raw rows older than the project's limit, and keeps a shared connector's for the longest", async () => {
    const now = new Date("2026-12-06T10:00:00Z");
    const [keeps3] = await conn.db
      .insert(schema.projects)
      .values({ name: "Three months", rawKeepMonths: 3, weekStart: 0 })
      .returning();
    const [keepsAll] = await conn.db.insert(schema.projects).values({ name: "All" }).returning();
    if (!keeps3 || !keepsAll) throw new Error("No project");
    const own = await addTestConnector(conn.db, keeps3.id, { name: "Own", type: "umami" });
    const shared = await addTestConnector(conn.db, keepsAll.id, { name: "Shared", type: "umami" });
    await conn.db
      .insert(schema.projectConnectors)
      .values({ projectId: keeps3.id, connectorId: shared.id });
    const at = [
      "2026-05-10T12:00:00Z",
      "2026-08-31T23:59:00Z",
      "2026-09-01T00:00:00Z",
      "2026-12-01T09:00:00Z",
    ];
    await ingest(own.id, at);
    await ingest(shared.id, at);
    await imported(own.id, "2026-12-06T09:00:00Z");
    await imported(shared.id, "2026-12-06T09:00:00Z");
    await conn.db.execute(sql`delete from analytics_dirty`);

    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now },
    );
    // The shared connector: another project keeps everything, so it isn't listed.
    // Each month before the cut is saved as totals days first.
    expect(done).toEqual([
      {
        id: own.id,
        name: "Own",
        saved: ["2026-05", "2026-06", "2026-07", "2026-08"],
        removed: { pageviews: 2, events: 2, visits: 2 },
        more: false,
      },
    ]);
    const [kept] = await conn.db.execute<{ d: string }>(
      sql`select raw_kept_from::text as d from connectors where id = ${own.id}`,
    );
    expect(kept?.d).toBe("2026-09-01");
    const saved = await conn.db.execute<{ date: string; pageviews: number; events: number }>(sql`
      select date::text, pageviews, events from totals_days where connector_id = ${own.id} order by date`);
    expect(saved).toEqual([
      { date: "2026-05-10", pageviews: 1, events: 1 },
      { date: "2026-08-31", pageviews: 1, events: 1 },
    ]);
    expect(await count("pageviews", own.id)).toBe(2);
    expect(await count("events", own.id)).toBe(2);
    expect(await count("visits", own.id)).toBe(2);
    // Week visitors for the project's week start only (Sunday here: the
    // 30 August week holds the 31st), and one value's visitors per day.
    const weeks = await conn.db.execute<{ start: string }>(sql`
      select start::text from totals_period_visitors
      where connector_id = ${own.id} and kind = 'site' and period = 'week'
        and start between '2026-08-25' and '2026-08-31' order by start`);
    expect(weeks.map((w) => w.start)).toEqual(["2026-08-30"]);
    const perDay = await conn.db.execute<{ kind: string }>(sql`
      select distinct kind from totals_period_visitors
      where connector_id = ${own.id} and period = 'day' order by kind`);
    expect(perDay.map((d) => d.kind)).toEqual([
      "browser",
      "channel",
      "country",
      "device",
      "os",
      "region",
      "utm_campaign",
      "utm_medium",
      "utm_source",
    ]);
    expect(await count("pageviews", shared.id)).toBe(4);
    const [props] = await conn.db.execute<{ n: number }>(sql`
      select count(*)::int as n from event_properties ep
      join events e on e.id = ep.event_id and e.occurred_at = ep.occurred_at
      where e.connector_id = ${own.id}`);
    expect(props?.n).toBe(2);
    const [orphans] = await conn.db.execute<{ n: number }>(sql`
      select count(*)::int as n from event_properties ep
      where not exists (select 1 from events e where e.id = ep.event_id and e.occurred_at = ep.occurred_at)`);
    expect(orphans?.n).toBe(0);
    // The counting copy drops the same days.
    const dirty = await conn.db.execute<{ kind: string; part: string }>(sql`
      select kind, part from analytics_dirty where connector_id = ${own.id} order by kind, part`);
    expect(dirty.filter((d) => d.kind === "pageviews").map((d) => d.part)).toEqual([
      "2026-05-10",
      "2026-08-31",
    ]);
    expect(dirty.map((d) => d.kind)).toEqual(
      expect.arrayContaining([
        "events",
        "event_properties",
        "visits",
        "totals_days",
        "totals_breakdowns",
        "totals_period_visitors",
      ]),
    );

    // Run again: nothing left to remove. A run out of time says there is more.
    expect(
      (await runRawRetention({ db: conn.db }, { deadline: new Date(Date.now() + 60_000), now }))[0]
        ?.removed,
    ).toEqual({ pageviews: 0, events: 0, visits: 0 });
    await ingest(own.id, ["2026-01-10T12:00:00Z"]);
    const late = await runRawRetention({ db: conn.db }, { deadline: new Date(0), now });
    expect(late[0]).toMatchObject({ more: true, removed: { pageviews: 0 } });
  }, 30_000);

  it("waits while the connector's sync runs, and takes a GA4 export's saved days out of its copied days", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const now = new Date("2026-12-06T10:00:00Z");
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name: "GA4 site", rawKeepMonths: 3 })
      .returning();
    const ga4 = await addTestConnector(conn.db, p?.id as string, {
      name: "GA4",
      type: "ga4",
      config: {
        timeZone: "UTC",
        currency: "USD",
        bigQuery: { status: "ready", rawDays: [["2026-08-31", "2026-09-02"]] },
      },
    });
    await ingest(ga4.id, ["2026-08-30T12:00:00Z", "2026-08-31T12:00:00Z", "2026-09-01T12:00:00Z"]);
    await imported(ga4.id, "2026-09-03T00:00:00Z");

    // The sync holds the connector's lock: nothing is saved or removed.
    const lock = await conn.sql.reserve();
    try {
      await lock`select pg_advisory_lock(hashtextextended(${`pragnatics-sync:${ga4.id}`}, 0))`;
      const busy = await runRawRetention(
        { db: conn.db },
        { deadline: new Date(Date.now() + 60_000), now },
      );
      expect(busy[0]).toMatchObject({ saved: [], more: true, removed: { pageviews: 0 } });
      await lock`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${ga4.id}`}, 0))`;
    } finally {
      lock.release();
    }

    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now },
    );
    expect(done[0]).toMatchObject({ saved: ["2026-08"], removed: { pageviews: 2 }, more: false });
    // Only the day copied whole is saved (30 August's rows were never a raw day).
    const saved = await conn.db.execute<{ date: string; pageviews: number; key_events: number }>(
      sql`select date::text, pageviews, key_events from totals_days where connector_id = ${ga4.id}`,
    );
    expect(saved).toEqual([{ date: "2026-08-31", pageviews: 1, key_events: 0 }]);
    const [config] = await conn.db.execute<{ days: unknown }>(
      sql`select config -> 'bigQuery' -> 'rawDays' as days from connectors where id = ${ga4.id}`,
    );
    expect(config?.days).toEqual([["2026-09-01", "2026-09-02"]]);
    // GA4 keeps its own week and month visitors.
    expect(await conn.db.$count(schema.totalsPeriodVisitors, sql`connector_id = ${ga4.id}`)).toBe(
      0,
    );
  });
  it("saves a GA4 export's month in the zone the property had then, and pauses at a month with a zone change", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const now = new Date("2026-12-06T10:00:00Z");
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name: "GA4 zones", rawKeepMonths: 3 })
      .returning();
    // The property moved from Tokyo to UTC in October: GA4 kept August's
    // days as Tokyo days (ga4-zones.ts), as the copy wrote them.
    const ga4 = await addTestConnector(conn.db, p?.id as string, {
      name: "GA4 moved",
      type: "ga4",
      config: {
        timeZone: "UTC",
        currency: "USD",
        propertyChanges: [{ field: "timeZone", from: "Asia/Tokyo", to: "UTC", day: "2026-10-15" }],
        bigQuery: { status: "ready", rawDays: [["2026-08-31", "2026-09-02"]] },
      },
    });
    // Tokyo days: 31 August has the first two, 1 September the last two (in
    // UTC 31 August would have the last three).
    await ingest(ga4.id, [
      "2026-08-30T20:00:00Z",
      "2026-08-31T12:00:00Z",
      "2026-08-31T16:00:00Z",
      "2026-08-31T17:00:00Z",
    ]);
    await imported(ga4.id, "2026-09-03T00:00:00Z");
    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now },
    );
    expect(done[0]).toMatchObject({ saved: ["2026-08"], removed: { pageviews: 2 }, more: false });
    const saved = await conn.db.execute<{ date: string; pageviews: number }>(
      sql`select date::text, pageviews from totals_days where connector_id = ${ga4.id}`,
    );
    expect(saved).toEqual([{ date: "2026-08-31", pageviews: 2 }]);
    // The kept raw rows start at 1 September in Tokyo (15:00 UTC on the 31st).
    expect(await rawFloor(conn.db, ga4.id)).toEqual({
      day: "2026-09-01",
      at: new Date("2026-08-31T15:00:00Z"),
    });
    expect(await count("pageviews", ga4.id)).toBe(2);

    // A change during a month: its days are not all in one zone. Saving
    // pauses there (with the reason); nothing of it is saved or removed.
    const [q] = await conn.db
      .insert(schema.projects)
      .values({ name: "GA4 moved in August", rawKeepMonths: 3 })
      .returning();
    const mid = await addTestConnector(conn.db, q?.id as string, {
      name: "GA4 moved in August",
      type: "ga4",
      config: {
        timeZone: "UTC",
        currency: "USD",
        propertyChanges: [{ field: "timeZone", from: "Asia/Tokyo", to: "UTC", day: "2026-08-20" }],
        bigQuery: { status: "ready", rawDays: [["2026-08-31", "2026-09-02"]] },
      },
    });
    await ingest(mid.id, ["2026-08-31T12:00:00Z"]);
    await imported(mid.id, "2026-09-03T00:00:00Z");
    const paused = (
      await runRawRetention({ db: conn.db }, { deadline: new Date(Date.now() + 60_000), now })
    ).find((r) => r.id === mid.id);
    expect(paused).toMatchObject({ saved: [], removed: { pageviews: 0 }, more: true });
    expect(paused?.paused).toMatch(/time zone changed during 2026-08/);
    expect(await keptFrom(mid.id)).toBeNull();
    expect(await count("pageviews", mid.id)).toBe(1);
  });
  it("saves only months the import has finished, and nothing for a connector never imported", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const now = new Date("2026-05-06T12:00:00Z");
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name: "Copying", rawKeepMonths: 3 })
      .returning();
    const copying = await addTestConnector(conn.db, p?.id as string, { name: "A", type: "umami" });
    const never = await addTestConnector(conn.db, p?.id as string, { name: "B", type: "umami" });
    const at = [
      "2025-10-10T12:00:00Z",
      "2025-11-10T12:00:00Z",
      "2025-12-10T12:00:00Z",
      "2026-01-10T12:00:00Z",
    ];
    await ingest(copying.id, at);
    await ingest(never.id, at);
    // The first import is still copying: it has read up to 15 December 2025.
    await imported(copying.id, "2025-12-15T08:00:00Z");
    const logs: string[] = [];
    const done = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now, log: (m) => logs.push(m) },
    );
    // The cut is 1 February 2026, but December and January are not imported
    // whole: only October and November are saved.
    expect(done.find((r) => r.id === copying.id)).toMatchObject({
      saved: ["2025-10", "2025-11"],
      removed: { pageviews: 2 },
      more: false,
    });
    expect(await keptFrom(copying.id)).toBe("2025-12-01");
    const days = await conn.db.execute<{ date: string }>(sql`
      select date::text from totals_days where connector_id = ${copying.id} order by date`);
    expect(days.map((d) => d.date)).toEqual(["2025-10-10", "2025-11-10"]);
    expect(await count("pageviews", copying.id)).toBe(2);
    expect(logs.join("\n")).toMatch(
      /A: its import has not finished 2025-12 yet \(done up to 2025-12-15\)/,
    );
    // Never imported: nothing saved or removed.
    expect(done.find((r) => r.id === never.id)).toMatchObject({
      saved: [],
      removed: { pageviews: 0, events: 0, visits: 0 },
    });
    expect(await keptFrom(never.id)).toBeNull();
    expect(await count("pageviews", never.id)).toBe(4);
    expect(logs.join("\n")).toMatch(
      /B: its import has not finished 2025-10 yet \(nothing imported\)/,
    );

    // Once the import is done, the rest is saved up to the cut.
    await imported(copying.id, "2026-05-06T11:00:00Z");
    const later = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now },
    );
    expect(later.find((r) => r.id === copying.id)?.saved).toEqual(["2025-12", "2026-01"]);
    expect(await keptFrom(copying.id)).toBe("2026-02-01");
  }, 30_000);

  it("saves a month a day per transaction, and goes on where a stopped run left off", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const now = new Date("2026-12-06T10:00:00Z");
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name: "Big", rawKeepMonths: 3 })
      .returning();
    const c = await addTestConnector(conn.db, p?.id as string, { name: "Big", type: "umami" });
    await ingest(c.id, [
      "2026-08-01T10:00:00Z",
      "2026-08-02T10:00:00Z",
      "2026-08-03T10:00:00Z",
      "2026-08-20T10:00:00Z",
    ]);
    await imported(c.id, "2026-12-06T09:00:00Z");
    // Out of time after three days: those three are saved, one transaction
    // each, and raw_kept_from stays until the whole month is saved.
    const seen: string[] = [];
    const stopped = await runRawRetention(
      { db: conn.db },
      {
        deadline: new Date(Date.now() + 60_000),
        now,
        onDay: (_, day) => seen.push(day),
        timeLeft: () => seen.length < 3,
      },
    );
    expect(seen).toEqual(["2026-08-01", "2026-08-02", "2026-08-03"]);
    expect(stopped[0]).toMatchObject({ saved: [], more: true, removed: { pageviews: 0 } });
    expect(await keptFrom(c.id)).toBeNull();
    const [daysMarked] = await conn.db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_day_state where connector_id = ${c.id}
        and period = 'day' and kind = 'retention#day'`);
    expect(daysMarked?.n).toBe(3);
    // The month's visitors were saved first, while all its raw rows were there.
    const [month] = await conn.db.execute<{ visitors: number }>(sql`
      select visitors from totals_period_visitors where connector_id = ${c.id}
        and kind = 'site' and period = 'month' and start = '2026-08-01'`);
    expect(month?.visitors).toBe(1);
    // The next run goes on from the 4th.
    const rest = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now, onDay: (_, day) => seen.push(day) },
    );
    expect(seen[3]).toBe("2026-08-04");
    expect(rest[0]).toMatchObject({ saved: ["2026-08"], more: false, removed: { pageviews: 4 } });
    expect(await keptFrom(c.id)).toBe("2026-09-01");
    const days = await conn.db.execute<{ date: string; pageviews: number }>(sql`
      select date::text, pageviews from totals_days where connector_id = ${c.id} order by date`);
    expect(days).toEqual([
      { date: "2026-08-01", pageviews: 1 },
      { date: "2026-08-02", pageviews: 1 },
      { date: "2026-08-03", pageviews: 1 },
      { date: "2026-08-20", pageviews: 1 },
    ]);
  });

  /** Pageviews (one visit each, its own visitor) at times on paths, and a custom event with each. */
  const views = (connectorId: string, list: { at: string; path: string; device?: string }[]) =>
    conn.db.transaction(async (tx) => {
      const result = await ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["example.com"], lowercasePaths: true, queryAllowlist: [] },
        },
        {
          visitors: list.map((v, i) => ({
            sourceVisitorId: `u${i}`,
            firstSeenAt: t(v.at),
            lastSeenAt: t(v.at),
            device: v.device ?? "desktop",
          })),
          visits: list.map((v, i) => ({
            sourceVisitId: `v${i}`,
            sourceVisitorId: `u${i}`,
            startedAt: t(v.at),
            endedAt: t(v.at),
          })),
          pageviews: list.map((v, i) => ({
            sourcePageviewId: `p${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: `u${i}`,
            viewedAt: t(v.at),
            hostname: "example.com",
            urlPath: v.path,
          })),
          events: list.map((v, i) => ({
            sourceEventId: `e${i}`,
            sourceVisitId: `v${i}`,
            sourceVisitorId: `u${i}`,
            occurredAt: t(v.at),
            name: "signup",
            hasProperties: false,
            hostname: "example.com",
            urlPath: v.path,
          })),
        },
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return result;
    });
  /** A website project keeping 3 months, with one Umami connector. */
  const site = async (name: string, values: Partial<typeof schema.projects.$inferInsert> = {}) => {
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name, rawKeepMonths: 3, ...values })
      .returning();
    return addTestConnector(conn.db, p?.id as string, { name, type: "umami" });
  };
  const run = (o: Partial<Parameters<typeof runRawRetention>[1]> = {}) =>
    runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now: new Date("2026-12-06T10:00:00Z"), ...o },
    );
  /** The saved totals rows of a connector, without its id (to compare two connectors). */
  const savedRows = async (connectorId: string) => ({
    breakdowns: await conn.db.execute(sql`
      select date::text, kind, path, page_key, title, channel, country, device, utm_source, region, city,
        browser, os, event, visitors, visits, engaged_visits, pageviews, events, visit_seconds, new_visitors
      from totals_breakdowns where connector_id = ${connectorId} order by 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14`),
    periods: await conn.db.execute(sql`
      select kind, period, start::text, value, value2, page_key, visitors from totals_period_visitors
      where connector_id = ${connectorId} order by 1, 2, 3, 4, 5`),
    days: await conn.db.execute(sql`
      select date::text, visitors, visits, pageviews, events from totals_days
      where connector_id = ${connectorId} order by 1`),
    states: await conn.db.execute(sql`
      select period, start::text, kind, final, other_rows, through::text, complete from totals_day_state
      where connector_id = ${connectorId} order by 1, 2, 3`),
  });
  /** Four pages on 3 August: /a three times, /b twice, /c and /d once. */
  const AUGUST = [
    ...["10:00", "10:05", "10:10"].map((h) => ({ at: `2026-08-03T${h}:00Z`, path: "/a" })),
    { at: "2026-08-03T11:00:00Z", path: "/b" },
    { at: "2026-08-03T11:05:00Z", path: "/b", device: "mobile" },
    { at: "2026-08-03T12:00:00Z", path: "/c" },
    { at: "2026-08-03T13:00:00Z", path: "/d", device: "mobile" },
    { at: "2026-08-20T13:00:00Z", path: "/d" },
  ];

  it("keeps a day's most viewed pages one by one, the rest in an (other) row, and every page per month", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const caps = { ...RETENTION_CAPS };
    Object.assign(RETENTION_CAPS, { pageDay: 2, splitDay: 2, weekPages: 1 });
    try {
      const c = await site("Long tail");
      await views(c.id, AUGUST);
      await imported(c.id, "2026-12-06T09:00:00Z");
      expect((await run())[0]).toMatchObject({ saved: ["2026-08"], more: false });
    } finally {
      Object.assign(RETENTION_CAPS, caps);
    }
    const [c] = await conn.db.execute<{ id: string }>(sql`select id from connectors`);
    const id = c?.id as string;
    // The day: /a and /b one by one, /c and /d in the (other) row; the day's totals stay exact.
    const pages = await conn.db.execute<{
      path: string;
      page_key: string | null;
      pageviews: number;
      visits: number;
    }>(sql`
      select path, page_key, pageviews, visits from totals_breakdowns
      where connector_id = ${id} and kind = 'page' and date = '2026-08-03'
      order by pageviews desc, path collate "C"`);
    expect(pages.map((p) => [p.path, p.pageviews])).toEqual([
      ["/a", 3],
      ["(other)", 2],
      ["/b", 2],
    ]);
    // As GA4 keeps its own (other) row.
    expect(pages.find((p) => p.path === "(other)")?.page_key).toBe("(other)");
    const [day] = await conn.db.execute<{ pageviews: number }>(sql`
      select pageviews from totals_days where connector_id = ${id} and date = '2026-08-03'`);
    expect(day?.pageviews).toBe(7);
    // The day says it kept only its most viewed pages.
    const flagged = await conn.db.execute<{ kind: string }>(sql`
      select kind from totals_day_state where connector_id = ${id} and period = 'day'
        and start = '2026-08-03' and other_rows order by kind`);
    expect(flagged.map((f) => f.kind)).toEqual(["entry_page", "page", "page_split"]);
    // The month keeps every page, with the month's numbers and visitors.
    const month = await conn.db.execute<{ path: string; pageviews: number; visitors: number }>(sql`
      select path, pageviews, visitors from totals_breakdowns
      where connector_id = ${id} and kind = 'page_month' and date = '2026-08-01' order by path`);
    expect(month.map((m) => [m.path, m.pageviews, m.visitors])).toEqual([
      ["/a", 3, 3],
      ["/b", 2, 2],
      ["/c", 1, 1],
      ["/d", 2, 2],
    ]);
    const monthVisitors = await conn.db.execute<{ value: string; visitors: number }>(sql`
      select value, visitors from totals_period_visitors
      where connector_id = ${id} and kind = 'page' and period = 'month' order by value`);
    expect(monthVisitors.map((m) => [m.value, m.visitors])).toEqual([
      ["/a", 3],
      ["/b", 2],
      ["/c", 1],
      ["/d", 2],
    ]);
    expect(
      await conn.db.$count(
        schema.totalsBreakdowns,
        sql`connector_id = ${id} and kind = 'entry_page_month'`,
      ),
    ).toBe(4);
    // The page split: two combinations, the rest as (other) pages by device;
    // pageviews by device stay exact.
    const split = await conn.db.execute<{ path: string; device: string; pageviews: number }>(sql`
      select path, device, sum(pageviews)::int as pageviews from totals_breakdowns
      where connector_id = ${id} and kind = 'page_split' and date = '2026-08-03'
      group by path, device order by path collate "C", device collate "C"`);
    expect(split.map((r) => [r.path, r.device, r.pageviews])).toEqual([
      ["(other)", "desktop", 1],
      ["(other)", "mobile", 2],
      ["/a", "desktop", 3],
      ["/b", "desktop", 1],
    ]);
    // Week visitors of one page: only the page with the most visitors a week.
    const weekPages = await conn.db.execute<{ start: string; value: string }>(sql`
      select start::text, value from totals_period_visitors
      where connector_id = ${id} and kind = 'page' and period = 'week' order by 1`);
    expect(weekPages).toEqual([
      { start: "2026-08-03", value: "/a" },
      { start: "2026-08-17", value: "/d" },
    ]);
    // The connector kept its time zone (UTC: its project's) once a day was saved.
    const [cfg] = await conn.db.execute<{ tz: string | null; retention: unknown }>(sql`
      select config ->> 'timeZone' as tz, config -> 'retention' as retention from connectors where id = ${id}`);
    expect(cfg).toEqual({ tz: "UTC", retention: { split: 0, running: false } });
  });

  it("makes steps smaller after a step runs out of time, and saves the same rows in parts", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const whole = await site("Whole");
    const parts = await site("Parts", { timeZone: "Europe/Berlin" });
    await conn.db.execute(sql`update projects set time_zone = 'UTC'`);
    for (const c of [whole, parts]) {
      await views(c.id, AUGUST);
      await imported(c.id, "2026-12-06T09:00:00Z");
    }
    // Only "Parts" runs at first; every step of the month's page rows sleeps
    // longer than its 50 ms limit (they can be cut smaller, by page).
    await conn.db.execute(sql`delete from project_connectors where connector_id = ${whole.id}`);
    const logs: string[] = [];
    retentionTestHooks.beforeStep = async (tx, step) => {
      const [row] = await tx.execute<{ n: string }>(
        sql`select current_setting('statement_timeout') as n`,
      );
      if (/^\d+ms$/.test(row?.n ?? "") && Number.parseInt(row?.n ?? "", 10) <= 50)
        if (/page rows/.test(step.what)) await tx.execute(sql`select pg_sleep(0.2)`);
    };
    const level = async () =>
      (
        await conn.db.execute<{ split: number }>(
          sql`select (config -> 'retention' ->> 'split')::int as split from connectors where id = ${parts.id}`,
        )
      )[0]?.split;
    try {
      for (let i = 1; i <= MAX_SPLIT + 1; i++) {
        const [r] = await run({ stepLimitMs: 50, log: (m) => logs.push(m) });
        expect(r).toMatchObject({ saved: [], more: true });
        expect(await level()).toBe(Math.min(i, MAX_SPLIT));
      }
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    expect(logs.join("\n")).toMatch(
      /ran out of time; steps are smaller from the next run \(level 1 of 3\)/,
    );
    // As small as steps get and still too large: paused, not tried every run.
    const pausedText =
      /retention paused: 2026-08's page rows \(part 1 of 64\) is too large to save within the time limit \(50 ms\)\. Tried again by itself from 2026-12-13, or now with: pnpm cli retention resume --connector /;
    expect(logs.join("\n")).toMatch(pausedText);
    expect(await keptFrom(parts.id)).toBeNull();
    let steps = 0;
    retentionTestHooks.beforeStep = async () => {
      steps++;
    };
    try {
      const [still] = await run();
      expect(still?.paused).toMatch(pausedText);
      expect(still).toMatchObject({ saved: [] });
      expect(steps).toBe(0);
      // Said where an owner looks: the estimate in project settings.
      expect((await estimateRetention(conn.db, parts.id)).paused).toMatch(pausedText);
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    // Resumed: with time, the smallest steps (pages in 64 parts, a day per breakdown) save it all.
    expect(await resumeRetention(conn.db, parts.id)).toBe(true);
    expect(await resumeRetention(conn.db, parts.id)).toBe(false);
    const [done] = await run();
    expect(done).toMatchObject({ saved: ["2026-08"], more: false, removed: { pageviews: 8 } });
    // "Whole" (linked again) saves in whole steps: the same rows.
    const [p] = await conn.db.execute<{ id: string }>(
      sql`select id from projects where name = 'Whole'`,
    );
    await conn.db
      .insert(schema.projectConnectors)
      .values({ projectId: p?.id as string, connectorId: whole.id });
    await run();
    const a = await savedRows(whole.id);
    const b = await savedRows(parts.id);
    expect(b.days).toEqual(a.days);
    expect(b.breakdowns).toEqual(a.breakdowns);
    expect(b.periods).toEqual(a.periods);
    expect(b.states).toEqual(a.states);
    // No marks of parts are left behind.
    const [marks] = await conn.db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_day_state where kind like '%#%'`);
    expect(marks?.n).toBe(0);
  }, 180_000);

  it("makes steps smaller after a run was stopped during a step, and keeps the zone only once a day is saved", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const c = await site("Stopped", { timeZone: "America/New_York" });
    await views(c.id, AUGUST);
    await imported(c.id, "2026-12-06T09:00:00Z");
    // Out of time after 5 steps: what the month's raw rows are, then its
    // first visitors, no day.
    let steps = 0;
    retentionTestHooks.beforeStep = async () => {
      steps++;
    };
    try {
      await run({ timeLeft: () => steps < 5 });
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    const zone = async () =>
      (
        await conn.db.execute<{ tz: string | null }>(
          sql`select config ->> 'timeZone' as tz from connectors where id = ${c.id}`,
        )
      )[0]?.tz;
    expect(steps).toBe(5);
    expect(await zone()).toBeNull();
    const [marked] = await conn.db.execute<{ n: number }>(sql`
      select count(*)::int as n from totals_day_state
      where connector_id = ${c.id} and read_id = 'retention:America/New_York'`);
    expect(marked?.n).toBe(4);
    // A run killed during a step leaves `running` set: the next run's steps are smaller.
    await conn.db.execute(sql`
      update connectors set config = jsonb_set(config, '{retention}', '{"split": 0, "running": true}')
      where id = ${c.id}`);
    const logs: string[] = [];
    const [done] = await run({ log: (m) => logs.push(m) });
    expect(logs.join("\n")).toMatch(
      /the last run was stopped while saving raw rows as totals; steps are smaller from now on \(level 1 of 3\)/,
    );
    expect(done).toMatchObject({ saved: ["2026-08"], more: false });
    expect(await zone()).toBe("America/New_York");
    const [cfg] = await conn.db.execute<{ r: unknown }>(
      sql`select config -> 'retention' as r from connectors where id = ${c.id}`,
    );
    expect(cfg?.r).toEqual({ split: 1, running: false });
  }, 60_000);

  it("saves Pragnatics' own script up to its newest stored day, and removes events stored to the microsecond", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name: "Own script", rawKeepMonths: 3 })
      .returning();
    const own = await addTestConnector(conn.db, p?.id as string, {
      name: "Own",
      type: "pragnatics",
    });
    const empty = await addTestConnector(conn.db, p?.id as string, {
      name: "Empty",
      type: "pragnatics",
    });
    await views(own.id, [...AUGUST, { at: "2026-10-02T08:00:00Z", path: "/a" }]);
    // An event time with microseconds (a JavaScript date has only milliseconds).
    await conn.db.execute(sql`
      update events set occurred_at = occurred_at + interval '123 microseconds'
      where connector_id = ${own.id} and occurred_at < '2026-08-04'`);
    const logs: string[] = [];
    const done = await run({ log: (m) => logs.push(m) });
    // No data cursor: stored up to 2 October, so August (and its weeks) is whole; September is past the cut.
    expect(done.find((r) => r.id === own.id)).toMatchObject({
      saved: ["2026-08"],
      removed: { pageviews: 8, events: 8 },
      more: false,
    });
    expect(await count("events", own.id)).toBe(1);
    expect(done.find((r) => r.id === empty.id)).toMatchObject({ saved: [], more: false });
    expect(await keptFrom(empty.id)).toBeNull();
  });

  it("limits a whole step's time, not only each statement, and pauses a step that can't be cut", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const c = await site("Many statements");
    await views(c.id, AUGUST);
    await imported(c.id, "2026-12-06T09:00:00Z");
    const level = async () =>
      (
        await conn.db.execute<{ r: { split: number; paused?: { reason: string } } }>(
          sql`select config -> 'retention' as r from connectors where id = ${c.id}`,
        )
      )[0]?.r;
    // Each statement of a day's step takes 150 ms of its 250 ms: two of them
    // run past the step's time though neither runs past it alone.
    const logs: string[] = [];
    retentionTestHooks.beforeStep = async (tx, step) => {
      if (!step.what.startsWith("day ")) return;
      await tx.execute(sql`select pg_sleep(0.15)`);
      await tx.execute(sql`select pg_sleep(0.15)`);
    };
    try {
      const [r] = await run({ stepLimitMs: 250, log: (m) => logs.push(m) });
      expect(r).toMatchObject({ saved: [], more: true });
      expect(logs.join("\n")).toMatch(
        /\(day 2026-08-01\) ran out of time; steps are smaller from the next run \(level 1 of 3\)/,
      );
      expect(await level()).toMatchObject({ split: 1 });
      // One breakdown of a day per step can't be cut: paused at once.
      const [p] = await run({ stepLimitMs: 250, log: (m) => logs.push(m) });
      expect(p?.paused).toMatch(
        /retention paused: day 2026-08-01 \(site\) is too large to save within the time limit \(250 ms\)/,
      );
      expect((await level())?.paused?.reason).toMatch(/day 2026-08-01 \(site\)/);
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    // A step cut short by the run's own deadline is not too large: no pause, no smaller steps.
    await resumeRetention(conn.db, c.id);
    await conn.db.execute(sql`
      update connectors set config = jsonb_set(config, '{retention}', '{"split": 0, "running": false}')
      where id = ${c.id}`);
    retentionTestHooks.beforeStep = async (tx, step) => {
      if (step.what.startsWith("day ")) await tx.execute(sql`select pg_sleep(2.5)`);
    };
    try {
      const [r] = await run({
        stepLimitMs: 60_000,
        deadline: new Date(Date.now() + 3_000),
        log: (m) => logs.push(m),
      });
      expect(r?.paused).toBeUndefined();
      expect(logs.join("\n")).toMatch(/ran out of this run's time; it goes on next run/);
      expect(await level()).toEqual({ split: 0, running: false });
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    // A pause ends by itself after PAUSE_DAYS.
    await conn.db.execute(sql`
      update connectors set config = jsonb_set(config, '{retention,paused}',
        '{"reason": "x", "at": "2026-11-20T00:00:00Z", "until": "2026-11-27T00:00:00Z"}')
      where id = ${c.id}`);
    const [after] = await run();
    expect(after).toMatchObject({ saved: ["2026-08"], more: false });
    expect(after?.paused).toBeUndefined();
    expect((await level())?.paused).toBeUndefined();
  }, 60_000);

  it("gives back the disk space of a monthly raw partition left empty", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const c = await site("Big month");
    await views(c.id, AUGUST);
    await imported(c.id, "2026-12-06T09:00:00Z");
    // A month big enough to be worth giving back: 30,000 more pageviews.
    await conn.db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into pageviews (connector_id, visit_id, visitor_id, source_pageview_id, viewed_at, url_path, page_key)
        select connector_id, visit_id, visitor_id, 'bulk' || g, viewed_at + g * interval '1 second', url_path, page_key
        from pageviews, generate_series(1, 30000) g
        where connector_id = ${c.id} and source_pageview_id = 'p0'`);
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const size = async () =>
      Number(
        (
          await conn.db.execute<{ n: string }>(
            sql`select pg_total_relation_size('pageviews_y2026m08')::text as n`,
          )
        )[0]?.n,
      );
    const full = await size();
    expect(full).toBeGreaterThan(2 * 1024 * 1024);
    // run() calls reclaimPartitions itself at the end. When Postgres flushes
    // the batch-delete stats before that step, run() already gives the space
    // back; otherwise analyze updates the stats and the next reclaimPartitions
    // call gives it back (as the next worker run does).
    const logs: string[] = [];
    const [r] = await run({ log: (m) => logs.push(m) });
    expect(r).toMatchObject({ saved: ["2026-08"], removed: { pageviews: 30_008 } });
    if ((await size()) >= 200 * 1024) {
      await conn.db.execute(sql`analyze pageviews_y2026m08`);
      const back = await reclaimPartitions({ db: conn.db }, { log: (m) => logs.push(m) });
      expect(back.partitions).toContain("pageviews_y2026m08");
      expect(back.bytes).toBeGreaterThan(full - 200 * 1024);
    }
    expect(await size()).toBeLessThan(200 * 1024);
    expect(logs.join("\n")).toMatch(
      /Gave back [\d.]+ MB of disk space from \d+ emptied raw partition\(s\): .*pageviews_y2026m08/,
    );
    // A partition with rows is left as it is, and the month works as before.
    await views(c.id, [{ at: "2026-11-02T08:00:00Z", path: "/a" }]);
    await conn.db.execute(sql`analyze pageviews_y2026m11`);
    expect((await reclaimPartitions({ db: conn.db })).partitions).not.toContain(
      "pageviews_y2026m11",
    );
    expect(await count("pageviews", c.id)).toBe(1);
  }, 60_000);

  it("estimates the disk space a month saves", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const c = await site("Estimate");
    await views(c.id, [...AUGUST, { at: "2026-09-02T08:00:00Z", path: "/a" }]);
    const e = await estimateRetention(conn.db, c.id);
    // The newest whole month with raw rows: August.
    expect(e).toMatchObject({ connectorId: c.id, name: "Estimate", month: "2026-08" });
    expect(e.rawRows).toBe(8 + 8 + 8);
    expect(e.rawBytes).toBeGreaterThan(0);
    expect(e.totalsRows).toBeGreaterThan(0);
    expect(typeof e.saves).toBe("boolean");
    expect(e).toMatchObject({ shared: false, paused: null });
    // Another site's raw rows in the same month keep its partition's space in use.
    const other = await site("Other");
    await views(other.id, [{ at: "2026-08-05T08:00:00Z", path: "/x" }]);
    expect((await estimateRetention(conn.db, c.id)).shared).toBe(true);
    await conn.db.execute(sql`delete from connectors where id = ${other.id}`);
    await conn.db.execute(sql`delete from projects where name = 'Other'`);
    const [p] = await conn.db.execute<{ id: string }>(sql`select id from projects`);
    const all = await projectRetentionEstimate(conn.db, p?.id as string);
    expect(all.connectors).toHaveLength(1);
    expect(all.rawBytes).toBe(e.rawBytes);
    const none = await site("Nothing yet");
    expect(await estimateRetention(conn.db, none.id)).toMatchObject({
      month: null,
      saves: false,
      note: "No raw rows stored yet.",
    });
  });

  /** A project keeping 3 months, with a connector that has a visit in August 2026 (all imported). */
  const augustSite = async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name: "Three months", rawKeepMonths: 3 })
      .returning();
    if (!p) throw new Error("No project");
    const c = await addTestConnector(conn.db, p.id, { name: "Site", type: "umami" });
    await ingest(c.id, ["2026-08-01T12:00:00Z", "2026-08-15T12:00:00Z"]);
    await imported(c.id, "2026-12-06T09:00:00Z");
    return { p, c };
  };
  const now = new Date("2026-12-06T15:00:00Z");
  const runNow = () =>
    runRawRetention({ db: conn.db }, { deadline: new Date(Date.now() + 60_000), now });

  it("passes no month and removes nothing when a project that keeps every raw row is linked while it is saved", async () => {
    const { c } = await augustSite();
    const [all] = await conn.db.insert(schema.projects).values({ name: "Keeps all" }).returning();
    if (!all) throw new Error("No project");
    let linked = false;
    retentionTestHooks.beforeStep = async (_tx, step) => {
      if (linked || !step.what.includes("day 2026-08-02")) return;
      linked = true;
      await linkConnector(conn.db, all.id, c.id);
    };
    const logs: string[] = [];
    try {
      const [r] = await runRawRetention(
        { db: conn.db },
        { deadline: new Date(Date.now() + 60_000), now, log: (m) => logs.push(m) },
      );
      expect(linked).toBe(true);
      expect(r).toMatchObject({ saved: [], removed: { pageviews: 0, events: 0, visits: 0 } });
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    expect(logs.join("\n")).toMatch(/Site: its projects keep more raw rows now/);
    expect(await keptFrom(c.id)).toBeNull();
    expect(await count("pageviews", c.id)).toBe(2);
    expect(await count("visits", c.id)).toBe(2);
    expect(await count("events", c.id)).toBe(2);
    // Not listed any more from the next run on.
    expect(await runNow()).toEqual([]);
  }, 60_000);

  it("passes no month when a project's setting changes to keep more, or everything, while it is saved", async () => {
    for (const keep of [12, null]) {
      const { p, c } = await augustSite();
      let changed = false;
      retentionTestHooks.beforeStep = async (_tx, step) => {
        if (changed || !step.what.includes("day 2026-08-02")) return;
        changed = true;
        await conn.db.update(schema.projects).set({ rawKeepMonths: keep }).where(sql`id = ${p.id}`);
      };
      try {
        const [r] = await runNow();
        expect(changed).toBe(true);
        expect(r).toMatchObject({ saved: [], removed: { pageviews: 0, events: 0, visits: 0 } });
      } finally {
        retentionTestHooks.beforeStep = undefined;
      }
      expect(await keptFrom(c.id)).toBeNull();
      expect(await count("pageviews", c.id)).toBe(2);
      expect(await count("visits", c.id)).toBe(2);
    }
  }, 60_000);

  it("removes no rows before the first raw day once the projects keep more than that", async () => {
    // Saved up to August under a 3-month limit, then the setting changed to 12
    // months before the rows were removed: the rows stay.
    const { p, c } = await augustSite();
    await conn.db.execute(
      sql`update connectors set raw_kept_from = '2026-09-01' where id = ${c.id}`,
    );
    await conn.db.update(schema.projects).set({ rawKeepMonths: 12 }).where(sql`id = ${p.id}`);
    const logs: string[] = [];
    const [r] = await runRawRetention(
      { db: conn.db },
      { deadline: new Date(Date.now() + 60_000), now, log: (m) => logs.push(m) },
    );
    expect(r).toMatchObject({ saved: [], removed: { pageviews: 0, events: 0, visits: 0 } });
    expect(logs.join("\n")).toMatch(/Site: its projects keep more raw rows now/);
    expect(await count("pageviews", c.id)).toBe(2);
    // Back to 3 months: they are removed.
    await conn.db.update(schema.projects).set({ rawKeepMonths: 3 }).where(sql`id = ${p.id}`);
    const [again] = await runNow();
    expect(again).toMatchObject({ removed: { pageviews: 2, events: 2, visits: 2 } });
  }, 60_000);

  it("makes a link or a setting change wait while a month is being passed", async () => {
    const { p, c } = await augustSite();
    const [all] = await conn.db.insert(schema.projects).values({ name: "Keeps all" }).returning();
    if (!all) throw new Error("No project");
    const order: string[] = [];
    let waits: Promise<unknown>[] = [];
    retentionTestHooks.beforeStep = async (_tx, step) => {
      if (!step.what.startsWith("the check of") || waits.length) return;
      // The check step holds its locks once it has read the limit: start a
      // link and a setting change then, and keep the step open a moment.
      waits = [
        (async () => {
          await new Promise((r) => setTimeout(r, 300));
          await linkConnector(conn.db, all.id, c.id);
          order.push("linked");
        })(),
        (async () => {
          await new Promise((r) => setTimeout(r, 300));
          await conn.db.update(schema.projects).set({ rawKeepMonths: 24 }).where(sql`id = ${p.id}`);
          order.push("setting");
        })(),
      ];
    };
    retentionTestHooks.afterLimit = async () => {
      if (!waits.length) return;
      await new Promise((r) => setTimeout(r, 800));
      order.push("passed");
    };
    try {
      const [r] = await runRawRetention(
        { db: conn.db },
        { deadline: new Date(Date.now() + 60_000), now },
      );
      expect(r).toMatchObject({ saved: ["2026-08"] });
      await Promise.all(waits);
    } finally {
      retentionTestHooks.beforeStep = undefined;
      retentionTestHooks.afterLimit = undefined;
    }
    expect(order[0]).toBe("passed");
    expect(order.slice(1).sort()).toEqual(["linked", "setting"]);
    expect(await keptFrom(c.id)).toBe("2026-09-01");
  }, 60_000);
});

describe.skipIf(!url)("raw retention counts every change to the raw rows it saves", () => {
  let conn: ReturnType<typeof createDb>;
  beforeAll(async () => {
    conn = createDb(url as string, { max: 6 });
    await resetDatabase(conn.db);
  });
  afterAll(async () => {
    await conn?.close();
  });
  const NOW = new Date("2026-12-06T10:00:00Z");
  const run = (o: Partial<Parameters<typeof runRawRetention>[1]> = {}) =>
    runRawRetention({ db: conn.db }, { deadline: new Date(Date.now() + 60_000), now: NOW, ...o });

  /** A project keeping 3 months with one Umami connector, imported up to 6 December. */
  const site = async (name: string) => {
    const [p] = await conn.db
      .insert(schema.projects)
      .values({ name, rawKeepMonths: 3 })
      .returning();
    const c = await addTestConnector(conn.db, p?.id as string, {
      name,
      type: "umami",
      hostnames: ["example.com"],
      lowercasePaths: false,
      saltPeriod: "fixed",
    });
    await conn.db
      .insert(schema.syncState)
      .values({ connectorId: c.id, stream: "data", cursor: new Date("2026-12-06T09:00:00Z") });
    return { projectId: p?.id as string, connectorId: c.id };
  };
  interface Visit {
    id: string;
    at: string;
    visitor?: string;
    path?: string;
    country?: string;
    source?: string;
    event?: string;
  }
  /** One visit with one pageview (and an event, `event`) per item, imported as an import does. */
  const ingest = (connectorId: string, list: Visit[]) =>
    conn.db.transaction(async (tx) => {
      const result = await ingestBatch(
        tx,
        {
          connectorId,
          pageKeys: { hostnames: ["example.com"], lowercasePaths: false, queryAllowlist: [] },
        },
        {
          visitors: list.map((v) => ({
            sourceVisitorId: v.visitor ?? v.id,
            firstSeenAt: new Date(v.at),
            lastSeenAt: new Date(v.at),
            country: v.country ?? "US",
            device: "desktop",
            browser: "Chrome",
            os: "Mac",
          })),
          visits: list.map((v) => ({
            sourceVisitId: v.id,
            sourceVisitorId: v.visitor ?? v.id,
            startedAt: new Date(v.at),
            endedAt: new Date(v.at),
          })),
          pageviews: list.map((v) => ({
            sourcePageviewId: `${v.id}p`,
            sourceVisitId: v.id,
            sourceVisitorId: v.visitor ?? v.id,
            viewedAt: new Date(v.at),
            hostname: "example.com",
            urlPath: v.path ?? "/A",
            urlQuery: v.source ? `utm_source=${v.source}&utm_medium=email` : null,
          })),
          events: list
            .filter((v) => v.event)
            .map((v) => ({
              sourceEventId: `${v.id}e`,
              sourceVisitId: v.id,
              sourceVisitorId: v.visitor ?? v.id,
              occurredAt: new Date(new Date(v.at).getTime() + 1000),
              name: v.event as string,
              hasProperties: true,
              hostname: "example.com",
              urlPath: v.path ?? "/A",
            })),
        },
      );
      await tx.execute(sql`select pg_stat_force_next_flush()`);
      return result;
    });
  const counter = async (connectorId: string) =>
    (
      await conn.db.execute<{ changes: number; seen: number; tries: number }>(sql`
        select changes::int as changes, seen::int as seen, tries from raw_changes
        where connector_id = ${connectorId} and month = '2026-08-01'`)
    )[0];
  const keptFrom = async (connectorId: string) =>
    (
      await conn.db.execute<{ d: string | null }>(
        sql`select raw_kept_from::text as d from connectors where id = ${connectorId}`,
      )
    )[0]?.d ?? null;
  /** Saved August visitors (week, month and day) per country. */
  const countries = async (connectorId: string) =>
    (
      await conn.db.execute<{ period: string; value: string; visitors: number }>(sql`
        select period, value, sum(visitors)::int as visitors from totals_period_visitors
        where connector_id = ${connectorId} and kind = 'country' and visitors > 0
        group by 1, 2 order by 1, 2`)
    ).map((r) => `${r.period} ${r.value} ${r.visitors}`);
  const placeRows = async (connectorId: string) =>
    (
      await conn.db.execute<{ country: string; pageviews: number }>(sql`
        select country, sum(pageviews)::int as pageviews from totals_breakdowns
        where connector_id = ${connectorId} and kind in ('place', 'page_split') and pageviews > 0
        group by 1 order by 1`)
    ).map((r) => `${r.country} ${r.pageviews}`);

  it("counts each write path that changes a saved value in the month's window, and nothing else", async () => {
    const { projectId, connectorId } = await site("Writes");
    await ingest(connectorId, [{ id: "a", at: "2026-08-05T10:00:00Z", event: "signup" }]);
    // The month being saved: August in UTC.
    await conn.db.execute(sql`
      insert into raw_changes (connector_id, month, time_zone, from_at, to_at)
      values (${connectorId}, '2026-08-01', 'UTC', '2026-08-01T00:00:00Z', '2026-09-01T00:00:00Z')`);
    let last = 0;
    const step = async (what: string, write: () => Promise<unknown>) => {
      await write();
      const now = (await counter(connectorId))?.changes ?? 0;
      const counted = now - last;
      last = now;
      return [what, counted > 0];
    };
    const steps = [
      // An import writing the same rows again changes nothing.
      await step("same rows again", () =>
        ingest(connectorId, [{ id: "a", at: "2026-08-05T10:00:00Z", event: "signup" }]),
      ),
      await step("new pageview (import, history copy, repair)", () =>
        ingest(connectorId, [{ id: "b", at: "2026-08-06T10:00:00Z" }]),
      ),
      await step("rows of another month", () =>
        ingest(connectorId, [{ id: "oct", at: "2026-10-06T10:00:00Z" }]),
      ),
      await step("visitor's country", () =>
        ingest(connectorId, [
          { id: "a", at: "2026-08-05T10:00:00Z", country: "CA", event: "signup" },
        ]),
      ),
      await step("country of a visitor first seen after the month", () =>
        ingest(connectorId, [{ id: "oct", at: "2026-10-06T10:00:00Z", country: "FR" }]),
      ),
      await step("visit's traffic source", () =>
        ingest(connectorId, [{ id: "b", at: "2026-08-06T10:00:00Z", source: "newsletter" }]),
      ),
      await step("event's properties fetched", async () => {
        const [e] = await conn.db.execute<{ id: number; at: string }>(
          sql`select id::float8 as id, occurred_at::text as at from events where connector_id = ${connectorId}`,
        );
        await conn.db.transaction((tx) =>
          ingestEventProperties(
            tx,
            { connectorId },
            { id: e?.id as number, occurredAt: new Date(e?.at as string) },
            [{ key: "plan", value: { type: "text", value: "pro" } }],
          ),
        );
      }),
      // GA4's BigQuery copy marks key events with one statement (ga4-bigquery.ts).
      await step("key event (GA4 BigQuery copy)", () =>
        conn.db.execute(
          sql`update events set is_key_event = true where connector_id = ${connectorId}`,
        ),
      ),
      await step("page keys re-counted", async () => {
        await changeProjectPageRules(conn.db, projectId, { lowercasePaths: true });
        await recountPageKeys(conn.db, connectorId, { deadline: new Date(Date.now() + 60_000) });
      }),
      // A row's time moved (the review's case: Aug 5 to Aug 6 counts on both
      // days), into the month, out of it, and within another month.
      await step("pageview moved within the month", () =>
        conn.db.execute(sql`update pageviews set viewed_at = viewed_at + interval '1 day'
          where connector_id = ${connectorId} and source_pageview_id = 'ap'`),
      ),
      await step("pageview moved out of the month", () =>
        conn.db.execute(sql`update pageviews set viewed_at = '2026-10-07T10:00:00Z'
          where connector_id = ${connectorId} and source_pageview_id = 'bp'`),
      ),
      await step("pageview moved into the month", () =>
        conn.db.execute(sql`update pageviews set viewed_at = '2026-08-06T10:00:00Z'
          where connector_id = ${connectorId} and source_pageview_id = 'bp'`),
      ),
      await step("pageview moved within another month", () =>
        conn.db.execute(sql`update pageviews set viewed_at = '2026-10-20T10:00:00Z'
          where connector_id = ${connectorId} and source_pageview_id = 'octp'`),
      ),
      await step("event moved within the month", async () => {
        // Its properties point at its time: removed first (not counted).
        await conn.db.execute(sql`delete from event_properties
          where event_id in (select id from events where connector_id = ${connectorId})`);
        await conn.db.execute(sql`update events set occurred_at = occurred_at + interval '1 day'
          where connector_id = ${connectorId}`);
      }),
      await step("event moved out of the month", () =>
        conn.db.execute(sql`update events set occurred_at = '2026-10-08T10:00:00Z'
          where connector_id = ${connectorId}`),
      ),
      await step("event moved within another month", () =>
        conn.db.execute(sql`update events set occurred_at = '2026-10-21T10:00:00Z'
          where connector_id = ${connectorId}`),
      ),
      await step("event moved into the month", () =>
        conn.db.execute(sql`update events set occurred_at = '2026-08-08T10:00:00Z'
          where connector_id = ${connectorId}`),
      ),
      await step("visitor's first seen moved into the month", () =>
        conn.db.execute(sql`update visitors set first_seen_at = '2026-08-03T10:00:00Z'
          where connector_id = ${connectorId} and source_visitor_id = 'oct'`),
      ),
      await step("event removed", () =>
        conn.db.execute(sql`delete from events where connector_id = ${connectorId}`),
      ),
      await step("pageview removed", () =>
        conn.db.execute(
          sql`delete from pageviews where connector_id = ${connectorId} and source_pageview_id = 'bp'`,
        ),
      ),
      await step("pageview of another month removed", () =>
        conn.db.execute(
          sql`delete from pageviews where connector_id = ${connectorId} and source_pageview_id = 'octp'`,
        ),
      ),
    ];
    expect(steps).toEqual([
      ["same rows again", false],
      ["new pageview (import, history copy, repair)", true],
      ["rows of another month", false],
      ["visitor's country", true],
      ["country of a visitor first seen after the month", false],
      ["visit's traffic source", true],
      ["event's properties fetched", false],
      ["key event (GA4 BigQuery copy)", true],
      ["page keys re-counted", true],
      ["pageview moved within the month", true],
      ["pageview moved out of the month", true],
      ["pageview moved into the month", true],
      ["pageview moved within another month", false],
      ["event moved within the month", true],
      ["event moved out of the month", true],
      ["event moved within another month", false],
      ["event moved into the month", true],
      ["visitor's first seen moved into the month", true],
      ["event removed", true],
      ["pageview removed", true],
      ["pageview of another month removed", false],
    ]);
  }, 60_000);

  it("saves a month again when a value changed and changed back while it was being saved (US, CA, US)", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const { connectorId } = await site("Undone");
    const one = (country: string) =>
      ingest(connectorId, [{ id: "one", at: "2026-08-05T10:00:00Z", country }]);
    await one("US");
    // The review's case: changed to Canada after the month's start, and back
    // to the US before its check, by imports between steps.
    let changed = false;
    let restored = false;
    retentionTestHooks.beforeStep = async (_tx, step) => {
      if (!changed && step.what === "2026-08's country visitors") {
        changed = true;
        await one("CA");
      }
      if (changed && !restored && step.what.startsWith("day 2026-08-20")) {
        restored = true;
        await one("US");
      }
    };
    const logs: string[] = [];
    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run({ log: (m) => logs.push(m) });
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    expect([changed, restored]).toEqual([true, true]);
    expect(result[0]).toMatchObject({ saved: ["2026-08"], more: false });
    expect(logs.join("\n")).toMatch(/2026-08's raw rows changed while it was being saved/);
    expect(await countries(connectorId)).toEqual(["day US 1", "month US 1", "week US 1"]);
    expect(await placeRows(connectorId)).toEqual(["US 2"]);
    expect(await keptFrom(connectorId)).toBe("2026-09-01");
    expect(await counter(connectorId)).toBeUndefined();
  }, 60_000);

  it("saves a month again when it changed and changed back between two stopped runs", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const { connectorId } = await site("Between runs");
    const one = (country: string) =>
      ingest(connectorId, [{ id: "one", at: "2026-08-05T10:00:00Z", country }]);
    await one("US");
    const stopAfter = (day: string) =>
      run({
        onDay: (_, d) => {
          if (d === day) throw new Error("stopped");
        },
      });
    await stopAfter("2026-08-03");
    await one("CA");
    // Days 4 to 10 are saved while the visitor is from Canada.
    await stopAfter("2026-08-10");
    await one("US");
    const logs: string[] = [];
    const [done] = await run({ log: (m) => logs.push(m) });
    expect(done).toMatchObject({ saved: ["2026-08"], more: false });
    expect(logs.join("\n")).toMatch(/changed while it was being saved/);
    expect(await countries(connectorId)).toEqual(["day US 1", "month US 1", "week US 1"]);
    expect(await placeRows(connectorId)).toEqual(["US 2"]);
    const [raw] = await conn.db.execute<{ n: number }>(
      sql`select count(*)::int as n from pageviews where connector_id = ${connectorId}`,
    );
    expect(raw?.n).toBe(0);
  }, 60_000);

  it("pauses saving when a month's rows keep changing while it is saved", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const { connectorId } = await site("Busy");
    let flip = 0;
    const one = (country: string) =>
      ingest(connectorId, [{ id: "one", at: "2026-08-05T10:00:00Z", country }]);
    await one("US");
    retentionTestHooks.beforeStep = async (_tx, step) => {
      if (step.what.startsWith("the check of 2026-08")) await one(++flip % 2 ? "CA" : "US");
    };
    const logs: string[] = [];
    try {
      const [first] = await run({ log: (m) => logs.push(m) });
      expect(first).toMatchObject({ saved: [], more: true });
      expect(first?.paused).toBeUndefined();
      expect((await counter(connectorId))?.tries).toBe(3);
      const [second] = await run({ log: (m) => logs.push(m) });
      expect(second?.paused).toMatch(
        new RegExp(
          `the raw rows of 2026-08 changed while it was being saved, ${CHANGE_TRIES} times in a row`,
        ),
      );
    } finally {
      retentionTestHooks.beforeStep = undefined;
    }
    expect(flip).toBe(CHANGE_TRIES);
    expect(await keptFrom(connectorId)).toBeNull();
    expect((await counter(connectorId))?.tries).toBe(0);
    // Paused: the next run saves nothing (and resume goes on at once).
    const [paused] = await run();
    expect(paused?.paused).toBeDefined();
    expect(await resumeRetention(conn.db, connectorId)).toBe(true);
    const [done] = await run();
    expect(done).toMatchObject({ saved: ["2026-08"], more: false });
    expect(await countries(connectorId)).toEqual([
      `day ${flip % 2 ? "CA" : "US"} 1`,
      `month ${flip % 2 ? "CA" : "US"} 1`,
      `week ${flip % 2 ? "CA" : "US"} 1`,
    ]);
  }, 120_000);

  it("waits for a raw write still running before it starts a month, never longer than a second", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const { connectorId } = await site("In flight");
    await ingest(connectorId, [{ id: "one", at: "2026-08-05T10:00:00Z" }]);
    // A write (a live import of another source) is running and not committed.
    const writer = await conn.sql.reserve();
    try {
      await writer`begin`;
      await writer`update visitors set country = 'CA' where connector_id = ${connectorId}`;
      const logs: string[] = [];
      const started = Date.now();
      const [busy] = await run({ log: (m) => logs.push(m) });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(busy).toMatchObject({ saved: [], more: true });
      expect(logs.join("\n")).toMatch(/raw rows are being written/);
      await writer`commit`;
    } finally {
      await writer`rollback`.catch(() => {});
      writer.release();
    }
    const [done] = await run();
    expect(done).toMatchObject({ saved: ["2026-08"], more: false });
    expect(await countries(connectorId)).toEqual(["day CA 1", "month CA 1", "week CA 1"]);
  }, 60_000);

  /** A past month's pageviews partition of about 4 MB whose rows are all removed. */
  const emptied = async (connectorId: string, month: string) => {
    await ingest(connectorId, [{ id: "seed", at: `${month}-02T10:00:00Z` }]);
    await conn.db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into pageviews (connector_id, visit_id, visitor_id, source_pageview_id, viewed_at, url_path, page_key)
        select connector_id, visit_id, visitor_id, 'bulk' || g, viewed_at + g * interval '1 second', url_path, page_key
        from pageviews, generate_series(1, 30000) g
        where connector_id = ${connectorId} and source_pageview_id = 'seedp'`);
      await tx.execute(sql`delete from pageviews where connector_id = ${connectorId}`);
      // Flush this backend's pending insert/delete counts before analyze so a
      // delayed flush cannot push live_tuples back above 0 on another connection.
      await tx.execute(sql`select pg_stat_force_next_flush()`);
    });
    const table = `pageviews_y${month.slice(0, 4)}m${month.slice(5, 7)}`;
    await conn.db.execute(sql.raw(`analyze ${table}`));
    return table;
  };
  /** SQL: one row written to `table` (a late import). */
  const one = (table: string, connectorId: string, n: string) =>
    `insert into ${table} (connector_id, visit_id, visitor_id, source_pageview_id, viewed_at, url_path, page_key)
      select connector_id, id, visitor_id, 'late${n}', started_at, '/late', '/late' from visits
      where connector_id = '${connectorId}' limit 1`;

  it("leaves an emptied partition's indexes when an import writes to it after the check", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const { connectorId } = await site("Refilled");
    const table = await emptied(connectorId, "2026-03");
    retentionTestHooks.beforeReindex = async (name) => {
      // Another connector's history copy writes to the month meanwhile.
      if (name === table) await conn.db.execute(sql.raw(one(table, connectorId, "1")));
    };
    const logs: string[] = [];
    try {
      const back = await reclaimPartitions({ db: conn.db }, { log: (m) => logs.push(m) });
      expect(back.partitions).not.toContain(table);
    } finally {
      retentionTestHooks.beforeReindex = undefined;
    }
    expect(logs.join("\n")).toMatch(new RegExp(`${table}: rows were written to it meanwhile`));
    const [left] = await conn.db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.raw(table)}`,
    );
    expect(left?.n).toBe(1);
  }, 60_000);

  it("never makes an import wait behind an index build for more than about a second", async () => {
    await conn.db.execute(sql`truncate projects, connectors cascade`);
    const { connectorId } = await site("Reader");
    const table = await emptied(connectorId, "2026-04");
    const reader = await conn.sql.reserve();
    const importer = await conn.sql.reserve();
    let waited = -1;
    let insert: Promise<unknown> = Promise.resolve();
    retentionTestHooks.beforeReindex = async (name) => {
      if (name !== table) return;
      // A long report reads the partition by an index (holding it until it ends)...
      await reader`begin`;
      await reader.unsafe("set local enable_seqscan = off");
      await reader.unsafe(`select count(*) from ${table} where connector_id = '${connectorId}'`);
      // ...and an import writes to it while the index build waits for the report.
      insert = (async () => {
        await new Promise((r) => setTimeout(r, 150));
        const started = Date.now();
        await importer.unsafe(one(table, connectorId, "2"));
        waited = Date.now() - started;
      })();
    };
    const logs: string[] = [];
    try {
      const started = Date.now();
      const back = await reclaimPartitions({ db: conn.db }, { log: (m) => logs.push(m) });
      await insert;
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(back.partitions).not.toContain(table);
    } finally {
      retentionTestHooks.beforeReindex = undefined;
      await reader`rollback`.catch(() => {});
      reader.release();
      // Flush the importer connection's pending +1 insert before releasing it,
      // so a delayed flush cannot bump live_tuples above 0 after analyze below.
      await importer.unsafe("select pg_stat_force_next_flush()").catch(() => {});
      importer.release();
    }
    expect(waited).toBeGreaterThanOrEqual(0);
    expect(waited).toBeLessThan(REINDEX_MS + 500);
    expect(logs.join("\n")).toMatch(new RegExp(`${table}: its space was not given back`));
    const [left] = await conn.db.execute<{ n: number }>(
      sql`select count(*)::int as n from ${sql.raw(table)}`,
    );
    expect(left?.n).toBe(1);
    // Once the report ends, the next run gives the space back... after the row goes.
    await conn.db.execute(sql.raw(`delete from ${table}`));
    await conn.db.execute(sql.raw(`analyze ${table}`));
    expect((await reclaimPartitions({ db: conn.db })).partitions).toContain(table);
  }, 60_000);
});
