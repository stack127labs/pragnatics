// Migration 0039 (project settings) adds the wider period and kind checks of
// the totals tables NOT VALID, so the tables are not read under the lock the
// migrations hold until they end; runMigrations validates them right after
// (VALIDATE_AFTER). Applies the migrations before 0039 on tables with rows,
// then runMigrations: the checks end validated, as before, the rows kept,
// and values outside them still refused.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER, runMigrations, VALIDATE_AFTER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops before `tag`. */
function migrationsBefore(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const at = journal.entries.findIndex((e) => e.tag === tag);
  if (at < 0) throw new Error(`migration ${tag} is not in the journal`);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const C = "00000000-0000-4000-8000-0000000000e1";

describe.skipIf(!url)(
  "migration 0039: wider totals checks added without reading the tables",
  () => {
    let db: Database;
    let close: () => Promise<void>;
    let oldMigrations: string;

    beforeAll(async () => {
      const conn = createDb(url as string, { max: 2 });
      db = conn.db;
      close = conn.close;
      oldMigrations = migrationsBefore("0039_project_settings");
      await db.execute(sql`drop schema if exists drizzle cascade`);
      await db.execute(sql`drop schema public cascade`);
      await db.execute(sql`create schema public`);
      await migrate(db, { migrationsFolder: oldMigrations });
      await db.execute(sql`
      insert into connectors (id, type, name, source_key, config)
      values (${C}, 'umami', 'Umami', '1', '{}')`);
      await db.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, path, pageviews)
      values (${C}, '2026-11-01', 'page', '/a', 3), (${C}, '2026-11-01', 'page_split', '/b', 1)`);
      await db.execute(sql`
      insert into totals_period_visitors (connector_id, kind, period, start, visitors)
      values (${C}, 'site', 'week', '2026-11-02', 5), (${C}, 'site', 'month', '2026-11-01', 9)`);
    });

    afterAll(async () => {
      rmSync(oldMigrations, { recursive: true, force: true });
      await close?.();
    });

    const checks = () =>
      db.execute<{ name: string; valid: boolean; def: string }>(sql`
      select conname as name, convalidated as valid, pg_get_constraintdef(oid) as def
      from pg_constraint where conname in ${sql.raw(
        `(${VALIDATE_AFTER.map(([, n]) => `'${n}'`).join(", ")})`,
      )} order by conname`);

    it("adds them NOT VALID in the migration, and validated once runMigrations ends", async () => {
      // The migrations alone (as drizzle runs them): added, not yet validated.
      await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      expect((await checks()).map((c) => [c.name, c.valid])).toEqual([
        ["totals_breakdowns_kind_check", false],
        ["totals_period_visitors_period_check", false],
      ]);
      // runMigrations validates them; running it again changes nothing.
      await runMigrations(db);
      await runMigrations(db);
      const after = await checks();
      expect(after.map((c) => [c.name, c.valid])).toEqual([
        ["totals_breakdowns_kind_check", true],
        ["totals_period_visitors_period_check", true],
      ]);
      expect(after[0]?.def).toContain("'page_month'::text, 'entry_page_month'::text");
      expect(after[1]?.def).toContain("ARRAY['day'::text, 'week'::text, 'month'::text]");
      const [kept] = await db.execute<{ b: number; v: number }>(sql`
      select (select count(*)::int from totals_breakdowns) as b,
        (select count(*)::int from totals_period_visitors) as v`);
      expect(kept).toEqual({ b: 2, v: 2 });
    });

    it("still refuses values outside the checks, and takes the new ones", async () => {
      await db.execute(sql`
      insert into totals_period_visitors (connector_id, kind, period, start, visitors)
      values (${C}, 'site', 'day', '2026-11-03', 1)`);
      await db.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, path, pageviews)
      values (${C}, '2026-11-01', 'page_month', '/a', 3)`);
      await expect(
        db.execute(sql`
        insert into totals_period_visitors (connector_id, kind, period, start, visitors)
        values (${C}, 'site', 'year', '2026-01-01', 1)`),
      ).rejects.toThrow();
      await expect(
        db.execute(sql`
        insert into totals_breakdowns (connector_id, date, kind, path, pageviews)
        values (${C}, '2026-11-01', 'nonsense', '/a', 3)`),
      ).rejects.toThrow();
    });
  },
);
