import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addTestConnector,
  createDb,
  ensurePartitions,
  markAnalytics,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AnalyticsEngine,
  analyticsWaiting,
  checkCopyFolder,
  markAllAnalytics,
  type QueryOptions,
  refreshAllAnalytics,
  refreshAnalytics,
} from "./index.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("counting copy", () => {
  let conn: ReturnType<typeof createDb>;
  let dir: string;
  let connectorId: string;
  let visitorId: number;
  let visitId: number;

  const pageview = async (id: string, at: string, page: string) => {
    await conn.db.execute(sql`
      insert into pageviews (viewed_at, connector_id, visit_id, visitor_id,
        source_pageview_id, url_path, page_key)
      values (${at}::timestamptz, ${connectorId}, ${visitId}, ${visitorId}, ${id}, ${page}, ${page})`);
    await markAnalytics(conn.db, connectorId, "pageviews", [at.slice(0, 10)]);
  };
  const files = async (kind: string) =>
    (await readdir(join(dir, connectorId, kind)).catch(() => [] as string[])).sort();

  beforeAll(async () => {
    conn = createDb(url as string);
    dir = await mkdtemp(join(tmpdir(), "pragnatics-analytics-test-"));
    await resetDatabase(conn.db);
    // The rows below use fixed dates; the migrations only made this month's partitions.
    await ensurePartitions(
      conn.db,
      new Date("2026-10-01T00:00:00Z"),
      new Date("2026-11-30T00:00:00Z"),
    );
    const [p] = await conn.db.insert(schema.projects).values({ name: "Site" }).returning();
    const projectId = p?.id ?? "";
    connectorId = (await addTestConnector(conn.db, projectId, { type: "umami", name: "U" })).id;
    // Bing rows are not counted: a Bing connector has no counting copy.
    await addTestConnector(conn.db, projectId, { type: "bing", name: "B" });
    const [vr] = await conn.db
      .insert(schema.visitors)
      .values({
        connectorId,
        sourceVisitorId: "v1",
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
        country: "US",
      })
      .returning();
    visitorId = vr?.id ?? 0;
    const [vi] = await conn.db
      .insert(schema.visits)
      .values({
        connectorId,
        visitorId,
        sourceVisitId: "s1",
        startedAt: new Date(),
        endedAt: new Date(),
      })
      .returning();
    visitId = vi?.id ?? 0;
  });
  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("builds a new connector's copy in full, then rewrites only what changed", async () => {
    await pageview("a", "2026-11-01T10:00:00Z", "/a");
    await pageview("b", "2026-11-03T10:00:00Z", "/b");
    // Rows written before the copy existed have no marks: the first refresh builds everything.
    await conn.db.delete(schema.analyticsDirty);
    const first = await refreshAnalytics(conn, connectorId, { dir });
    expect(first.status).toBe("done");
    expect(await files("pageviews")).toEqual(["2026-11-01.parquet", "2026-11-03.parquet"]);
    expect(await files("visitors")).toEqual(["0.parquet"]);
    expect(await analyticsWaiting(conn, connectorId)).toBe(0);

    const before = (await stat(join(dir, connectorId, "pageviews", "2026-11-01.parquet"))).mtimeMs;
    await pageview("c", "2026-11-03T11:00:00Z", "/c");
    const second = await refreshAnalytics(conn, connectorId, { dir });
    expect(second.parts).toBe(1);
    expect((await stat(join(dir, connectorId, "pageviews", "2026-11-01.parquet"))).mtimeMs).toBe(
      before,
    );

    const engine = new AnalyticsEngine(dir);
    const rows = await engine.query<{ n: number; pages: string }>(
      connectorId,
      sql`select count(*) as n, string_agg(page_key, ',' order by page_key) as pages from pageviews`,
    );
    expect(rows).toEqual([{ n: 3, pages: "/a,/b,/c" }]);
    // Only the asked days are read.
    const one = await engine.query<{ n: number }>(
      connectorId,
      sql`select count(*) as n from pageviews`,
      {
        ranges: [[new Date("2026-11-03T00:00:00Z"), new Date("2026-11-04T00:00:00Z")]],
      },
    );
    expect(one).toEqual([{ n: 2 }]);
    const joined = await engine.query<{ country: string }>(
      connectorId,
      sql`select vr.country from pageviews p join visitors vr on vr.id = p.visitor_id limit 1`,
    );
    expect(joined).toEqual([{ country: "US" }]);
  });

  it("reads totals months far from the raw days' ranges, and skips only months not named", async () => {
    const [project] = await conn.db.insert(schema.projects).values({ name: "Totals" }).returning();
    const ga4 = await addTestConnector(conn.db, project?.id ?? "", { type: "ga4", name: "G" });
    for (const date of ["2026-03-10", "2026-11-03"])
      await conn.db.insert(schema.totalsDays).values({ connectorId: ga4.id, date, pageviews: 5 });
    await markAllAnalytics(conn, ga4.id);
    expect((await refreshAnalytics(conn, ga4.id, { dir })).status).toBe("done");
    const days = (options: QueryOptions) =>
      new AnalyticsEngine(dir).query<{ n: number }>(
        ga4.id,
        sql`select count(*) as n from totals_days`,
        options,
      );
    // A question over raw and totals days gives its raw days' times only.
    const ranges: [Date, Date][] = [
      [new Date("2026-11-03T00:00:00Z"), new Date("2026-11-04T00:00:00Z")],
    ];
    expect(await days({ ranges })).toEqual([{ n: 2 }]);
    expect(await days({ ranges, months: ["2026-11"] })).toEqual([{ n: 1 }]);
    // The other tests count this file's one website connector.
    await conn.db.delete(schema.connectors).where(eq(schema.connectors.id, ga4.id));
    await rm(join(dir, ga4.id), { recursive: true });
  });

  it("finds copies the worker finished in another folder than the server's", async () => {
    // The folder the worker wrote: nothing missing.
    expect(await checkCopyFolder(conn, dir)).toEqual([]);
    // A server reading another folder (another user, container or database spelling).
    const elsewhere = await mkdtemp(join(tmpdir(), "pragnatics-analytics-elsewhere-"));
    try {
      expect(await checkCopyFolder(conn, elsewhere)).toEqual([connectorId]);
      // While a part waits to be rewritten, the copy may simply be behind: not listed.
      await markAnalytics(conn.db, connectorId, "pageviews", ["2026-11-03"]);
      expect(await checkCopyFolder(conn, elsewhere)).toEqual([]);
      await refreshAnalytics(conn, connectorId, { dir });
      // A copy that is building (or of an older layout) has its folder: not listed.
      await mkdir(join(elsewhere, connectorId));
      expect(await checkCopyFolder(conn, elsewhere)).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("a full rebuild removes files for days that no longer have rows", async () => {
    const stray = join(dir, connectorId, "pageviews", "2026-10-01.parquet");
    await copyFile(join(dir, connectorId, "pageviews", "2026-11-01.parquet"), stray);
    await markAllAnalytics(conn, connectorId);
    await refreshAnalytics(conn, connectorId, { dir });
    expect(await files("pageviews")).toEqual(["2026-11-01.parquet", "2026-11-03.parquet"]);
  });

  it("removes a day's file when its rows are gone, and copies of deleted connectors", async () => {
    await conn.db.execute(sql`delete from pageviews where source_pageview_id = 'a'`);
    await markAnalytics(conn.db, connectorId, "pageviews", ["2026-11-01"]);
    await refreshAnalytics(conn, connectorId, { dir });
    expect(await files("pageviews")).toEqual(["2026-11-03.parquet"]);

    // A folder of the older per-project layout is removed too.
    await mkdir(join(dir, "00000000-0000-4000-8000-000000000001"));
    expect((await refreshAllAnalytics(conn, { dir })).map((r) => r.connectorId)).toEqual([
      connectorId,
    ]);
    expect(await readdir(dir)).toEqual([connectorId]);

    await conn.db.delete(schema.connectors).where(eq(schema.connectors.id, connectorId));
    await refreshAllAnalytics(conn, { dir });
    expect(await readdir(dir)).toEqual([]);
  });
});
