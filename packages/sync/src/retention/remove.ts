// Removes raw rows before the first day kept in batches, and gives emptied partitions' disk space back.

import { analyticsBlock, analyticsDay, markAnalytics } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { type Conn, monthsNow, RETENTION_BATCH, type StillDue } from "./connectors.ts";
import { RAW_LOCK_MS, retentionTestHooks } from "./steps.ts";

// ---------------------------------------------------------------------------
// Removing rows
// ---------------------------------------------------------------------------

/**
 * Removes one batch of a connector's raw rows before `floor` (its first raw
 * day kept). Returns the rows removed, or null (nothing removed) when its
 * projects keep more now than `due` allows.
 */
export async function batch(
  conn: Conn,
  connectorId: string,
  floor: { day: string; at: Date },
  due: StillDue,
) {
  return conn.db.transaction(async (tx) => {
    // Its projects may keep more now (a project linked that keeps every raw
    // row, or a setting changed to keep more months): then nothing is removed.
    // Waits at most RAW_LOCK_MS for a link or a setting change being made.
    await tx.execute(sql.raw(`set local lock_timeout = ${RAW_LOCK_MS}`));
    if (!due(await monthsNow(tx, connectorId, "share"), floor.day)) return null;
    await tx.execute(sql`set local lock_timeout to default`);
    const at = floor.at.toISOString();
    // Events first, with their properties (no connector column of their own).
    // Keyed by the stored times themselves (never through a JavaScript date,
    // which drops microseconds and would miss the row).
    const events = await tx.execute<{ t: string }>(sql`
      with gone as (
        select id, occurred_at from events
        where connector_id = ${connectorId} and occurred_at < ${at}::timestamptz
        order by occurred_at limit ${RETENTION_BATCH}
      ), props as (
        delete from event_properties p using gone
        where p.event_id = gone.id and p.occurred_at = gone.occurred_at
      )
      delete from events e using gone where e.id = gone.id and e.occurred_at = gone.occurred_at
      returning e.occurred_at as t`);
    if (events.length) {
      const days = events.map((e) => analyticsDay(new Date(e.t)));
      await markAnalytics(tx, connectorId, "events", days);
      await markAnalytics(tx, connectorId, "event_properties", days);
    }
    const views = await tx.execute<{ t: string }>(sql`
      with gone as (
        select id, viewed_at from pageviews
        where connector_id = ${connectorId} and viewed_at < ${at}::timestamptz
        order by viewed_at limit ${RETENTION_BATCH})
      delete from pageviews p using gone where p.id = gone.id and p.viewed_at = gone.viewed_at
      returning p.viewed_at as t`);
    if (views.length)
      await markAnalytics(
        tx,
        connectorId,
        "pageviews",
        views.map((v) => analyticsDay(new Date(v.t))),
      );
    // Visits that ended before the cut have no rows left after it.
    const visits = await tx.execute<{ id: string }>(sql`
      with gone as (
        select id from visits
        where connector_id = ${connectorId} and ended_at < ${at}::timestamptz
          and not exists (select 1 from pageviews p where p.visit_id = visits.id)
          and not exists (select 1 from events e where e.visit_id = visits.id)
        order by id limit ${RETENTION_BATCH})
      delete from visits v using gone where v.id = gone.id
      returning v.id::text as id`);
    if (visits.length)
      await markAnalytics(
        tx,
        connectorId,
        "visits",
        visits.map((v) => analyticsBlock(Number(v.id))),
      );
    return { pageviews: views.length, events: events.length, visits: visits.length };
  });
}

/** Emptied partitions smaller than this are left as they are (nothing much to give back). */
export const RECLAIM_MIN_BYTES = 1024 * 1024;

/** The longest giving disk space back takes in one run. */
export const RECLAIM_LIMIT_MS = 120_000;

/**
 * The index build of an emptied partition: the longest it waits for the
 * partition's share lock, and the longest the whole build holds or waits for
 * it. An import writing to that partition waits behind it at most this long.
 */
export const REINDEX_LOCK_MS = 250;
export const REINDEX_MS = 1000;

/**
 * Gives back the disk space of monthly raw partitions (pageviews, events,
 * event_properties; one per UTC month, shared by every connector) that no
 * longer hold any row: removing rows leaves their space in the partition's
 * files (a month of 2,000,000 pageviews kept about 270 MB). An empty
 * partition is vacuumed (its table file shrinks to nothing; vacuum gives up
 * shrinking rather than make a write wait) and its indexes built again (a few
 * KB). Only past months, and only partitions Postgres counts no live rows in
 * (its statistics, so a partition still in use is not read); each is checked
 * empty first. Another connector's import can write to the partition at any
 * moment (a history copy of an old month), so the index build first takes the
 * partition's share lock (waiting REINDEX_LOCK_MS at most), checks again
 * under it that the partition is still empty, and has REINDEX_MS in all: an
 * import never waits behind it longer, and a partition written to meanwhile is
 * left as it is. Vacuum and reindex never remove a row. At most
 * RECLAIM_LIMIT_MS (or the run's time left) in all. A month in which another
 * connector still keeps raw rows gives nothing back until those go too. Never
 * throws: a partition that fails is logged and left.
 */
export async function reclaimPartitions(
  conn: Conn,
  options: { timeLeft?: () => boolean; log?: (m: string) => void } = {},
): Promise<{ partitions: string[]; bytes: number }> {
  const out = { partitions: [] as string[], bytes: 0 };
  const until = Date.now() + RECLAIM_LIMIT_MS;
  const size = async (name: string) =>
    Number(
      (
        await conn.db.execute<{ n: string }>(
          sql`select pg_total_relation_size(to_regclass(${name}))::text as n`,
        )
      )[0]?.n ?? 0,
    );
  let rows: { name: string; bytes: string }[];
  try {
    rows = await conn.db.execute<{ name: string; bytes: string }>(sql`
      select c.relname::text as name, pg_total_relation_size(c.oid)::text as bytes
      from pg_inherits i join pg_class c on c.oid = i.inhrelid
      where i.inhparent in ('pageviews'::regclass, 'events'::regclass, 'event_properties'::regclass)
        and c.relname ~ '_y[0-9]{4}m[0-9]{2}$'
        and to_date(right(c.relname, 8), '"y"YYYY"m"MM') < date_trunc('month', now() at time zone 'UTC')
        and pg_total_relation_size(c.oid) >= ${RECLAIM_MIN_BYTES}
        and coalesce(pg_stat_get_live_tuples(c.oid), 0) = 0
      order by 1`);
  } catch (error) {
    options.log?.(`Emptied raw partitions were not checked (${(error as Error).message})`);
    return out;
  }
  for (const r of rows) {
    if (options.timeLeft && !options.timeLeft()) break;
    if (Date.now() >= until) break;
    // A partition's name from pg_class, matched above: quoted as an identifier.
    const table = `"${r.name.replaceAll('"', '""')}"`;
    // One connection for the partition: vacuum can't run in a transaction,
    // and its time limit is a setting of the connection.
    const db = await conn.db.$client.reserve();
    const empty = async () =>
      (await db.unsafe<{ any: boolean }[]>(`select exists (select 1 from ${table}) as any`))[0]
        ?.any === false;
    try {
      await db.unsafe("set statement_timeout = 5000");
      if (!(await empty())) continue;
      // Never longer than what is left of the run's share (canceling it is safe).
      await db.unsafe(
        `set statement_timeout = ${Math.max(1000, Math.min(until - Date.now(), 60_000))}`,
      );
      await db.unsafe(`vacuum ${table}`);
      await retentionTestHooks.beforeReindex?.(r.name);
      const by = Date.now() + REINDEX_MS;
      const limit = async (lockMs?: number) => {
        const ms = Math.max(1, by - Date.now());
        await db.unsafe(`set local statement_timeout = ${ms}`);
        if (lockMs !== undefined)
          await db.unsafe(`set local lock_timeout = ${Math.min(lockMs, ms)}`);
      };
      let rebuilt = false;
      await db.unsafe("begin");
      try {
        await limit(REINDEX_LOCK_MS);
        // Imports wait from here until the commit: REINDEX_MS at most.
        await db.unsafe(`lock table ${table} in share mode`);
        await limit();
        if (await empty()) {
          await limit(REINDEX_MS);
          await db.unsafe(`reindex table ${table}`);
          rebuilt = true;
        }
        await db.unsafe("commit");
      } catch (error) {
        await db.unsafe("rollback").catch(() => {});
        throw error;
      }
      if (!rebuilt) {
        options.log?.(
          `${r.name}: rows were written to it meanwhile; its indexes are left as they are.`,
        );
        continue;
      }
      const freed = Number(r.bytes) - (await size(r.name));
      out.partitions.push(r.name);
      out.bytes += Math.max(0, freed);
    } catch (error) {
      const cause = (error as Error & { cause?: Error }).cause?.message;
      options.log?.(
        `${r.name}: its space was not given back (${cause ?? (error as Error).message})`,
      );
    } finally {
      await db.unsafe("reset statement_timeout").catch(() => {});
      db.release();
    }
  }
  if (out.partitions.length)
    options.log?.(
      `Gave back ${(out.bytes / 1024 ** 2).toFixed(1)} MB of disk space from ${out.partitions.length} emptied raw partition(s): ${out.partitions.join(", ")}`,
    );
  return out;
}
