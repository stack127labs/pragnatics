// Migration 0031 (ad metric groups, page rows read again in parts) on a
// database with data: applies the migrations up to 0030, writes a day whose
// pages were being read in parts as the sync did before (its first part
// already in ad_pages, the network's place in pages_cursor), runs the rest,
// and checks that the place is cleared (so the day is read again from the
// first part: going on would swap in only the later parts) and no page row
// or other day state changes. Then runs 0031's UPDATE again: nothing changes.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0030. */
function migrationsUpTo0030() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 30);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const M = "00000000-0000-4000-8000-0000000000b1";

describe.skipIf(!url)("migration 0031: unfinished page reads start again", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  const snapshot = async () => ({
    state: [
      ...(await db.execute(sql`
        select date::text as d, pages, pages_capped as capped, pages_partial as partial,
          pages_cursor as cursor, metrics_version as v, pages_metrics_version as pv
        from ad_day_state order by date`)),
    ],
    pages: [
      ...(await db.execute(sql`
        select date::text as d, page, revenue::text as r from ad_pages order by date, page`)),
    ],
  });

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0030();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    await db.execute(sql`
      insert into connectors (id, type, name, source_key, config) values
        (${M}, 'mediavine', 'MV', '1', '{"siteId": "1"}')`);
    // 2026-12-01 read in full; 2026-12-02 stopped after its first part (/a, $2).
    await db.execute(sql`
      insert into ad_day_state (connector_id, date, state, pages, pages_cursor) values
        (${M}, '2026-12-01', 'final', true, null),
        (${M}, '2026-12-02', 'final', false, '1000')`);
    await db.execute(sql`
      insert into ad_pages (connector_id, date, page, page_key, currency, revenue, impressions, clicks, pageviews) values
        (${M}, '2026-12-01', '/a', '/a', 'USD', 1, 10, null, 5),
        (${M}, '2026-12-02', '/a', '/a', 'USD', 2, 10, null, 5)`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("clears the place of a day whose pages were being read in parts, keeping its rows", async () => {
    const { state, pages } = await snapshot();
    expect(state).toEqual([
      { d: "2026-12-01", pages: true, capped: false, partial: false, cursor: null, v: 0, pv: 0 },
      { d: "2026-12-02", pages: false, capped: false, partial: false, cursor: null, v: 0, pv: 0 },
    ]);
    expect(pages).toEqual([
      { d: "2026-12-01", page: "/a", r: "1" },
      { d: "2026-12-02", page: "/a", r: "2" },
    ]);
    const [next] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from ad_pages_next`,
    );
    expect(next?.n).toBe(0);
  });

  it("changes nothing when its update runs again", async () => {
    const before = await snapshot();
    const update = readFileSync(join(MIGRATIONS_FOLDER, "0031_ad_metric_groups.sql"), "utf8")
      .split("--> statement-breakpoint")
      .map((x) => x.trim())
      .filter((x) => x.startsWith("UPDATE"));
    expect(update).toHaveLength(1);
    for (const statement of update) await db.execute(sql.raw(statement));
    expect(await snapshot()).toEqual(before);
  });
});
