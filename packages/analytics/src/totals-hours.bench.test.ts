// A measurement, not a check: how big GA4's hours of a large property are
// (Postgres and the counting copy), and how long the counting copy takes to
// follow one write of the today job.
// Runs only with PRAGNATICS_BENCH=1 and a TEST_DATABASE_URL; it empties that database.
//
//   PRAGNATICS_BENCH=1 TEST_DATABASE_URL=postgres:///pragnatics_bench pnpm vitest run packages/analytics/src/totals-hours.bench.test.ts
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTestConnector, createDb, markAnalytics, resetDatabase, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, it } from "vitest";
import { AnalyticsEngine } from "./reader.ts";
import { markAllAnalytics, refreshAnalytics } from "./writer.ts";

const url = process.env.TEST_DATABASE_URL;
const run = !!url && process.env.PRAGNATICS_BENCH === "1";

/**
 * Rows of one property day per kind, for a large site: about 10,000 pages
 * seen a day, each in a few of its hours (the reviewer's estimate: about
 * 100,000 page hour rows a day), and the other kinds in proportion.
 */
const ROWS_A_DAY: Record<string, number> = {
  site: 24,
  page: 100_000,
  entry_page: 30_000,
  traffic: 5_000,
  place: 15_000,
  tech: 3_000,
  event: 1_000,
};
const DAYS = ["2026-11-01", "2026-11-02", "2026-11-03"];

describe.skipIf(!run)("bench: hours of a large GA4 property", () => {
  let conn: ReturnType<typeof createDb>;
  let dir = "";
  let connectorId = "";

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    dir = await mkdtemp(join(tmpdir(), "pragnatics-hours-bench-"));
    await resetDatabase(conn.db);
    const [project] = await conn.db
      .insert(schema.projects)
      .values({ name: "Bench", timeZone: "Asia/Kolkata" })
      .returning();
    const c = await addTestConnector(conn.db, project?.id as string, {
      type: "ga4",
      name: "Bench GA4",
      config: { propertyId: "1", timeZone: "America/New_York" },
      hostnames: ["example.com"],
    });
    connectorId = c.id;
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  /** Inserts a day of hour rows: each value in `hours` hours of the day, `pieces` pieces each. */
  async function day(date: string, pieces: 1 | 2) {
    for (const [kind, rows] of Object.entries(ROWS_A_DAY)) {
      const per = pieces === 2 ? rows * 2 : rows;
      // Each value in every hour (and piece): row i is value i / (24 × pieces).
      const v = sql`(i / ${24 * pieces})::text`;
      const value =
        kind === "page" || kind === "entry_page"
          ? sql`'/blog/' || ${v} || '-a-post-about-something'`
          : sql`''`;
      await conn.db.execute(sql`
        insert into totals_hours (connector_id, date, kind, starts_at, minutes, path, page_key,
          channel, utm_source, utm_medium, utm_campaign, country, region, city, device, browser, os, event,
          visits, engaged_visits, pageviews, events, visit_seconds, engagement_seconds, new_visitors, key_events, revenue)
        select ${connectorId}::uuid, ${date}::date, ${kind},
          ${date}::timestamptz + ((i / ${pieces}) % 24) * interval '1 hour' + (i % ${pieces}) * interval '30 minutes',
          ${pieces === 2 ? 30 : 60},
          ${value}, ${kind === "page" || kind === "entry_page" ? value : sql`null`},
          ${kind === "traffic" ? sql`'Organic Search'` : sql`''`},
          ${kind === "traffic" ? sql`'source-' || ${v}` : sql`''`},
          ${kind === "traffic" ? sql`'organic'` : sql`''`},
          ${kind === "traffic" ? sql`'(organic)'` : sql`''`},
          ${kind === "place" ? sql`'IN'` : sql`''`},
          ${kind === "place" ? sql`'Region ' || ${v}` : sql`''`},
          ${kind === "place" ? sql`'City ' || ${v}` : sql`''`},
          ${kind === "tech" ? sql`'mobile'` : sql`''`},
          ${kind === "tech" ? sql`'Browser ' || ${v}` : sql`''`},
          ${kind === "tech" ? sql`'OS ' || ${v}` : sql`''`},
          ${kind === "event" ? sql`'event_' || ${v}` : sql`''`},
          -- Numbers that vary, as real ones do (constants would compress to nothing).
          (random() * 20)::int, (random() * 10)::int, (random() * 40)::int, (random() * 5)::int,
          random() * 3000, random() * 1500, (random() * 5)::int, (random() * 2)::int, random() * 10
        from generate_series(0, ${per - 1}) i`);
    }
  }

  const relation = async () => {
    const [r] = await conn.db.execute<{ table: number; total: number; rows: number }>(sql`
      select pg_relation_size('totals_hours')::float8 as table,
        pg_total_relation_size('totals_hours')::float8 as total,
        (select count(*) from totals_hours)::float8 as rows`);
    return r as { table: number; total: number; rows: number };
  };

  const filesOf = async () => {
    const folder = join(dir, connectorId, "totals_hours");
    const names = await readdir(folder).catch(() => [] as string[]);
    const sizes = await Promise.all(names.map((n) => stat(join(folder, n)).then((s) => s.size)));
    return { files: names.length, bytes: sizes.reduce((a, b) => a + b, 0) };
  };

  for (const pieces of [1, 2] as const)
    it(`measures rows, bytes and a copy refresh (${pieces} piece(s) an hour)`, async () => {
      await conn.db.execute(sql`truncate totals_hours`);
      await conn.db.execute(sql`delete from analytics_dirty`);
      await rm(join(dir, connectorId), { recursive: true, force: true });
      for (const d of DAYS) await day(d, pieces);
      await conn.db.execute(sql`vacuum analyze totals_hours`);
      const pg = await relation();
      await markAllAnalytics(conn, connectorId);
      let t = performance.now();
      await refreshAnalytics(conn, connectorId, { dir });
      const build = performance.now() - t;
      const copy = await filesOf();
      // The today job rewrites one day: only that day's file is written again.
      await conn.db.execute(sql`delete from analytics_dirty`);
      await markAnalytics(conn.db, connectorId, "totals_hours", [DAYS[1] as string]);
      t = performance.now();
      const one = await refreshAnalytics(conn, connectorId, { dir });
      const refreshDay = performance.now() - t;
      // A query that cuts one day (the reader opens only that day's file).
      const engine = new AnalyticsEngine(dir);
      t = performance.now();
      await engine.query(
        connectorId,
        sql`select kind, sum(pageviews) from totals_hours where date = ${DAYS[1]}::date group by 1`,
        { days: [DAYS[1] as string] },
      );
      const queryDay = performance.now() - t;
      const perDay = pg.rows / DAYS.length;
      console.log(
        JSON.stringify(
          {
            pieces,
            rowsPerDay: perDay,
            postgresBytesPerRow: Math.round(pg.total / pg.rows),
            postgresTableBytesPerRow: Math.round(pg.table / pg.rows),
            postgresMBPerDay: +(pg.total / DAYS.length / 1e6).toFixed(1),
            postgresGBPerYear: +(((pg.total / DAYS.length) * 365) / 1e9).toFixed(2),
            parquetBytesPerRow: +(copy.bytes / pg.rows).toFixed(1),
            parquetMBPerDay: +(copy.bytes / DAYS.length / 1e6).toFixed(2),
            copyBuildMs: Math.round(build),
            refreshOneDayMs: Math.round(refreshDay),
            refreshOneDayParts: one.parts,
            queryOneDayMs: Math.round(queryDay),
          },
          null,
          1,
        ),
      );
    }, 600_000);
});
