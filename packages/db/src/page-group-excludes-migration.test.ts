// Migration 0032 (page group exclude rules) on a database with rules:
// applies the migrations up to 0031, writes rules as they were stored before
// (no `page` column), runs the rest, and checks that every row stays as it
// was, the same rule still can't be stored twice, an exclude_exact rule's
// spelling can be stored again under another page, and rules as long as a
// rule may be (2,000 characters, more as stored spellings) fit the key.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0031. */
function migrationsUpTo0031() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 31);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const P = "00000000-0000-4000-8000-0000000000c1";
const G = "00000000-0000-4000-8000-0000000000c2";

describe.skipIf(!url)("migration 0032: page group exclude rules", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  const rows = async () => [
    ...(await db.execute(sql`
      select kind, value, page from page_group_rules where group_id = ${G} order by kind, value`)),
  ];

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0031();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    await db.execute(sql`insert into projects (id, name) values (${P}, 'Site')`);
    await db.execute(
      sql`insert into page_groups (id, project_id, name) values (${G}, ${P}, 'Setup')`,
    );
    await db.execute(sql`
      insert into page_group_rules (group_id, kind, value) values
        (${G}, 'starts_with', '/setup'),
        (${G}, 'contains', 'setup'),
        (${G}, 'sitemap', 'sitemaps/setup.xml')`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("keeps every rule as it was", async () => {
    expect(await rows()).toEqual([
      { kind: "contains", value: "setup", page: null },
      { kind: "sitemap", value: "sitemaps/setup.xml", page: null },
      { kind: "starts_with", value: "/setup", page: null },
    ]);
  });

  it("still keeps out a rule stored twice", async () => {
    await expect(
      db.execute(
        sql`insert into page_group_rules (group_id, kind, value) values (${G}, 'starts_with', '/setup')`,
      ),
    ).rejects.toThrow();
    const [skip] = await db.execute<{ n: number }>(sql`
      with added as (
        insert into page_group_rules (group_id, kind, value) values (${G}, 'contains', 'setup')
        on conflict do nothing returning 1)
      select count(*)::int as n from added`);
    expect(skip?.n).toBe(0);
    // The same value as another kind is another rule.
    await db.execute(
      sql`insert into page_group_rules (group_id, kind, value) values (${G}, 'exclude_contains', 'setup')`,
    );
    // An exclude_exact spelling is kept once per page.
    const exact = (page: string, value: string) =>
      db.execute(sql`
        insert into page_group_rules (group_id, kind, value, page) values (${G}, 'exclude_exact', ${value}, ${page})`);
    await exact("/x%2520", "/x%20");
    await exact("/x%20", "/x%20");
    await expect(exact("/x%20", "/x%20")).rejects.toThrow();
  });

  it("stores rules as long as a rule may be", async () => {
    const ascii = `/${"a".repeat(1999)}`;
    const wide = `/${"é".repeat(1999)}`;
    const encoded = encodeURI(wide);
    for (const [kind, value, page] of [
      ["starts_with", ascii, null],
      ["starts_with", wide, null],
      ["exclude_exact", ascii, ascii],
      ["exclude_exact", wide, wide],
      ["exclude_exact", encoded, wide],
    ] as const) {
      const add = () =>
        db.execute(sql`
          insert into page_group_rules (group_id, kind, value, page) values (${G}, ${kind}, ${value}, ${page})`);
      await add();
      await expect(add(), `${kind} ${value.length}`).rejects.toThrow();
    }
  });
});
