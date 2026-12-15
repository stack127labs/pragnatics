// Migration 0029 (ad revenue fixes seen on a live Mediavine account) on a
// database with data: applies the migrations up to 0028, writes ad rows as
// the sync did before (all-zero days before the site joined, a day whose
// pages cover only part of its revenue), runs 0029, and checks that partial
// days are marked and no day row is removed or added (all-zero days stay as
// the network sent them). Then runs 0029 again: nothing changes.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0028. */
function migrationsUpTo0028() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 28);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

/** Mediavine: all-zero days before it joined, then real days. */
const M = "00000000-0000-4000-8000-0000000000a1";
/** AdSense: no zero days before its first day; a capped day. */
const A = "00000000-0000-4000-8000-0000000000a2";
/** A connector with only all-zero days so far. */
const Z = "00000000-0000-4000-8000-0000000000a3";

describe.skipIf(!url)("migration 0029: partial pages, day rows kept", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  const snapshot = async () => ({
    daily: [
      ...(await db.execute(sql`
        select connector_id as c, date::text as d, revenue::text as r from ad_daily
        order by connector_id, date`)),
    ],
    state: [
      ...(await db.execute(sql`
        select connector_id as c, date::text as d, pages, pages_capped as capped,
          pages_partial as partial, pages_cursor as cursor
        from ad_day_state order by connector_id, date`)),
    ],
    pages: (await db.execute<{ n: number }>(sql`select count(*)::int as n from ad_pages`))[0]?.n,
  });

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0028();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    await db.execute(sql`
      insert into connectors (id, type, name, source_key, config) values
        (${M}, 'mediavine', 'MV', '1', '{"siteId": "1"}'),
        (${A}, 'adsense', 'AdSense', '2', '{"accountId": "pub-1"}'),
        (${Z}, 'mediavine', 'New MV', '3', '{"siteId": "3"}')`);
    // Mediavine: 2023-12-05 and 06 all zero (before it joined), real from
    // 2026-03-05, a real zero day after it, a partial day (pages $12.41 of
    // $19.67), a full day, and a day within rounding (1.25 of 1.255).
    await db.execute(sql`
      insert into ad_daily (connector_id, date, currency, revenue, impressions, clicks, pageviews) values
        (${M}, '2023-12-05', 'USD', 0, 0, null, 0),
        (${M}, '2023-12-06', 'USD', 0, 0, null, 0),
        (${M}, '2026-03-05', 'USD', 1.5, 100, null, 50),
        (${M}, '2026-03-06', 'USD', 0, 0, null, 0),
        (${M}, '2026-12-01', 'USD', 19.67, 9000, null, 0),
        (${M}, '2026-12-02', 'USD', 5, 900, null, 0),
        (${M}, '2026-12-03', 'USD', 1.255, 90, null, 0),
        (${A}, '2026-11-01', 'USD', 4, 100, 2, 80),
        (${A}, '2026-11-02', 'USD', 4, 100, 2, 80),
        (${Z}, '2026-11-01', 'USD', 0, 0, null, 0)`);
    await db.execute(sql`
      insert into ad_day_state (connector_id, date, state, pages, pages_capped, pages_cursor) values
        (${M}, '2023-12-04', 'final', true, false, null),
        (${M}, '2023-12-05', 'final', false, false, null),
        (${M}, '2023-12-06', 'final', true, false, null),
        (${M}, '2026-03-05', 'final', true, false, null),
        (${M}, '2026-03-06', 'final', true, false, null),
        (${M}, '2026-12-01', 'final', true, false, null),
        (${M}, '2026-12-02', 'final', true, false, null),
        (${M}, '2026-12-03', 'fresh', true, false, null),
        (${A}, '2026-11-01', 'final', true, true, null),
        (${A}, '2026-11-02', 'final', false, false, 'abc'),
        (${Z}, '2026-11-01', 'fresh', false, false, null)`);
    await db.execute(sql`
      insert into ad_pages (connector_id, date, page, page_key, currency, revenue, impressions, clicks, pageviews) values
        (${M}, '2026-03-05', '/a', '/a', 'USD', 1.5, 100, null, 50),
        (${M}, '2026-12-01', '/a', '/a', 'USD', 10, 5000, null, 0),
        (${M}, '2026-12-01', '/b', '/b', 'USD', 2.41, 1000, null, 0),
        (${M}, '2026-12-02', '/a', '/a', 'USD', 5, 900, null, 0),
        (${M}, '2026-12-03', '/a', '/a', 'USD', 1.25, 90, null, 0),
        (${A}, '2026-11-01', '/a', '/a', 'USD', 1, 10, 0, 10),
        (${A}, '2026-11-02', '/a', '/a', 'USD', 1, 10, 0, 10)`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("keeps every day row and state as stored: all-zero days are not removed", async () => {
    const { daily, state } = await snapshot();
    expect(daily.map((r) => [r.c, r.d, r.r])).toEqual([
      [M, "2023-12-05", "0"],
      [M, "2023-12-06", "0"],
      [M, "2026-03-05", "1.5"],
      [M, "2026-03-06", "0"],
      [M, "2026-12-01", "19.67"],
      [M, "2026-12-02", "5"],
      [M, "2026-12-03", "1.255"],
      [A, "2026-11-01", "4"],
      [A, "2026-11-02", "4"],
      [Z, "2026-11-01", "0"],
    ]);
    // No day row is made up for a day without one (2023-12-04).
    expect(daily.some((r) => r.d === "2023-12-04")).toBe(false);
    const of = (c: string, d: string) => state.find((s) => s.c === c && s.d === d);
    // Pages flags are left as they were.
    expect(of(M, "2023-12-05")).toMatchObject({ pages: false, partial: false });
    expect(of(Z, "2026-11-01")).toMatchObject({ pages: false, partial: false });
    expect(state).toHaveLength(11);
  });

  it("marks days whose pages cover less than their revenue, beyond rounding", async () => {
    const { state, pages } = await snapshot();
    expect(state.filter((s) => s.partial).map((s) => [s.c, s.d])).toEqual([[M, "2026-12-01"]]);
    // Capped and unfinished days are not partial.
    expect(state.find((s) => s.c === A && s.d === "2026-11-01")).toMatchObject({
      capped: true,
      partial: false,
    });
    // (Migration 0031 then clears its place: its pages are read again from the first part.)
    expect(state.find((s) => s.c === A && s.d === "2026-11-02")).toMatchObject({
      pages: false,
      cursor: null,
      partial: false,
    });
    expect(pages).toBe(7);
  });

  it("changes nothing when run again", async () => {
    const before = await snapshot();
    const statements = readFileSync(join(MIGRATIONS_FOLDER, "0029_ad_pages_partial.sql"), "utf8")
      .split("--> statement-breakpoint")
      .map((x) => x.trim())
      .filter(Boolean);
    for (const statement of statements) await db.execute(sql.raw(statement));
    expect(await snapshot()).toEqual(before);
  });
});
