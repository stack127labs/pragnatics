// Migration 0036 (ad_day_state.pages_limit) on a database with ad days:
// applies the migrations before it, writes capped and whole days as the
// sync stored them, runs the rest, and checks that each capped day gets the
// limit it was read with (the connector's own pageLimit, else the default
// then, 5,000), that other days stay null, and that nothing else changes.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops before 0036_ad_pages_limit. */
function migrationsBefore() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const at = journal.entries.findIndex((e) => e.tag === "0036_ad_pages_limit");
  if (at < 0) throw new Error("migration 0036_ad_pages_limit is not in the journal");
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

/** No pageLimit of its own: the default then. */
const D = "00000000-0000-4000-8000-0000000000e1";
/** Its own pageLimit. */
const O = "00000000-0000-4000-8000-0000000000e2";

describe.skipIf(!url)("migration 0036: the page limit of capped ad days", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;
  const state = async () => [
    ...(await db.execute(sql`
      select connector_id as c, date::text as d, pages, pages_capped as capped,
        pages_cursor as cursor, pages_limit as "limit"
      from ad_day_state order by connector_id, date`)),
  ];

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsBefore();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    await db.execute(sql`
      insert into connectors (id, type, name, source_key, config) values
        (${D}, 'ezoic', 'Ezoic', '1', '{"domainId": "1"}'),
        (${O}, 'adsense', 'AdSense', '2', '{"accountId": "pub-1", "pageLimit": 2000}')`);
    await db.execute(sql`
      insert into ad_day_state (connector_id, date, state, pages, pages_capped, pages_cursor) values
        (${D}, '2026-11-01', 'final', true, true, null),
        (${D}, '2026-11-02', 'final', true, false, null),
        (${D}, '2026-11-03', 'final', false, false, '{"offset":5}'),
        (${O}, '2026-11-01', 'final', true, true, null),
        (${O}, '2026-11-02', 'fresh', false, false, null)`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("gives each capped day the limit it was read with, and only those", async () => {
    expect(await state()).toEqual([
      { c: D, d: "2026-11-01", pages: true, capped: true, cursor: null, limit: 5000 },
      { c: D, d: "2026-11-02", pages: true, capped: false, cursor: null, limit: null },
      { c: D, d: "2026-11-03", pages: false, capped: false, cursor: '{"offset":5}', limit: null },
      { c: O, d: "2026-11-01", pages: true, capped: true, cursor: null, limit: 2000 },
      { c: O, d: "2026-11-02", pages: false, capped: false, cursor: null, limit: null },
    ]);
  });
});
