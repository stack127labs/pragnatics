// How one worker run (apps/worker) shares its time: PRAGNATICS_RUN_MINUTES for the
// work, then the counting copy, inside a hard limit.
//
// 1. The page key re-count goes first, with a fixed share, so a waiting
//    re-count moves on every run however much the connectors have to copy.
// 2. Connector syncs until the run's end, less the share kept for the site
//    reader when a project reads its site (page groups from sitemaps or
//    breadcrumbs), so a long backlog can't take every minute forever.
// 3. The site reader with what is left (at least its share, when the syncs
//    kept to their deadline), at most READER_MAX_MS.

const MINUTE = 60_000;

/** The re-count's share: 3 minutes, at most 30% of the run. */
export const RECOUNT_MAX_MS = 3 * MINUTE;
/** The site reader's share: 4 minutes, at most 30% of the run. */
export const READER_MAX_MS = 4 * MINUTE;
const SHARE = 0.3;

export interface RunPlan {
  /** The page key re-count stops by then. */
  recountUntil: Date;
  /** Connector syncs stop by then. */
  connectorsUntil: Date;
  /** The site reader stops by then, measured when it starts. */
  readerUntil: (now: number) => Date;
  /** The run's own end (the counting copy goes on a little after it). */
  runUntil: Date;
}

/**
 * The deadlines of one worker run started at `startedAt` that may take
 * `runMs`; `readers`: a project reads its site, so the syncs leave it time.
 */
export function planRun(a: { startedAt: number; runMs: number; readers: boolean }): RunPlan {
  const end = a.startedAt + a.runMs;
  const readerShare = a.readers ? Math.min(READER_MAX_MS, a.runMs * SHARE) : 0;
  return {
    recountUntil: new Date(a.startedAt + Math.min(RECOUNT_MAX_MS, a.runMs * SHARE)),
    connectorsUntil: new Date(end - readerShare),
    readerUntil: (now) => new Date(Math.min(end, now + READER_MAX_MS)),
    runUntil: new Date(end),
  };
}
