import { sql } from "drizzle-orm";
import type { Database } from "./client.ts";

/** Raw tables that are split into one partition per UTC month. */
export const PARTITIONED_TABLES = ["pageviews", "events", "event_properties"] as const;
export type PartitionedTable = (typeof PARTITIONED_TABLES)[number];

/**
 * Makes sure every partitioned raw table (pageviews, events, event_properties)
 * has a monthly partition for every month from `from` to `to` (inclusive, UTC).
 * Call this before writing data for a time range, for example at the start of
 * an import window. Safe to call repeatedly.
 *
 * Returns how many new partitions were created.
 */
export async function ensurePartitions(db: Database, from: Date, to: Date): Promise<number> {
  const rows = await db.execute<{ created: number }>(
    sql`select pragnatics_ensure_partitions(${from.toISOString()}::timestamptz, ${to.toISOString()}::timestamptz) as created`,
  );
  return Number(rows[0]?.created ?? 0);
}

/** Name of the monthly partition that holds a given time, for example `pageviews_y2026m11`. */
export function partitionName(table: PartitionedTable, at: Date): string {
  const year = at.getUTCFullYear();
  const month = String(at.getUTCMonth() + 1).padStart(2, "0");
  return `${table}_y${year}m${month}`;
}
