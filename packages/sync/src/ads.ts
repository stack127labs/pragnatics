// Ad network sync: one job for every ad connector (AdSense, Mediavine,
// Ezoic, Raptive, Google Ad Manager, MGID, Sovrn, Freestar).
//
// The worker (every 5 minutes) asks `adsDue` whether an ad
// connector has work, then runs `syncAds`:
//
// - Daily job (once a day): the days since the newest day Pragnatics has, and
//   always the last 3 days again, because networks still change recent
//   revenue; older days not final yet have their totals read again too, until
//   the network marks them final or its month-close margin passes (AD_FINAL,
//   dayFinal). Each day is read in full: the network's day totals (one call per
//   up to 90 days), then the day's pages (most revenue first, up to the
//   connector's page limit). Today is never read: it is not over. Its place
//   is kept: stream `ads_daily_pages` holds the job's first day until it is
//   done (its `updated_at` is when the job started: days whose totals were
//   read since then are not read again), the days whose pages are read have
//   `ad_day_state.pages`, and a day whose pages are read in parts keeps the
//   network's place in `ad_day_state.pages_cursor`. So a run that stops goes
//   on where it stopped: in the totals (90 days a call), between days, even
//   inside one big day. An unfinished job is due at once.
// - First copy (once): every day's totals as far back as the network allows
//   (at most 3 years), newest first, 90 days per call; then the pages of
//   each day with revenue, newest first. A network without page rows
//   (Ad Manager, MGID, Sovrn) reads totals only. Its place is the database itself
//   (days read, days whose pages are read), so a stop only pauses it.
// - New metrics (once per catalog version): a day's totals and its page rows
//   each record the catalog version whose metrics they have in full
//   (`ad_day_state.metrics_version`, `pages_metrics_version`). Stored days
//   with an older one are read again, totals (90 days a call, newest first)
//   and then pages, after the first copy, paced like it. A read sets the
//   version only when every optional metric group came (or was refused: a
//   refused group is recorded in ad_metric_groups and not asked again for
//   this catalog version), also when the network gives no row (its old row
//   is then kept, never removed). A read where a group failed (a server
//   error, a timeout) keeps the day's old metrics of that group and counts a
//   try (`metrics_tries`): the day is read again an hour later at the
//   earliest, at most METRIC_TRIES times per catalog version, so it never
//   loops. Days past the network's history are marked without a call; a
//   network with no catalog metrics (Sovrn) marks every day without a call.
// - Capped days (once per raise of the page limit): a day whose pages
//   stopped at the page limit records it (`ad_day_state.pages_limit`); the
//   same job reads again the days capped by a lower limit than the
//   connector's now, newest first, paced and in parts like any read.
// - No network keeps a day's page list still while it is read in parts, so
//   a day read in more than one part is complete only when two whole reads
//   in a row give the same list (same pages, same numbers): its first whole
//   read is confirmed by a second (about twice the page calls; a day read
//   in one part is one answer and costs nothing more). The day starts again
//   (the parts read go) when the client says the list moved (`restart`:
//   Ezoic, Freestar), a page comes in two parts, the cheap end-of-day check
//   fails (the rows read don't match the network's count, or the day's
//   totals asked again, and those totals moved while it was read:
//   endOfDayCheck), or two whole reads differ. A day read in page order
//   (Ezoic, Freestar: `pagesInPageOrder`, not capped) can't lose rows to a
//   number change, so its two reads need the same pages only (the later
//   read's numbers are kept) and its end-of-day check counts rows only. At
//   most PAGE_RESTARTS restarts for one read of a day, counted over every
//   run (`pages_check.restarts`); then the rows read are kept, marked
//   incomplete (never complete), and the day is read again later, paced, at
//   most PAGE_TRIES times. One day's read takes at most DAY_SHARE of a run;
//   then the run goes on with the other days and jobs, and the day goes on
//   in the next run, so a day that keeps changing never starves the rest.
//   Rows set aside are saved only from the read that is stored.
// - Page rows read again replace the stored ones only when the day's whole
//   new list is read: parts go to ad_pages_next and are swapped in at the
//   end, in one transaction, so a stop or a failure never loses page rows.
// - Days are the network's own days in its own time zone (unknown for some
//   networks: then UTC decides which day is "yesterday").
// - A "slow down" answer (HTTP 429) pauses the connector for 15 minutes. A
//   refused key is marked and the next project's key is tried.

import {
  AD_FINAL,
  AD_NETWORKS,
  type AdClient,
  type AdClientOptions,
  type AdDay,
  type AdMetricsOutcome,
  type AdPage,
  type AdReject,
  type AdSettings,
  type AdType,
  addDay,
  adSettings,
  chunks,
  createAdClient,
  eachDay,
  HttpError,
  isAdType,
} from "@pragnatics/connectors";
import {
  AD_METRIC_TRIES,
  AD_METRICS_VERSION,
  adPageKey,
  minorDigits,
  type PageKeySettings,
  PragnaticsError,
} from "@pragnatics/core";
import {
  assertDatabaseCurrent,
  type createDb,
  type Database,
  MAINTENANCE_LOCK,
  pageRulesOf,
  schema,
} from "@pragnatics/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { setCursor, storableRaw, upsert } from "./bing.ts";
import { causeChain, KeyRefused, withKeys } from "./credentials.ts";
import { dailyDueAt, dueBy, failedRetryAt } from "./due.ts";
import { describeError, isPermanentFailure, type SyncOptions, type SyncOutcome } from "./engine.ts";
import { reportLock } from "./report-lock.ts";

const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  adDaily,
  adPages,
  adPagesNext,
  adDayState,
  adMetricGroups,
} = schema;

type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
type SyncRunStats = schema.SyncRunStats;
type AdPagesCheck = schema.AdPagesCheck;
type AdPagesPrint = schema.AdPagesPrint;

const MINUTE = 60_000;
/** After a "slow down" answer: no calls for this long (or longer when the network asks). */
const QUOTA_WAIT_MS = 15 * MINUTE;
/** Networks change recent revenue: the last this many days are read again every day. */
export const ADS_REREAD_DAYS = 3;
/** A connector's first daily job reads this many days; the first copy reads the rest. */
const FIRST_DAILY_DAYS = 30;
/** How long a run waits for a setup check using the connector's Ad Manager report. */
const REPORT_WAIT_MS = 5 * MINUTE;
/** Days of totals per call, unless the network says fewer (`totalsDaysPerCall`, Sovrn). */
const TOTALS_CHUNK_DAYS = 90;
/** Reads of a day whose metrics came incomplete, per catalog version, before it is left as it is. */
export const METRIC_TRIES = AD_METRIC_TRIES;
/**
 * Times one read of a day's pages starts again because the network's list
 * changed under it, over every run, job and key (`pages_check.restarts`);
 * then the day is kept as incomplete and read again later (PAGE_TRIES).
 */
export const PAGE_RESTARTS = 3;
/**
 * The share of a run's time one day's page read may take; then the run
 * reads the other days and jobs, and the day goes on in the next run.
 */
export const DAY_SHARE = 0.5;
/** Rows set aside kept with a read in parts until it is stored (the rest are counted). */
const READ_REJECTS = 1000;
/**
 * Later reads of a day whose pages ended incomplete, before it is left as it
 * is (marked incomplete) until something else reads it again (the daily job
 * for a recent day, new metrics, a raised page limit).
 */
export const PAGE_TRIES = 5;
/** The wait before a day whose pages ended incomplete is read again: 1 hour, doubling, at most a day. */
const PAGE_RETRY_MS = 60 * MINUTE;
const PAGE_RETRY_MAX_MS = 24 * 60 * MINUTE;
/** The wait before a day whose metrics came incomplete is read again. */
const METRIC_RETRY_MS = 60 * MINUTE;
const V = AD_METRICS_VERSION;

/** A day may be read again for its metrics: tries left, the last one a while ago. */
const retryOk = (now: Date) => sql`(metrics_tries_version < ${V} or metrics_tries < ${METRIC_TRIES})
  and (metrics_tried_at is null
    or metrics_tried_at < ${new Date(now.getTime() - METRIC_RETRY_MS).toISOString()}::timestamptz)`;
/**
 * SQL (on ad_day_state `s`): a day whose pages ended incomplete may be read
 * again now: tries left, and its wait over (an hour after the first, then
 * twice as long each time, at most a day).
 */
const incompleteDue = (
  now: Date,
) => sql`s.pages and s.pages_incomplete and s.pages_tries < ${PAGE_TRIES}
  and (s.pages_tried_at is null or s.pages_tried_at <= ${now.toISOString()}::timestamptz
    - least(${PAGE_RETRY_MAX_MS}, ${PAGE_RETRY_MS} * power(2, greatest(s.pages_tries - 1, 0)))
      * interval '1 millisecond')`;
/** A day's totals or page rows lack metrics of the current catalog. */
const metricsOld = sql`(metrics_version < ${V} or (pages and pages_metrics_version < ${V}))`;
/**
 * The state of a read that came back without some metrics: one more try,
 * and the totals' (or page rows') version goes below the current one, also
 * for a day read in full before (a nightly re-read of a recent day), so the
 * day is read again (an hour later at the earliest, at most METRIC_TRIES times).
 */
const tried = (now: Date, what: "totals" | "pages") => ({
  metricsTries: sql`case when ${adDayState.metricsTriesVersion} = ${V} then ${adDayState.metricsTries} + 1 else 1 end`,
  metricsTriesVersion: V,
  metricsTriedAt: now,
  ...(what === "totals"
    ? { metricsVersion: sql`least(${adDayState.metricsVersion}, ${V - 1})` }
    : { pagesMetricsVersion: sql`least(${adDayState.pagesMetricsVersion}, ${V - 1})` }),
});

export interface AdsSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the network client. Tests point it at a local server. */
  createAdClient?: (
    type: AdType,
    config: Record<string, unknown>,
    secret: string | null,
    options?: AdClientOptions,
  ) => AdClient;
}

const adDayFormatters = new Map<string, Intl.DateTimeFormat>();

/** The network's today (YYYY-MM-DD) in its time zone, or UTC when the network does not say. */
export function networkDay(timeZone: string | null, now: Date): string {
  const tz = timeZone ?? "UTC";
  let fmt = adDayFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    adDayFormatters.set(tz, fmt);
  }
  return fmt.format(now);
}

// ---------------------------------------------------------------------------
// Is there work?
// ---------------------------------------------------------------------------

export interface AdsDue {
  daily: boolean;
  /** The first copy is not finished. */
  history: boolean;
  /**
   * Stored days lack metrics of the current catalog (and may be read again
   * now), their pages stopped at a lower page limit than the connector's
   * now, or their pages ended incomplete and may be read again now.
   */
  reread: boolean;
  /** The network asked to slow down: no calls before this time. */
  retryAt: Date | null;
}

export async function adsDue(db: Database, connectorId: string, now: Date): Promise<AdsDue> {
  const rows = await db
    .select({ stream: syncState.stream, cursor: syncState.cursor })
    .from(syncState)
    .where(eq(syncState.connectorId, connectorId));
  const cursor = (stream: schema.SyncStream) =>
    rows.find((r) => r.stream === stream)?.cursor ?? null;
  const cooldown = cursor("properties");
  const retryAt = cooldown && cooldown > now ? cooldown : null;
  if (retryAt) return { daily: false, history: false, reread: false, retryAt };
  const [last] = await db
    .select({ status: syncRuns.status, finishedAt: syncRuns.finishedAt })
    .from(syncRuns)
    .where(and(eq(syncRuns.connectorId, connectorId), sql`${syncRuns.status} <> 'running'`))
    .orderBy(desc(syncRuns.startedAt))
    .limit(1);
  if (!dueBy(failedRetryAt(last), now))
    return { daily: false, history: false, reread: false, retryAt: null };
  const [old] = await db.execute<{ any: boolean }>(sql`
    select exists (select 1 from ad_day_state where connector_id = ${connectorId}::uuid
      and ${metricsOld} and ${retryOk(now)}) as any`);
  // Days capped by a lower page limit than the connector's now: read again.
  const limit = await pageLimitOf(db, connectorId);
  const [capped] = limit
    ? await db.execute<{ any: boolean }>(sql`
        select exists (select 1 from ad_day_state s where s.connector_id = ${connectorId}::uuid
          and (${cappedBelow(limit)} or ${incompleteDue(now)})) as any`)
    : [];
  return {
    // A daily job a run left unfinished (even a forced one, the day after the
    // last one finished) goes on at once.
    daily: cursor("ads_daily_pages") !== null || dueBy(dailyDueAt(cursor("ads_daily")), now),
    history: cursor("ads_history") === null,
    // Days whose totals or pages lack the current catalog's metrics, whose
    // pages stopped at a lower page limit than now, or whose pages ended
    // incomplete and may be read again now.
    reread: old?.any === true || capped?.any === true,
    retryAt: null,
  };
}

/** The connector's page limit, when it reads page rows (else 0). */
async function pageLimitOf(db: Database, connectorId: string): Promise<number> {
  const [c] = await db
    .select({ type: connectors.type, config: connectors.config })
    .from(connectors)
    .where(eq(connectors.id, connectorId));
  if (!c || !isAdType(c.type) || !AD_NETWORKS[c.type].pages) return 0;
  try {
    return adSettings(c.type, c.config).pageLimit;
  } catch {
    // Settings it can't read: the run itself says what is wrong.
    return 0;
  }
}

/** One line about an ad connector's run, for the worker log and the CLI. */
export function adsSummary(stats: SyncRunStats): string {
  const a = stats.ads ?? {};
  const parts = [
    a.daily ? "daily job done" : "daily job not done",
    `${a.days ?? 0} days read`,
    `${a.rows ?? 0} rows written`,
  ];
  if (a.historyFinished) parts.push("first copy done");
  else if (a.historyLeft) parts.push(`first copy: ${a.historyLeft} days of pages left`);
  if (a.rereadFinished) parts.push("older days read again for new metrics");
  else if (a.rereadLeft) parts.push(`new metrics: ${a.rereadLeft} older days left to read again`);
  if (a.cappedDays) parts.push(`${a.cappedDays} days at the network's page row limit`);
  if (a.incompleteDays)
    parts.push(
      `${a.incompleteDays} days whose page list kept changing (kept as incomplete, read again later)`,
    );
  parts.push(`${stats.requests ?? 0} requests`);
  if (stats.rejected) parts.push(`${stats.rejected} rows set aside`);
  if (stats.propertiesRetryAt)
    parts.push(`the network asked to slow down: no calls until ${stats.propertiesRetryAt}`);
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

interface Ctx {
  db: Database;
  connectorId: string;
  type: AdType;
  settings: AdSettings;
  pageKeys: PageKeySettings;
  client: AdClient;
  stats: SyncRunStats & { ads: NonNullable<SyncRunStats["ads"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
  /** The most time one day's page read may take in this run (DAY_SHARE). */
  dayMs: number;
  /** Days kept as incomplete in this run: not read again in it. */
  spent: Set<string>;
  /** Days whose read used its share of this run: read again in the next run. */
  paused: Set<string>;
}

const NOTHING_ELSE =
  "Ad connectors have no re-import or history copy command: the sync copies the history by itself, reads the last 3 days again every day, and older days' totals until they are final";

export async function syncAds(
  conn: Conn,
  connectorId: string,
  options: AdsSyncOptions,
): Promise<SyncOutcome> {
  if (options.reimport || options.historyCopy) return { status: "skipped", reason: NOTHING_ELSE };
  const { db } = conn;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const runStarted = now().getTime();

  // One run per connector, and none during a database upgrade (as for Search Console).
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

    const due = await adsDue(db, connectorId, now());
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
      ads: { rows: 0, days: 0 },
    };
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
    let client: AdClient | undefined;
    let earlierRequests = 0;
    const requestsSoFar = () => earlierRequests + (client?.requests ?? 0);
    try {
      const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
      if (!c) throw new PragnaticsError(`Connector ${connectorId} not found`);
      if (!isAdType(c.type)) throw new PragnaticsError(`${c.name} is not an ad network connector`);
      const type = c.type;
      const settings = adSettings(type, c.config);
      // Optional metric groups the network refused for this catalog version: not asked.
      const refused = await db
        .select({ group: adMetricGroups.group })
        .from(adMetricGroups)
        .where(and(eq(adMetricGroups.connectorId, connectorId), eq(adMetricGroups.version, V)));
      // Shared by every key tried: a refused key gives no day more time.
      const dayMs = Math.max(0, options.deadline.getTime() - runStarted) * DAY_SHARE;
      const spent = new Set<string>();
      const paused = new Set<string>();
      await withKeys(db, c, options.secretKey, log, async (secret) => {
        earlierRequests = requestsSoFar();
        client = (options.createAdClient ?? createAdClient)(type, c.config, secret, {
          // Ad Manager: the connector's own hidden report, used by one caller at a time.
          reportKey: connectorId,
          lockReport: reportLock(db, { waitMs: REPORT_WAIT_MS, signal: abort.signal }),
          skipMetricGroups: refused.map((r) => r.group),
        });
        try {
          const ctx: Ctx = {
            db,
            connectorId,
            type,
            settings,
            // Ad network pages get page keys with the connector's own page rules.
            pageKeys: pageRulesOf(c),
            client,
            stats,
            signal: abort.signal,
            timeLeft: () => now() < options.deadline && !abort.signal.aborted,
            now,
            log,
            dayMs,
            spent,
            paused,
          };
          if (due.daily || options.force) {
            stats.ads.daily = await dailyJob(ctx);
            if (!stats.ads.daily) stats.more = true;
          }
          if (due.history) {
            stats.ads.historyFinished = ctx.timeLeft() && (await historyJob(ctx));
            if (!stats.ads.historyFinished) stats.more = true;
          }
          // After the first copy: its days are read with the current catalog already.
          if (due.reread && (!due.history || stats.ads.historyFinished)) {
            stats.ads.rereadFinished = ctx.timeLeft() && (await rereadJob(ctx));
            if (!stats.ads.rereadFinished) stats.more = true;
          }
        } catch (error) {
          throw siteRefused(type, error) ?? error;
        }
      });
      stats.requests = requestsSoFar();
      return await finish(stats.more ? "partial" : "success");
    } catch (error) {
      stats.requests = requestsSoFar();
      if (await saveCooldown(db, connectorId, error, client, now(), stats)) {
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
 * Raptive answers 404 for a site that is missing or that the key cannot see
 * (its error docs): a refused key, so the next project's key is tried, as
 * GitHub's 404 for a repo a token lost.
 */
function siteRefused(type: AdType, error: unknown): KeyRefused | null {
  if (type !== "raptive") return null;
  const missing = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && e.status === 404,
  );
  return missing
    ? new KeyRefused(`${describeError(error)} (this key cannot see the site)`, error)
    : null;
}

/** The network said "too many calls" (429 or 503): a pause, not a failure. */
async function saveCooldown(
  db: Database,
  connectorId: string,
  error: unknown,
  client: AdClient | undefined,
  now: Date,
  stats: SyncRunStats,
) {
  const throttle = causeChain(error).find(
    (e): e is HttpError => e instanceof HttpError && (e.status === 429 || e.status === 503),
  );
  if (!throttle) return false;
  const wait = Math.max(QUOTA_WAIT_MS, client?.cooldownRemainingMs ?? 0, throttle.retryAfter ?? 0);
  const retryAt = new Date(Math.min(8.64e15, now.getTime() + wait));
  await setCursor(db, connectorId, "properties", retryAt, true);
  stats.propertiesRetryAt = retryAt.toISOString();
  return true;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

const clean = (text: string) => text.replaceAll("\u0000", "");

/** Pragnatics' page key for a network's page (a full URL, or a path): adPageKey, as the re-count builds it. */
const pageKey = (ctx: Ctx, page: string) => adPageKey(page, ctx.pageKeys);

/** A reject as stored (sync_rejects): text cleaned and cut, raw made storable. */
type StoredReject = NonNullable<AdPagesCheck["rejected"]>[number];
const storedReject = (r: AdReject): StoredReject => ({
  sourceId: clean(r.sourceId).slice(0, 500),
  reason: clean(r.reason).slice(0, 500),
  raw: storableRaw(r.raw),
});

async function saveRejects(tx: Tx, ctx: Ctx, rejected: AdReject[]) {
  await saveStored(tx, ctx, rejected.map(storedReject), rejected.length);
}

/** Rejects ready to store; `count`: all of them (`rejected` may be a sample). */
async function saveStored(tx: Tx, ctx: Ctx, rejected: StoredReject[], count: number) {
  if (!count) return;
  ctx.stats.rejected = (ctx.stats.rejected ?? 0) + count;
  const unique = [...new Map(rejected.map((r) => [r.sourceId, r])).values()];
  for (let i = 0; i < unique.length; i += 500)
    await tx
      .insert(syncRejects)
      .values(
        unique
          .slice(i, i + 500)
          .map((r) => ({ connectorId: ctx.connectorId, kind: "ads" as const, ...r })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: { reason: sql`excluded.reason`, raw: sql`excluded.raw`, lastSeenAt: sql`now()` },
      });
}

const counted = (ctx: Ctx, rows: number) => {
  ctx.stats.ads.rows = (ctx.stats.ads.rows ?? 0) + rows;
};

const numbers = (r: AdDay) => ({
  currency: r.currency,
  revenue: r.revenue,
  impressions: r.impressions,
  clicks: r.clicks,
  pageviews: r.pageviews,
  // Always set: a day read again replaces the metrics it had (see writeTotals for a failed group).
  metrics: r.metrics ?? {},
});

/**
 * Records the optional metric groups the network refused (not asked again
 * for this catalog version) and says whether any failed (the read's metrics
 * are incomplete).
 */
async function noteMetrics(tx: Tx, ctx: Ctx, outcome: AdMetricsOutcome | undefined) {
  const refused = outcome?.unsupported ?? [];
  if (refused.length) {
    await tx
      .insert(adMetricGroups)
      .values(refused.map((group) => ({ connectorId: ctx.connectorId, group, version: V })))
      .onConflictDoUpdate({
        target: [adMetricGroups.connectorId, adMetricGroups.group],
        set: { version: V, refusedAt: ctx.now() },
      });
    ctx.log(
      `${AD_NETWORKS[ctx.type].title}: the network refused these metrics for this account, left out: ${refused.join(", ")}`,
    );
  }
  const failed = outcome?.failed ?? [];
  if (failed.length)
    ctx.log(
      `${AD_NETWORKS[ctx.type].title}: these metrics did not come (read again later): ${failed.join(", ")}`,
    );
  return failed.length > 0;
}

/** Days in a list, as SQL `date in (…)`. */
const inDays = (column: unknown, days: string[]) =>
  sql`${column} in (${sql.join(
    days.map((d) => sql`${d}::date`),
    sql`, `,
  )})`;

/** The last day of a day's month. */
const monthEnd = (day: string) => {
  const [y = 0, m = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/**
 * Whether a day read now is final: outside the last 3 days, and either marked
 * final by the network (`flag` networks, AD_FINAL) or past its month's end
 * plus the network's margin. A day not final stays "fresh": its totals are
 * read again in every daily job (pages only in the last 3 days).
 */
export function dayFinal(
  type: AdType,
  day: string,
  today: string,
  row: Pick<AdDay, "final"> | undefined,
): boolean {
  if (day >= addDay(today, -ADS_REREAD_DAYS)) return false;
  const rule = AD_FINAL[type];
  if (rule.by === "flag" && row?.final === true) return true;
  return today > addDay(monthEnd(day), rule.marginDays);
}

/**
 * Writes days' totals and their state. A day the network gives no row for
 * loses its old row (its numbers were taken back); its page flag is kept.
 * Every row is stored as the network sends it, all-zero ones too (Mediavine
 * sends them for every day before the site joined): the answers start a
 * connector's history at its first day with any number (packages/stats/src/ads.ts).
 * `reread` (new metrics for stored days): a day without a row keeps its old
 * one, and its stored page rows (not read again). `failed` (an optional metric group did not come): each row keeps its
 * old metrics where the new read has none, and the days keep their metrics
 * version (one more try) instead of getting the current one.
 */
async function writeTotals(
  tx: Tx,
  ctx: Ctx,
  days: string[],
  rows: Map<string, AdDay>,
  reread: boolean,
  failed: boolean,
) {
  const today = networkDay(ctx.settings.timeZone, ctx.now());
  const given = days.flatMap((d) => {
    const r = rows.get(d);
    return r ? [{ connectorId: ctx.connectorId, date: d, ...numbers(r) }] : [];
  });
  if (failed && given.length) {
    const old = await tx
      .select({ date: adDaily.date, metrics: adDaily.metrics })
      .from(adDaily)
      .where(
        and(
          eq(adDaily.connectorId, ctx.connectorId),
          inDays(
            adDaily.date,
            given.map((g) => g.date),
          ),
        ),
      );
    const before = new Map(old.map((o) => [o.date, o.metrics]));
    for (const g of given) g.metrics = { ...before.get(g.date), ...g.metrics };
  }
  const missing = reread ? [] : days.filter((d) => !rows.has(d));
  for (let i = 0; i < missing.length; i += 1000)
    await tx
      .delete(adDaily)
      .where(
        and(
          eq(adDaily.connectorId, ctx.connectorId),
          inDays(adDaily.date, missing.slice(i, i + 1000)),
        ),
      );
  counted(ctx, await upsert(tx, adDaily, [adDaily.connectorId, adDaily.date], given));
  await upsert(
    tx,
    adDayState,
    [adDayState.connectorId, adDayState.date],
    days.map((d) => ({
      connectorId: ctx.connectorId,
      date: d,
      state: dayFinal(ctx.type, d, today, rows.get(d)) ? ("final" as const) : ("fresh" as const),
      readAt: ctx.now(),
    })),
  );
  // A day read again that the network no longer gives keeps its old row and
  // its stored page rows: nothing to read for its pages either (an empty new
  // page list would wipe them).
  const kept = reread && !failed ? days.filter((d) => !rows.has(d)) : [];
  for (let i = 0; i < kept.length; i += 1000)
    await tx
      .update(adDayState)
      .set({ pagesMetricsVersion: V })
      .where(
        and(
          eq(adDayState.connectorId, ctx.connectorId),
          inDays(adDayState.date, kept.slice(i, i + 1000)),
        ),
      );
  for (let i = 0; i < days.length; i += 1000)
    await tx
      .update(adDayState)
      .set(failed ? tried(ctx.now(), "totals") : { metricsVersion: V })
      .where(
        and(
          eq(adDayState.connectorId, ctx.connectorId),
          inDays(adDayState.date, days.slice(i, i + 1000)),
        ),
      );
}

/** "paused": the day used its share of the run (DAY_SHARE), the run has time left. */
type PagesRead = "done" | "unavailable" | "stopped" | "paused";

/**
 * Whether a day's stored page rows add up to less than its revenue (beyond
 * rounding: more than 0.01 and more than 1% short): the network listed only
 * part of its pages (Mediavine lists only its top pages per day). Revenue
 * only: Mediavine's pageviews arrive days late. Migration 0029 uses the same rule.
 */
const partialPages = (connectorId: string, date: string) => sql`coalesce((
  select coalesce(d.revenue, 0) - coalesce((select sum(p.revenue) from ad_pages p
      where p.connector_id = d.connector_id and p.date = d.date), 0)
    > greatest(0.01, coalesce(d.revenue, 0) * 0.01)
  from ad_daily d where d.connector_id = ${connectorId} and d.date = ${date}::date), false)`;

/** The day's totals the end-of-day check compares a page read with. */
type DayNumbers = { revenue: string | null; impressions: number | null };

/** Exact decimal text without its extra zeros ("1.250" and "1.25" are the same). */
function sameNumber(a: string | number | null, b: string | number | null) {
  const norm = (v: string | number | null) => {
    if (v === null) return null;
    let t = String(v).trim();
    const neg = t.startsWith("-");
    if (neg) t = t.slice(1);
    if (t.includes(".")) t = t.replace(/0+$/, "").replace(/\.$/, "");
    t = t.replace(/^0+(?=\d)/, "");
    return neg && t !== "0" ? `-${t}` : t;
  };
  return norm(a) === norm(b);
}

/** The digits after the point of a currency's smallest unit (ISO 4217, packages/core/src/currency.ts). */
export { minorDigits };

/**
 * How far a day's page rows may add up from its revenue and still match:
 * one smallest unit of the currency (0.01 USD, 1 JPY, 0.001 KWD), as exact
 * decimal text. Kept tight on purpose: a day whose pages differ by more
 * (rounding over many rows, or a network that lists its pages that way)
 * goes on to the confirm read only when its totals did not move while it
 * was read, so a gap only costs a read again when the totals moved.
 */
export function tolerance(currency: string): string {
  const d = minorDigits(currency);
  return d === 0 ? "1" : `0.${"0".repeat(d - 1)}1`;
}

/**
 * The cheap end-of-day checks of a day whose pages were read in parts: early
 * signs that the list moved under the read, each a call or two at most. They
 * never prove a read complete: only the confirm read does (readPages). After
 * the last part the rows read (in ad_pages_next) are checked against facts
 * read apart from them:
 * 1. the network's own count of the day's rows, when it gives one (Ezoic,
 *    Freestar): the pages read (rows set aside included) must be as many;
 * 2. the day's totals, asked again now (one call; two for Raptive, whose
 *    totals ask video earnings too): the page rows' revenue must add up to
 *    the day's revenue within one smallest unit of its currency
 *    (`tolerance`), and their impressions to the day's impressions where
 *    every row and the day give them (exactly). Not for a day read in page
 *    order (`byPage`: Ezoic, Freestar, not capped): a number change can't
 *    move its rows, so its totals would only say the numbers moved.
 * A page read twice is caught as each part is written (readPages).
 * When the totals don't add up (2), the network may simply list its pages
 * that way (Mediavine lists only its top pages; Raptive says its pages can
 * differ from the site total by about 1%): if the day's totals are the same
 * as before the read began (`before`), the gap is taken as the network's
 * own and the read goes on to the confirm read. Otherwise the list may have
 * changed under the read: it is read again at once.
 * `reason` when the read failed; `now`: the totals asked now (the next
 * read's `before`), when asked.
 */
async function endOfDayCheck(
  ctx: Ctx,
  date: string,
  check: AdPagesCheck,
  total: number | undefined,
  byPage: boolean,
): Promise<{ reason?: string; now?: DayNumbers }> {
  const nextOfDay = and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date));
  const stored = await ctx.db.$count(adPagesNext, nextOfDay);
  // Rows the network listed but the client set aside are pages too.
  const pages = stored + (check.listed - check.kept);
  if (total !== undefined && pages !== total)
    return { reason: `${pages} pages read, the network counts ${total}` };
  // Read in page order, a number that changes moves no row: the totals
  // would only say the numbers moved (a recent day's do), not that a page
  // was missed. The count, the client's place check and the confirm read's
  // pages are the checks.
  if (byPage) return {};
  const fresh = await ctx.client.days(date, date, ctx.signal);
  const day = fresh.rows.find((r) => r.date === date);
  const now: DayNumbers = { revenue: day?.revenue ?? null, impressions: day?.impressions ?? null };
  const dayRevenue = now.revenue ?? "0";
  const currency =
    day?.currency ??
    (
      await ctx.db
        .select({ currency: adPagesNext.currency })
        .from(adPagesNext)
        .where(nextOfDay)
        .limit(1)
    )[0]?.currency ??
    "USD";
  const [sum] = await ctx.db.execute<{
    rows: number;
    revenue: string;
    close: boolean;
    impressions: string | null;
    withImpressions: number;
  }>(sql`
    select count(*)::int as rows, coalesce(sum(revenue), 0)::text as revenue,
      abs(coalesce(sum(revenue), 0) - ${dayRevenue}::numeric) <= ${tolerance(currency)}::numeric as close,
      sum(impressions)::text as impressions, count(impressions)::int as "withImpressions"
    from ad_pages_next where connector_id = ${ctx.connectorId} and date = ${date}::date`);
  const revenueOk = sum?.close === true;
  const impressionsOk =
    now.impressions === null ||
    !sum ||
    sum.rows === 0 ||
    sum.withImpressions < sum.rows ||
    sameNumber(sum.impressions, now.impressions);
  if (revenueOk && impressionsOk) return { now };
  // Totals that did not move only say the gap is the network's own; the
  // confirm read still decides whether the read is complete.
  const before = check.before;
  if (
    before &&
    sameNumber(before.revenue, now.revenue) &&
    sameNumber(before.impressions, now.impressions)
  )
    return { now };
  return {
    reason: `its page rows add up to ${sum?.revenue ?? "0"} of the day's ${now.revenue ?? "no"} revenue${
      impressionsOk ? "" : ` (impressions ${sum?.impressions ?? "0"} of ${now.impressions})`
    }, and the day's totals changed while it was read`,
    now,
  };
}

/**
 * What a whole read of a day's list gave (its rows in ad_pages_next), to
 * compare with the next whole read: the rows' count, the rows set aside,
 * and digests of every row's page and numbers, and of their metrics. Pages
 * as the network gave them, not their page keys: a page rule change between
 * the two reads is not a change of the list.
 */
async function readPrint(
  ctx: Ctx,
  date: string,
  check: AdPagesCheck,
  failed: boolean,
  capped: boolean,
): Promise<AdPagesPrint> {
  const [p] = await ctx.db.execute<{
    rows: number;
    numbers: string;
    metrics: string;
    pages: string;
  }>(sql`
    select count(*)::int as rows,
      md5(coalesce(jsonb_agg(jsonb_build_array(page, currency, trim_scale(revenue),
        impressions, clicks, pageviews) order by page), '[]'::jsonb)::text) as numbers,
      md5(coalesce(jsonb_agg(jsonb_build_array(page, metrics) order by page), '[]'::jsonb)::text)
        as metrics,
      md5(coalesce(jsonb_agg(page order by page), '[]'::jsonb)::text) as pages
    from ad_pages_next where connector_id = ${ctx.connectorId} and date = ${date}::date`);
  return {
    rows: p?.rows ?? 0,
    aside: check.listed - check.kept,
    numbers: p?.numbers ?? "",
    metrics: p?.metrics ?? "",
    pages: p?.pages ?? "",
    capped,
    metricsFailed: failed,
  };
}

/**
 * Two whole reads gave the same list: as many rows and rows set aside, and
 * the same pages. Read in page order (`byPage`: Ezoic, Freestar), neither
 * read cut at the page limit, a number that changes can't move a row, so
 * the pages are enough (the later read's numbers are kept: a recent day's
 * still move). Else (Raptive, Mediavine: most revenue first, or an opaque
 * order) the numbers must be the same too, and the metrics, unless a
 * read's optional metrics failed (the day's page metrics are then read
 * again later anyway).
 */
const samePrint = (a: AdPagesPrint, b: AdPagesPrint, byPage: boolean) =>
  a.rows === b.rows &&
  a.aside === b.aside &&
  (byPage && !a.capped && !b.capped && a.pages !== undefined
    ? a.pages === b.pages
    : a.numbers === b.numbers && (a.metricsFailed || b.metricsFailed || a.metrics === b.metrics));

/** The day's stored totals: what is known before a read begins. */
async function storedNumbers(ctx: Ctx, date: string): Promise<DayNumbers> {
  const [d] = await ctx.db
    .select({ revenue: adDaily.revenue, impressions: adDaily.impressions })
    .from(adDaily)
    .where(and(eq(adDaily.connectorId, ctx.connectorId), eq(adDaily.date, date)));
  return { revenue: d?.revenue ?? null, impressions: d?.impressions ?? null };
}

/**
 * The read's rows (ad_pages_next) replace the day's stored page rows, in
 * one transaction. A read whose metrics failed keeps each page's old metrics
 * where the new rows have none.
 */
async function swapIn(tx: Tx, ctx: Ctx, date: string, failed: boolean) {
  if (failed)
    await tx.execute(sql`
      update ad_pages_next n set metrics = o.metrics || n.metrics
      from ad_pages o
      where n.connector_id = ${ctx.connectorId} and n.date = ${date}::date
        and o.connector_id = n.connector_id and o.date = n.date and o.page = n.page`);
  await tx
    .delete(adPages)
    .where(and(eq(adPages.connectorId, ctx.connectorId), eq(adPages.date, date)));
  await tx.execute(sql`
    insert into ad_pages (connector_id, date, page, page_key, currency, revenue,
      impressions, clicks, pageviews, metrics)
    select connector_id, date, page, page_key, currency, revenue, impressions, clicks,
      pageviews, metrics
    from ad_pages_next where connector_id = ${ctx.connectorId} and date = ${date}::date`);
  await tx
    .delete(adPagesNext)
    .where(and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date)));
}

/**
 * A day whose page list kept changing for PAGE_RESTARTS reads (over every run):
 * what was read is kept and marked incomplete (`pages_incomplete`; answers
 * say its page revenue may be wrong or incomplete), never complete, and the day is
 * read again later (readWaitingPages "incomplete", paced by `pages_tries`).
 * `whole`: the read reached the end of the list (it failed the end-of-day
 * check), so its rows replace the stored ones. A read that stopped in the
 * middle replaces them only when the day has none; else the stored rows
 * (a whole list read before) stay.
 */
async function markIncomplete(
  ctx: Ctx,
  date: string,
  whole: boolean,
  failed: boolean,
  rejects: { rows: StoredReject[]; count: number },
) {
  const day = and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date));
  await ctx.db.transaction(async (tx) => {
    const swap =
      whole ||
      (await tx.$count(
        adPages,
        and(eq(adPages.connectorId, ctx.connectorId), eq(adPages.date, date)),
      )) === 0;
    // The rows set aside are saved only with the read that is kept.
    if (swap) {
      await swapIn(tx, ctx, date, failed);
      await saveStored(tx, ctx, rejects.rows, rejects.count);
    } else
      await tx
        .delete(adPagesNext)
        .where(and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date)));
    await tx
      .update(adDayState)
      .set({
        pages: true,
        pagesCapped: false,
        pagesLimit: null,
        pagesPartial: false,
        pagesCursor: null,
        pagesCheck: null,
        pagesMetricsFailed: false,
        pagesIncomplete: true,
        pagesTries: sql`${adDayState.pagesTries} + 1`,
        pagesTriedAt: ctx.now(),
        ...(swap ? (failed ? tried(ctx.now(), "pages") : { pagesMetricsVersion: V }) : {}),
      })
      .where(day);
  });
  ctx.stats.ads.incompleteDays = (ctx.stats.ads.incompleteDays ?? 0) + 1;
  ctx.log(
    `${AD_NETWORKS[ctx.type].title} ${date}: the page list kept changing while it was read; its page rows are kept as incomplete and read again later`,
  );
}

/**
 * Reads a day's pages and replaces the stored ones, one part (one network
 * page) at a time. Each part is written to ad_pages_next with the network's
 * place (`pages_cursor`) and the end-of-day check's count so far
 * (`pages_check`), so a day bigger than one run goes on in the next run from
 * there; the stored rows stay in view until the last part, then the new
 * list replaces them in one transaction. A part whose optional metric
 * groups failed marks the read (`pages_metrics_failed`): the new rows then
 * keep their page's old metrics where they have none, and the day's page
 * metrics are marked old (one more try).
 *
 * A day read in more than one part is complete only when two whole reads
 * in a row give the same list (readPrint): the same pages with the same
 * numbers. Its first whole read is followed by a confirm read from the
 * start (its rows go; only the confirmed read is stored), so such a day
 * costs about twice its page calls. A day read in one part is one answer of
 * the network and needs no confirm read.
 *
 * The read starts again from the first part (the parts read go, the stored
 * rows stay) when the network's list changed under it: the client says so
 * (`restart`), a page comes in two parts, a whole read fails the cheap
 * end-of-day checks (endOfDayCheck), or two whole reads differ (the later
 * one is then the one the next read must match). At most PAGE_RESTARTS
 * times for one read of the day, counted over every run, job and key
 * (`pages_check.restarts`); then the day is kept as incomplete
 * (markIncomplete) and read again later. Rows set aside are kept with the
 * read (`pages_check.rejected`) and saved only with the read that is stored.
 * "stopped": out of time, more to read; "paused": the day used its share of
 * the run (DAY_SHARE), more to read in the next run; "unavailable": the
 * network has no pages here (the read is dropped).
 */
async function readPages(ctx: Ctx, date: string): Promise<PagesRead> {
  const day = and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date));
  const nextOfDay = and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date));
  const [state] = await ctx.db
    .select({
      cursor: adDayState.pagesCursor,
      failed: adDayState.pagesMetricsFailed,
      check: adDayState.pagesCheck,
    })
    .from(adDayState)
    .where(day);
  let cursor = state?.cursor ?? null;
  // A place in the network's list without the parts read before it (they
  // went, or were never kept: a read begun before migration 0031) can't go
  // on: finishing would swap in only the later parts. It starts again.
  const kept = cursor ? await ctx.db.$count(adPagesNext, nextOfDay) : 0;
  if (cursor && kept === 0) cursor = null;
  let failed = cursor ? state?.failed === true : false;
  // A read going on keeps its check; one begun before migration 0037 has
  // none: at least one part was read, its rows are the ones kept.
  // A read about to begin that confirms a whole read before it (a run that
  // stopped between the two) keeps that read's digest and totals. Either
  // keeps the restarts of the day's read so far, over every run.
  const pending = state?.check?.first ?? undefined;
  const restarts = state?.check?.restarts ?? 0;
  let check: AdPagesCheck = cursor
    ? (state?.check ?? { parts: 1, listed: kept, kept, before: await storedNumbers(ctx, date) })
    : pending
      ? {
          parts: 0,
          listed: 0,
          kept: 0,
          before: state?.check?.before ?? null,
          first: pending,
          restarts,
        }
      : { parts: 0, listed: 0, kept: 0, before: await storedNumbers(ctx, date), restarts };
  // Rows set aside by this read so far (a sample, and their count).
  let rejects = { rows: check.rejected ?? [], count: check.rejectedCount ?? 0 };
  // A new read of the day: rows of an earlier read that never finished go.
  if (!cursor) await ctx.db.delete(adPagesNext).where(nextOfDay);
  // The day's share of this run: then the run goes on with the rest.
  const until = ctx.now().getTime() + ctx.dayMs;
  const halt = () =>
    !ctx.timeLeft()
      ? ("stopped" as const)
      : ctx.now().getTime() >= until
        ? ("paused" as const)
        : null;
  const network = AD_NETWORKS[ctx.type];
  /**
   * The list changed under the read: read again from the start, or keep the
   * day as incomplete once its read started again PAGE_RESTARTS times.
   * `whole`: the read reached the end of the list. `now`: the day's totals
   * the end-of-day check asked, the next read's `before`. `first`: a whole
   * read the next one must match (two whole reads differed).
   */
  const again = async (
    why: string,
    whole: boolean,
    next: { now?: DayNumbers; first?: AdPagesPrint } = {},
  ) => {
    const restarts = (check.restarts ?? 0) + 1;
    ctx.log(
      `${network.title} ${date}: the network's page list changed while it was read in parts (${why}); read again from the start`,
    );
    if (restarts >= PAGE_RESTARTS) {
      await markIncomplete(ctx, date, whole, failed, rejects);
      ctx.spent.add(date);
      return "done" as const;
    }
    return await begin({ before: next.now ?? check.before, first: next.first, restarts });
  };
  /**
   * A new whole read from the first part: the parts read go, and their
   * rows set aside. One that must match a whole read before it keeps that
   * read's digest (`first`) in `pages_check`, and the restarts so far, so a
   * run that stops here goes on with them.
   */
  const begin = async (from: {
    before: DayNumbers | null;
    first?: AdPagesPrint;
    restarts?: number;
  }) => {
    await dropPageReads(ctx, { date });
    cursor = null;
    failed = false;
    rejects = { rows: [], count: 0 };
    check = {
      parts: 0,
      listed: 0,
      kept: 0,
      before: from.before,
      first: from.first,
      restarts: from.restarts,
    };
    if (from.first || from.restarts)
      await ctx.db.update(adDayState).set({ pagesCheck: check }).where(day);
    return halt();
  };
  /**
   * The day's first whole read in parts passed the cheap checks: its rows go
   * and the list is read once more from the start, to confirm it. Not a
   * restart: a list that stays still costs one more whole read, no more.
   */
  const confirm = (first: AdPagesPrint, now?: DayNumbers) =>
    begin({ before: now ?? check.before, first, restarts: check.restarts });
  for (;;) {
    // Rows already read from this day's earlier parts count toward the limit
    // (the check's count of them: every part's rows are new pages, or the
    // read started again).
    const stored = cursor ? check.kept : 0;
    const wanted = ctx.settings.pageLimit - stored;
    const got =
      wanted > 0
        ? await ctx.client.pages(date, wanted, ctx.signal, cursor)
        : { rows: [], rejected: [], capped: true, next: null, metrics: undefined };
    if (got.unavailable) {
      await dropPageReads(ctx, { date });
      return "unavailable";
    }
    if (got.restart) {
      const r = await again("the network said so", false);
      if (r) return r;
      continue;
    }
    const next = got.next ?? null;
    // Several network URLs can share one page key: their numbers are kept per URL.
    const rows = [...new Map(got.rows.map((r: AdPage) => [clean(r.page), r])).values()].map(
      (r) => ({
        connectorId: ctx.connectorId,
        date,
        page: clean(r.page),
        pageKey: pageKey(ctx, clean(r.page)),
        ...numbers(r),
      }),
    );
    if (got.rejected.length)
      rejects = {
        rows: [...rejects.rows, ...got.rejected.map(storedReject)].slice(0, READ_REJECTS),
        count: rejects.count + got.rejected.length,
      };
    check = {
      ...check,
      // A part the page limit left out (no call) is not a part read.
      parts: check.parts + (wanted > 0 ? 1 : 0),
      // A metrics reject is not a row set aside (metricReject): the row is kept.
      listed:
        check.listed +
        got.rows.length +
        got.rejected.filter((r) => !r.sourceId.endsWith(":metrics")).length,
      kept: check.kept + rows.length,
      ...(rejects.count ? { rejected: rejects.rows, rejectedCount: rejects.count } : {}),
    };
    // The read reached the end of the list (or the page limit) in more than
    // one part: it is checked and confirmed by a second whole read.
    const whole = !next && check.parts > 1;
    let twice = false;
    await ctx.db.transaction(async (tx) => {
      if (await noteMetrics(tx, ctx, got.metrics)) failed = true;
      await upsert(
        tx,
        adPagesNext,
        [adPagesNext.connectorId, adPagesNext.date, adPagesNext.page],
        rows,
      );
      counted(ctx, rows.length);
      // A page that came in an earlier part too: the list moved between parts.
      if ((await tx.$count(adPagesNext, nextOfDay)) < check.kept) {
        twice = true;
        return;
      }
      if (next || whole) {
        await tx
          .update(adDayState)
          .set({ pagesCursor: next, pagesMetricsFailed: failed, pagesCheck: check })
          .where(day);
        return;
      }
      await finishPages(tx, ctx, date, got.capped, failed, rejects);
    });
    if (twice) {
      const r = await again("a page came in two parts", false);
      if (r) return r;
      continue;
    }
    if (whole) {
      // Cheap checks first (a list cut at the page limit is its top pages:
      // no count or totals to match): a read that fails them is read again.
      // Read in page order (not cut at the limit): only the pages must agree.
      const byPage = network.pagesInPageOrder === true && !got.capped;
      const cheap = got.capped ? {} : await endOfDayCheck(ctx, date, check, got.total, byPage);
      if (cheap.reason) {
        const r = await again(cheap.reason, true, { now: cheap.now });
        if (r) return r;
        continue;
      }
      // No network keeps the list still while it is read in parts, and no
      // count or total proves a read whole: the day is complete only when
      // two whole reads in a row give the same list.
      const print = await readPrint(ctx, date, check, failed, got.capped);
      if (!check.first) {
        const r = await confirm(print, cheap.now);
        if (r) return r;
        continue;
      }
      if (!samePrint(check.first, print, network.pagesInPageOrder === true)) {
        const r = await again("two whole reads gave different lists", true, {
          now: cheap.now,
          first: print,
        });
        if (r) return r;
        continue;
      }
      await ctx.db.transaction((tx) => finishPages(tx, ctx, date, got.capped, failed, rejects));
    }
    if (!next) {
      if (got.capped) {
        ctx.stats.ads.cappedDays = (ctx.stats.ads.cappedDays ?? 0) + 1;
        ctx.log(`${AD_NETWORKS[ctx.type].title} ${date}: page rows reached the limit`);
      }
      return "done";
    }
    cursor = next;
    const h = halt();
    if (h) return h;
  }
}

/** The whole list is read (and, read in parts, confirmed by a second whole read): it replaces the stored one. */
async function finishPages(
  tx: Tx,
  ctx: Ctx,
  date: string,
  capped: boolean,
  failed: boolean,
  rejects: { rows: StoredReject[]; count: number },
) {
  await swapIn(tx, ctx, date, failed);
  await saveStored(tx, ctx, rejects.rows, rejects.count);
  await tx
    .update(adDayState)
    .set({
      pages: true,
      pagesCapped: capped,
      pagesLimit: capped ? ctx.settings.pageLimit : null,
      pagesPartial: capped ? false : partialPages(ctx.connectorId, date),
      pagesCursor: null,
      pagesCheck: null,
      pagesMetricsFailed: false,
      pagesIncomplete: false,
      pagesTries: 0,
      pagesTriedAt: null,
      ...(failed ? tried(ctx.now(), "pages") : { pagesMetricsVersion: V }),
    })
    .where(and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date)));
}

/**
 * Reads the pages of every day waiting, newest first: "unread" days not
 * read yet (from `from` on, else all), "metrics" days whose page rows
 * lack the current catalog's metrics (and may be read again now),
 * "capped" days capped by a lower page limit than the connector's now
 * (cappedBelow), or "incomplete" days whose pages ended incomplete and may
 * be read again now (incompleteDue). Its place is the tables: each day
 * read is marked.
 */
async function readWaitingPages(
  ctx: Ctx,
  from: string | null,
  which: "unread" | "metrics" | "capped" | "incomplete" = "unread",
  /** The first copy's count of days left goes in the run's stats. */
  history = from === null && which === "unread",
): Promise<Exclude<PagesRead, "paused">> {
  for (;;) {
    // Days kept as incomplete in this run are not read again in it. Days
    // that used their share of the run come last: reached, the job stops
    // (they go on in the next run) and the run goes on with the next job.
    const spent = [...ctx.spent];
    const paused = [...ctx.paused];
    const waiting = await ctx.db.execute<{ date: string; quiet: boolean; left: number }>(sql`
      select s.date::text as date,
        coalesce(d.revenue, 0) = 0 and coalesce(d.pageviews, 0) = 0 as quiet,
        count(*) over ()::int as left
      from ad_day_state s left join ad_daily d on d.connector_id = s.connector_id and d.date = s.date
      where s.connector_id = ${ctx.connectorId}
        ${
          which === "unread"
            ? sql`and not s.pages`
            : which === "metrics"
              ? sql`and s.pages and s.pages_metrics_version < ${V} and ${retryOk(ctx.now())}`
              : which === "capped"
                ? sql`and ${cappedBelow(ctx.settings.pageLimit)}`
                : sql`and ${incompleteDue(ctx.now())}`
        }
        ${from ? sql`and s.date >= ${from}::date` : sql``}
        ${spent.length ? sql`and not ${inDays(sql`s.date`, spent)}` : sql``}
      order by ${paused.length ? sql`${inDays(sql`s.date`, paused)},` : sql``} s.date desc limit 1`);
    const next = waiting[0];
    if (history) ctx.stats.ads.historyLeft = next?.left ?? 0;
    if (!next) return "done";
    if (!ctx.timeLeft() || ctx.paused.has(next.date)) return "stopped";
    if (next.quiet) await markPagesRead(ctx, next.date);
    else {
      const read = await readPages(ctx, next.date);
      if (read === "paused") ctx.paused.add(next.date);
      else if (read !== "done") return read;
    }
  }
}

/**
 * Totals of from..to (newest chunk first), written as they come. False when
 * it ran out of time: the chunks written so far are kept.
 */
async function readTotals(ctx: Ctx, from: string, to: string, reread = false): Promise<boolean> {
  const size = AD_NETWORKS[ctx.type].totalsDaysPerCall ?? TOTALS_CHUNK_DAYS;
  for (const [a, b] of chunks(from, to, size).reverse()) {
    if (!ctx.timeLeft()) return false;
    const got = await ctx.client.days(a, b, ctx.signal);
    const rows = new Map(
      got.rows.filter((r) => r.date >= a && r.date <= b).map((r) => [r.date, r]),
    );
    await ctx.db.transaction(async (tx) => {
      const failed = await noteMetrics(tx, ctx, got.metrics);
      await writeTotals(tx, ctx, eachDay(a, b), rows, reread, failed);
      await saveRejects(tx, ctx, got.rejected);
    });
    ctx.stats.ads.days = (ctx.stats.ads.days ?? 0) + eachDay(a, b).length;
  }
  return true;
}

/**
 * The daily job's totals of from..to: only the days not read since the job
 * started (`since`), newest first. A run that goes on after a stop does not
 * read again the chunks it wrote, so a long job (many 90-day chunks after a
 * long pause) moves forward run by run. False when it ran out of time.
 */
async function readDailyTotals(ctx: Ctx, from: string, to: string, since: Date) {
  const read = await ctx.db.execute<{ date: string }>(sql`
    select date::text as date from ad_day_state
    where connector_id = ${ctx.connectorId} and date between ${from}::date and ${to}::date
      and read_at >= ${since.toISOString()}::timestamptz`);
  const done = new Set(read.map((r) => r.date));
  // The days left, as runs of days in a row (oldest first).
  const runs: [string, string][] = [];
  for (const d of eachDay(from, to)) {
    if (done.has(d)) continue;
    const last = runs.at(-1);
    if (last && addDay(last[1], 1) === d) last[1] = d;
    else runs.push([d, d]);
  }
  for (const [a, b] of runs.reverse()) if (!(await readTotals(ctx, a, b))) return false;
  return true;
}

const pagesWanted = (ctx: Ctx) => AD_NETWORKS[ctx.type].pages && ctx.settings.pageLimit > 0;

/**
 * SQL (on ad_day_state `s`): a day whose page rows stopped at a lower page
 * limit than `limit` (the connector's now): it may have more pages to keep.
 */
const cappedBelow = (limit: number) =>
  sql`s.pages and s.pages_capped and coalesce(s.pages_limit, 0) < ${limit}`;

// ---------------------------------------------------------------------------
// Daily job
// ---------------------------------------------------------------------------

/**
 * New days and the last 3 days again, totals and pages. False when it ran out
 * of time: the next run goes on with the same days (stream `ads_daily_pages`
 * holds the job's first day), skipping the days whose pages it has read.
 */
async function dailyJob(ctx: Ctx): Promise<boolean> {
  const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
  const [started] = await ctx.db
    .select({ cursor: syncState.cursor, since: syncState.updatedAt })
    .from(syncState)
    .where(
      and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ads_daily_pages")),
    );
  let from: string;
  // When the job started: days whose totals were read since then are done.
  let since: Date;
  if (started?.cursor) {
    from = started.cursor.toISOString().slice(0, 10);
    since = started.since;
  } else {
    const [known] = await ctx.db.execute<{ newest: string | null; fresh: string | null }>(sql`
      select max(date)::text as newest, min(date) filter (where state = 'fresh')::text as fresh
      from ad_day_state where connector_id = ${ctx.connectorId}`);
    // Totals and pages: the last 3 days, every new day, and the days that were
    // the last 3 at the newest read (a worker that was off misses none).
    const starts = [addDay(last, -(ADS_REREAD_DAYS - 1))];
    if (known?.newest) starts.push(addDay(known.newest, -(ADS_REREAD_DAYS - 1)));
    else starts.push(addDay(last, -(FIRST_DAILY_DAYS - 1)));
    const pagesFrom = starts.sort()[0] as string;
    // Older days not final yet (AD_FINAL, dayFinal): their totals only.
    if (known?.fresh) starts.push(known.fresh);
    from = starts.sort()[0] as string;
    since = ctx.now();
    // A new daily job: its days' totals and pages are read again, and its first
    // day (and when it started, `updated_at`) is kept until it is done.
    await ctx.db.transaction(async (tx) => {
      const cursor = new Date(`${from}T00:00:00Z`);
      await tx
        .insert(syncState)
        .values({
          connectorId: ctx.connectorId,
          stream: "ads_daily_pages",
          cursor,
          updatedAt: since,
        })
        .onConflictDoUpdate({
          target: [syncState.connectorId, syncState.stream],
          set: { cursor, updatedAt: since },
        });
      if (pagesWanted(ctx))
        await tx
          .update(adDayState)
          .set({ pages: false, pagesCursor: null, pagesCheck: null })
          .where(
            and(
              eq(adDayState.connectorId, ctx.connectorId),
              sql`${adDayState.date} >= ${pagesFrom}::date`,
            ),
          );
    });
  }
  // Totals (one call per 90 days). A run that goes on reads only the days a
  // stopped run did not reach (and a new day, the day after), so none is
  // left out and none is read twice.
  if (from <= last && !(await readDailyTotals(ctx, from, last, since))) return false;
  if (pagesWanted(ctx)) {
    const read = await readWaitingPages(ctx, from);
    if (read === "stopped") return false;
    if (read === "unavailable") {
      await dropPageReads(ctx);
      ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
    }
    // Pages off: a page read left unfinished is not taken up again.
  } else await dropPageReads(ctx);
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ads_daily", ctx.now());
    await tx
      .delete(syncState)
      .where(
        and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ads_daily_pages")),
      );
  });
  ctx.log(`${AD_NETWORKS[ctx.type].title} daily: ${from} to ${last} read`);
  return true;
}

/** A day without revenue or pageviews has no pages to read: an empty page list. */
async function markPagesRead(ctx: Ctx, date: string) {
  await ctx.db.transaction(async (tx) => {
    await tx
      .delete(adPages)
      .where(and(eq(adPages.connectorId, ctx.connectorId), eq(adPages.date, date)));
    await tx
      .delete(adPagesNext)
      .where(and(eq(adPagesNext.connectorId, ctx.connectorId), eq(adPagesNext.date, date)));
    await tx
      .update(adDayState)
      .set({
        pages: true,
        pagesCapped: false,
        pagesLimit: null,
        pagesPartial: false,
        pagesCursor: null,
        pagesCheck: null,
        pagesMetricsFailed: false,
        pagesIncomplete: false,
        pagesTries: 0,
        pagesTriedAt: null,
        pagesMetricsVersion: V,
      })
      .where(and(eq(adDayState.connectorId, ctx.connectorId), eq(adDayState.date, date)));
  });
}

/**
 * Page reads given up for good (days past the network's history, pages off,
 * a network that gives no page rows): the parts read so far and the
 * network's place go. The stored page rows stay. All days, or one day, or
 * the days before `before`.
 */
async function dropPageReads(ctx: Ctx, which: { date?: string; before?: string } = {}) {
  const of = (column: typeof adPagesNext.date | typeof adDayState.date) =>
    which.date
      ? sql`${column} = ${which.date}::date`
      : which.before
        ? sql`${column} < ${which.before}::date`
        : sql`true`;
  await ctx.db.transaction(async (tx) => {
    await tx
      .delete(adPagesNext)
      .where(and(eq(adPagesNext.connectorId, ctx.connectorId), of(adPagesNext.date)));
    await tx
      .update(adDayState)
      .set({ pagesCursor: null, pagesCheck: null, pagesMetricsFailed: false })
      .where(
        and(
          eq(adDayState.connectorId, ctx.connectorId),
          of(adDayState.date),
          sql`(${adDayState.pagesCursor} is not null or ${adDayState.pagesMetricsFailed}
            or ${adDayState.pagesCheck} is not null)`,
        ),
      );
  });
}

// ---------------------------------------------------------------------------
// First copy
// ---------------------------------------------------------------------------

/**
 * Totals back to the network's first day (at most 3 years), then the pages of
 * every day with revenue, newest first. Its place is in the tables, so it
 * picks up where it stopped. True when done.
 */
async function historyJob(ctx: Ctx): Promise<boolean> {
  const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
  let start = addDay(last, -(AD_NETWORKS[ctx.type].historyDays - 1));
  const first = (await ctx.client.firstDay?.(ctx.signal)) ?? null;
  if (first && first > start) start = first;
  const [known] = await ctx.db.execute<{ oldest: string | null }>(sql`
    select min(date)::text as oldest from ad_day_state where connector_id = ${ctx.connectorId}`);
  const end = known?.oldest ? addDay(known.oldest, -1) : last;
  if (start <= end && !(await readTotals(ctx, start, end))) return false;
  if (pagesWanted(ctx)) {
    const read = await readWaitingPages(ctx, null);
    if (read === "stopped") return false;
    if (read === "unavailable") {
      await dropPageReads(ctx);
      ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
    }
  }
  await setCursor(ctx.db, ctx.connectorId, "ads_history", ctx.now());
  ctx.stats.ads.historyLeft = 0;
  ctx.log(`${AD_NETWORKS[ctx.type].title} first copy: done`);
  return true;
}

// ---------------------------------------------------------------------------
// New metrics: stored days read again once
// ---------------------------------------------------------------------------

/**
 * Days whose totals (or, `pages`, page rows) lack the current catalog's
 * metrics are marked as having them, without a call: what can't be asked
 * (before `before`, past the network's history), or what has nothing more
 * to give (a network without catalog metrics, or pages not read).
 */
async function markRead(ctx: Ctx, what: { before?: string; totals: boolean; pages: boolean }) {
  const where = (
    column: typeof adDayState.metricsVersion | typeof adDayState.pagesMetricsVersion,
  ) =>
    and(
      eq(adDayState.connectorId, ctx.connectorId),
      sql`${column} < ${V}`,
      what.before ? sql`${adDayState.date} < ${what.before}::date` : sql`true`,
    );
  if (what.totals)
    await ctx.db
      .update(adDayState)
      .set({ metricsVersion: V })
      .where(where(adDayState.metricsVersion));
  if (what.pages)
    await ctx.db
      .update(adDayState)
      .set({ pagesMetricsVersion: V })
      .where(where(adDayState.pagesMetricsVersion));
}

/** Days whose totals or page rows still lack the current catalog's metrics (with tries left). */
async function metricsLeft(ctx: Ctx) {
  const [n] = await ctx.db.execute<{ n: number }>(sql`
    select count(*)::int as n from ad_day_state
    where connector_id = ${ctx.connectorId} and ${metricsOld}
      and (metrics_tries_version < ${V} or metrics_tries < ${METRIC_TRIES})`);
  return n?.n ?? 0;
}

/**
 * Reads stored days again whose totals or page rows lack the current
 * catalog's metrics (newest first, totals then pages), so they get the
 * metrics added since. A day read in full gets the current version, so each
 * day is read once; a day whose metrics came incomplete waits an hour and is
 * read at most METRIC_TRIES times. True when nothing is left to read now;
 * its place is the tables, so a stop only pauses it.
 */
async function rereadJob(ctx: Ctx): Promise<boolean> {
  if (!AD_NETWORKS[ctx.type].metrics) await markRead(ctx, { totals: true, pages: true });
  else {
    // Days past the network's history can't be asked: marked, never read.
    const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
    const before = addDay(last, -(AD_NETWORKS[ctx.type].historyDays - 1));
    await markRead(ctx, { before, totals: true, pages: true });
    await dropPageReads(ctx, { before });
    // Page rows not read (pages off, or a network without them): nothing to read.
    if (!pagesWanted(ctx)) {
      await markRead(ctx, { totals: false, pages: true });
      await dropPageReads(ctx);
    }
    for (;;) {
      ctx.stats.ads.rereadLeft = await metricsLeft(ctx);
      const old = await ctx.db.execute<{ date: string }>(sql`
        select date::text as date from ad_day_state
        where connector_id = ${ctx.connectorId} and metrics_version < ${V} and ${retryOk(ctx.now())}
        order by date desc limit 1000`);
      if (!old.length) break;
      if (!ctx.timeLeft()) return false;
      // The newest run of days in a row.
      let from = old[0]?.date as string;
      for (const r of old.slice(1)) {
        if (r.date !== addDay(from, -1)) break;
        from = r.date;
      }
      if (!(await readTotals(ctx, from, old[0]?.date as string, true))) return false;
    }
    if (pagesWanted(ctx)) {
      const read = await readWaitingPages(ctx, null, "metrics");
      if (read === "stopped") return false;
      if (read === "unavailable") {
        // The network gives no page rows now: the stored ones stay as they are.
        await markRead(ctx, { totals: false, pages: true });
        await dropPageReads(ctx);
        ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
      }
    }
  }
  if (pagesWanted(ctx) && !(await rereadCapped(ctx))) return false;
  if (pagesWanted(ctx) && (await readWaitingPages(ctx, null, "incomplete", false)) === "stopped")
    return false;
  ctx.stats.ads.rereadLeft = await metricsLeft(ctx);
  if (!ctx.stats.ads.rereadLeft)
    ctx.log(`${AD_NETWORKS[ctx.type].title}: older days read again for new metrics`);
  return true;
}

/**
 * Days whose pages stopped at a lower page limit than the connector's now
 * (the limit was raised, or the default was) are read again, newest first,
 * paced like any read, so they keep the pages the new limit allows. Each
 * read records the limit it was read with, so a day is read again only when
 * the limit rises again. Days past the network's history can't be asked:
 * they are marked as read with the new limit. True when none is left.
 */
async function rereadCapped(ctx: Ctx): Promise<boolean> {
  const limit = ctx.settings.pageLimit;
  const last = addDay(networkDay(ctx.settings.timeZone, ctx.now()), -1);
  const before = addDay(last, -(AD_NETWORKS[ctx.type].historyDays - 1));
  await ctx.db.execute(sql`
    update ad_day_state s set pages_limit = ${limit}
    where s.connector_id = ${ctx.connectorId} and s.date < ${before}::date and ${cappedBelow(limit)}`);
  const read = await readWaitingPages(ctx, null, "capped", false);
  if (read === "stopped") return false;
  if (read === "unavailable") {
    // The network gives no page rows now: the stored ones stay as they are.
    await ctx.db.execute(sql`
      update ad_day_state s set pages_limit = ${limit}
      where s.connector_id = ${ctx.connectorId} and ${cappedBelow(limit)}`);
    await dropPageReads(ctx);
    ctx.log(`${AD_NETWORKS[ctx.type].title}: the network gives no page rows for this account`);
  }
  return true;
}
