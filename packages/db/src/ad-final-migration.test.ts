// Migration 0039 on a database with ad days marked final under the old rule
// (every day older than the last 3): days inside the new window (45 days after
// their month's end, AD_FINAL) are fresh again, so the next daily job reads
// their totals again; older final days and fresh days stay as they are.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;
const TAG = "0039_project_settings";

/** A copy of the migrations folder that stops before 0039. */
function migrationsBefore() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const at = journal.entries.findIndex((e) => e.tag === TAG);
  if (at < 0) throw new Error(`migration ${TAG} is not in the journal`);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const C = "00000000-0000-4000-8000-0000000000f1";

describe.skipIf(!url)("migration 0039: ad days final under the old rule are read again", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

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
        (${C}, 'mediavine', 'Mediavine', '1', '{"siteId": "1"}')`);
    // Days relative to the day the migration runs: 5 days ago (final under
    // the old 3-day rule, its revenue still changing), the last day of the
    // month that closed more than 45 days ago, a fresh day.
    await db.execute(sql`
      insert into ad_day_state (connector_id, date, state) values
        (${C}, current_date - 5, 'final'),
        (${C}, (date_trunc('month', current_date - 46) - interval '1 day')::date, 'final'),
        (${C}, current_date - 1, 'fresh')`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("makes days inside the month-close window fresh, and only those", async () => {
    const rows = await db.execute<{ age: number; state: string }>(sql`
      select current_date - date as age, state from ad_day_state where connector_id = ${C}
      order by date desc`);
    expect(rows[0]).toEqual({ age: 1, state: "fresh" });
    expect(rows[1]).toEqual({ age: 5, state: "fresh" });
    expect(rows[2]?.state).toBe("final");
    expect(rows[2]?.age).toBeGreaterThan(46);
  });
});
