// Decides which connectors are due and runs them. Used by the worker on a
// schedule (every few minutes) and by the CLI.

import { isAdType } from "@pragnatics/connectors";
import { type Database, schema } from "@pragnatics/db";
import { and, desc, eq, ne } from "drizzle-orm";
import { type AdsSyncOptions, adsDue, syncAds } from "./ads.ts";
import { type BingSyncOptions, bingDue, syncBing } from "./bing.ts";
import { dueBy, UMAMI_EVERY_MS, umamiDueAt } from "./due.ts";
import { type SyncOutcome, syncConnector } from "./engine.ts";
import { type Ga4SyncOptions, ga4Due, syncGa4 } from "./ga4.ts";
import { type GithubSyncOptions, githubDue, syncGithub } from "./github.ts";
import { type GscSyncOptions, gscDue, syncGsc } from "./gsc.ts";
import { activeHistoryCopy, runHistoryCopy, saveEstimate } from "./history-copy.ts";

const { connectors, syncRuns } = schema;

const MINUTE = 60_000;

/**
 * The shortest history copy turn worth starting: the copy's 2-minute test
 * turn. A shorter share would end before a turn did anything (copyHistory
 * starts no turn with under 30 seconds left), so with many copies due, only
 * as many run as get this much, and the rest go first next time.
 */
export const MIN_COPY_TURN_MS = 2 * MINUTE;

/**
 * Which background history copies run this time. `due` is longest-waiting
 * first. The copies' fair part of the window (their share of everything due)
 * is split into turns of at least MIN_COPY_TURN_MS; at least one copy always
 * runs. A copy that waits keeps its older last run, so it is first next time:
 * every copy gets its turn in rotation, and regular syncs keep their share.
 */
export function planCopies<T extends { copy?: unknown }>(due: T[], windowMs: number) {
  const copies = due.filter((d) => d.copy);
  const budget = due.length ? (Math.max(0, windowMs) * copies.length) / due.length : 0;
  const perRun = Math.max(1, Math.floor(budget / MIN_COPY_TURN_MS));
  const waiting = new Set(copies.slice(perRun));
  return { run: due.filter((d) => !waiting.has(d)), waiting: [...waiting], perRun };
}

/**
 * When an item's turn ends: an equal share of the time left among the
 * items still to run (time one does not use passes on). `copies` is how many
 * of the `remaining` items (this one included) are history copies. When an
 * equal share is shorter than MIN_COPY_TURN_MS, that much is kept back for
 * each copy still to run, and the regular items share the rest, so a copy
 * planned after many regular syncs still gets its turn (planCopies chose
 * only as many as the window holds). A copy never gets more than is left.
 */
export function turnEnd(
  now: number,
  left: number,
  remaining: number,
  copy: boolean,
  copies = copy ? 1 : 0,
): number {
  const share = left / Math.max(1, remaining);
  if (share >= MIN_COPY_TURN_MS || copies === 0) return now + share;
  if (copy) return now + Math.min(left, MIN_COPY_TURN_MS);
  const kept = Math.min(left, copies * MIN_COPY_TURN_MS);
  return now + (left - kept) / Math.max(1, remaining - copies);
}

export interface DueOptions {
  /** Time between syncs of one connector. Default 15 minutes. */
  intervalMs?: number;
  /** How long a temporary failure (network, server error) may last before it counts as failed. Default 60 minutes. */
  graceMs?: number;
}

export interface ConnectorResult {
  connectorId: string;
  name: string;
  outcome: SyncOutcome | { status: "not-due" };
  /** The run was a background history copy's share (history_copies). */
  historyCopy?: boolean;
  /** True when this result should make the worker exit with an error. */
  alarm: boolean;
}

/** Last finished run and last successful run of a connector. */
async function lastRuns(db: Database, connectorId: string) {
  const runs = await db
    .select({
      status: syncRuns.status,
      finishedAt: syncRuns.finishedAt,
      startedAt: syncRuns.startedAt,
    })
    .from(syncRuns)
    // Re-imports of chosen days do not count: they do not move the regular sync forward.
    .where(and(eq(syncRuns.connectorId, connectorId), ne(syncRuns.trigger, "reimport")))
    .orderBy(desc(syncRuns.startedAt))
    .limit(50);
  const last = runs.find((r) => r.status !== "running");
  const lastSuccess = runs.find((r) => r.status === "success" || r.status === "partial");
  return { last, lastSuccess };
}

/** Whether a connector should sync now. */
export function isDue(
  last: { status: string; finishedAt: Date | null } | undefined,
  now: Date,
  intervalMs: number,
): boolean {
  // More work waiting, or the last run failed: try again on the next tick.
  if (last?.status === "partial" || last?.status === "failed") return true;
  return dueBy(umamiDueAt(last, intervalMs), now);
}

/**
 * Runs every active connector that is due, one after another, until the
 * deadline. Returns one result per active connector, except Pragnatics'
 * own tags (`pragnatics`), which have nothing to sync (one is answered
 * "skipped" when asked for by `connectorId`).
 */
export async function runDueConnectors(
  conn: Parameters<typeof syncConnector>[0],
  options: BingSyncOptions &
    AdsSyncOptions &
    GithubSyncOptions &
    GscSyncOptions &
    Ga4SyncOptions &
    DueOptions & { connectorId?: string },
): Promise<ConnectorResult[]> {
  const now = options.now ?? (() => new Date());
  const intervalMs = options.intervalMs ?? UMAMI_EVERY_MS;
  const graceMs = options.graceMs ?? 60 * MINUTE;
  const rows = await conn.db
    .select({
      id: connectors.id,
      name: connectors.name,
      status: connectors.status,
      type: connectors.type,
    })
    .from(connectors)
    .where(eq(connectors.status, "active"));

  const results: ConnectorResult[] = [];
  const due: {
    row: (typeof rows)[number];
    lastSuccess: Awaited<ReturnType<typeof lastRuns>>["lastSuccess"];
    lastAt: number;
    copy?: Awaited<ReturnType<typeof activeHistoryCopy>>;
  }[] = [];
  for (const row of rows) {
    if (options.connectorId && row.id !== options.connectorId) continue;
    // Pragnatics' own tag has nothing to sync: its hits are written as they
    // arrive. Left out of the run's line; said only when asked for by ID.
    if (row.type === "pragnatics") {
      if (options.connectorId)
        results.push({
          connectorId: row.id,
          name: row.name,
          outcome: {
            status: "skipped",
            reason: "Pragnatics' own tag has no sync: its hits are counted as they arrive",
          },
          alarm: false,
        });
      continue;
    }
    const { last, lastSuccess } = await lastRuns(conn.db, row.id);
    // A history copy asked for from the API is always due: its turns are this connector's sync.
    const copy = row.type === "umami" ? await activeHistoryCopy(conn.db, row.id) : undefined;
    if (copy) {
      due.push({ row, lastSuccess, lastAt: last?.finishedAt?.getTime() ?? 0, copy });
      continue;
    }
    // Bing has its own rhythm: a daily job, and a weekly one after Bing's Friday update.
    // GitHub too: a daily job, and list pages until its current pass is done.
    // Search Console: a daily job, the first copy of 16 months, and a weekly URL inspection.
    // GA4: a daily job, the first copy from the property's first day, and the
    // week and month users per breakdown over the whole history.
    // Ad networks: a daily job (the last 3 days again) and the first copy.
    const dueNow =
      row.type === "bing"
        ? await bingDue(conn.db, row.id, now()).then((d) => d.daily || d.weekly !== null)
        : row.type === "github"
          ? await githubDue(conn.db, row.id, now()).then((d) => d.daily || d.lists)
          : row.type === "gsc"
            ? await gscDue(conn.db, row.id, now()).then((d) => d.daily || d.history || d.weekly)
            : row.type === "ga4"
              ? await ga4Due(conn.db, row.id, now()).then(
                  (d) =>
                    d.daily ||
                    d.history ||
                    d.periods ||
                    d.bigQuery ||
                    d.reread ||
                    // Hours: unless turned off.
                    (options.hours !== false && (d.today || d.hours)),
                )
              : isAdType(row.type)
                ? await adsDue(conn.db, row.id, now()).then((d) => d.daily || d.history || d.reread)
                : isDue(last, now(), intervalMs);
    if (!options.force && !dueNow) {
      results.push({
        connectorId: row.id,
        name: row.name,
        outcome: { status: "not-due" },
        alarm: false,
      });
      continue;
    }
    due.push({ row, lastSuccess, lastAt: last?.finishedAt?.getTime() ?? 0 });
  }

  // Longest-waiting first, and each connector gets a fair share of the time
  // left, so one big history import never starves the others. Time a
  // connector does not use passes on to the next. History copies get turns
  // long enough to do something, in rotation (planCopies).
  due.sort((a, b) => a.lastAt - b.lastAt);
  const { run, waiting, perRun } = planCopies(due, options.deadline.getTime() - now().getTime());
  for (const { row } of waiting)
    results.push({
      connectorId: row.id,
      name: row.name,
      outcome: {
        status: "skipped",
        reason: `history copy waits for its turn (${waiting.length + perRun} copies share the worker, ${perRun} per run; it goes first next run)`,
      },
      historyCopy: true,
      alarm: false,
    });
  for (const [index, { row, lastSuccess, copy }] of run.entries()) {
    const left = options.deadline.getTime() - now().getTime();
    if (left <= 0) break;
    const copiesLeft = run.slice(index).filter((d) => d.copy).length;
    const share = new Date(turnEnd(now().getTime(), left, run.length - index, !!copy, copiesLeft));
    if (copy) {
      const outcome = (await runHistoryCopy(conn, copy, { ...options, deadline: share })) ?? {
        status: "skipped" as const,
        reason: "the history copy ran no turn (stopped, or another sync of this connector ran)",
      };
      const since = lastSuccess?.finishedAt?.getTime() ?? 0;
      const alarm =
        outcome.status === "failed" && (outcome.permanent || now().getTime() - since > graceMs);
      results.push({ connectorId: row.id, name: row.name, outcome, alarm, historyCopy: true });
      continue;
    }
    const outcome =
      row.type === "bing"
        ? await syncBing(conn, row.id, { ...options, deadline: share })
        : row.type === "github"
          ? await syncGithub(conn, row.id, { ...options, deadline: share })
          : row.type === "gsc"
            ? await syncGsc(conn, row.id, { ...options, deadline: share })
            : row.type === "ga4"
              ? await syncGa4(conn, row.id, { ...options, deadline: share })
              : isAdType(row.type)
                ? await syncAds(conn, row.id, { ...options, deadline: share })
                : await syncConnector(conn, row.id, { ...options, deadline: share });
    if (row.type === "umami" && (outcome.status === "success" || outcome.status === "partial")) {
      // Only for showing time left; a failure here must never fail the sync.
      await saveEstimate(conn, row.id, outcome.runId, now()).catch((error) =>
        options.log?.(`Could not save the time-left estimate: ${(error as Error).message}`),
      );
    }
    let alarm = false;
    if (outcome.status === "failed") {
      // Permanent problems fail at once. Temporary ones get a grace period.
      const since = lastSuccess?.finishedAt?.getTime() ?? 0;
      alarm = outcome.permanent || now().getTime() - since > graceMs;
    }
    results.push({ connectorId: row.id, name: row.name, outcome, alarm });
  }
  return results;
}
