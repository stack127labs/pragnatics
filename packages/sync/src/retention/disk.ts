// Free disk space, the database's size, and the low-disk warning.
import { statfs } from "node:fs/promises";
import { sql } from "drizzle-orm";
import type { Conn } from "./connectors.ts";
import { retentionHelps } from "./estimate.ts";

// ---------------------------------------------------------------------------
// Disk space
// ---------------------------------------------------------------------------

/** Free space under this share of the disk, or under LOW_DISK_BYTES, is low. */
export const LOW_DISK_SHARE = 0.1;
export const LOW_DISK_BYTES = 5 * 1024 ** 3;

export interface StorageStatus {
  /** The folder checked: the counting copy's (it shares the machine with Postgres in most installs). */
  path: string;
  freeBytes: number | null;
  totalBytes: number | null;
  /** Postgres's own size of this database. */
  databaseBytes: number | null;
  /** Free space is low: a warning to show, with what to do. */
  low: boolean;
  warning: string | null;
}

const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

/**
 * Whether free space is low, and the warning to show. It points to keeping
 * less raw data only when that would free space (`retentionHelps` not false):
 * on a site whose saved totals take about as much as its raw rows, it would not.
 */
export function diskWarning(
  freeBytes: number,
  totalBytes: number,
  retentionHelps: boolean | null = null,
): string | null {
  if (freeBytes >= LOW_DISK_BYTES && freeBytes >= totalBytes * LOW_DISK_SHARE) return null;
  return retentionHelps === false
    ? `Low disk space: ${gb(freeBytes)} free of ${gb(totalBytes)}. Raw data keeps growing: free some space or add disk. Keeping less raw data would not help here: its saved totals would take about as much space as the raw rows.`
    : `Low disk space: ${gb(freeBytes)} free of ${gb(totalBytes)}. Raw data keeps growing: free some space, or set how long projects keep raw data (project settings).`;
}

/**
 * Free space on the disk of `path`, and the database's size. Never throws.
 * With `db`, a low-disk warning checks whether keeping less raw data would help.
 */
export async function storageStatus(
  db: Conn["db"] | null,
  path: string,
  stat: (p: string) => Promise<{ bavail: number; blocks: number; bsize: number }> = statfs,
): Promise<StorageStatus> {
  let freeBytes: number | null = null;
  let totalBytes: number | null = null;
  try {
    const s = await stat(path);
    freeBytes = Number(s.bavail) * Number(s.bsize);
    totalBytes = Number(s.blocks) * Number(s.bsize);
  } catch {
    // The folder isn't there yet: no number.
  }
  let databaseBytes: number | null = null;
  try {
    if (db) {
      const [row] = await db.execute<{ n: string }>(
        sql`select pg_database_size(current_database())::text as n`,
      );
      databaseBytes = row ? Number(row.n) : null;
    }
  } catch {
    // No permission to ask: no number.
  }
  let warning: string | null = null;
  if (freeBytes !== null && totalBytes !== null && diskWarning(freeBytes, totalBytes)) {
    let helps: boolean | null = null;
    try {
      helps = db ? await retentionHelps(db) : null;
    } catch {
      // No estimate: the warning names both ways.
    }
    warning = diskWarning(freeBytes, totalBytes, helps);
  }
  return { path, freeBytes, totalBytes, databaseBytes, low: warning !== null, warning };
}
