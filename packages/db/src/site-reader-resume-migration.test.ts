// Migration 0035 (site reader resume) on a database with site reader data:
// applies the migrations up to 0033, writes pages as an older reader stored
// them (read fine, failed with a server error or 429, no answer, an old URL
// skipped, never read), runs the rest, and checks that pages whose last
// read failed start with one failure (so they are tried again) and the
// others with none.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0033. */
function migrationsUpTo0033() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 33);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const P = "00000000-0000-4000-8000-0000000000e1";

describe.skipIf(!url)("migration 0035: site reader resume", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0033();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    await db.execute(sql`insert into projects (id, name) values (${P}, 'Site')`);
    await db.execute(sql`
      insert into site_pages (project_id, page_key, url, read_at, status, in_sitemap) values
        (${P}, '/ok', 'https://example.com/ok', '2026-12-01T00:00:00Z', 200, true),
        (${P}, '/moved', 'https://example.com/moved', '2026-12-01T00:00:00Z', 301, false),
        (${P}, '/blocked', 'https://example.com/blocked', '2026-12-01T00:00:00Z', -1, true),
        (${P}, '/gone', 'https://example.com/gone', '2026-12-01T00:00:00Z', 404, true),
        (${P}, '/down', 'https://example.com/down', '2026-12-01T00:00:00Z', 503, true),
        (${P}, '/busy', 'https://example.com/busy', '2026-12-01T00:00:00Z', 429, true),
        (${P}, '/silent', 'https://example.com/silent', '2026-12-01T00:00:00Z', null, true),
        (${P}, 'other.example.org/x', 'other.example.org/x', '2026-12-01T00:00:00Z', null, false),
        (${P}, '/new', 'https://example.com/new', null, null, true)`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("gives pages whose last read failed one failure, so they are tried again", async () => {
    expect([
      ...(await db.execute(
        sql`select page_key, read_failures from site_pages order by page_key collate "C"`,
      )),
    ]).toEqual([
      { page_key: "/blocked", read_failures: 0 },
      { page_key: "/busy", read_failures: 1 },
      { page_key: "/down", read_failures: 1 },
      { page_key: "/gone", read_failures: 0 },
      { page_key: "/moved", read_failures: 0 },
      { page_key: "/new", read_failures: 0 },
      { page_key: "/ok", read_failures: 0 },
      { page_key: "/silent", read_failures: 1 },
      { page_key: "other.example.org/x", read_failures: 0 },
    ]);
  });
});
