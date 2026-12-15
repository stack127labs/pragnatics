// Migration 0020 (one analytics model for every connector) on a database with
// data: applies the migrations up to 0019, writes GA4 rows the old way (the
// ga4_* tables) and visits, runs 0020, and checks that every row moved into
// the totals tables with Pragnatics' names and that visits have Pragnatics' engaged rule.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0019. */
function migrationsUpTo0019() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 19);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const P = "00000000-0000-4000-8000-000000000001";
const G = "00000000-0000-4000-8000-0000000000d1";
const U = "00000000-0000-4000-8000-0000000000a1";

describe.skipIf(!url)("migration 0020: one analytics model", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0019();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    // The legacy attribute upgrade had finished, as on every real database.
    await db.execute(
      sql`insert into upgrade_state (step, cursor) values ('visit attributes archived', 0)`,
    );
    await db.execute(sql`insert into projects (id, name) values (${P}, 'Site')`);
    await db.execute(sql`
      insert into connectors (id, type, name, source_key, config) values
        (${G}, 'ga4', 'Site GA4', '1', '{"propertyId": "1", "timeZone": "America/New_York"}'),
        (${U}, 'umami', 'Site Umami', 'u', '{}')`);
    await db.execute(sql`
      insert into ga4_daily (connector_id, date, active_users, new_users, total_users, sessions,
        engaged_sessions, page_views, events, engagement_seconds, avg_session_seconds, bounce_rate,
        key_events, revenue, split_cut, read_at) values
        (${G}, '2026-11-01', 10, 4, 11, 12, 6, 20, 50, 300, 100, 0.5, 1, 2.5, true, '2026-11-20T12:00Z'),
        (${G}, '2026-11-19', 5, 1, 5, 6, 3, 9, 30, 100, null, null, 0, 0, false, '2026-11-20T12:00Z')`);
    await db.execute(sql`
      insert into ga4_users (connector_id, period, start, active_users, total_users) values
        (${G}, 'week', '2026-10-26', 30, 31), (${G}, 'month', '2026-11-01', 90, 91)`);
    await db.execute(sql`
      insert into ga4_period_users (connector_id, kind, period, start, value, medium, page_key, users)
      values (${G}, 'landing', 'week', '2026-10-26', '/a', '', '/a', 7),
        (${G}, 'source_medium', 'month', '2026-11-01', 'google', 'organic', null, 8),
        (${G}, 'event', 'month', '2026-11-01', 'ad_click', '', null, 1),
        (${G}, 'event', 'month', '2026-11-01', 'page_view', '', null, 10)`);
    await db.execute(sql`
      insert into ga4_period_state (connector_id, kind, period, start, through, complete, read_id)
      values (${G}, 'landing', 'week', '2026-10-26', '2026-11-01', true, 'r1')`);
    await db.execute(sql`
      insert into ga4_pages (connector_id, date, page_path, page_key, title, page_views,
        active_users, sessions, engagement_seconds, key_events) values
        (${G}, '2026-11-01', '/A/', '/a', 'A', 15, 8, 9, 1, 1),
        (${G}, '2026-11-01', '(other)', '(other)', null, 1, 1, 1, 0, 0)`);
    await db.execute(sql`
      insert into ga4_landing_pages (connector_id, date, landing_page, page_key, sessions,
        engaged_sessions, active_users, key_events) values (${G}, '2026-11-01', '/a', '/a', 9, 5, 8, 1)`);
    await db.execute(sql`
      insert into ga4_sources (connector_id, date, source, medium, campaign, channel_group, sessions,
        engaged_sessions, active_users, new_users, key_events, revenue)
      values (${G}, '2026-11-01', 'google', 'organic', '(organic)', 'Organic Search', 9, 5, 8, 4, 1, 2.5)`);
    await db.execute(sql`
      insert into ga4_geo (connector_id, date, country, region, city, sessions, active_users, page_views)
      values (${G}, '2026-11-01', 'IN', 'Delhi', 'New Delhi', 7, 6, 12)`);
    await db.execute(sql`
      insert into ga4_tech (connector_id, date, device, browser, os, sessions, active_users, page_views)
      values (${G}, '2026-11-01', 'mobile', 'Chrome', 'Android', 7, 6, 12)`);
    await db.execute(sql`
      insert into ga4_events (connector_id, date, event_name, event_count, total_users, key_events)
      values (${G}, '2026-11-01', 'ad_click', 2, 1, 2), (${G}, '2026-11-01', 'form_start', 6, 2, 0),
        (${G}, '2026-11-01', 'page_view', 20, 10, 0), (${G}, '2026-11-01', 'session_start', 12, 10, 0),
        (${G}, '2026-11-01', 'first_visit', 4, 4, 0), (${G}, '2026-11-01', 'user_engagement', 6, 5, 0)`);
    await db.execute(sql`
      insert into ga4_page_split (connector_id, date, page_path, page_key, channel_group, country,
        device, page_views, sessions, events)
      values (${G}, '2026-11-01', '/A/', '/a', 'Organic Search', 'IN', 'mobile', 10, 6, 20)`);
    await db.execute(sql`
      insert into sync_state (connector_id, stream, cursor) values (${G}, 'ga4_history', '2026-11-20T00:00Z')`);
    await db.execute(sql`
      insert into sync_runs (connector_id, trigger, status, started_at, finished_at) values
        (${G}, 'schedule', 'success', '2026-11-21T00:00Z', '2026-11-21T00:05Z')`);
    // Visits: 2 pages; 1 page for 12 seconds; 1 page and nothing else; 1 page
    // and an event 20 seconds later (summarised before 0020 as 0 seconds).
    // Fixed dates; the migrations only made this month's partitions.
    // Before migration 0051 the function had its old name.
    await db.execute(sql`select trace_ensure_partitions('2026-11-01', '2026-11-30')`);
    await db.execute(sql`
      insert into visitors (connector_id, source_visitor_id, first_seen_at, last_seen_at)
      values (${U}, 's1', '2026-11-20T10:00Z', '2026-11-20T10:00:20Z')`);
    await db.execute(sql`
      insert into visits (connector_id, visitor_id, source_visit_id, started_at, ended_at,
        pageview_count, duration_seconds, bounce_count, is_bounce, summary_updated_at)
      select ${U}, id, v.name, first_seen_at, last_seen_at, v.views, v.seconds, v.bounces, v.bounce, now()
      from visitors, (values ('two', 2, 3, 0, false), ('long', 1, 12, 1, true),
        ('one', 1, 0, 1, true), ('clicked', 1, 0, 0, false)) as v(name, views, seconds, bounces, bounce)`);
    await db.execute(sql`
      insert into pageviews (connector_id, visit_id, visitor_id, viewed_at, source_pageview_id, url_path, page_key)
      select ${U}, v.id, v.visitor_id, '2026-11-20T10:00Z', 'p-' || v.source_visit_id, '/', '/'
      from visits v where v.source_visit_id in ('one', 'clicked')`);
    await db.execute(sql`
      insert into events (connector_id, visit_id, visitor_id, occurred_at, source_event_id, name)
      select ${U}, v.id, v.visitor_id, '2026-11-20T10:00:20Z', 'e1', 'copy_code'
      from visits v where v.source_visit_id = 'clicked'`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("moves every GA4 row into the totals tables with Pragnatics' names, and drops the GA4 tables", async () => {
    const days = await db.execute(sql`
      select date::text, visitors, visits, engaged_visits, pageviews, events, visit_seconds,
        new_visitors, key_events, revenue from totals_days order by date`);
    expect([...days]).toEqual([
      {
        date: "2026-11-01",
        visitors: 10,
        visits: 12,
        engaged_visits: 6,
        pageviews: 20,
        // Custom events only: ad_click and form_start, not GA4's automatic events.
        events: 8,
        visit_seconds: 1200,
        new_visitors: 4,
        key_events: 1,
        revenue: 2.5,
      },
      {
        date: "2026-11-19",
        visitors: 5,
        visits: 6,
        engaged_visits: 3,
        pageviews: 9,
        // No per-name split for this day: unknown, not GA4's count with automatic events.
        events: null,
        visit_seconds: null,
        new_visitors: 1,
        key_events: 0,
        revenue: 0,
      },
    ]);
    const kinds = await db.execute<{ kind: string; n: number }>(
      sql`select kind, count(*)::int as n from totals_breakdowns group by 1 order by 1`,
    );
    expect(kinds.map((k) => [k.kind, k.n])).toEqual([
      ["entry_page", 1],
      ["event", 2],
      ["page", 2],
      ["page_split", 1],
      ["place", 1],
      ["tech", 1],
      ["traffic", 1],
    ]);
    const [traffic] = await db.execute(sql`
      select utm_source, utm_medium, utm_campaign, channel, visits, engaged_visits, visitors,
        new_visitors, revenue, pageviews from totals_breakdowns where kind = 'traffic'`);
    expect(traffic).toEqual({
      utm_source: "google",
      utm_medium: "organic",
      utm_campaign: "(organic)",
      // GA4's name, renamed to Pragnatics' channel by migration 0026.
      channel: "Organic search",
      visits: 9,
      engaged_visits: 5,
      visitors: 8,
      new_visitors: 4,
      revenue: 2.5,
      pageviews: null,
    });
    const events = await db.execute<{ event: string }>(
      sql`select event from totals_breakdowns where kind = 'event' order by event`,
    );
    expect(events.map((e) => e.event)).toEqual(["ad_click", "form_start"]);
    const [split] = await db.execute(
      sql`select pageviews, visits, events from totals_breakdowns where kind = 'page_split'`,
    );
    expect(split).toEqual({ pageviews: 10, visits: 6, events: null });
    const periods = await db.execute(sql`
      select kind, period, start::text, value, value2, page_key, visitors
      from totals_period_visitors order by kind, period`);
    expect([...periods]).toEqual([
      {
        kind: "entry_page",
        period: "week",
        start: "2026-10-26",
        value: "/a",
        value2: "",
        page_key: "/a",
        visitors: 7,
      },
      {
        kind: "event",
        period: "month",
        start: "2026-11-01",
        value: "ad_click",
        value2: "",
        page_key: null,
        visitors: 1,
      },
      {
        kind: "site",
        period: "month",
        start: "2026-11-01",
        value: "",
        value2: "",
        page_key: null,
        visitors: 90,
      },
      {
        kind: "site",
        period: "week",
        start: "2026-10-26",
        value: "",
        value2: "",
        page_key: null,
        visitors: 30,
      },
      {
        kind: "utm_source_medium",
        period: "month",
        start: "2026-11-01",
        value: "google",
        value2: "organic",
        page_key: null,
        visitors: 8,
      },
    ]);
    const state = await db.execute(sql`
      select period, start::text, kind, final, row_limit, other_rows, through::text, complete
      from totals_day_state order by period, start, kind`);
    expect([...state]).toEqual([
      // Read on 20 November (New York): the 1st is final, the 19th not yet.
      {
        period: "day",
        start: "2026-11-01",
        kind: "page",
        final: null,
        row_limit: false,
        other_rows: true,
        through: null,
        complete: null,
      },
      {
        period: "day",
        start: "2026-11-01",
        kind: "page_split",
        final: null,
        row_limit: true,
        other_rows: false,
        through: null,
        complete: null,
      },
      {
        period: "day",
        start: "2026-11-01",
        kind: "site",
        final: true,
        row_limit: false,
        other_rows: false,
        through: null,
        complete: null,
      },
      {
        period: "day",
        start: "2026-11-19",
        kind: "site",
        final: false,
        row_limit: false,
        other_rows: false,
        through: null,
        complete: null,
      },
      {
        period: "week",
        start: "2026-10-26",
        kind: "entry_page",
        final: null,
        row_limit: false,
        other_rows: false,
        through: "2026-11-01",
        complete: true,
      },
    ]);
    const left = await db.execute(sql`
      select tablename from pg_tables where schemaname = 'public'
        and (tablename like 'ga4%' or tablename in ('legacy_visit_attributes', 'upgrade_state'))
        -- A later migration (0038) adds the BigQuery copy's own table.
        and tablename <> 'ga4_export_rows'`);
    expect([...left]).toEqual([]);
    // The finished first copy reads as a finished copy.
    const [run] = await db.execute<{ caught: boolean }>(
      sql`select (stats ->> 'dataCaughtUp')::boolean as caught from sync_runs where connector_id = ${G}`,
    );
    expect(run?.caught).toBe(true);
  });

  it("gives every stored visit Pragnatics' engaged rule, timed to its last activity", async () => {
    const visits = await db.execute<{
      source_visit_id: string;
      duration_seconds: number;
      engaged: boolean;
    }>(sql`select source_visit_id, duration_seconds, engaged from visits order by source_visit_id`);
    expect(visits.map((v) => [v.source_visit_id, v.duration_seconds, v.engaged])).toEqual([
      ["clicked", 20, true],
      ["long", 12, true],
      ["one", 0, false],
      ["two", 3, true],
    ]);
    const columns = await db.execute<{ name: string }>(sql`
      select column_name as name from information_schema.columns
      where table_name = 'visits' and column_name in ('bounce_count', 'is_bounce', 'device', 'engaged')`);
    expect(columns.map((c) => c.name)).toEqual(["engaged"]);
  });
});
