// Migration 0026 (GA4 channels as Pragnatics' channels) on a database with
// data: applies the migrations up to 0025, writes GA4 rows with GA4's channel
// names (as the sync did before), runs 0026, and checks that rows are renamed
// and rows that became one are merged, without touching other connectors.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Database } from "./client.ts";
import { MIGRATIONS_FOLDER } from "./migrate.ts";

const url = process.env.TEST_DATABASE_URL;

/** A copy of the migrations folder that stops after 0025. */
function migrationsUpTo0025() {
  const dir = mkdtempSync(join(tmpdir(), "pragnatics-migrations-"));
  cpSync(MIGRATIONS_FOLDER, dir, { recursive: true });
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((e) => e.idx <= 25);
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  return dir;
}

const G = "00000000-0000-4000-8000-0000000000d1";
/** Another kind of totals connector: its values are not GA4's and stay. */
const O = "00000000-0000-4000-8000-0000000000e1";

describe.skipIf(!url)("migration 0026: GA4 channels as Pragnatics' channels", () => {
  let db: Database;
  let close: () => Promise<void>;
  let oldMigrations: string;

  beforeAll(async () => {
    const conn = createDb(url as string, { max: 2 });
    db = conn.db;
    close = conn.close;
    oldMigrations = migrationsUpTo0025();
    await db.execute(sql`drop schema if exists drizzle cascade`);
    await db.execute(sql`drop schema public cascade`);
    await db.execute(sql`create schema public`);
    await migrate(db, { migrationsFolder: oldMigrations });
    await db.execute(sql`
      insert into connectors (id, type, name, source_key, config) values
        (${G}, 'ga4', 'Site GA4', '1', '{"propertyId": "1", "timeZone": "America/New_York"}'),
        (${O}, 'umami', 'Site Umami', 'u', '{}')`);
    // Traffic: Paid Search and Paid Shopping of the same source, medium and
    // campaign become one Paid row; Organic Search is renamed alone.
    await db.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, channel, utm_source, utm_medium,
        utm_campaign, visits, engaged_visits, visitors, new_visitors, key_events, revenue) values
        (${G}, '2026-11-01', 'traffic', 'Paid Search', 'google', 'cpc', 'brand', 4, 2, 3, 1, 0, 0),
        (${G}, '2026-11-01', 'traffic', 'Paid Shopping', 'google', 'cpc', 'brand', 2, 1, 2, 1, 1, 1.5),
        (${G}, '2026-11-01', 'traffic', 'Organic Search', 'google', 'organic', '(organic)', 7, 4, 5, 4, 1, 2.5),
        (${G}, '2026-11-01', 'traffic', 'Direct', '(direct)', '(none)', '(not set)', 3, 1, 3, 2, 0, 0),
        (${G}, '2026-11-01', 'traffic', '(other)', '(other)', '(other)', '(other)', 1, 1, 1, 1, 0, 0),
        (${O}, '2026-11-01', 'traffic', 'Organic Search', 'google', 'organic', '', 9, 9, 9, 9, 0, 0)`);
    // Page split: Unassigned meets an existing Referral row and Paid Social a
    // new Paid row; Brand New Group (not in the table) becomes Referral too.
    await db.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, path, page_key, channel, country,
        device, pageviews, visits, events) values
        (${G}, '2026-11-02', 'page_split', '/A/', '/a', 'Referral', 'IN', 'mobile', 10, 6, null),
        (${G}, '2026-11-02', 'page_split', '/A/', '/a', 'Unassigned', 'IN', 'mobile', 3, 2, null),
        (${G}, '2026-11-02', 'page_split', '/A/', '/a', 'Brand New Group', 'IN', 'mobile', 1, 1, null),
        (${G}, '2026-11-02', 'page_split', '/A/', '/a', 'AI Assistant', 'IN', 'mobile', 4, 4, null),
        (${G}, '2026-11-02', 'page_split', '/A/', '/a', 'Organic Social', 'US', 'desktop', 5, 5, null),
        (${G}, '2026-11-02', 'page_split', '/A/', '/a', 'Organic Video', 'US', 'desktop', 2, 2, null)`);
    await db.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, path, page_key, visitors, pageviews)
      values (${G}, '2026-11-01', 'page', '/A/', '/a', 5, 9)`);
    // GA4's own users of a channel: one group stays exact, several become unknown.
    await db.execute(sql`
      insert into totals_period_visitors (connector_id, kind, period, start, value, visitors) values
        (${G}, 'channel', 'week', '2026-10-26', 'Organic Search', 40),
        (${G}, 'channel', 'week', '2026-10-26', 'AI Assistant', 6),
        (${G}, 'channel', 'week', '2026-10-26', 'Referral', 9),
        (${G}, 'channel', 'week', '2026-10-26', 'Unassigned', 4),
        (${G}, 'channel', 'week', '2026-10-26', 'Direct', 12),
        (${G}, 'channel', 'month', '2026-11-01', 'Organic Social', 8),
        (${G}, 'channel', 'month', '2026-11-01', 'Referral', 30),
        (${G}, 'site', 'month', '2026-11-01', '', 90),
        (${O}, 'channel', 'month', '2026-11-01', 'Organic Search', 11)`);
    await db.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, through, complete, read_id) values
        (${G}, 'week', '2026-10-26', 'channel', '2026-11-01', true, 'r1'),
        (${G}, 'month', '2026-11-01', 'channel', '2026-11-30', true, 'r2')`);
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  });

  afterAll(async () => {
    rmSync(oldMigrations, { recursive: true, force: true });
    await close?.();
  });

  it("renames traffic rows and merges the ones that became one", async () => {
    const rows = await db.execute(sql`
      select connector_id as c, channel, utm_source, visits, engaged_visits, visitors,
        new_visitors, key_events, revenue
      from totals_breakdowns where kind = 'traffic' order by connector_id, channel collate "C"`);
    expect([...rows]).toEqual([
      expect.objectContaining({ c: G, channel: "(other)", visits: 1, visitors: 1 }),
      expect.objectContaining({ c: G, channel: "Direct", visits: 3, visitors: 3 }),
      expect.objectContaining({ c: G, channel: "Organic search", visits: 7, visitors: 5 }),
      {
        c: G,
        channel: "Paid",
        utm_source: "google",
        visits: 6,
        engaged_visits: 3,
        visitors: null,
        new_visitors: 2,
        key_events: 1,
        revenue: 1.5,
      },
      // Not a GA4 connector: unchanged.
      expect.objectContaining({ c: O, channel: "Organic Search", visits: 9 }),
    ]);
  });

  it("merges page split rows, adding numbers and keeping unknown ones null", async () => {
    const rows = await db.execute(sql`
      select channel, country, page_key, pageviews, visits, events from totals_breakdowns
      where kind = 'page_split' order by channel collate "C", country collate "C"`);
    expect([...rows]).toEqual([
      {
        channel: "AI assistants",
        country: "IN",
        page_key: "/a",
        pageviews: 4,
        visits: 4,
        events: null,
      },
      {
        channel: "Referral",
        country: "IN",
        page_key: "/a",
        pageviews: 14,
        visits: 9,
        events: null,
      },
      { channel: "Social", country: "US", page_key: "/a", pageviews: 7, visits: 7, events: null },
    ]);
    const [page] = await db.execute(sql`
      select visitors, pageviews from totals_breakdowns where kind = 'page'`);
    expect(page).toEqual({ visitors: 5, pageviews: 9 });
  });

  it("keeps week and month users exact for a channel of one group, unknown for several", async () => {
    const rows = await db.execute(sql`
      select connector_id as c, kind, period, start::text, value, visitors
      from totals_period_visitors
      order by connector_id, kind collate "C", period collate "C", value collate "C"`);
    expect([...rows]).toEqual([
      {
        c: G,
        kind: "channel",
        period: "month",
        start: "2026-11-01",
        value: "Referral",
        visitors: 30,
      },
      { c: G, kind: "channel", period: "month", start: "2026-11-01", value: "Social", visitors: 8 },
      {
        c: G,
        kind: "channel",
        period: "week",
        start: "2026-10-26",
        value: "AI assistants",
        visitors: 6,
      },
      { c: G, kind: "channel", period: "week", start: "2026-10-26", value: "Direct", visitors: 12 },
      {
        c: G,
        kind: "channel",
        period: "week",
        start: "2026-10-26",
        value: "Organic search",
        visitors: 40,
      },
      // Referral and Unassigned: their users cannot be added.
      {
        c: G,
        kind: "channel",
        period: "week",
        start: "2026-10-26",
        value: "Referral",
        visitors: null,
      },
      { c: G, kind: "site", period: "month", start: "2026-11-01", value: "", visitors: 90 },
      {
        c: O,
        kind: "channel",
        period: "month",
        start: "2026-11-01",
        value: "Organic Search",
        visitors: 11,
      },
    ]);
    // The reads stay complete and read as far as before.
    const state = await db.execute(sql`
      select period, through::text, complete, read_id from totals_day_state order by period`);
    expect([...state]).toEqual([
      { period: "month", through: "2026-11-30", complete: true, read_id: "r2" },
      { period: "week", through: "2026-11-01", complete: true, read_id: "r1" },
    ]);
  });

  it("marks the changed months for the counting copy", async () => {
    const marks = await db.execute<{ c: string; kind: string; part: string }>(sql`
      select connector_id as c, kind, part from analytics_dirty order by kind, part`);
    expect(marks.map((m) => [m.c, m.kind, m.part])).toEqual([
      [G, "totals_breakdowns", "2026-11"],
      [G, "totals_period_visitors", "2026-10"],
      [G, "totals_period_visitors", "2026-11"],
    ]);
  });
});
