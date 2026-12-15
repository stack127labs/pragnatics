// A `late` column (layout.ts) added without a layout bump: files written
// before it lack it and read it as null, their rows marked late_absent;
// files written after it have it.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { connect, literal } from "./duck.ts";
import { LAYOUT_VERSION } from "./layout.ts";
import { AnalyticsEngine } from "./reader.ts";

const ID = "00000000-0000-4000-8000-000000000001";

describe("totals_day_state's in_until", () => {
  it("is null in a file written before it (late_absent), and read from one written after", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pragnatics-late-column-"));
    try {
      const folder = join(dir, ID, "totals_day_state");
      await mkdir(folder, { recursive: true });
      await writeFile(join(dir, ID, "manifest.json"), JSON.stringify({ version: LAYOUT_VERSION }));
      const db = await connect();
      try {
        const base = `'day' as period, 'read:page' as kind, null::boolean as final,
          null::boolean as row_limit, null::boolean as other_rows, null::date as through`;
        await db.run(`copy (select ${base}, date '2026-11-30' as start, true as complete)
          to ${literal(join(folder, "2026-11.parquet"))} (format parquet)`);
        await db.run(`copy (select ${base}, date '2026-12-02' as start, false as complete,
          timestamptz '2026-12-02 07:00:00+00' as in_until)
          to ${literal(join(folder, "2026-12.parquet"))} (format parquet)`);
      } finally {
        db.closeSync();
      }
      const rows = await new AnalyticsEngine(dir).query<{
        day: string;
        until: string | null;
        absent: boolean;
      }>(
        ID,
        sql`select start::varchar as day, epoch_ms(in_until)::varchar as until,
          late_absent as absent from totals_day_state order by 1`,
      );
      expect(rows).toEqual([
        { day: "2026-11-30", until: null, absent: true },
        { day: "2026-12-02", until: String(Date.parse("2026-12-02T07:00:00Z")), absent: false },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps an earlier late column (engagement_ms) when a file only lacks a newer one (is_bot)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pragnatics-late-multi-"));
    try {
      const folder = join(dir, ID, "events");
      await mkdir(folder, { recursive: true });
      await writeFile(join(dir, ID, "manifest.json"), JSON.stringify({ version: LAYOUT_VERSION }));
      const db = await connect();
      try {
        const base = `1::bigint as visit_id, 1::bigint as visitor_id, 'e' as name,
          '/' as page_key, 'example.com' as hostname, false as engagement_only,
          null::boolean as is_key_event, null::double as revenue, null::varchar as currency`;
        // File 1: written before both engagement_ms and is_bot.
        await db.run(`copy (select 1::bigint as id, timestamptz '2026-12-10 00:00:00+00' as occurred_at, ${base})
          to ${literal(join(folder, "2026-12-10.parquet"))} (format parquet)`);
        // File 2: has engagement_ms, lacks is_bot.
        await db.run(`copy (select 2::bigint as id, timestamptz '2026-12-11 00:00:00+00' as occurred_at, ${base},
          15000::bigint as engagement_ms)
          to ${literal(join(folder, "2026-12-11.parquet"))} (format parquet)`);
        // File 3: has both engagement_ms and is_bot.
        await db.run(`copy (select 3::bigint as id, timestamptz '2026-12-12 00:00:00+00' as occurred_at, ${base},
          20000::bigint as engagement_ms, true as is_bot)
          to ${literal(join(folder, "2026-12-12.parquet"))} (format parquet)`);
      } finally {
        db.closeSync();
      }
      const rows = await new AnalyticsEngine(dir).query<{
        id: number;
        ms: number | null;
        bot: boolean | null;
        absent: boolean;
      }>(
        ID,
        sql`select id, engagement_ms as ms, is_bot as bot, late_absent as absent from events order by id`,
      );
      expect(rows).toEqual([
        { id: 1, ms: null, bot: null, absent: true },
        { id: 2, ms: 15000, bot: null, absent: true },
        { id: 3, ms: 20000, bot: true, absent: false },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
