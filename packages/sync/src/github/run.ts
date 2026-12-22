// One run of a GitHub connector (syncGithub): the lock, the keys, the daily job and the list pass, and the pause when GitHub asks to wait.

import { GithubClient, githubConfig, githubToken, HttpError } from "@pragnatics/connectors";
import { decryptSecret, PragnaticsError } from "@pragnatics/core";
import { assertDatabaseCurrent, type Database, MAINTENANCE_LOCK } from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import { causeChain, connectorKeys, withKeys } from "../credentials.ts";
import { describeError, isPermanentFailure, type SyncOutcome } from "../engine.ts";
import {
  type CommitsHead,
  type Conn,
  type Ctx,
  connectors,
  type GithubSyncOptions,
  MINUTE,
  type OtherKey,
  type SyncRunStats,
  syncRuns,
} from "./context.ts";
import { dailyJob } from "./daily-job.ts";
import { githubDue, passWaiting, tokenWarning } from "./is-due.ts";
import { continuePass } from "./list-pass.ts";

const GITHUB_NOTHING_ELSE =
  "GitHub has no re-import or history copy: the first sync copies the whole history by itself";

function storedHead(config: Record<string, unknown>): CommitsHead | null {
  const h = config.commitsHead as Partial<CommitsHead> | undefined;
  return h && typeof h.branch === "string" && typeof h.sha === "string"
    ? { branch: h.branch, sha: h.sha }
    : null;
}

export async function syncGithub(
  conn: Conn,
  connectorId: string,
  options: GithubSyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy)
    return { status: "skipped", reason: GITHUB_NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

  // One run per connector, and none during a database upgrade (as for Umami and Bing).
  const lockConn = await conn.sql.reserve();
  let maintenanceHeld = false;
  let connectorHeld = false;
  try {
    const [maintenance] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0)) as locked`;
    if (!maintenance?.locked)
      return {
        status: "skipped",
        reason: "database maintenance is in progress; sync will retry after it finishes",
      };
    maintenanceHeld = true;
    await assertDatabaseCurrent(db);
    const [lock] = await lockConn<{ locked: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0)) as locked`;
    if (!lock?.locked)
      return { status: "skipped", reason: "another sync of this connector is running" };
    connectorHeld = true;

    // Ask first: the interrupted run marked below must not count as a fresh failure.
    const due = await githubDue(db, connectorId, now());

    await db
      .update(syncRuns)
      .set({
        status: "failed",
        finishedAt: now(),
        error: "Interrupted: the run stopped before finishing",
      })
      .where(and(eq(syncRuns.connectorId, connectorId), eq(syncRuns.status, "running")));
    const [run] = await db
      .insert(syncRuns)
      .values({ connectorId, trigger: options.trigger })
      .returning({ id: syncRuns.id });
    if (!run) throw new PragnaticsError("Could not create a sync run");
    const stats: Ctx["stats"] = {
      requests: 0,
      rejected: 0,
      more: false,
      github: { rows: 0, pages: 0 },
    };
    // Every client of this run (one per key used), so every call is counted.
    const clients: GithubClient[] = [];
    const newClient = (token: string | null) => {
      const made = (options.createGithubClient ?? ((t) => new GithubClient({ token: t })))(token);
      clients.push(made);
      return made;
    };
    let client: GithubClient | undefined;
    const record = () => {
      stats.requests = clients.reduce((n, c) => n + c.requests, 0);
      if (!client) return;
      stats.github.notModified = client.notModified;
      stats.github.rateRemaining = client.remaining();
      stats.github.tokenExpiresAt = client.tokenExpiresAt?.toISOString() ?? null;
    };
    const finish = async (status: "success" | "partial") => {
      record();
      const warning = tokenWarning(stats.github.tokenExpiresAt ?? null, now());
      if (warning) log(`GitHub: ${warning}`);
      await db
        .update(syncRuns)
        .set({ status, finishedAt: now(), stats })
        .where(eq(syncRuns.id, run.id));
      return { status, runId: run.id, stats };
    };
    if (due.retryAt) {
      stats.propertiesRetryAt = due.retryAt.toISOString();
      stats.more = true;
      return await finish("partial");
    }

    const abort = new AbortController();
    const timer = setTimeout(
      () => abort.abort(new PragnaticsError("Run time limit reached")),
      Math.max(0, options.deadline.getTime() - now().getTime()),
    );
    try {
      const [row] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!row) throw new PragnaticsError(`Connector ${connectorId} not found`);
      const config = githubConfig(row.config);
      // With no key the repo is read without a token (public repos). A
      // refused token is marked and the jobs start again with the next one.
      await withKeys(db, row, options.secretKey, log, async (secret, keyProject, keyStored) => {
        client = newClient(githubToken(secret));
        const otherKeys = async () => {
          const others: OtherKey[] = [];
          for (const key of await connectorKeys(db, connectorId)) {
            if (key.projectId === keyProject) continue;
            try {
              const token = githubToken(decryptSecret(key.secretEncrypted, options.secretKey));
              others.push({
                projectId: key.projectId,
                stored: key.secretEncrypted,
                client: newClient(token),
              });
            } catch (error) {
              log(`GitHub: the key from "${key.project}" cannot be read: ${describeError(error)}`);
            }
          }
          return others;
        };
        const ctx: Ctx = {
          db,
          connectorId,
          config,
          commitsHead: storedHead(row.config),
          client,
          keyProject,
          keyStored,
          otherKeys,
          stats,
          signal: abort.signal,
          timeLeft: () => now() < options.deadline && !abort.signal.aborted,
          now,
          log,
        };

        if (due.daily || options.force) {
          await dailyJob(ctx);
          stats.github.daily = true;
        }
        if (await passWaiting(db, connectorId)) {
          const finished = await continuePass(ctx);
          if (!finished) stats.more = true;
        }
      });
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      record();
      const throttled = await saveCooldown(db, connectorId, error, now(), stats);
      // GitHub asked to wait: what is done is saved, so this is a pause, not a failure.
      if (throttled) {
        stats.more = true;
        return await finish("partial");
      }
      if (abort.signal.aborted && /time limit/i.test(String(abort.signal.reason))) {
        stats.more = true;
        return await finish("partial");
      }
      const message = describeError(error);
      await db
        .update(syncRuns)
        .set({ status: "failed", finishedAt: now(), stats, error: message.slice(0, 1000) })
        .where(eq(syncRuns.id, run.id));
      return {
        status: "failed",
        runId: run.id,
        stats,
        error: message,
        permanent: isPermanentFailure(error),
      };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (connectorHeld)
      await lockConn`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0))`.catch(
        () => {},
      );
    if (maintenanceHeld)
      await lockConn`select pg_advisory_unlock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0))`.catch(
        () => {},
      );
    lockConn.release();
  }
}

/**
 * GitHub asked to wait (a rate limit, Retry-After, or the hourly limit is
 * nearly used): no calls before then, at least a minute. Returns whether this
 * was a "wait" answer.
 */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && e.status === 429,
  );
  if (!throttle) return false;
  const wait = Math.max(MINUTE, throttle.retryAfter ?? MINUTE);
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + wait));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return true;
}
