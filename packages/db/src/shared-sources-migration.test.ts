// Migration 0015 (`0015_shared_sources`: shared connectors) on a database with data: applies the
// migrations up to 0014, writes rows the old way (project_id everywhere),
// runs 0015 and later ones, and checks that nothing was lost and every link, primary, key
// and page rule landed where it should.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0014. */
function migrationsUpTo0014() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 14);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const P1 = "00000000-0000-4000-8000-000000000001";
const P2 = "00000000-0000-4000-8000-000000000002";
const P3 = "00000000-0000-4000-8000-000000000003";
const U1 = "00000000-0000-4000-8000-0000000000a1";
const B1 = "00000000-0000-4000-8000-0000000000b1";
const G1 = "00000000-0000-4000-8000-0000000000c1";
const G2 = "00000000-0000-4000-8000-0000000000c2";
const U3 = "00000000-0000-4000-8000-0000000000a3";

const COUNTED = [
  "visitors",
  "visits",
  "pageviews",
  "events",
  "event_properties",
  "bing_daily",
  "bing_pages",
  "github_stars",
  "github_repo_daily",
  "sync_state",
  "sync_runs",
] as const;

describe.skipIf(!url)("migration 0015: shared connectors", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  beforeAll(() => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0014();
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  beforeEach(async () => {
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
  });

  /** Rows the way Pragnatics wrote them before 0015. */
  async function oldData() {
    await db.execute(sql`
      insert into projects (id, name, type, hostnames, lowercase_paths, query_allowlist) values
        (${P1}, 'Site', 'website', '{site.com,www.site.com}', false, '{id}'),
        (${P2}, 'Labs', 'github', '{}', true, '{}'),
        (${P3}, 'Other', 'website', '{other.com}', true, '{}')`);
    await db.execute(sql`
      insert into connectors (id, project_id, type, name, config, secret_encrypted, created_at) values
        (${U1}, ${P1}, 'umami', 'Site Umami',
          '{"baseUrl": "https://Umami.example.com/", "websiteId": "ABC-1"}', 'key-u1', '2026-01-01'),
        (${B1}, ${P1}, 'bing', 'Site Bing', '{"siteUrl": "https://site.com/"}', 'key-b1', '2026-01-02'),
        (${G1}, ${P2}, 'github', 'labs/one', '{"repo": "labs/one", "repoId": 42}', null, '2026-01-03'),
        (${G2}, ${P2}, 'github', 'labs/two', '{"repo": "labs/two", "repoId": 43}', 'key-g2', '2026-01-04'),
        (${U3}, ${P3}, 'umami', 'Other Umami',
          '{"baseUrl": "https://umami.example.com", "websiteId": "abc-3"}', 'key-u3', '2026-01-05')`);
    // Before migration 0051 the function had its old name.
    await db.execute(sql`select trace_ensure_partitions('2026-11-01', '2026-11-30')`);
    await db.execute(sql`
      insert into visitors (project_id, connector_id, source_visitor_id, first_seen_at, last_seen_at)
      values (${P1}, ${U1}, 's1', '2026-11-20T10:00Z', '2026-11-20T10:05Z'),
        (${P1}, ${U1}, 's2', '2026-11-20T11:00Z', '2026-11-20T11:00Z'),
        (${P3}, ${U3}, 's1', '2026-11-20T12:00Z', '2026-11-20T12:00Z')`);
    await db.execute(sql`
      insert into visits (project_id, connector_id, visitor_id, source_visit_id, started_at, ended_at)
      select project_id, connector_id, id, 'v-' || source_visitor_id, first_seen_at, last_seen_at
      from visitors`);
    await db.execute(sql`
      insert into pageviews (viewed_at, project_id, connector_id, visit_id, visitor_id,
        source_pageview_id, url_path, page_key)
      select v.started_at + (n || ' minutes')::interval, v.project_id, v.connector_id, v.id,
        v.visitor_id, v.source_visit_id || '-' || n, '/p' || n, '/p' || n
      from visits v cross join generate_series(0, 2) n`);
    await db.execute(sql`
      insert into events (occurred_at, project_id, connector_id, visit_id, visitor_id,
        source_event_id, name, has_properties)
      select started_at, project_id, connector_id, id, visitor_id, 'e-' || source_visit_id, 'signup', true
      from visits`);
    await db.execute(sql`
      insert into event_properties (event_id, occurred_at, project_id, key, value_type, text_value)
      select id, occurred_at, project_id, 'plan', 'text', 'pro' from events`);
    await db.execute(sql`
      insert into bing_daily (project_id, connector_id, day, clicks, impressions) values
        (${P1}, ${B1}, '2026-11-19', 4, 100), (${P1}, ${B1}, '2026-11-20', 6, 140)`);
    await db.execute(sql`
      insert into bing_pages (project_id, connector_id, week, page, page_key, clicks, impressions)
      values (${P1}, ${B1}, '2026-11-20', 'https://site.com/Blog', '/Blog', 3, 50)`);
    await db.execute(sql`
      insert into github_stars (project_id, connector_id, login, starred_at) values
        (${P2}, ${G1}, 'ana', '2026-10-01'), (${P2}, ${G2}, 'bo', '2026-10-02')`);
    await db.execute(sql`
      insert into github_repo_daily (project_id, connector_id, day, full_name, stars, forks,
        watchers, size, default_branch, archived, has_discussions)
      values (${P2}, ${G1}, '2026-11-20', 'labs/one', 1, 0, 1, 10, 'main', false, false)`);
    await db.execute(sql`
      insert into sync_state (connector_id, stream, cursor) values
        (${U1}, 'data', '2026-11-20T12:00Z'), (${B1}, 'bing_daily', '2026-11-20T00:00Z')`);
    await db.execute(sql`
      insert into sync_runs (connector_id, trigger, status) values
        (${U1}, 'schedule', 'success'), (${G1}, 'schedule', 'success')`);
    // Daily GitHub runs: labs/two's token could not read traffic, then could.
    await db.execute(sql`
      insert into sync_runs (connector_id, trigger, status, started_at, stats) values
        (${G1}, 'schedule', 'success', '2026-11-21', '{"github": {"daily": true}}'),
        (${G2}, 'schedule', 'success', '2026-11-20',
          '{"github": {"daily": true, "noTrafficAccess": true}}'),
        (${G2}, 'schedule', 'success', '2026-11-21', '{"github": {"daily": true}}'),
        (${G2}, 'schedule', 'success', '2026-11-22', '{"github": {"pass": "update"}}')`);
    await db.execute(sql`
      insert into analytics_dirty (project_id, kind, part) values (${P1}, 'pageviews', '2026-11-20')`);
  }

  /** Rows per table and connector (event properties through their events). */
  async function counts() {
    const out: Record<string, Record<string, number>> = {};
    for (const table of COUNTED) {
      const rows = await db.execute<{ connector: string; n: number }>(
        table === "event_properties"
          ? sql`select e.connector_id::text as connector, count(*)::int as n from event_properties p
              join events e on e.id = p.event_id and e.occurred_at = p.occurred_at group by 1`
          : sql`select connector_id::text as connector, count(*)::int as n
              from ${sql.identifier(table)} group by 1`,
      );
      out[table] = Object.fromEntries(rows.map((r) => [r.connector, r.n]));
    }
    return out;
  }

  it("keeps every row, links each connector to its project and moves keys and page rules", async () => {
    await oldData();
    const before = await counts();
    const [stars] = await db.execute<{ n: number }>(
      sql`select sum(stars)::int as n from github_repo_daily`,
    );

    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

    expect(await counts()).toEqual(before);
    expect(before.pageviews).toEqual({ [U1]: 6, [U3]: 3 });
    const [after] = await db.execute<{ n: number }>(
      sql`select sum(stars)::int as n from github_repo_daily`,
    );
    expect(after?.n).toBe(stars?.n);

    const connectors = await db.execute<{
      id: string;
      source_key: string;
      hostnames: string[];
      lowercase_paths: boolean;
      query_allowlist: string[];
      status: string;
    }>(sql`select id::text, source_key, hostnames, lowercase_paths, query_allowlist, status
      from connectors order by created_at`);
    expect(connectors.map((c) => [c.id, c.source_key])).toEqual([
      [U1, "https://umami.example.com|abc-1"],
      [B1, "https://site.com/"],
      [G1, "42"],
      [G2, "43"],
      [U3, "https://umami.example.com|abc-3"],
    ]);
    const rules = (id: string) => {
      const c = connectors.find((x) => x.id === id);
      return [c?.hostnames, c?.lowercase_paths, c?.query_allowlist];
    };
    expect(rules(U1)).toEqual([["site.com", "www.site.com"], false, ["id"]]);
    expect(rules(B1)).toEqual([["site.com", "www.site.com"], false, ["id"]]);
    expect(rules(U3)).toEqual([["other.com"], true, []]);
    expect(connectors.every((c) => c.status === "active")).toBe(true);

    const links = await db.execute<{ project: string; connector: string; primary: boolean }>(sql`
      select project_id::text as project, connector_id::text as connector, is_primary as primary
      from project_connectors order by created_at`);
    expect(links).toEqual([
      { project: P1, connector: U1, primary: true },
      { project: P1, connector: B1, primary: false },
      { project: P2, connector: G1, primary: false },
      { project: P2, connector: G2, primary: false },
      { project: P3, connector: U3, primary: true },
    ]);

    const keys = await db.execute<{ connector: string; project: string; secret: string }>(sql`
      select connector_id::text as connector, project_id::text as project, secret_encrypted as secret
      from connector_credentials order by created_at`);
    expect(keys).toEqual([
      { connector: U1, project: P1, secret: "key-u1" },
      { connector: B1, project: P1, secret: "key-b1" },
      { connector: G2, project: P2, secret: "key-g2" },
      { connector: U3, project: P3, secret: "key-u3" },
    ]);

    // The counting copy is rebuilt by connector, so the old marks are gone.
    const [dirty] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from analytics_dirty`,
    );
    expect(dirty?.n).toBe(0);

    // No project_id is left on a data table, and the old settings are gone.
    const left = await db.execute<{ table_name: string; column_name: string }>(sql`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public' and (
        (column_name = 'project_id' and table_name not in ('project_connectors',
          'connector_credentials', 'page_groups', 'site_pages', 'site_links', 'site_reader_state', 'site_sitemap_files',
          'project_members', 'project_order', 'audit_log', 'ad_oauth_flows'))
        or (table_name = 'connectors' and column_name = 'secret_encrypted')
        or (table_name = 'projects' and column_name in ('hostnames', 'lowercase_paths', 'query_allowlist')))`);
    expect(left).toEqual([]);

    // Removing a project's link removes its key with it.
    await db.execute(
      sql`delete from project_connectors where project_id = ${P1} and connector_id = ${B1}`,
    );
    const [bingKeys] = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from connector_credentials where connector_id = ${B1}`,
    );
    expect(bingKeys?.n).toBe(0);

    // 0016: a GitHub link has traffic access when its project has a key and
    // the repo's latest daily sync could read traffic.
    const traffic = await db.execute<{ connector: string; access: boolean }>(sql`
      select connector_id::text as connector, traffic_access as access
      from project_connectors order by created_at`);
    expect(traffic).toEqual([
      { connector: U1, access: false },
      { connector: G1, access: false },
      { connector: G2, access: true },
      { connector: U3, access: false },
    ]);
  });

  it("stops with a clear message when two connectors read the same Umami website", async () => {
    await db.execute(sql`
      insert into projects (id, name) values (${P1}, 'Site'), (${P3}, 'Other')`);
    await db.execute(sql`
      insert into connectors (project_id, type, name, config) values
        (${P1}, 'umami', 'Site Umami', '{"baseUrl": "https://umami.example.com/", "websiteId": "abc"}'),
        (${P3}, 'umami', 'Other Umami', '{"baseUrl": "https://UMAMI.example.com", "websiteId": "ABC"}')`);
    const failure = await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER }).then(
      () => null,
      (error: { cause?: Error } & Error) => error.cause?.message ?? error.message,
    );
    expect(failure).toMatch(
      /Two connectors share one source: umami source https:\/\/umami\.example\.com\|abc is used by connectors "Site Umami" .* "Other Umami"/,
    );
    // Nothing changed: the migration runs in one transaction.
    const [column] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from information_schema.columns
      where table_name = 'connectors' and column_name = 'project_id'`);
    expect(column?.n).toBe(1);
  });
});
