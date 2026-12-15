// GitHub sync.
//
// The worker (every 5 minutes) asks `githubDue` whether a GitHub
// connector has work, then runs `syncGithub`:
//
// - Daily job: repo numbers, languages, traffic (views, clones, referrers,
//   pages), contributors and releases. Snapshots get a new row only when
//   something changed. Traffic rewrites GitHub's whole 14-day window, because
//   today's numbers grow until midnight UTC.
// - Lists (stars, forks, commits, issues and PRs, Actions runs, discussions):
//   the first pass copies the full history; after that each daily job starts a
//   pass that reads only what is new. Commits follow the default branch's
//   head (config.commitsHead): when it moved, the commits reachable from the
//   new head but not the last one are read (GitHub's compare), so old commits
//   merged today are not missed, and a switch to another default branch reads
//   what the new branch adds. When the last head is gone (a force push), the
//   branch is read whole again; without a known head (an install from
//   before heads were kept), the branch is read whole once from its head.
//   A compare that ends short of its total (GitHub lists a limited number)
//   reads the branch whole from its head, and the head is kept only once its
//   commit is stored. The place in each list is saved after
//   every page, so a stop, the time limit or GitHub's hourly limit only pauses
//   the pass.
// - Calls stop before GitHub's hourly limit (counted per token), and a rate
//   limit or Retry-After becomes a pause until the time GitHub gives.
// - Same run bookkeeping as Bing: one run per connector (advisory lock), a
//   `sync_runs` row per run.

import {
  GithubClient,
  type GithubConfig,
  type GithubPopularRow,
  type GithubReject,
  type GithubRelease,
  type GithubRepo,
  githubConfig,
  githubToken,
  HttpError,
  stableJson,
} from "@pragnatics/connectors";
import { decryptSecret, PragnaticsError } from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type createDb,
  type Database,
  MAINTENANCE_LOCK,
  schema,
  setTrafficAccess,
} from "@pragnatics/db";
import { and, desc, eq, inArray, like, max, min, notInArray, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { same, setCursor, storableRaw, upsert } from "./bing.ts";
import { causeChain, connectorKeys, KeyRefused, withKeys } from "./credentials.ts";
import { dailyDueAt, dueBy, failedRetryAt } from "./due.ts";
import { describeError, isPermanentFailure, type SyncOptions, type SyncOutcome } from "./engine.ts";

const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  syncWindowWork,
  githubRepoDaily,
  githubLanguages,
  githubStars,
  githubForks,
  githubReleases,
  githubReleaseAssets,
  githubTraffic,
  githubPopular,
  githubCommits,
  githubIssues,
  githubContributors,
  githubRuns,
  githubDiscussions,
  githubCodeFrequency,
} = schema;

type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
type SyncRunStats = schema.SyncRunStats;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Warn this long before the token expires. */
export const TOKEN_WARNING_MS = 7 * DAY;
/** GitHub lists at most 500 contributors (5 pages). */
const MAX_CONTRIBUTOR_PAGES = 5;
const WORK_SCOPE = "github";
const ETAG_SCOPE = "github-etag";
const RELEASES_SCOPE = "github-releases";
const ENRICH_SCOPE = "github-enrich";
const GITHUB_NOTHING_ELSE =
  "GitHub has no re-import or history copy: the first sync copies the whole history by itself";

export const GITHUB_LISTS = ["stars", "forks", "commits", "issues", "runs", "discussions"] as const;
export type GithubList = (typeof GITHUB_LISTS)[number];

export interface GithubSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the GitHub client. Tests point it at a local server. */
  createGithubClient?: (token: string | null) => GithubClient;
}

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface GithubDue {
  daily: boolean;
  /** A pass over the lists is waiting to continue. */
  lists: boolean;
  /** GitHub asked to wait (or the hourly limit is reached): no calls before this time. */
  retryAt: Date | null;
}

async function cursors(db: Database, connectorId: string) {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  return (stream: schema.SyncStream) => rows.find((r) => r.stream === stream)?.cursor ?? null;
}

const workLane = (connectorId: string) =>
  and(eq(syncWindowWork.connectorId, connectorId), eq(syncWindowWork.scope, WORK_SCOPE));

async function passWaiting(db: Database, connectorId: string) {
  return (await db.$count(syncWindowWork, workLane(connectorId))) > 0;
}

/** What a GitHub connector has to do now. */
export async function githubDue(db: Database, connectorId: string, now: Date): Promise<GithubDue> {
  const cursor = await cursors(db, connectorId);
  const cooldown = cursor("properties");
  if (cooldown && cooldown > now) return { daily: false, lists: false, retryAt: cooldown };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now)) return { daily: false, lists: false, retryAt: null };
  const daily = cursor("github_daily");
  return {
    daily: dueBy(dailyDueAt(daily), now),
    lists: await passWaiting(db, connectorId),
    retryAt: null,
  };
}

/** One line about a GitHub run, for the worker log and the CLI. */
export function githubSummary(stats: SyncRunStats, now = new Date()): string {
  const g = stats.github ?? {};
  const parts = [g.daily ? "daily job done" : "daily job not due", `${g.rows ?? 0} rows written`];
  if (g.pass)
    parts.push(
      g.passFinished
        ? `${g.pass === "history" ? "full history copied" : "new items read"}`
        : `${g.pass === "history" ? "history copy" : "new items"}: ${g.pages ?? 0} pages read, waiting: ${(g.listsLeft ?? []).join(", ") || "-"}`,
    );
  parts.push(`${stats.requests ?? 0} requests`);
  if (g.notModified) parts.push(`${g.notModified} not changed`);
  if (g.rateRemaining !== undefined && g.rateRemaining !== null)
    parts.push(`${g.rateRemaining} calls left this hour`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  for (const s of g.skipped ?? []) parts.push(s);
  const warning = tokenWarning(g.tokenExpiresAt ?? null, now);
  if (warning) parts.push(warning);
  if (stats.propertiesRetryAt) parts.push(`GitHub asked to wait until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}

/** "token expires on …" from a week before, "token expired on …" after. */
export function tokenWarning(expiresAt: string | null, now: Date): string | null {
  if (!expiresAt) return null;
  const at = new Date(expiresAt);
  const left = at.getTime() - now.getTime();
  if (left > TOKEN_WARNING_MS) return null;
  const day = at.toISOString().slice(0, 10);
  return left <= 0
    ? `token expired on ${day}: make a new one and run pnpm cli connector set-github`
    : `token expires on ${day}: make a new one and run pnpm cli connector set-github`;
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

/** Another project's key, with its own client. */
interface OtherKey {
  projectId: string;
  /** The key as saved (encrypted), to check it is still current when writing its access. */
  stored: string;
  client: GithubClient;
}

/** The default branch's head the commits were last read to (config.commitsHead). */
interface CommitsHead {
  branch: string;
  sha: string;
}

function storedHead(config: Record<string, unknown>): CommitsHead | null {
  const h = config.commitsHead as Partial<CommitsHead> | undefined;
  return h && typeof h.branch === "string" && typeof h.sha === "string"
    ? { branch: h.branch, sha: h.sha }
    : null;
}

/** Keeps the head the commits are read to, in the given transaction. */
async function saveHead(tx: Tx, ctx: Ctx, head: CommitsHead) {
  await tx
    .update(connectors)
    .set({ config: sql`${connectors.config} || ${JSON.stringify({ commitsHead: head })}::jsonb` })
    .where(eq(connectors.id, ctx.connectorId));
  ctx.commitsHead = head;
}

interface Ctx {
  db: Database;
  connectorId: string;
  config: GithubConfig;
  /** The default branch's head the commits were last read to, when known. */
  commitsHead: CommitsHead | null;
  client: GithubClient;
  /** The project whose key `client` uses; null without a key (public repo). */
  keyProject: string | null;
  /** This run's key as saved (encrypted); null without a key. */
  keyStored: string | null;
  /** The connector's other keys, for traffic (which not every key can read). */
  otherKeys: () => Promise<OtherKey[]>;
  stats: SyncRunStats & { github: NonNullable<SyncRunStats["github"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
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

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

const today = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);
const base = (ctx: Ctx) => ({ connectorId: ctx.connectorId });
const byConnector = <T extends { connectorId: PgColumn }>(ctx: Ctx, t: T) =>
  eq(t.connectorId, ctx.connectorId);
const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.github.rows = (ctx.stats.github.rows ?? 0) + rows;
};
const skip = (ctx: Ctx, reason: string) => {
  ctx.stats.github.skipped = [...new Set([...(ctx.stats.github.skipped ?? []), reason])];
};

/** Sets rows GitHub sent that Pragnatics could not read aside (`pnpm cli rejects`). */
async function saveRejects(tx: Tx, ctx: Ctx, rejected: GithubReject[]) {
  if (rejected.length === 0) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + rejected.length;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId: ctx.connectorId,
          kind: "github" as const,
          sourceId: r.sourceId.replaceAll("\u0000", "").slice(0, 500),
          reason: r.reason.replaceAll("\u0000", "").slice(0, 500),
          raw: storableRaw(r.raw),
        })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: { reason: sql`excluded.reason`, raw: sql`excluded.raw`, lastSeenAt: sql`now()` },
      });
}

async function loadWork<T>(ctx: Ctx, scope: string, key: string): Promise<T | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(
      and(
        eq(syncWindowWork.connectorId, ctx.connectorId),
        eq(syncWindowWork.scope, scope),
        eq(syncWindowWork.key, key),
      ),
    );
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

async function saveWork(tx: Tx, ctx: Ctx, scope: string, key: string, value: unknown) {
  const encoded = { encoded: JSON.stringify(value) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope, key, value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

async function dropWork(tx: Tx, ctx: Ctx, key: string) {
  await tx
    .delete(syncWindowWork)
    .where(and(workLane(ctx.connectorId), eq(syncWindowWork.key, key)));
}

/** A 403 or 404 that means "you may not read this" (not a rate limit). */
const isRefusal = (error: unknown) =>
  error instanceof HttpError && (error.status === 403 || error.status === 404);
/** This token may not read it: refused, or the token is revoked (401). */
const noAccess = (error: unknown) =>
  isRefusal(error) || (error instanceof HttpError && error.status === 401);

// ---------------------------------------------------------------------------
// Daily job: snapshots, traffic, contributors, releases
// ---------------------------------------------------------------------------

const REPO_FIELDS = [
  "fullName",
  "stars",
  "forks",
  "watchers",
  "size",
  "defaultBranch",
  "topics",
  "archived",
  "hasDiscussions",
  "pushedAt",
  "repoCreatedAt",
  "license",
];

async function dailyJob(ctx: Ctx) {
  const { client, signal, db } = ctx;
  const { repoId } = ctx.config;
  const etag = (key: string) => loadWork<string>(ctx, ETAG_SCOPE, key);
  const keepEtag = (tx: Tx, key: string, value: string | null) =>
    value && client.hasToken ? saveWork(tx, ctx, ETAG_SCOPE, key, value) : Promise.resolve();

  // The repo. Its new name (after a rename or move) is saved in the settings.
  // GitHub answers 404 when a token lost access to a private repo: that key
  // is refused, so the sync tries the next one.
  // Bypass the cached ETag at most once when an older snapshot predates migration 0054.
  const previousRepo = await latestRepo(ctx);
  const repoMetaDone = (await loadWork<boolean>(ctx, ENRICH_SCOPE, "repo-meta")) === true;
  const needRepoMeta =
    !repoMetaDone && previousRepo !== undefined && previousRepo.repoCreatedAt === null;
  const repoEtag = needRepoMeta ? undefined : await etag("repo");
  const repo = await client.repo(repoId, repoEtag, signal).catch((error: unknown) => {
    if (client.hasToken && error instanceof HttpError && error.status === 404)
      throw new KeyRefused(`${describeError(error)} (this token cannot see the repo)`, error);
    throw error;
  });
  if (repo.repo) {
    const r = repo.repo;
    await db.transaction(async (tx) => {
      await snapshotRepo(tx, ctx, r);
      if (r.fullName !== ctx.config.repo) {
        ctx.log(`GitHub: ${ctx.config.repo} is now ${r.fullName}`);
        ctx.config = { ...ctx.config, repo: r.fullName };
        await tx
          .update(connectors)
          // Merged: the connector's other fields (commitsHead) stay.
          .set({
            config: sql`${connectors.config} || ${JSON.stringify({ repo: r.fullName })}::jsonb`,
            updatedAt: new Date(),
          })
          .where(eq(connectors.id, ctx.connectorId));
      }
      if (!repoMetaDone) await saveWork(tx, ctx, ENRICH_SCOPE, "repo-meta", true);
      await keepEtag(tx, "repo", repo.etag);
    });
  }

  const languages = await client.languages(repoId, await etag("languages"), signal);
  if (languages.languages) {
    const bytes = languages.languages;
    await db.transaction(async (tx) => {
      const [old] = await tx
        .select({ bytes: githubLanguages.bytes })
        .from(githubLanguages)
        .where(byConnector(ctx, githubLanguages))
        .orderBy(desc(githubLanguages.day))
        .limit(1);
      if (!old || stableJson(old.bytes) !== stableJson(bytes))
        counted(
          ctx,
          await upsert(
            tx,
            githubLanguages,
            [githubLanguages.connectorId, githubLanguages.day],
            [{ ...base(ctx), day: today(ctx), bytes }],
          ),
        );
      await keepEtag(tx, "languages", languages.etag);
    });
  }

  await codeFrequencyJob(ctx, etag, keepEtag);
  await trafficJob(ctx, etag, keepEtag);
  await contributorsJob(ctx);
  await releasesJob(ctx);
  await startPass(ctx);
  await setCursor(db, ctx.connectorId, "github_daily", ctx.now());
  ctx.log(`GitHub daily: ${ctx.config.repo} done`);
}

async function snapshotRepo(tx: Tx, ctx: Ctx, r: GithubRepo) {
  const row = {
    ...base(ctx),
    day: today(ctx),
    fullName: r.fullName,
    stars: r.stars,
    forks: r.forks,
    watchers: r.watchers,
    size: r.size,
    defaultBranch: r.defaultBranch,
    topics: r.topics,
    archived: r.archived,
    hasDiscussions: r.hasDiscussions,
    pushedAt: r.pushedAt,
    repoCreatedAt: r.createdAt,
    license: r.license,
  };
  const [old] = await tx
    .select()
    .from(githubRepoDaily)
    .where(byConnector(ctx, githubRepoDaily))
    .orderBy(desc(githubRepoDaily.day))
    .limit(1);
  if (old && same(old, row, REPO_FIELDS)) return;
  counted(
    ctx,
    await upsert(tx, githubRepoDaily, [githubRepoDaily.connectorId, githubRepoDaily.day], [row]),
  );
}

/**
 * Weekly code churn (/stats/code_frequency): lines added and deleted per UTC
 * Sunday week. 202 (still computing) and 422 (>10,000 commits) are normal
 * GitHub states, recorded honestly without failing the run.
 */
async function codeFrequencyJob(
  ctx: Ctx,
  etag: (key: string) => Promise<string | undefined>,
  keepEtag: (tx: Tx, key: string, value: string | null) => Promise<void>,
) {
  const answer = await ctx.client.codeFrequency(
    ctx.config.repoId,
    await etag("code_frequency"),
    ctx.signal,
  );
  if (answer.status === "not_modified") {
    ctx.stats.github.codeFrequencyStatus = "ok";
    return;
  }
  if (answer.status === "computing") {
    ctx.stats.github.codeFrequencyStatus = "computing";
    skip(ctx, "code frequency: GitHub is still computing it; will retry next sync");
    return;
  }
  if (answer.status === "unavailable") {
    ctx.stats.github.codeFrequencyStatus = "unavailable";
    skip(ctx, "code frequency: GitHub skips repos with over 10,000 commits");
    return;
  }
  const weeks = answer.weeks;
  ctx.stats.github.codeFrequencyStatus = "ok";
  if (!weeks) return;
  await ctx.db.transaction(async (tx) => {
    // Replace the saved week set atomically when GitHub returned a complete,
    // valid list (so removed/rewritten weeks never linger as stale counts).
    if (weeks.rejected.length === 0) {
      const keepWeeks = weeks.rows.map((w) => w.week);
      if (keepWeeks.length === 0) {
        await tx.delete(githubCodeFrequency).where(byConnector(ctx, githubCodeFrequency));
      } else {
        await tx
          .delete(githubCodeFrequency)
          .where(
            and(
              byConnector(ctx, githubCodeFrequency),
              notInArray(githubCodeFrequency.week, keepWeeks),
            ),
          );
      }
    }
    counted(
      ctx,
      await upsert(
        tx,
        githubCodeFrequency,
        [githubCodeFrequency.connectorId, githubCodeFrequency.week],
        weeks.rows.map((w) => ({ ...base(ctx), ...w })),
      ),
    );
    await saveRejects(tx, ctx, weeks.rejected);
    await keepEtag(tx, "code_frequency", answer.etag);
  });
}

/** The newest repo snapshot Pragnatics has. */
async function latestRepo(ctx: Ctx) {
  const [row] = await ctx.db
    .select()
    .from(githubRepoDaily)
    .where(byConnector(ctx, githubRepoDaily))
    .orderBy(desc(githubRepoDaily.day))
    .limit(1);
  return row;
}

/**
 * Views and clones per day (GitHub's whole 14-day window is written again),
 * then the top 10 referrers and pages. Traffic needs write access, which not
 * every key has: each key is asked once (this run's key first) and the first
 * that can read traffic copies it. Each project's link records whether its own
 * key can, and answers show traffic only to those projects. No key that can
 * read it is a normal "no traffic access" state.
 */
async function trafficJob(
  ctx: Ctx,
  etag: (key: string) => Promise<string | undefined>,
  keepEtag: (tx: Tx, key: string, value: string | null) => Promise<void>,
) {
  const { signal, db } = ctx;
  const { repoId } = ctx.config;
  if (ctx.keyProject === null || ctx.keyStored === null) {
    ctx.stats.github.noTrafficAccess = true;
    skip(ctx, "traffic: needs a token with write access");
    return;
  }
  const keys: OtherKey[] = [
    { projectId: ctx.keyProject, stored: ctx.keyStored, client: ctx.client },
    ...(await ctx.otherKeys()),
  ];
  let reader: { client: GithubClient; views: GithubTraffic } | undefined;
  for (const key of keys) {
    let access: boolean;
    try {
      const views = await key.client.traffic(repoId, "views", await etag("views"), signal);
      reader ??= { client: key.client, views };
      access = true;
    } catch (error) {
      if (noAccess(error)) access = false;
      else if (key.client === ctx.client) throw error;
      else {
        // Another project's key could not be checked now (a limit, a network
        // error): its access stays as it was, and this run goes on.
        ctx.log(`GitHub: could not check traffic access of another key: ${describeError(error)}`);
        continue;
      }
    }
    await setTrafficAccess(db, ctx.connectorId, key.projectId, access, key.stored);
  }
  if (!reader) {
    ctx.stats.github.noTrafficAccess = true;
    skip(ctx, "traffic: no token can read it (it needs write access to this repo)");
    return;
  }
  const { client } = reader;
  for (const kind of ["views", "clones"] as const) {
    let answer: GithubTraffic;
    try {
      answer =
        kind === "views"
          ? reader.views
          : await client.traffic(repoId, kind, await etag(kind), signal);
    } catch (error) {
      if (!noAccess(error)) throw error;
      ctx.stats.github.noTrafficAccess = true;
      skip(ctx, "traffic: the token has no write access to this repo");
      return;
    }
    const days = answer.days;
    if (!days) continue;
    await db.transaction(async (tx) => {
      const rows = days.rows.map((d) =>
        kind === "views"
          ? { ...base(ctx), day: d.day, views: d.count, viewUniques: d.uniques }
          : { ...base(ctx), day: d.day, clones: d.count, cloneUniques: d.uniques },
      );
      counted(
        ctx,
        await upsert(tx, githubTraffic, [githubTraffic.connectorId, githubTraffic.day], rows),
      );
      await saveRejects(tx, ctx, days.rejected);
      await keepEtag(tx, kind, answer.etag);
    });
  }
  for (const kind of ["referrer", "path"] as const) {
    const answer = await client.popular(repoId, kind, await etag(kind), signal);
    const list = answer.rows;
    if (!list) continue;
    await db.transaction(async (tx) => {
      await snapshotPopular(tx, ctx, kind, list.rows);
      await saveRejects(tx, ctx, list.rejected);
      await keepEtag(tx, kind, answer.etag);
    });
  }
}

type GithubTraffic = Awaited<ReturnType<GithubClient["traffic"]>>;

/** The item of the marker row saved when a top 10 list became empty. */
export const EMPTY_LIST = "";

/** The top 10 list as one snapshot: saved only when the list changed. */
async function snapshotPopular(
  tx: Tx,
  ctx: Ctx,
  kind: schema.GithubPopularKind,
  rows: GithubPopularRow[],
) {
  const scope = and(byConnector(ctx, githubPopular), eq(githubPopular.kind, kind));
  const [newest] = await tx
    .select({ day: githubPopular.day })
    .from(githubPopular)
    .where(scope)
    .orderBy(desc(githubPopular.day))
    .limit(1);
  const key = (list: { item: string; title: string | null; count: number; uniques: number }[]) =>
    stableJson(
      list
        .map((r) => ({ item: r.item, title: r.title, count: r.count, uniques: r.uniques }))
        .sort((a, b) => a.item.localeCompare(b.item)),
    );
  if (newest) {
    const old = await tx
      .select()
      .from(githubPopular)
      .where(and(scope, eq(githubPopular.day, newest.day)));
    if (key(old.filter((r) => r.item !== EMPTY_LIST)) === key(rows)) return;
  } else if (rows.length === 0) return;
  const day = today(ctx);
  await tx.delete(githubPopular).where(and(scope, eq(githubPopular.day, day)));
  // A list that became empty is kept as one marker row, so the old list does not look current.
  const values = rows.length
    ? rows.map((r) => ({ ...base(ctx), kind, day, ...r }))
    : [{ ...base(ctx), kind, day, item: EMPTY_LIST, title: null, count: 0, uniques: 0 }];
  await tx.insert(githubPopular).values(values).onConflictDoNothing();
  counted(ctx, values.length);
}

/** Contributors and their commit counts: a new row only when a count changed. */
async function contributorsJob(ctx: Ctx) {
  const { client, signal } = ctx;
  const found = new Map<string, number>();
  const rejected: GithubReject[] = [];
  let complete = false;
  try {
    for (let page = 1; page <= MAX_CONTRIBUTOR_PAGES; page++) {
      const answer = await client.contributors(ctx.config.repoId, page, signal);
      for (const c of answer.rows) found.set(c.login, c.commits);
      rejected.push(...answer.rejected);
      if (!answer.hasNext) {
        complete = true;
        break;
      }
    }
  } catch (error) {
    // Very large repos: GitHub refuses ("too large"). Keep what Pragnatics has and say so.
    if (!isRefusal(error)) throw error;
    skip(ctx, `contributors: ${describeError(error)}`);
    return;
  }
  if (!complete) skip(ctx, "contributors: GitHub lists only the top 500");
  await ctx.db.transaction(async (tx) => {
    const latest = await tx
      .selectDistinctOn([githubContributors.login])
      .from(githubContributors)
      .where(byConnector(ctx, githubContributors))
      .orderBy(githubContributors.login, desc(githubContributors.day));
    const before = new Map(latest.map((r) => [r.login, r]));
    const day = today(ctx);
    const changed = [
      ...[...found]
        .filter(([login, commits]) => {
          const old = before.get(login);
          return !old || old.gone || old.commits !== commits;
        })
        .map(([login, commits]) => ({ ...base(ctx), login, day, commits, gone: false })),
      ...latest
        .filter((r) => complete && !r.gone && !found.has(r.login))
        .map((r) => ({ ...base(ctx), login: r.login, day, commits: r.commits, gone: true })),
    ];
    counted(
      ctx,
      await upsert(
        tx,
        githubContributors,
        [githubContributors.connectorId, githubContributors.login, githubContributors.day],
        changed,
      ),
    );
    await saveRejects(tx, ctx, rejected);
  });
}

/**
 * Every release, and a download count row for each file whose count changed.
 * Saved page by page: the next page is kept in `sync_window_work` (scope
 * `github-releases`), so a stop continues there when the daily job runs again.
 */
async function releasesJob(ctx: Ctx) {
  const { client, signal } = ctx;
  for (let page = (await loadWork<number>(ctx, RELEASES_SCOPE, "page")) ?? 1; ; page++) {
    const answer = await client.releases(ctx.config.repoId, page, signal);
    await ctx.db.transaction(async (tx) => {
      await saveReleases(tx, ctx, answer.rows, answer.rejected);
      if (answer.hasNext) await saveWork(tx, ctx, RELEASES_SCOPE, "page", page + 1);
      else
        await tx
          .delete(syncWindowWork)
          .where(
            and(
              eq(syncWindowWork.connectorId, ctx.connectorId),
              eq(syncWindowWork.scope, RELEASES_SCOPE),
            ),
          );
    });
    if (!answer.hasNext) {
      ctx.stats.github.releasesCheckedDay = today(ctx);
      break;
    }
  }
}

async function saveReleases(tx: Tx, ctx: Ctx, releases: GithubRelease[], rejected: GithubReject[]) {
  counted(
    ctx,
    await upsert(
      tx,
      githubReleases,
      [githubReleases.connectorId, githubReleases.releaseId],
      releases.map(({ assets: _, ...r }) => ({ ...base(ctx), ...r })),
    ),
  );
  const assetIds = releases.flatMap((r) => r.assets.map((a) => a.assetId));
  const latest = assetIds.length
    ? await tx
        .selectDistinctOn([githubReleaseAssets.assetId])
        .from(githubReleaseAssets)
        .where(
          and(
            byConnector(ctx, githubReleaseAssets),
            inArray(githubReleaseAssets.assetId, assetIds),
          ),
        )
        .orderBy(githubReleaseAssets.assetId, desc(githubReleaseAssets.day))
    : [];
  const before = new Map(latest.map((r) => [r.assetId, r]));
  const day = today(ctx);
  const changed = releases.flatMap((r) =>
    r.assets
      .filter((a) => {
        const old = before.get(a.assetId);
        return !old || old.downloads !== a.downloads || old.name !== a.name;
      })
      .map((a) => ({ ...base(ctx), ...a, day, releaseId: r.releaseId })),
  );
  counted(
    ctx,
    await upsert(
      tx,
      githubReleaseAssets,
      [githubReleaseAssets.connectorId, githubReleaseAssets.assetId, githubReleaseAssets.day],
      changed,
    ),
  );
  await saveRejects(tx, ctx, rejected);
}

// ---------------------------------------------------------------------------
// Lists: a pass reads each list page by page and saves its place after every page
// ---------------------------------------------------------------------------

interface ListState {
  page: number;
  /** Commits and issues: only what changed since this time. */
  since?: string | null;
  /** Commits: the branch read. */
  branch?: string;
  /** Commits: the branch's head when the pass started; kept as config.commitsHead when read. */
  head?: string | null;
  /** Commits: the head read last time; the commits from it to `head` are read (compare). */
  base?: string | null;
  /** Commits: how many commits this read got so far (stored or rejected), to check it was not cut short. */
  got?: number;
  /** Runs in a "new" pass: the UTC day being read (one day per query, under GitHub's 1,000 cap). */
  day?: string | null;
  /**
   * Runs: a part of `day` (first and last second, ISO), used when the day has
   * more runs than GitHub lists for one query.
   */
  from?: string | null;
  to?: string | null;
  /** Stars and discussions: GraphQL cursor, direction, and time to stop at in a "new" pass. */
  after?: string | null;
  stopAt?: string | null;
  direction?: "ASC" | "DESC";
  /** Issues: true during the one-time full backfill for comments/reactions after migration 0054. */
  enrich?: boolean;
}

interface PassState {
  mode: "history" | "new";
}

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** GitHub lists at most this many runs for a query filtered by `created`. */
const RUNS_CAP = 1000;
/** Each "new" pass reads Actions runs again from at least this many days back (re-runs, late finishes). */
const RUNS_REVISIT_DAYS = 7;
/** Runs saved unfinished are read again up to this many days back (GitHub's longest run time). */
const RUNS_UNFINISHED_DAYS = 35;
/** A time in GitHub's search form, to the second: 2026-11-23T00:00:00Z. */
const searchTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** The day a "new" pass starts reading Actions runs from. */
async function runsStartDay(ctx: Ctx) {
  const day = today(ctx);
  const [row] = await ctx.db
    .select({ newest: max(githubRuns.createdAt) })
    .from(githubRuns)
    .where(byConnector(ctx, githubRuns));
  const [unfinished] = await ctx.db
    .select({ oldest: min(githubRuns.createdAt) })
    .from(githubRuns)
    .where(
      and(
        byConnector(ctx, githubRuns),
        sql`${githubRuns.status} is distinct from 'completed'`,
        sql`${githubRuns.createdAt} >= ${`${addDays(day, -RUNS_UNFINISHED_DAYS)}T00:00:00Z`}::timestamptz`,
      ),
    );
  const dayOf = (at: Date | null | undefined) => (at ? at.toISOString().slice(0, 10) : null);
  return [
    addDays(dayOf(row?.newest) ?? day, -1),
    addDays(day, -RUNS_REVISIT_DAYS),
    dayOf(unfinished?.oldest),
  ]
    .filter((d): d is string => d !== null)
    .sort()[0] as string;
}

/** Starts a pass over every list, unless one is still going. */
async function startPass(ctx: Ctx) {
  if (await passWaiting(ctx.db, ctx.connectorId)) return;
  const cursor = await cursors(ctx.db, ctx.connectorId);
  const mode: PassState["mode"] = cursor("github_history") ? "new" : "history";
  const repo = await latestRepo(ctx);
  const newest = async (table: PgTable & { connectorId: PgColumn }, column: PgColumn) => {
    const [row] = await ctx.db
      .select({ at: max(column) })
      .from(table as PgTable)
      .where(eq(table.connectorId, ctx.connectorId));
    return row?.at instanceof Date ? row.at.toISOString() : null;
  };
  const stored = (table: typeof githubStars | typeof githubForks) =>
    ctx.db.$count(table, byConnector(ctx, table));
  /** Lists oldest first: start one page before the end (the last two pages). */
  const lastPages = (total: number) => Math.max(1, Math.ceil(total / 100) - 1);

  const states: Partial<Record<GithubList, ListState>> = {};
  if (mode === "history") {
    for (const list of GITHUB_LISTS)
      states[list] = {
        page: 1,
        since: null,
        day: null,
        after: null,
        ...(list === "stars" ? { direction: "ASC" as const } : {}),
        ...(list === "issues" ? { enrich: true } : {}),
      };
  } else {
    const commitsSince = await newest(githubCommits, githubCommits.committedAt);
    // Read only the last two pages, unless more than a page is missing (for
    // example a list GitHub refused before and a token that can read it now):
    // then the whole list is read again from page 1.
    const from = async (
      count: number | undefined,
      table: typeof githubStars | typeof githubForks,
    ) => {
      const have = await stored(table);
      return count !== undefined && have + 100 < count ? 1 : lastPages(count ?? have);
    };
    const haveStars = await stored(githubStars);
    const needFullStars =
      (repo?.stars !== undefined && haveStars + 100 < repo.stars) ||
      (haveStars === 0 && (repo?.stars ?? 0) > 0);
    states.stars = needFullStars
      ? { page: 1, after: null, direction: "ASC" }
      : {
          page: 1,
          after: null,
          direction: "DESC",
          stopAt: await newest(githubStars, githubStars.starredAt),
        };
    states.forks = { page: await from(repo?.forks, githubForks) };
    states.commits = {
      page: 1,
      since: commitsSince ? new Date(Date.parse(commitsSince) - DAY).toISOString() : null,
    };
    // Backfill at most once when existing rows predate migration 0054 (comments IS NULL).
    // A completion marker in ENRICH_SCOPE prevents repeating full scans if a deleted issue stays null.
    const issuesEnriched =
      (await loadWork<boolean>(ctx, ENRICH_SCOPE, "issues-engagement")) === true;
    let needsIssueEnrich = false;
    if (!issuesEnriched) {
      const [row] = await ctx.db
        .select({ n: sql<number>`1` })
        .from(githubIssues)
        .where(and(byConnector(ctx, githubIssues), sql`${githubIssues.comments} is null`))
        .limit(1);
      needsIssueEnrich = Boolean(row);
    }
    states.issues = needsIssueEnrich
      ? { page: 1, since: null, enrich: true }
      : { page: 1, since: await newest(githubIssues, githubIssues.updatedAt) };
    states.runs = { page: 1, day: await runsStartDay(ctx) };
    states.discussions = {
      page: 1,
      after: null,
      stopAt: await newest(githubDiscussions, githubDiscussions.updatedAt),
    };
  }
  if (states.commits) {
    const branch = repo?.defaultBranch ?? "main";
    const head = await ctx.client.branchHead(ctx.config.repoId, branch, ctx.signal);
    const known = ctx.commitsHead;
    states.commits.branch = branch;
    states.commits.head = head;
    if (mode === "new" && head && !known) {
      // No head kept yet (an install from before heads were kept): the
      // branch is read whole once, from its head now, so old commits merged
      // later are not missed; then its head is known.
      states.commits = { page: 1, branch, head, since: null };
      ctx.log(
        `GitHub ${ctx.config.repo}: reading ${branch} whole once, from its head ${head.slice(0, 7)}, to start following its head`,
      );
    } else if (mode === "new" && head && known) {
      if (known.sha === head) {
        // The default branch did not move: no commit is new.
        delete states.commits;
        if (known.branch !== branch) await saveHead(ctx.db, ctx, { branch, sha: head });
      } else {
        // What the branch gained since the last head (a new default branch too).
        states.commits = { page: 1, branch, head, base: known.sha, since: null };
        if (known.branch !== branch)
          ctx.log(
            `GitHub ${ctx.config.repo}: the default branch is now ${branch} (was ${known.branch}); reading the commits it adds`,
          );
      }
    }
  }
  // Stargazers (GraphQL) and discussions both need a token.
  if (!ctx.client.hasToken) {
    delete states.stars;
    ctx.stats.github.noStarList = true;
    skip(ctx, "star list: needs a token; only the daily star count is kept");
    delete states.discussions;
    skip(ctx, "discussions: need a token");
  } else if (repo && !repo.hasDiscussions) {
    delete states.discussions;
    skip(ctx, "discussions: turned off for this repo");
  }
  await ctx.db.transaction(async (tx) => {
    await saveWork(tx, ctx, WORK_SCOPE, "pass", { mode } satisfies PassState);
    for (const [list, state] of Object.entries(states))
      await saveWork(tx, ctx, WORK_SCOPE, `list:${list}`, state);
  });
  ctx.log(
    `GitHub ${ctx.config.repo}: ${mode === "history" ? "copying the full history" : "reading new items"}`,
  );
}

/** Lists still waiting in the pass. */
async function listsLeft(ctx: Ctx): Promise<GithubList[]> {
  const rows = await ctx.db
    .select({ key: syncWindowWork.key })
    .from(syncWindowWork)
    .where(and(workLane(ctx.connectorId), like(syncWindowWork.key, "list:%")));
  const keys = new Set(rows.map((r) => r.key.slice(5)));
  return GITHUB_LISTS.filter((l) => keys.has(l));
}

/** Reads lists page by page until the pass is done (true) or out of time (false). */
async function continuePass(ctx: Ctx): Promise<boolean> {
  const pass = (await loadWork<PassState>(ctx, WORK_SCOPE, "pass")) ?? { mode: "history" };
  ctx.stats.github.pass = pass.mode;
  try {
    for (const list of await listsLeft(ctx)) {
      for (;;) {
        const state = await loadWork<ListState>(ctx, WORK_SCOPE, `list:${list}`);
        if (!state) break;
        if (!ctx.timeLeft()) return false;
        await readPage(ctx, list, state, pass).catch(async (error: unknown) => {
          // A 404 with a token can mean the token lost the repo (a private
          // repo's access was removed): then the key is refused and the sync
          // tries the next one. A list can also answer 404 for its own reasons
          // (a deleted branch), so the repo itself is asked first.
          if (!(ctx.client.hasToken && error instanceof HttpError && error.status === 404))
            throw error;
          const lost = await ctx.client.repo(ctx.config.repoId, undefined, ctx.signal).then(
            () => false,
            (repoError: unknown) => repoError instanceof HttpError && repoError.status === 404,
          );
          if (lost)
            throw new KeyRefused(`${describeError(error)} (this token cannot see the repo)`, error);
          throw error;
        });
        ctx.stats.github.pages = (ctx.stats.github.pages ?? 0) + 1;
      }
    }
  } finally {
    ctx.stats.github.listsLeft = await listsLeft(ctx);
  }
  await ctx.db.transaction(async (tx) => {
    await dropWork(tx, ctx, "pass");
    if (pass.mode === "history") await setCursor(tx, ctx.connectorId, "github_history", ctx.now());
  });
  ctx.stats.github.passFinished = true;
  ctx.log(
    `GitHub ${ctx.config.repo}: ${pass.mode === "history" ? "full history copied" : "new items read"}`,
  );
  return true;
}

/** One page of one list: its rows and the next place (or the end) in one transaction. */
async function readPage(ctx: Ctx, list: GithubList, state: ListState, pass: PassState) {
  const { client, signal } = ctx;
  const { repoId } = ctx.config;
  const key = `list:${list}`;
  let next: ListState | null = null;
  let write: (tx: Tx) => Promise<number>;
  let rejected: GithubReject[] = [];
  const after = (hasNext: boolean) => (hasNext ? { ...state, page: state.page + 1 } : null);

  if (list === "stars") {
    if (!client.hasToken) {
      ctx.stats.github.noStarList = true;
      skip(ctx, "star list: needs a token; only the daily star count is kept");
      next = null;
      write = async () => 0;
    } else {
      let refused = false;
      const direction = state.direction ?? (pass.mode === "history" ? "ASC" : "DESC");
      const answer = await client
        .starsGraphql(ctx.config.repo, state.after ?? null, direction, signal)
        .catch((error) => {
          // GitHub refuses the star list to tokens that lack access (403).
          // The daily star count still comes from the repo snapshot, so this is
          // a normal state. A 404 is not this refusal: continuePass checks if
          // the token lost access to the repo.
          if (error instanceof HttpError && error.status === 403) {
            refused = true;
            ctx.stats.github.noStarList = true;
            skip(
              ctx,
              "star list: GitHub refuses it to this token; only the daily star count is kept",
            );
            return { rows: [], rejected: [], hasNext: false, endCursor: null };
          }
          throw error;
        });
      if (!refused) ctx.stats.github.noStarList = false;
      rejected = answer.rejected;
      const stopAt = direction === "DESC" && state.stopAt ? Date.parse(state.stopAt) : null;
      const reachedOld = stopAt !== null && answer.rows.some((r) => r.starredAt.getTime() < stopAt);
      next =
        !refused && answer.hasNext && answer.endCursor && !reachedOld
          ? { ...state, page: state.page + 1, after: answer.endCursor, direction }
          : null;
      write = (tx) =>
        upsert(
          tx,
          githubStars,
          [githubStars.connectorId, githubStars.login],
          answer.rows.map((r) => ({ ...base(ctx), ...r })),
        );
    }
  } else if (list === "forks") {
    const answer = await client.forks(repoId, state.page, signal);
    rejected = answer.rejected;
    next = after(answer.hasNext);
    write = (tx) =>
      upsert(
        tx,
        githubForks,
        [githubForks.connectorId, githubForks.forkId],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
  } else if (list === "commits") {
    const empty = { rows: [], rejected: [], hasNext: false };
    let gone = false;
    const answer =
      state.base && state.head
        ? await client
            .compareCommits(repoId, state.base, state.head, state.page, signal)
            .catch((error) => {
              // The last head is gone (a force push removed it): the branch
              // is read whole again from its head.
              if (error instanceof HttpError && (error.status === 404 || error.status === 422)) {
                gone = true;
                return empty;
              }
              throw error;
            })
        : await client
            .commits(
              repoId,
              state.head ?? state.branch ?? "main",
              state.page,
              state.since ?? null,
              signal,
            )
            .catch((error) => {
              // An empty repo answers 409 ("Git Repository is empty"): nothing to read.
              if (error instanceof HttpError && error.status === 409) return empty;
              throw error;
            });
    rejected = answer.rejected;
    const compare = Boolean(state.base && state.head) && !gone;
    const got = (state.got ?? 0) + answer.rows.length + answer.rejected.length;
    // An empty page is the end of what GitHub gives, even if it says there is more.
    const more = answer.hasNext && answer.rows.length + answer.rejected.length > 0;
    const total = "total" in answer && typeof answer.total === "number" ? answer.total : 0;
    // GitHub's compare lists a limited number of commits: a compare that
    // ended short of its total is read again as the whole branch from its head.
    const short = compare && !more && got < total;
    const whole = { page: 1, branch: state.branch, head: state.head, since: null, got: 0 };
    next = gone || short ? whole : more ? { ...state, page: state.page + 1, got } : null;
    if (gone)
      ctx.log(
        `GitHub ${ctx.config.repo}: the last known head ${state.base?.slice(0, 7)} is gone; reading ${state.branch} whole`,
      );
    if (short)
      ctx.log(
        `GitHub ${ctx.config.repo}: GitHub's compare gave ${got} of ${total} new commits; reading ${state.branch} whole from its head`,
      );
    const head = state.head && state.branch ? { branch: state.branch, sha: state.head } : null;
    write = async (tx) => {
      const n = await upsert(
        tx,
        githubCommits,
        [githubCommits.connectorId, githubCommits.sha],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
      // The list is read to its end: the head it was read to is kept, only
      // when that head's commit is stored (a list cut short never moves it),
      // or GitHub listed it and it was set aside (a row Pragnatics could not
      // read): GitHub has the commit, so it is a safe head to compare from,
      // and the branch is not read whole again every day for it.
      if (!next && head) {
        const setAside = `commits:${head.sha}`;
        const [found] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(githubCommits)
          .where(and(byConnector(ctx, githubCommits), eq(githubCommits.sha, head.sha)));
        const [aside] = answer.rejected.some((r) => r.sourceId === setAside)
          ? [{ n: 1 }]
          : await tx
              .select({ n: sql<number>`count(*)::int` })
              .from(syncRejects)
              .where(
                and(
                  eq(syncRejects.connectorId, ctx.connectorId),
                  eq(syncRejects.kind, "github"),
                  eq(syncRejects.sourceId, setAside),
                ),
              );
        if (found?.n || aside?.n) await saveHead(tx, ctx, head);
        else
          ctx.log(
            `GitHub ${ctx.config.repo}: the head ${head.sha.slice(0, 7)} of ${head.branch} was not in what GitHub listed; its head is not moved, the next pass reads from the last one`,
          );
      }
      return n;
    };
  } else if (list === "issues") {
    const answer = await client.issues(repoId, state.page, state.since ?? null, signal);
    rejected = answer.rejected;
    next = after(answer.hasNext);
    write = async (tx) => {
      const n = await upsert(
        tx,
        githubIssues,
        [githubIssues.connectorId, githubIssues.number],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
      // Mark one-time enrichment complete only when the full scan started with enrichment support.
      if (!next && state.enrich) await saveWork(tx, ctx, ENRICH_SCOPE, "issues-engagement", true);
      return n;
    };
  } else if (list === "runs") {
    const day = state.day ?? null;
    // The part of the day to read: the whole day, or a smaller window (see below).
    const dayStart = day ? Date.parse(`${day}T00:00:00Z`) : 0;
    const dayEnd = dayStart + DAY - 1000;
    const from = state.from ? Date.parse(state.from) : dayStart;
    const to = state.to ? Date.parse(state.to) : dayEnd;
    const whole = from === dayStart && to === dayEnd;
    const created = !day ? null : whole ? day : `${searchTime(from)}..${searchTime(to)}`;
    const answer = await client.runs(repoId, state.page, created, signal);
    rejected = answer.rejected;
    const tooMany = day !== null && state.page === 1 && answer.total > RUNS_CAP;
    if (tooMany && to > from) {
      // GitHub lists only 1,000 runs per query: read the first half of the window
      // first, and the rest of the day after it (halved again while still too many).
      const half = from + Math.floor((to - from) / 2000) * 1000;
      next = { ...state, page: 1, from: searchTime(from), to: searchTime(half) };
    } else {
      if (tooMany)
        skip(ctx, `runs: GitHub lists only 1,000 of ${answer.total} runs at ${searchTime(from)}`);
      if (answer.hasNext) next = { ...state, page: state.page + 1 };
      else if (day && to < dayEnd)
        next = { ...state, page: 1, from: searchTime(to + 1000), to: searchTime(dayEnd) };
      else if (day && day < today(ctx))
        next = { ...state, page: 1, day: addDays(day, 1), from: null, to: null };
    }
    write = (tx) =>
      upsert(
        tx,
        githubRuns,
        [githubRuns.connectorId, githubRuns.runId],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
  } else {
    const direction = pass.mode === "history" ? "ASC" : "DESC";
    const answer = await client.discussions(
      ctx.config.repo,
      state.after ?? null,
      direction,
      signal,
    );
    rejected = answer.rejected;
    const stopAt = state.stopAt ? Date.parse(state.stopAt) : null;
    const reachedOld = stopAt !== null && answer.rows.some((r) => r.updatedAt.getTime() < stopAt);
    if (answer.enabled && answer.hasNext && !reachedOld)
      next = { ...state, page: state.page + 1, after: answer.endCursor };
    write = (tx) =>
      upsert(
        tx,
        githubDiscussions,
        [githubDiscussions.connectorId, githubDiscussions.number],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
  }

  await ctx.db.transaction(async (tx) => {
    counted(ctx, await write(tx));
    await saveRejects(tx, ctx, rejected);
    if (next) await saveWork(tx, ctx, WORK_SCOPE, key, next);
    else await dropWork(tx, ctx, key);
  });
}
