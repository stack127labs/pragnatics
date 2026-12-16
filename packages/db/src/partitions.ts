import { sql } from "drizzle-orm";
import type { Database } from "./client.ts";

/** Raw tables that are split into one partition per UTC month. */
export const PARTITIONED_TABLES = ["pageviews", "events", "event_properties"] as const;
export type PartitionedTable = (typeof PARTITIONED_TABLES)[number];

/**
 * In-process cache of UTC YYYY-MM months whose partitions are already known
 * to exist on each top-level `Database` instance. Transactions receive a fresh
 * `tx` object so rolled-back transactions never poison the pool's cache;
 * `resetDatabase` clears the entry via `clearPartitionCache`.
 */
const ensuredByDb = new WeakMap<object, Set<string>>();

/** Clears cached ensured-partition months for a database instance (used by resetDatabase). */
export function clearPartitionCache(db: object) {
  ensuredByDb.delete(db);
}

function monthKeys(from: Date, to: Date): string[] {
  const out: string[] = [];
  let y = from.getUTCFullYear();
  let m = from.getUTCMonth() + 1;
  const ey = to.getUTCFullYear();
  const em = to.getUTCMonth() + 1;
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/**
 * Makes sure every partitioned raw table (pageviews, events, event_properties)
 * has a monthly partition for every month from `from` to `to` (inclusive, UTC).
 * Call this before writing data for a time range, for example at the start of
 * an import window. Safe to call repeatedly.
 *
 * Returns how many new partitions were created.
 */
export async function ensurePartitions(db: Database, from: Date, to: Date): Promise<number> {
  const months = monthKeys(from, to);
  let known = ensuredByDb.get(db);
  if (known && months.length > 0 && months.every((m) => known?.has(m))) return 0;
  const rows = await db.execute<{ created: number }>(
    sql`select pragnatics_ensure_partitions(${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz) as created`,
  );
  if (!known) {
    known = new Set();
    ensuredByDb.set(db, known);
  }
  for (const m of months) known.add(m);
  return Number(rows[0]?.created ?? 0);
}

/** Name of the monthly partition that holds a given time, for example `pageviews_y2026m11`. */
export function partitionName(table: PartitionedTable, at: Date): string {
  const year = at.getUTCFullYear();
  const month = String(at.getUTCMonth() + 1).padStart(2, "0");
  return `${table}_y${year}m${month}`;
}
