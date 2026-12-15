// Migration 0033 (site_sitemap_files) on a database with site reader data:
// applies the migrations up to 0032, writes pages, reader state and a
// sitemap rule as they were stored before, runs the rest, and checks that
// every row stays as it was, the new table starts empty, takes a file's
// read, keeps out unknown statuses and goes with its project.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0032. */
function migrationsUpTo0032() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 32);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const P = "00000000-0000-4000-8000-0000000000d1";
const G = "00000000-0000-4000-8000-0000000000d2";

describe.skipIf(!url)("migration 0033: site sitemap files", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0032();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    await db.execute(sql`insert into projects (id, name) values (${P}, 'Site')`);
    await db.execute(
      sql`insert into page_groups (id, project_id, name) values (${G}, ${P}, 'Articles')`,
    );
    await db.execute(sql`
      insert into page_group_rules (group_id, kind, value) values
        (${G}, 'sitemap', 'sitemaps/articles.xml'),
        (${G}, 'sitemap', 'https://SITE.com/legacy.xml')`);
    await db.execute(sql`
      insert into site_pages (project_id, page_key, url, sitemaps, sitemap_seen_at, in_sitemap)
      values (${P}, '/a', 'https://site.com/a', '{https://site.com/sitemaps/articles.xml}', '2026-12-01T00:00:00Z', true)`);
    await db.execute(sql`
      insert into site_reader_state (project_id, sitemaps_read_at) values (${P}, '2026-12-01T00:00:00Z')`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("keeps every row as it was, and starts with no files", async () => {
    expect([...(await db.execute(sql`select value from page_group_rules order by value`))]).toEqual(
      [{ value: "https://SITE.com/legacy.xml" }, { value: "sitemaps/articles.xml" }],
    );
    expect([
      ...(await db.execute(sql`select page_key, sitemaps, in_sitemap from site_pages`)),
    ]).toEqual([
      { page_key: "/a", sitemaps: ["https://site.com/sitemaps/articles.xml"], in_sitemap: true },
    ]);
    expect([...(await db.execute(sql`select count(*)::int as n from site_reader_state`))]).toEqual([
      { n: 1 },
    ]);
    expect([...(await db.execute(sql`select * from site_sitemap_files`))]).toEqual([]);
  });

  it("takes a file's read, once per address, and only known statuses", async () => {
    const file = "https://site.com/sitemaps/articles.xml";
    await db.execute(sql`
      insert into site_sitemap_files (project_id, url, status, pages, last_attempt_at, last_ok_at)
      values (${P}, ${file}, 'ok', 1, now(), now())`);
    await expect(
      db.execute(sql`
        insert into site_sitemap_files (project_id, url, status, last_attempt_at)
        values (${P}, ${file}, 'partial', now())`),
    ).rejects.toThrow();
    await expect(
      db.execute(sql`
        insert into site_sitemap_files (project_id, url, status, last_attempt_at)
        values (${P}, 'https://site.com/other.xml', 'busy', now())`),
    ).rejects.toThrow();
  });

  it("goes with its project", async () => {
    await db.execute(sql`delete from projects where id = ${P}`);
    expect([...(await db.execute(sql`select * from site_sitemap_files`))]).toEqual([]);
  });
});
