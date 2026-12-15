// One caller at a time per network report (Google Ad Manager): an Ad Manager connector keeps one hidden saved report
// whose dates are changed before each run, so the sync and setup (a key
// change, a project linking the connector) must not change it at the same
// time. A PostgreSQL session lock on its own connection, keyed on the
// report's name, held while the report is found or made, changed and run.

import { setTimeout as sleep } from "node:timers/promises";
import type { ReportLock } from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import type { Database } from "@pragnatics/db";

/** The report is in use for longer than the caller can wait. */
export class ReportBusy extends PragnaticsError {
  constructor(message: string) {
    super(message);
    this.name = "ReportBusy";
  }
}

/**
 * A `ReportLock` on this database: waits up to `waitMs` (checking every
 * `stepMs`) for another caller to finish with the report, then fails with
 * `ReportBusy`. The lock is the database's, so it holds across the API and
 * the worker of one installation.
 */
export function reportLock(
  db: Pick<Database, "$client">,
  options: { waitMs: number; stepMs?: number; signal?: AbortSignal },
): ReportLock {
  return async (name, run) => {
    const key = `pragnatics:ad-report:${name}`;
    const conn = await db.$client.reserve();
    try {
      const until = Date.now() + options.waitMs;
      for (;;) {
        const [row] = await conn<{ locked: boolean }[]>`
          select pg_try_advisory_lock(hashtextextended(${key}, 0)) as locked`;
        if (row?.locked) break;
        if (Date.now() >= until)
          throw new ReportBusy(
            "Another Pragnatics check or sync is running this connector's Ad Manager report: try again in a few minutes",
          );
        await sleep(options.stepMs ?? 1000, undefined, { signal: options.signal });
      }
      try {
        return await run();
      } finally {
        await conn`select pg_advisory_unlock(hashtextextended(${key}, 0))`.catch(() => {});
      }
    } finally {
      conn.release();
    }
  };
}
