// Migration 0038 (GA4 raw revenue as GA4's totalRevenue) on a database with
// GA4 BigQuery events stored the old way (every event's value as revenue):
// applies the migrations before it, writes such events, runs the rest, and
// checks that only purchase, in-app purchase and ad impression events keep
// their revenue, refunds take it away, other events lose it, other connector
// types keep theirs, and the counting copy's changed days are marked.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops before 0038_ga4_raw_revenue. */
function migrationsBefore() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const at = journal.entries.findIndex((e) => e.tag === "0038_ga4_raw_revenue");
  if (at < 0) throw new Error("migration 0038_ga4_raw_revenue is not in the journal");
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const GA4 = "00000000-0000-4000-8000-0000000000f1";
const UMAMI = "00000000-0000-4000-8000-0000000000f2";

describe.skipIf(!url)("migration 0038: GA4 raw revenue as GA4's totalRevenue", () => {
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
        (${GA4}, 'ga4', 'GA4', '1', '{"propertyId": "1"}'),
        (${UMAMI}, 'umami', 'Umami', '2', '{}')`);
    // Before migration 0051 the function had its old name.
    await db.execute(
      sql`select trace_ensure_partitions('2026-11-01'::timestamptz, '2026-12-31'::timestamptz)`,
    );
    for (const c of [GA4, UMAMI]) {
      await db.execute(sql`
        insert into visitors (connector_id, source_visitor_id, first_seen_at, last_seen_at)
        values (${c}, 'v', '2026-11-26T10:00:00Z', '2026-11-26T10:00:00Z')`);
      await db.execute(sql`
        insert into visits (connector_id, visitor_id, source_visit_id, started_at, ended_at)
        select ${c}, id, 'v:1', '2026-11-26T10:00:00Z', '2026-11-26T10:00:00Z'
        from visitors where connector_id = ${c}`);
    }
    const event = (c: string, id: string, name: string, at: string, revenue: number | null) => sql`
      insert into events (connector_id, visit_id, visitor_id, source_event_id, name, occurred_at, revenue, currency)
      select ${c}, v.id, v.visitor_id, ${id}, ${name}, ${at}::timestamptz, ${revenue},
        ${revenue === null ? null : "USD"}
      from visits v where v.connector_id = ${c}`;
    await db.execute(event(GA4, "1", "purchase", "2026-11-26T10:00:00Z", 40));
    await db.execute(event(GA4, "2", "ad_impression", "2026-11-26T10:00:01Z", 0.25));
    await db.execute(event(GA4, "3", "refund", "2026-11-26T10:00:02Z", 10));
    await db.execute(event(GA4, "4", "generate_lead", "2026-11-27T10:00:03Z", 100));
    await db.execute(event(GA4, "5", "scroll", "2026-11-26T10:00:04Z", null));
    await db.execute(event(GA4, "6", "in_app_purchase", "2026-11-26T10:00:05Z", 5));
    await db.execute(event(GA4, "7", "app_store_refund", "2026-11-26T10:00:06Z", -2));
    await db.execute(event(UMAMI, "8", "generate_lead", "2026-11-26T10:00:07Z", 100));
    await db.execute(sql`delete from analytics_dirty`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("keeps revenue only on GA4's revenue events, makes refunds negative, and marks the days", async () => {
    const rows = await db.execute<{
      c: string;
      name: string;
      revenue: number | null;
      cur: string;
    }>(sql`
      select connector_id as c, name, revenue::float8 as revenue, currency as cur
      from events order by source_event_id`);
    expect(rows.map((r) => [r.c === GA4 ? "ga4" : "umami", r.name, r.revenue, r.cur])).toEqual([
      ["ga4", "purchase", 40, "USD"],
      ["ga4", "ad_impression", 0.25, "USD"],
      ["ga4", "refund", -10, "USD"],
      ["ga4", "generate_lead", null, null],
      ["ga4", "scroll", null, null],
      ["ga4", "in_app_purchase", 5, "USD"],
      ["ga4", "app_store_refund", -2, "USD"],
      // Other connector types are left as they are.
      ["umami", "generate_lead", 100, "USD"],
    ]);
    const dirty = await db.execute<{ c: string; kind: string; part: string }>(sql`
      select connector_id as c, kind, part from analytics_dirty order by part`);
    expect(dirty).toEqual([
      { c: GA4, kind: "events", part: "2026-11-26" },
      { c: GA4, kind: "events", part: "2026-11-27" },
    ]);
  });
});
