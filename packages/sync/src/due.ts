// When a connector's regular sync is due. One rule for the worker (schedule.ts
// and the per-type *Due functions) and for the connector list's `schedule`
// (setup.ts, docs/api.md).

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Umami syncs this often (the worker's default `intervalMs`). */
export const UMAMI_EVERY_MS = 15 * MINUTE;
/** Search Console, Bing, GA4 and GitHub run their daily job once every this long. */
export const DAILY_EVERY_MS = DAY;
/** Search Console, Bing, GA4 and GitHub: after a failed run, wait this long before trying again. */
export const FAILED_RETRY_MS = 15 * MINUTE;

/** A connector's last finished (not running) run. */
export type LastRun = { status: string; finishedAt: Date | null } | undefined;

/** How often a connector type's regular sync runs. */
export const syncEvery = (type: string): "15m" | "1d" => (type === "umami" ? "15m" : "1d");

/**
 * Umami: when the next sync is due, or null when it is due now (never ran).
 * More work waiting (partial) or a failure: due again as soon as it finished.
 */
export function umamiDueAt(last: LastRun, intervalMs = UMAMI_EVERY_MS): Date | null {
  if (!last?.finishedAt) return null;
  if (last.status === "partial" || last.status === "failed") return last.finishedAt;
  return new Date(last.finishedAt.getTime() + intervalMs);
}

/** Search Console, Bing, GA4, GitHub: no run before this, after a failed run. */
export function failedRetryAt(last: LastRun): Date | null {
  if (last?.status !== "failed" || !last.finishedAt) return null;
  return new Date(last.finishedAt.getTime() + FAILED_RETRY_MS);
}

/** Search Console, Bing, GA4, GitHub: when the daily job is due, or null when it never ran. */
export const dailyDueAt = (dailyCursor: Date | null): Date | null =>
  dailyCursor ? new Date(dailyCursor.getTime() + DAILY_EVERY_MS) : null;

/** Whether a due time has come (null: due now). */
export const dueBy = (at: Date | null, now: Date) => !at || at <= now;

/** What `nextSyncAt` needs to know about a connector. */
export interface ScheduleState {
  type: string;
  /** Paused, or a sync or history copy running now: no next time to show. */
  paused: boolean;
  running: boolean;
  /** The service's "slow down until" (the `properties` cursor), if any. */
  cooldownUntil: Date | null;
  /** Last finished run (Umami: not counting re-imports of chosen days). */
  last: LastRun;
  /** The daily job's cursor (Search Console, Bing, GA4, GitHub). */
  dailyCursor: Date | null;
  /** When the connector was added: a never-synced one is due since then. */
  addedAt: Date;
}

/**
 * When the next regular sync is due: the latest of the service's cooldown,
 * a failed run's retry wait, and the regular interval (Umami 15 minutes after
 * the last run, the others a day after the last daily job). May be in the
 * past: then it is due, and the worker runs it on its next tick. Weekly jobs
 * and first copies are not counted. Null when paused or running now.
 */
export function nextSyncAt(s: ScheduleState): Date | null {
  if (s.paused || s.running) return null;
  const due =
    s.type === "umami" ? [umamiDueAt(s.last)] : [failedRetryAt(s.last), dailyDueAt(s.dailyCursor)];
  const times = [...due, s.cooldownUntil].filter((d): d is Date => d !== null);
  // Never ran and nothing to wait for: due since it was added.
  if (!times.length) return s.addedAt;
  return new Date(Math.max(...times.map((d) => d.getTime())));
}
