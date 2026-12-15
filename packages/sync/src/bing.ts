// Bing Webmaster Tools sync.
//
// The worker (every 5 minutes) asks `bingDue` whether a Bing
// connector has work, then runs `syncBing`:
//
// - Daily job (about 11 calls): site totals, terms, pages, crawl, sitemaps and
//   site issues. Each call returns Bing's whole history. Time series rewrite
//   their last 14 days (or 14 weeks) and keep older rows as they are, because
//   Bing changes recent numbers but older days disappear from it.
// - Weekly job, once Bing has a new Friday week: terms for the ranked pages
//   (plus page info), daily numbers for that week's top 100 terms, position
//   details for the top term and page pairs, and backlinks. About one call a
//   second, slower after errors. The plan and the position in it are saved
//   after every item, so a stopped run continues where it was.
// - Snapshots (sitemaps, site issues, page info, backlinks) get a new row only
//   when something changed, and a `gone` row when Bing stops listing an item.
// - Same run bookkeeping as Umami: one run per connector (advisory lock), a
//   `sync_runs` row per run, rate limit cooldowns, and a total check in
//   `sync_checks`.

import {
  BING_ISSUE_METHODS,
  BingClient,
  type BingConfig,
  type BingIssue,
  type BingIssueListKind,
  type BingReject,
  type BingSitemap,
  type BingUrlInfo,
  bingApiKey,
  bingConfig,
  HttpError,
  stableJson,
} from "@pragnatics/connectors";
import {
  buildPageKey,
  normalizeHost,
  type PageKeySettings,
  PragnaticsError,
} from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type createDb,
  type Database,
  MAINTENANCE_LOCK,
  pageRulesOf,
  saveSearchRead,
  schema,
} from "@pragnatics/db";
import { and, desc, eq, getTableColumns, gte, inArray, lte, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { causeChain, withKeys } from "./credentials.ts";
import { dailyDueAt, dueBy, failedRetryAt } from "./due.ts";
import { describeError, isPermanentFailure, type SyncOptions, type SyncOutcome } from "./engine.ts";

const {
  connectors,
  syncState,
  syncRuns,
  syncChecks,
  syncRejects,
  syncWindowWork,
  bingDaily,
  bingTerms,
  bingPages,
  bingTermDaily,
  bingPageTerms,
  bingPositions,
  bingUrlInfo,
  bingSitemaps,
  bingSiteIssues,
  bingBacklinks,
  bingCrawlDaily,
} = schema;

type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
type SyncRunStats = schema.SyncRunStats;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Bing's "slow down" has no Retry-After; its limit window looked like a few minutes. */
const THROTTLE_WAIT_MS = 10 * MINUTE;
/** Bing changes recent numbers: each sync rewrites this many latest days or weeks. */
const REWRITE_DAYS = 14;
const REWRITE_WEEKS = 14;
/** Pages and pairs are ranked by Bing impressions over this many weeks. */
const RANK_WEEKS = 12;
/** Then by Pragnatics' own pageviews over this many days. */
const PAGEVIEW_DAYS = 28;
/** Search terms per week whose daily numbers the weekly job reads (Bing's top 100). */
const TOP_TERMS = 100;
/** Bounds on the paged backlink calls. */
const MAX_LINK_COUNT_CALLS = 100;
const MAX_LINK_PAGES_PER_TARGET = 10;
const WORK_SCOPE = "bing-weekly";
const BING_NOTHING_ELSE =
  "Bing has no re-import or history copy: every sync takes Bing's whole history again";

export interface BingSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the Bing client. Tests point it at a local server. */
  createBingClient?: (apiKey: string) => BingClient;
}

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface BingDue {
  daily: boolean;
  /** The Friday week (YYYY-MM-DD) waiting for its weekly job, or null. */
  weekly: string | null;
  /** Bing asked to slow down: no calls before this time. */
  retryAt: Date | null;
}

async function cursors(db: Database, connectorId: string) {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  return (stream: schema.SyncStream) => rows.find((r) => r.stream === stream)?.cursor ?? null;
}

/** The newest Friday week Pragnatics has and whose weekly job is not done, or null. */
async function weekWaiting(db: Database, connectorId: string): Promise<string | null> {
  const cursor = await cursors(db, connectorId);
  const [row] = await db
    .select({ week: sql<string | null>`max(${bingPages.week})` })
    .from(bingPages)
    .where(eq(bingPages.connectorId, connectorId));
  const latest = row?.week ?? null;
  const done = cursor("bing_weekly")?.toISOString().slice(0, 10) ?? null;
  return latest && (!done || latest > done) ? latest : null;
}

/** What a Bing connector has to do now. */
export async function bingDue(db: Database, connectorId: string, now: Date): Promise<BingDue> {
  const cursor = await cursors(db, connectorId);
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  if (retryAt) return { daily: false, weekly: null, retryAt };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now)) return { daily: false, weekly: null, retryAt: null };
  const daily = cursor("bing_daily");
  return {
    daily: dueBy(dailyDueAt(daily), now),
    weekly: await weekWaiting(db, connectorId),
    retryAt: null,
  };
}

/** One line about a Bing run, for the worker log and the CLI. */
export function bingSummary(stats: SyncRunStats): string {
  const b = stats.bing ?? {};
  const parts = [b.daily ? "daily job done" : "daily job not due", `${b.rows ?? 0} rows written`];
  if (b.week)
    parts.push(
      b.weeklyFinished
        ? `weekly job for ${b.week} done`
        : `weekly job for ${b.week}: ${b.weeklyDone ?? 0} items done, ${b.weeklyLeft ?? "?"} left`,
    );
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt) parts.push(`Bing asked to wait until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

interface Ctx {
  db: Database;
  connectorId: string;
  config: BingConfig;
  pageKeys: PageKeySettings;
  client: BingClient;
  stats: SyncRunStats & { bing: NonNullable<SyncRunStats["bing"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
}

export async function syncBing(
  conn: Conn,
  connectorId: string,
  options: BingSyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy)
    return { status: "skipped", reason: BING_NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});

  // One run per connector, and none during a database upgrade (as for Umami).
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
    const due = await bingDue(db, connectorId, now());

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
    const stats: Ctx["stats"] = { requests: 0, rejected: 0, more: false, bing: { rows: 0 } };
    const finish = async (status: "success" | "partial") => {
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
    let client: BingClient | undefined;
    // Calls made with keys tried before the current one.
    let earlierRequests = 0;
    const requestsSoFar = () => earlierRequests + (client?.requests ?? 0);
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      const config = bingConfig(c.config);
      // A refused key is marked and the jobs start again with the next (credentials.ts).
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlierRequests = requestsSoFar();
        const apiKey = bingApiKey(secret);
        client = (options.createBingClient ?? ((key) => new BingClient({ apiKey: key })))(apiKey);
        const ctx: Ctx = {
          db,
          connectorId,
          config,
          // Bing pages get page keys with the connector's own page rules.
          pageKeys: pageRulesOf(c),
          client,
          stats,
          signal: abort.signal,
          timeLeft: () => now() < options.deadline && !abort.signal.aborted,
          now,
          log,
        };

        if (due.daily || options.force) {
          await dailyJob(ctx);
          stats.bing.daily = true;
        }
        const week = await weekWaiting(db, connectorId);
        if (week && ctx.timeLeft()) {
          stats.bing.week = week;
          stats.bing.weeklyFinished = await weeklyJob(ctx, week);
          if (!stats.bing.weeklyFinished) stats.more = true;
        } else if (week) stats.more = true;
      });
      stats.requests = requestsSoFar();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      stats.requests = requestsSoFar();
      const throttled = await saveCooldown(db, connectorId, error, client, now(), stats);
      // Bing asked to slow down: what is done is saved, so this is a pause, not a failure.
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
 * Bing asked to slow down: no calls before the time it asked, else for
 * THROTTLE_WAIT_MS. Returns whether this was a "slow down" answer.
 */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  client: BingClient | undefined,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError =>
      e instanceof HttpError && (e.status === 429 || e.status === 503 || e.retryAfter !== null),
  );
  const wait = Math.max(
    client?.cooldownRemainingMs ?? 0,
    throttle ? (throttle.retryAfter ?? MINUTE) : 0,
  );
  // A "slow down" answer always waits, even when it says to wait 0 seconds.
  if (wait <= 0 && !throttle) return false;
  const floor = throttle ? THROTTLE_WAIT_MS : MINUTE;
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + Math.max(floor, wait)));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return throttle !== undefined;
}

export async function setCursor(
  tx: Tx,
  connectorId: string,
  stream: schema.SyncStream,
  cursor: Date,
  replace = false,
) {
  await tx
    .insert(syncState)
    .values({ connectorId, stream, cursor, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [syncState.connectorId, syncState.stream],
      set: {
        cursor: replace ? cursor : sql`greatest(${syncState.cursor}, excluded.cursor)`,
        updatedAt: sql`now()`,
      },
    });
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
/** The latest of some YYYY-MM-DD dates. */
const newestOf = (dates: string[]) => dates.sort().at(-1) ?? "";
const today = (ctx: Ctx) => ctx.now().toISOString().slice(0, 10);

/** Pragnatics' page key for a Bing URL, so Bing pages match Pragnatics' own pages. */
function pageKey(ctx: Ctx, page: string): string {
  try {
    const url = new URL(page);
    return buildPageKey(
      { hostname: url.hostname, path: url.pathname, query: url.search },
      ctx.pageKeys,
    ).pageKey;
  } catch {
    return page;
  }
}

/**
 * Writes one time series from Bing's whole history. For each date the answer
 * has inside the newest `window` days, its rows replace what Pragnatics has for
 * that date (rows Bing no longer lists there are removed). Dates the answer
 * leaves out are never touched, and the window is counted back from the newer
 * of Pragnatics' and the answer's newest date, so a short or stale answer cannot
 * delete history. Older rows are only added, never changed.
 */
async function writeSeries<T extends PgTable>(
  tx: Tx,
  table: T,
  date: PgColumn,
  scope: SQL | undefined,
  rows: (T["$inferInsert"] & Record<string, unknown>)[],
  dateKey: "day" | "week",
  windowDays: number,
): Promise<number> {
  if (rows.length === 0) return 0;
  const [stored] = (await tx
    .select({ newest: sql<string | null>`max(${date})::text` })
    .from(table as PgTable)
    .where(scope)) as { newest: string | null }[];
  const newest = newestOf([
    ...rows.map((r) => String(r[dateKey])),
    ...(stored?.newest ? [stored.newest.slice(0, 10)] : []),
  ]);
  const from = addDays(newest, -(windowDays - 1));
  const replace = [...new Set(rows.map((r) => String(r[dateKey])))].filter((d) => d >= from);
  if (replace.length > 0)
    await tx.delete(table).where(and(scope, gte(date, from), inArray(date, replace)));
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoNothing();
  return rows.length;
}

/** Insert or, for a second run on the same day, replace snapshot rows. */
export async function upsert<T extends PgTable>(
  tx: Tx,
  table: T,
  target: PgColumn[],
  rows: (T["$inferInsert"] & Record<string, unknown>)[],
) {
  if (rows.length === 0) return 0;
  const columns = getTableColumns(table) as Record<string, PgColumn>;
  // Every column any row sets, so a second run on the same day replaces the whole row.
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const set = Object.fromEntries(
    keys.map((k) => [k, sql.raw(`excluded."${columns[k]?.name ?? k}"`)]),
  );
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(table)
      .values(rows.slice(i, i + 1000) as never)
      .onConflictDoUpdate({ target, set: set as never });
  return rows.length;
}

/** A set-aside row's raw data, storable: no NUL characters, at most about 8 KB. */
export function storableRaw(raw: unknown): unknown {
  const json = (JSON.stringify(raw ?? null) ?? "null").replaceAll("\\u0000", "");
  return json.length > 8000 ? { truncated: json.slice(0, 8000) } : JSON.parse(json);
}

/** Sets rows Bing sent that Pragnatics could not read aside, like Umami's (`pnpm cli rejects`). */
async function saveRejects(tx: Tx, ctx: Ctx, rejected: BingReject[]) {
  if (rejected.length === 0) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + rejected.length;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId: ctx.connectorId,
          kind: "bing" as const,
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

const base = (ctx: Ctx) => ({ connectorId: ctx.connectorId });
const byConnector = <T extends { connectorId: PgColumn }>(ctx: Ctx, t: T) =>
  eq(t.connectorId, ctx.connectorId);
const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.bing.rows = (ctx.stats.bing.rows ?? 0) + rows;
};

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

async function dailyJob(ctx: Ctx) {
  const { client, signal, db } = ctx;
  const site = ctx.config.siteUrl;

  const days = await client.siteDays(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingDaily,
        bingDaily.day,
        byConnector(ctx, bingDaily),
        days.rows.map((r) => ({ ...base(ctx), ...r })),
        "day",
        REWRITE_DAYS,
      ),
    );
    await saveRejects(tx, ctx, days.rejected);
  });

  const terms = await client.terms(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingTerms,
        bingTerms.week,
        byConnector(ctx, bingTerms),
        terms.rows.map((r) => ({
          ...base(ctx),
          week: r.week,
          term: r.key,
          clicks: r.clicks,
          impressions: r.impressions,
          position: r.position,
        })),
        "week",
        REWRITE_WEEKS * 7,
      ),
    );
    await saveRejects(tx, ctx, terms.rejected);
  });

  const pages = await client.pages(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingPages,
        bingPages.week,
        byConnector(ctx, bingPages),
        pages.rows.map((r) => ({
          ...base(ctx),
          week: r.week,
          page: r.key,
          pageKey: pageKey(ctx, r.key),
          clicks: r.clicks,
          impressions: r.impressions,
          position: r.position,
        })),
        "week",
        REWRITE_WEEKS * 7,
      ),
    );
    await saveRejects(tx, ctx, pages.rejected);
  });

  const crawl = await client.crawl(site, signal);
  await db.transaction(async (tx) => {
    counted(
      ctx,
      await writeSeries(
        tx,
        bingCrawlDaily,
        bingCrawlDaily.day,
        byConnector(ctx, bingCrawlDaily),
        crawl.rows.map((r) => ({ ...base(ctx), ...r })),
        "day",
        REWRITE_DAYS,
      ),
    );
    await saveRejects(tx, ctx, crawl.rejected);
  });

  const sitemaps = await client.sitemaps(site, signal);
  await db.transaction(async (tx) => {
    await snapshotSitemaps(tx, ctx, sitemaps.rows);
    await saveRejects(tx, ctx, sitemaps.rejected);
  });

  for (const kind of Object.keys(BING_ISSUE_METHODS) as BingIssueListKind[]) {
    const issues = await client.issues(kind, site, signal);
    await db.transaction(async (tx) => {
      await snapshotIssues(tx, ctx, kind, issues.rows);
      await saveRejects(tx, ctx, issues.rejected);
    });
  }
  const settings = await client.crawlSettings(site, signal);
  await snapshotIssues(db, ctx, "crawl_settings", [settings]);

  await checkTotals(ctx, days.rows);
  // The run read everything: its newest day, crawl day and week are saved
  // with the cursor (other connectors' combined answers count them as read;
  // a run that failed after writing its days saves neither).
  const [newest] = await db.execute<{
    day: string | null;
    crawl: string | null;
    week: string | null;
  }>(sql`select
    (select max(day)::text from bing_daily where connector_id = ${ctx.connectorId}) as day,
    (select max(day)::text from bing_crawl_daily where connector_id = ${ctx.connectorId}) as crawl,
    greatest((select max(week) from bing_pages where connector_id = ${ctx.connectorId}),
      (select max(week) from bing_terms where connector_id = ${ctx.connectorId}))::text as week`);
  const at = ctx.now();
  await db.transaction(async (tx) => {
    await saveSearchRead(
      tx,
      ctx.connectorId,
      {
        "bing:day": newest?.day ?? null,
        "bing:crawl": newest?.crawl ?? null,
        "bing:week": newest?.week ?? null,
      },
      at,
    );
    await setCursor(tx, ctx.connectorId, "bing_daily", at);
  });
  ctx.log(
    `Bing daily: ${days.rows.length} days, ${terms.rows.length} term rows, ${pages.rows.length} page rows`,
  );
}

/**
 * The total check: `bing_daily` for the 7 days ending on Bing's newest day,
 * against the same days in Bing's answer. A difference means rows were set
 * aside or lost on the way in. Saved in `sync_checks`, like Umami's.
 */
async function checkTotals(ctx: Ctx, days: { day: string; clicks: number; impressions: number }[]) {
  if (days.length === 0) return;
  const last = newestOf(days.map((d) => d.day));
  const first = addDays(last, -6);
  const week = days.filter((d) => d.day >= first && d.day <= last);
  const bing = {
    clicks: week.reduce((n, d) => n + d.clicks, 0),
    impressions: week.reduce((n, d) => n + d.impressions, 0),
  };
  const [row] = await ctx.db
    .select({
      clicks: sql<number>`coalesce(sum(${bingDaily.clicks}), 0)::int`,
      impressions: sql<number>`coalesce(sum(${bingDaily.impressions}), 0)::int`,
    })
    .from(bingDaily)
    .where(and(byConnector(ctx, bingDaily), gte(bingDaily.day, first), lte(bingDaily.day, last)));
  const pragnatics = { clicks: row?.clicks ?? 0, impressions: row?.impressions ?? 0 };
  const details = (["clicks", "impressions"] as const)
    .filter((m) => pragnatics[m] !== bing[m])
    .map((metric) => ({ metric, pragnatics: pragnatics[metric], source: bing[metric] }));
  const values = {
    pragnatics,
    source: bing,
    details,
    status: details.length === 0 ? ("match" as const) : ("mismatch" as const),
    differenceCount: details.length,
    reason: `Bing site totals for ${first} to ${last}`,
    checkedAt: ctx.now(),
  };
  await ctx.db
    .insert(syncChecks)
    .values({ connectorId: ctx.connectorId, day: last, ...values })
    .onConflictDoUpdate({ target: [syncChecks.connectorId, syncChecks.day], set: values });
  if (details.length) ctx.log(`Bing total check for ${first} to ${last} does not match`);
}

// ---------------------------------------------------------------------------
// Snapshots: a new row only when something changed
// ---------------------------------------------------------------------------

/** Compares two rows' tracked fields, with dates as times. */
export function same(a: object, b: object, fields: string[]) {
  const value = (row: object, f: string) => {
    const v = (row as Record<string, unknown>)[f];
    return v instanceof Date ? v.getTime() : (v ?? null);
  };
  return fields.every((f) => stableJson(value(a, f)) === stableJson(value(b, f)));
}

const SITEMAP_FIELDS = [
  "type",
  "status",
  "urlCount",
  "submittedAt",
  "lastCrawledAt",
  "size",
  "compressed",
  "gone",
];

async function snapshotSitemaps(tx: Tx, ctx: Ctx, rows: BingSitemap[]) {
  const latest = await tx
    .selectDistinctOn([bingSitemaps.url])
    .from(bingSitemaps)
    .where(byConnector(ctx, bingSitemaps))
    .orderBy(bingSitemaps.url, desc(bingSitemaps.day));
  const before = new Map(latest.map((r) => [r.url, r]));
  const seen = new Set(rows.map((r) => r.url));
  const day = today(ctx);
  const changed = [
    ...rows
      .map((r) => ({ ...base(ctx), day, ...r, gone: false }))
      .filter((r) => {
        const old = before.get(r.url);
        return !old || !same(old, r, SITEMAP_FIELDS);
      }),
    ...latest
      .filter((r) => !r.gone && !seen.has(r.url))
      .map((r) => ({ ...base(ctx), day, url: r.url, gone: true })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      bingSitemaps,
      [bingSitemaps.connectorId, bingSitemaps.url, bingSitemaps.day],
      changed,
    ),
  );
}

async function snapshotIssues(tx: Tx, ctx: Ctx, kind: schema.BingIssueKind, rows: BingIssue[]) {
  const latest = await tx
    .selectDistinctOn([bingSiteIssues.item])
    .from(bingSiteIssues)
    .where(and(byConnector(ctx, bingSiteIssues), eq(bingSiteIssues.kind, kind)))
    .orderBy(bingSiteIssues.item, desc(bingSiteIssues.day));
  const before = new Map(latest.map((r) => [r.item, r]));
  const seen = new Set(rows.map((r) => r.item));
  const day = today(ctx);
  const changed = [
    ...rows
      .filter((r) => {
        const old = before.get(r.item);
        return !old || old.gone || stableJson(old.data) !== stableJson(r.data);
      })
      .map((r) => ({ ...base(ctx), kind, item: r.item, day, data: r.data, gone: false })),
    ...latest
      .filter((r) => !r.gone && !seen.has(r.item))
      .map((r) => ({ ...base(ctx), kind, item: r.item, day, data: null, gone: true })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      bingSiteIssues,
      [bingSiteIssues.connectorId, bingSiteIssues.kind, bingSiteIssues.item, bingSiteIssues.day],
      changed,
    ),
  );
}

const URL_INFO_FIELDS = ["discoveredAt", "lastCrawledAt", "httpStatus", "documentSize", "linksIn"];

async function snapshotUrlInfo(tx: Tx, ctx: Ctx, info: BingUrlInfo) {
  const [old] = await tx
    .select()
    .from(bingUrlInfo)
    .where(and(byConnector(ctx, bingUrlInfo), eq(bingUrlInfo.page, info.page)))
    .orderBy(desc(bingUrlInfo.day))
    .limit(1);
  if (old && same(old, info, URL_INFO_FIELDS)) return;
  counted(
    ctx,
    await upsert(
      tx,
      bingUrlInfo,
      [bingUrlInfo.connectorId, bingUrlInfo.page, bingUrlInfo.day],
      [{ ...base(ctx), day: today(ctx), pageKey: pageKey(ctx, info.page), ...info }],
    ),
  );
}

async function snapshotBacklinks(
  tx: Tx,
  ctx: Ctx,
  page: string,
  links: { sourceUrl: string; anchorText: string | null }[],
  /** False when Bing had more result pages than Pragnatics read: then nothing is marked gone. */
  complete: boolean,
) {
  const latest = await tx
    .selectDistinctOn([bingBacklinks.sourceUrl])
    .from(bingBacklinks)
    .where(and(byConnector(ctx, bingBacklinks), eq(bingBacklinks.page, page)))
    .orderBy(bingBacklinks.sourceUrl, desc(bingBacklinks.day));
  const before = new Map(latest.map((r) => [r.sourceUrl, r]));
  const now = new Map(links.map((l) => [l.sourceUrl, l]));
  const day = today(ctx);
  const key = pageKey(ctx, page);
  const changed = [
    ...[...now.values()]
      .filter((l) => {
        const old = before.get(l.sourceUrl);
        return !old || old.gone || old.anchorText !== l.anchorText;
      })
      .map((l) => ({ ...base(ctx), page, pageKey: key, day, ...l, gone: false })),
    ...latest
      .filter((r) => complete && !r.gone && !now.has(r.sourceUrl))
      .map((r) => ({
        ...base(ctx),
        page,
        pageKey: key,
        day,
        sourceUrl: r.sourceUrl,
        anchorText: null,
        gone: true,
      })),
  ];
  counted(
    ctx,
    await upsert(
      tx,
      bingBacklinks,
      [bingBacklinks.connectorId, bingBacklinks.page, bingBacklinks.sourceUrl, bingBacklinks.day],
      changed,
    ),
  );
}

// ---------------------------------------------------------------------------
// Weekly job
// ---------------------------------------------------------------------------

// Page info (GetUrlInfo) is last and only for the top pages: Bing allows only
// about 10 of those calls at a time (measured 2026-11-23), while the other
// calls ran 60 in a row at one a second.
const PHASES = ["pages", "terms", "pairs", "links", "info"] as const;
const URL_INFO_PAGES = 100;
type Phase = (typeof PHASES)[number];

/** What the weekly job reads for one Friday week, made once when the week starts. */
interface WeeklyPlan {
  week: string;
  pages: string[];
  terms: string[];
  /** Made when the pairs phase starts, from the terms just read for the pages. */
  pairs?: [page: string, term: string][];
  /** Made when the links phase starts. */
  links?: string[];
}

interface WeeklyStep {
  phase: Phase;
  index: number;
}

const workLane = (ctx: Ctx) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, WORK_SCOPE));

async function loadWork<T>(ctx: Ctx, key: string): Promise<T | undefined> {
  const [row] = await ctx.db
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(workLane(ctx), eq(syncWindowWork.key, key)));
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

async function saveWork(tx: Tx, ctx: Ctx, key: string, value: unknown) {
  const encoded = { encoded: JSON.stringify(value) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope: WORK_SCOPE, key, value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

/** Bing refused one item (for example a URL it does not accept). Set it aside and go on. */
function isItemRefusal(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    (error.status === 400 || error.status === 404) &&
    !/api ?key|NotAuthorized|UserBlocked|Unauthorized/i.test(error.message)
  );
}

/** Runs the weekly job until done (true) or out of time (false). */
async function weeklyJob(ctx: Ctx, week: string): Promise<boolean> {
  let plan = await loadWork<WeeklyPlan>(ctx, "plan");
  let step = await loadWork<WeeklyStep>(ctx, "step");
  if (!plan || plan.week !== week || !step) {
    plan = { week, pages: await rankedPages(ctx, week), terms: await topTerms(ctx, week) };
    step = { phase: "pages", index: 0 };
    const fresh = { plan, step };
    await ctx.db.transaction(async (tx) => {
      await saveWork(tx, ctx, "plan", fresh.plan);
      await saveWork(tx, ctx, "step", fresh.step);
    });
    ctx.log(`Bing weekly ${week}: ${plan.pages.length} pages, ${plan.terms.length} terms`);
  }
  ctx.stats.bing.weeklyDone = 0;

  for (const phase of PHASES.slice(PHASES.indexOf(step.phase))) {
    if (phase === "pairs" && !plan.pairs) {
      plan.pairs = await topPairs(ctx, week);
      await saveWork(ctx.db, ctx, "plan", plan);
    }
    if (phase === "links" && !plan.links) {
      if (!ctx.timeLeft()) return left(ctx, plan, step);
      plan.links = await linkTargets(ctx);
      await saveWork(ctx.db, ctx, "plan", plan);
    }
    const items = itemsOf(plan, phase);
    const start = step.phase === phase ? step.index : 0;
    for (let index = start; index < items.length; index++) {
      if (!ctx.timeLeft()) return left(ctx, plan, { phase, index });
      const next: WeeklyStep = { phase, index: index + 1 };
      try {
        await weeklyItem(ctx, phase, items[index] as string | [string, string], next);
      } catch (error) {
        // Stopped by "slow down" or the time limit: still say how much is left.
        left(ctx, plan, { phase, index });
        throw error;
      }
      ctx.stats.bing.weeklyDone = (ctx.stats.bing.weeklyDone ?? 0) + 1;
    }
    step = { phase, index: items.length };
  }

  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "bing_weekly", new Date(`${week}T00:00:00Z`));
    await tx.delete(syncWindowWork).where(workLane(ctx));
  });
  ctx.stats.bing.weeklyLeft = 0;
  ctx.log(`Bing weekly ${week}: done`);
  return true;
}

function itemsOf(plan: WeeklyPlan, phase: Phase): (string | [string, string])[] {
  if (phase === "pages") return plan.pages;
  if (phase === "terms") return plan.terms;
  if (phase === "pairs") return plan.pairs ?? [];
  if (phase === "info") return plan.pages.slice(0, URL_INFO_PAGES);
  return plan.links ?? [];
}

/** Out of time: count what is left (pairs and links not made yet count at their limit). */
function left(ctx: Ctx, plan: WeeklyPlan, step: WeeklyStep): false {
  let n = 0;
  for (const phase of PHASES.slice(PHASES.indexOf(step.phase))) {
    const total =
      phase === "pairs" && !plan.pairs
        ? ctx.config.pairLimit
        : phase === "links" && !plan.links
          ? 0
          : itemsOf(plan, phase).length;
    n += Math.max(0, total - (phase === step.phase ? step.index : 0));
  }
  ctx.stats.bing.weeklyLeft = n;
  return false;
}

/** One item: its calls, then its rows and the next position in one transaction. */
async function weeklyItem(
  ctx: Ctx,
  phase: Phase,
  item: string | [string, string],
  next: WeeklyStep,
) {
  const { client, signal } = ctx;
  const site = ctx.config.siteUrl;
  const rejected: BingReject[] = [];
  const refused = (method: string, id: string, error: unknown) => {
    if (!isItemRefusal(error)) throw error;
    rejected.push({ sourceId: `${method}:${id}`, reason: describeError(error), raw: null });
  };
  let write: (tx: Tx) => Promise<number> = async () => 0;

  if (phase === "pages") {
    const page = item as string;
    const key = pageKey(ctx, page);
    const terms = await client.pageTerms(site, page, signal).catch((e) => {
      refused("GetPageQueryStats", page, e);
      return null;
    });
    if (terms) rejected.push(...terms.rejected);
    write = async (tx) => {
      const n = terms
        ? await writeSeries(
            tx,
            bingPageTerms,
            bingPageTerms.week,
            and(byConnector(ctx, bingPageTerms), eq(bingPageTerms.page, page)),
            terms.rows.map((r) => ({
              ...base(ctx),
              page,
              pageKey: key,
              week: r.week,
              term: r.key,
              clicks: r.clicks,
              impressions: r.impressions,
              position: r.position,
            })),
            "week",
            REWRITE_WEEKS * 7,
          )
        : 0;
      return n;
    };
  } else if (phase === "info") {
    const page = item as string;
    const info = await client.urlInfo(site, page, signal).catch((e) => {
      refused("GetUrlInfo", page, e);
      return null;
    });
    write = async (tx) => {
      if (info) await snapshotUrlInfo(tx, ctx, info);
      return 0;
    };
  } else if (phase === "terms") {
    const term = item as string;
    const days = await client.termDays(site, term, signal).catch((e) => {
      refused("GetQueryTrafficStats", term, e);
      return null;
    });
    if (days) rejected.push(...days.rejected);
    write = async (tx) =>
      days
        ? writeSeries(
            tx,
            bingTermDaily,
            bingTermDaily.day,
            and(byConnector(ctx, bingTermDaily), eq(bingTermDaily.term, term)),
            days.rows.map((r) => ({ ...base(ctx), term, ...r })),
            "day",
            REWRITE_DAYS,
          )
        : 0;
  } else if (phase === "pairs") {
    const [page, term] = item as [string, string];
    const rows = await client.positions(site, term, page, signal).catch((e) => {
      refused("GetQueryPageDetailStats", `${term} ${page}`, e);
      return null;
    });
    if (rows) rejected.push(...rows.rejected);
    write = async (tx) =>
      rows
        ? writeSeries(
            tx,
            bingPositions,
            bingPositions.week,
            and(
              byConnector(ctx, bingPositions),
              eq(bingPositions.page, page),
              eq(bingPositions.term, term),
            ),
            rows.rows.map((r) => ({ ...base(ctx), page, term, pageKey: pageKey(ctx, page), ...r })),
            "week",
            REWRITE_WEEKS * 7,
          )
        : 0;
  } else {
    const page = item as string;
    let links: { sourceUrl: string; anchorText: string | null }[] | null = [];
    let complete = false;
    try {
      for (let p = 0; p < MAX_LINK_PAGES_PER_TARGET; p++) {
        const answer = await client.urlLinks(site, page, p, signal);
        links.push(...answer.links);
        if (p + 1 >= answer.totalPages) {
          complete = true;
          break;
        }
      }
    } catch (error) {
      refused("GetUrlLinks", page, error);
      links = null;
    }
    write = async (tx) => {
      if (links) await snapshotBacklinks(tx, ctx, page, links, complete);
      return 0;
    };
  }

  await ctx.db.transaction(async (tx) => {
    counted(ctx, await write(tx));
    await saveRejects(tx, ctx, rejected);
    await saveWork(tx, ctx, "step", next);
  });
}

/** SQL: a page key that is a page (`/path`, or `docs.example.com/path` on another hostname). */
const pageKeyLike = (column: ReturnType<typeof sql.raw>) =>
  sql`(${column} like '/%' or ${column} ~ '^[^/?#\s]+\.[^/?#\s]+/')`;

/**
 * The URL of a page key on a Bing site (`https://www.example.com/`): a path is
 * on the site's main hostname (Bing's own when the page rules merge
 * hostnames or have none), a key with a hostname on that hostname. Null when
 * the page is not on the Bing site (its hostname, or a subdomain of it).
 */
export function bingPageUrl(
  pageKey: string,
  rules: PageKeySettings,
  siteUrl: string,
): string | null {
  let site: URL;
  try {
    site = new URL(siteUrl);
  } catch {
    return null;
  }
  const siteHost = normalizeHost(site.hostname);
  const hosts = rules.hostnames.map(normalizeHost).filter(Boolean);
  let host: string;
  let path: string;
  if (pageKey.startsWith("/")) {
    const merged = hosts.length === 0 || (rules.mergeHostnames !== false && hosts.length > 1);
    host = merged ? site.hostname : (hosts[0] as string);
    path = pageKey;
  } else {
    const slash = pageKey.indexOf("/");
    if (slash <= 0) return null;
    host = pageKey.slice(0, slash);
    path = pageKey.slice(slash);
  }
  const bare = normalizeHost(host);
  if (bare !== siteHost && !bare.endsWith(`.${siteHost}`)) return null;
  // The Bing site's own spelling of its hostname (with or without www.).
  if (bare === siteHost) host = site.hostname;
  return `${site.protocol}//${host}${site.port ? `:${site.port}` : ""}${path}`;
}

/**
 * Pages for the weekly job: by Bing impressions over the last 12 weeks in
 * Pragnatics' own copy (the weekly top 100, or a page's terms summed when it was
 * outside it), then by Pragnatics' own pageviews over the last 28 days, so pages
 * with visits but no Bing numbers yet get a turn.
 */
async function rankedPages(ctx: Ctx, week: string): Promise<string[]> {
  if (ctx.config.pageLimit === 0) return [];
  const since = addDays(week, -(RANK_WEEKS * 7 - 1));
  const visitsFrom = new Date(ctx.now().getTime() - PAGEVIEW_DAYS * DAY);
  const rows = await ctx.db.execute<{ page: string | null; page_key: string }>(sql`
    with bing as (
      select page, page_key, sum(impressions)::float8 as impressions from (
        select page, page_key, impressions from bing_pages
        where connector_id = ${ctx.connectorId} and week between ${since} and ${week}
        union all
        select page, page_key, sum(impressions) from bing_page_terms t
        where connector_id = ${ctx.connectorId} and week between ${since} and ${week}
          and not exists (select 1 from bing_pages p where p.connector_id = t.connector_id
            and p.week = t.week and p.page = t.page)
        group by page, page_key, week
      ) w group by page, page_key
    ),
    by_key as (
      select distinct on (page_key) page_key, page, impressions from bing
      order by page_key, impressions desc, page
    ),
    -- Pageviews and site pages of the projects that use this Bing site, from
    -- each project's primary analytics connector (raw pageviews, or stored page totals).
    linked as (
      select project_id from project_connectors where connector_id = ${ctx.connectorId}
    ),
    primaries as (
      select l.connector_id,
        (c.type = 'pragnatics' and coalesce(c.config ->> 'filterBots', 'true') <> 'false') as filter_bots
      from project_connectors l
      join connectors c on c.id = l.connector_id
      where l.is_primary and l.project_id in (select project_id from linked)
    ),
    visits as (
      select page_key, sum(views)::float8 as views from (
        select pv.page_key, count(*)::float8 as views from pageviews pv
        join primaries pr on pr.connector_id = pv.connector_id
        where (not pr.filter_bots or not pv.is_bot)
          and pv.viewed_at >= ${visitsFrom.toISOString()}::timestamptz and ${pageKeyLike(sql.raw("pv.page_key"))}
        group by pv.page_key
        union all
        select page_key, sum(pageviews)::float8 from totals_breakdowns
        where connector_id in (select connector_id from primaries) and kind = 'page'
          and date >= ${visitsFrom.toISOString().slice(0, 10)}::date and ${pageKeyLike(sql.raw("page_key"))}
        group by page_key
      ) seen group by page_key
    )
    select coalesce(b.page, (select s.url from site_pages s
        where s.project_id in (select project_id from linked)
          and s.page_key = coalesce(b.page_key, v.page_key) order by s.url limit 1)) as page,
      coalesce(b.page_key, v.page_key) as page_key
    from by_key b
    full join visits v on v.page_key = b.page_key
    order by coalesce(b.impressions, 0) desc, coalesce(v.views, 0) desc, 1
    limit ${ctx.config.pageLimit}`);
  // Pages with visits only: their URL from the key (a key with a hostname
  // is on that hostname), kept only when on the Bing site.
  const pages = rows
    .map((r) => r.page ?? bingPageUrl(r.page_key, ctx.pageKeys, ctx.config.siteUrl))
    .filter((p): p is string => p !== null);
  return [...new Set(pages)];
}

/** That week's top 100 search terms. */
async function topTerms(ctx: Ctx, week: string): Promise<string[]> {
  const rows = await ctx.db
    .select({ term: bingTerms.term })
    .from(bingTerms)
    .where(and(byConnector(ctx, bingTerms), eq(bingTerms.week, week)))
    .orderBy(desc(bingTerms.impressions), desc(bingTerms.clicks), bingTerms.term)
    .limit(TOP_TERMS);
  return rows.map((r) => r.term);
}

/** The term and page pairs with the most impressions over the last 12 weeks. */
async function topPairs(ctx: Ctx, week: string): Promise<[string, string][]> {
  if (ctx.config.pairLimit === 0) return [];
  const since = addDays(week, -(RANK_WEEKS * 7 - 1));
  const rows = await ctx.db
    .select({ page: bingPageTerms.page, term: bingPageTerms.term })
    .from(bingPageTerms)
    .where(
      and(
        byConnector(ctx, bingPageTerms),
        gte(bingPageTerms.week, since),
        lte(bingPageTerms.week, week),
      ),
    )
    .groupBy(bingPageTerms.page, bingPageTerms.term)
    .orderBy(desc(sql`sum(${bingPageTerms.impressions})`), bingPageTerms.page, bingPageTerms.term)
    .limit(ctx.config.pairLimit);
  return rows.map((r) => [r.page, r.term]);
}

/** Pages with links from other sites, most linked first, up to the page limit. */
async function linkTargets(ctx: Ctx): Promise<string[]> {
  if (ctx.config.pageLimit === 0) return [];
  const found = new Map<string, number>();
  for (let page = 0; page < MAX_LINK_COUNT_CALLS && found.size < ctx.config.pageLimit; page++) {
    const answer = await ctx.client.linkCounts(ctx.config.siteUrl, page, ctx.signal);
    for (const link of answer.links)
      found.set(link.page, Math.max(found.get(link.page) ?? 0, link.count));
    if (page + 1 >= answer.totalPages) break;
  }
  return [...found]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, ctx.config.pageLimit)
    .map(([page]) => page);
}
