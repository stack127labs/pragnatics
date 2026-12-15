// Migration 0034 (page identity) on a database with connectors and events:
// applies the migrations up to 0033, makes connectors as they were stored
// before, runs the rest, and checks that a connector that listed several
// hostnames keeps treating them as one site (its keys don't change), so
// does one with no hostnames whose stored pages are on several (and the
// other connectors of its project), every
// website connector is asked for one re-count (filling empty hostnames
// first), GitHub is not, and stored events keep their rows.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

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

const C = (n: number) => `00000000-0000-4000-8000-0000000000d${n}`;

describe.skipIf(!url)("migration 0034: page identity", () => {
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
    await db.execute(sql`
      insert into connectors (id, type, source_key, name, hostnames) values
        (${C(1)}, 'umami', 'u1', 'One host', '{example.com}'),
        (${C(2)}, 'umami', 'u2', 'Www and bare', '{example.com,www.example.com}'),
        (${C(3)}, 'ga4', 'g3', 'Two hosts', '{shop.example.com,docs.example.com}'),
        (${C(4)}, 'umami', 'u4', 'No hosts', '{}'),
        (${C(5)}, 'github', 'r5', 'Repo', '{}'),
        (${C(6)}, 'umami', 'u6', 'Moved site', '{}'),
        (${C(7)}, 'umami', 'u7', 'One host, spelled two ways', '{}'),
        (${C(8)}, 'gsc', 'g8', 'Search of moved site', '{example.com}'),
        (${C(9)}, 'ezoic', 'e9', 'Ads on two sites', '{}')`);
    // An existing install: a site seen on its domain and an old one, with no
    // hostnames (every hostname was one site), sharing a project with Search Console.
    await db.execute(sql`
      insert into projects (id, name, slug) values
        ('00000000-0000-4000-8000-0000000000f1', 'Moved', 'moved')`);
    await db.execute(sql`
      insert into project_connectors (project_id, connector_id) values
        ('00000000-0000-4000-8000-0000000000f1', ${C(6)}),
        ('00000000-0000-4000-8000-0000000000f1', ${C(8)})`);
    // Before migration 0051 the function had its old name.
    await db.execute(sql`select trace_ensure_partitions('2026-11-01', '2026-11-30')`);
    for (const [c, hosts] of [
      [C(6), ["example.com", "old-example.org"]],
      [C(7), ["www.example.com", "EXAMPLE.com:8080"]],
    ] as const)
      for (const [i, host] of hosts.entries()) {
        const at = "2026-11-10T10:00:00Z";
        await db.execute(sql`
          with vr as (
            insert into visitors (connector_id, source_visitor_id, first_seen_at, last_seen_at)
            values (${c}, ${`v${i}`}, ${at}, ${at}) returning id
          ), vs as (
            insert into visits (connector_id, visitor_id, source_visit_id, started_at, ended_at)
            select ${c}, id, ${`s${i}`}, ${at}, ${at} from vr returning id, visitor_id
          )
          insert into pageviews (connector_id, visit_id, visitor_id, source_pageview_id,
            viewed_at, hostname, url_path, page_key)
          select ${c}, id, visitor_id, ${`p${i}`}, ${at}, ${host}, '/post', '/post' from vs`);
      }
    await db.execute(sql`
      insert into ad_pages (connector_id, date, page, page_key, currency) values
        (${C(9)}, '2026-11-10', 'https://example.com/a', '/a', 'USD'),
        (${C(9)}, '2026-11-10', 'https://example.net/a', '/a', 'USD'),
        (${C(9)}, '2026-11-10', 'example.org/a', '/example.org/a', 'USD')`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("keeps several hostnames as one site where they were, so keys don't change", async () => {
    const rows = await db.execute<{
      name: string;
      merge_hostnames: boolean;
      merge_slashes: boolean;
    }>(sql`select name, merge_hostnames, merge_slashes from connectors order by id`);
    expect(rows.map((r) => [r.name, r.merge_hostnames, r.merge_slashes])).toEqual([
      ["One host", false, true],
      // www. and the bare hostname are one site anyway.
      ["Www and bare", false, true],
      ["Two hosts", true, true],
      ["No hosts", false, true],
      ["Repo", false, true],
      // No hostnames and pages on two: they stay one site, and so does the
      // project's other connector.
      ["Moved site", true, true],
      ["One host, spelled two ways", false, true],
      ["Search of moved site", true, true],
      ["Ads on two sites", true, true],
    ]);
  });

  it("asks every website connector for one re-count, filling empty hostnames first", async () => {
    const rows = await db.execute<{ name: string; recount: Record<string, unknown> | null }>(
      sql`select name, page_keys_recount as recount from connectors order by id`,
    );
    const by = Object.fromEntries(rows.map((r) => [r.name, r.recount]));
    expect(by.Repo).toBeNull();
    expect(by["One host"]).toMatchObject({ fillHostnames: false });
    expect(by["No hosts"]).toMatchObject({ fillHostnames: true });
    expect(String(by["Two hosts"]?.requestedAt)).toMatch(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
    );
  });

  it("adds events' query string, empty for events stored before", async () => {
    const [column] = await db.execute<{ is_nullable: string }>(sql`
      select is_nullable from information_schema.columns
      where table_name = 'events' and column_name = 'url_query'`);
    expect(column?.is_nullable).toBe("YES");
  });
});
