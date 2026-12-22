// The sitemap reads a run does by itself: the daily read of every file, and rules due for a faster refresh.
import { DEFAULT_SITEMAP_REFRESH_HOURS, holdPageRules } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { normalFileUrl } from "./addresses.ts";
import {
  answeredSince,
  goneReads,
  hadPages,
  markPending,
  readCleanly,
  saveFileRecords,
  type Walked,
} from "./file-records.ts";
import type { SitemapPrune } from "./groups.ts";
import { DAY, HOUR, MAX_SITEMAP_URLS, SITEMAP_DEPTH, SITEMAP_FILES_A_DAY } from "./limits.ts";
import { fileTimestamps, knownFiles, ruleFileUrl, ruleSchedules } from "./rule-files.ts";
import {
  OutOfTime,
  type Progress,
  type Session,
  SITEMAP_PROGRESS_VERSION,
  StopReading,
} from "./session.ts";
import { addSitemapParents, dropStaleFiles, saveSitemapPages } from "./sitemap-pages.ts";
import { walkSitemaps } from "./sitemap-walk.ts";
import type { Db, Settings, WalkLimits } from "./types.ts";

/**
 * Reads sitemaps (following sitemap indexes) until done, out of time or at
 * the daily limit of files, recording pages as it goes. Progress is saved,
 * so a big site's sitemaps are read over several runs and days, on from
 * the saved queue. Pages leave the list only after a complete read without
 * failures. Returns the pages recorded this run, whether the read is
 * complete, why the run must stop (5 failed requests in a row), if so, and
 * once the read is done (to the end), what lets groups drop pages
 * (SitemapPrune).
 */
export async function readSitemaps(
  db: Db,
  projectId: string,
  settings: Settings,
  origin: string,
  progress: Progress,
  site: Session,
  options: { log: (m: string) => void; now: () => Date; limits?: Partial<WalkLimits> },
) {
  const { log, now } = options;
  // A new day of the daily limit.
  if (!progress.dayStarted || now().getTime() - Date.parse(progress.dayStarted) >= DAY) {
    progress.dayStarted = now().toISOString();
    progress.dayFiles = 0;
  }
  delete progress.pausedUntil;
  // How the files of earlier runs of this read went, so their indexes finish.
  const files: Walked = {
    seen: new Set(progress.seen),
    records: new Map(Object.entries(progress.files ?? {})),
  };
  // A bare file name this read didn't reach is read at every file of that
  // name the reader knows that hasn't failed (a file read before, one
  // robots.txt lists), else where a read on demand finds it (ruleFileUrl).
  // Unless the root is one of them, it is read at the root too, as a guess
  // (no sitemap there means there is none): a file read before may have
  // moved, and the one where it was may now answer 404. Then the group
  // follows the file at the root, and the old one counts as gone in time;
  // never the other way.
  const known = progress.later?.some((v) => !v.includes("/"))
    ? [
        ...(await knownFiles(db, projectId)),
        ...site.robotsSitemaps().map((u) => ({ url: normalFileUrl(u), failed: false })),
      ]
    : [];
  const knownUrls = known.map((k) => k.url);
  const walked = await walkSitemaps(progress, {
    settings,
    allowed: site.sitemapAllowed,
    get: site.get,
    lastError: site.lastError,
    timeLeft: site.timeLeft,
    beforeDeadline: site.beforeDeadline,
    log,
    limits: {
      files: SITEMAP_FILES_A_DAY,
      depth: SITEMAP_DEPTH,
      urls: Number.POSITIVE_INFINITY,
      perFile: MAX_SITEMAP_URLS,
      ...options.limits,
    },
    atLimit: "pause",
    save: (pages) =>
      saveSitemapPages(
        db,
        projectId,
        settings,
        progress.started,
        pages,
        "replace",
        progress.deferred?.map(normalFileUrl),
      ),
    addParents: (file, parents) => addSitemapParents(db, projectId, file, parents),
    hadPages: (url) => hadPages(db, projectId, url),
    goneReads: (url) => goneReads(db, projectId, url, now()),
    // A rule's file this read already reached (from robots.txt) isn't read
    // again; nor is another file of a bare name this read reached one of.
    laterFiles: (value, seen) => {
      if (value.includes("/")) {
        const url = ruleFileUrl(value, origin, []);
        return seen.has(url) ? [] : [{ url }];
      }
      for (const s of seen) if (s.endsWith(`/${value}`)) return [];
      const named = [
        ...new Set(known.filter((k) => !k.failed && k.url.endsWith(`/${value}`)).map((k) => k.url)),
      ];
      const urls = named.length ? named : [ruleFileUrl(value, origin, knownUrls)];
      const root = ruleFileUrl(value, origin, []);
      return [
        ...urls.map((url) => ({ url })),
        ...(urls.includes(root) ? [] : [{ url: root, guess: true }]),
      ];
    },
    walked: files,
  });
  if (walked.paused)
    progress.pausedUntil = new Date(Date.parse(progress.dayStarted) + DAY).toISOString();
  const done = walked.finished || walked.cut !== null;
  // Kept as read, so the next run finishes the indexes with files still to read.
  progress.files = Object.fromEntries(files.records);
  // Where the site points for sitemap files, so the next run may read files queued from there.
  progress.sources = site.sitemapSources();
  const saved = new Map([...files.records].map(([url, r]) => [url, { ...r }]));
  markPending(saved, walked.pending);
  // Pages leave the list only after a read of every file: none failed, none
  // left out at a limit or on another site, none still to read.
  const complete = walked.finished && !walked.cut && !progress.failed && !progress.incomplete;
  // Deferred slow-refresh files (> 24h) that robots.txt didn't reach keep their
  // pages untouched until their own interval elapses.
  const unreadDeferred = (progress.deferred ?? [])
    .map(normalFileUrl)
    .filter((u) => !files.seen.has(u));
  // A read to the end: each group whose files all read cleanly drops what
  // they no longer list. A file it didn't reach is listed nowhere now only
  // when nothing was left out on purpose and every file it read, read
  // cleanly (a file that failed may be an index listing it).
  const pruneFiles = new Map([...files.records].map(([url, r]) => [url, readCleanly(r)]));
  for (const url of unreadDeferred) pruneFiles.set(url, false);
  const prune: SitemapPrune | null = done
    ? {
        since: progress.started,
        files: pruneFiles,
        everyFile:
          unreadDeferred.length === 0 &&
          !progress.incomplete &&
          [...files.records.values()].every((r) => r.guess || readCleanly(r)),
      }
    : null;
  await db.transaction(async (tx) => {
    // A read with other page rules than the project's now saves no state, so
    // the read the re-count asked for (sitemaps_read_at null) still happens.
    await holdPageRules(tx, projectId, settings);
    // With the read's state, so a read that couldn't save it (and runs
    // again) doesn't count a file gone twice.
    await saveFileRecords(tx, projectId, saved, done ? now() : null, now());
    if (complete && unreadDeferred.length === 0) {
      await tx.execute(sql`
        update site_pages set in_sitemap = false
        where project_id = ${projectId} and in_sitemap
          and (sitemap_seen_at is null or sitemap_seen_at < ${progress.started}::timestamptz)`);
    } else if (complete && unreadDeferred.length > 0) {
      const keep = sql`array(select jsonb_array_elements_text(${JSON.stringify(unreadDeferred)}::jsonb))`;
      await tx.execute(sql`
        update site_pages set in_sitemap = false
        where project_id = ${projectId} and in_sitemap
          and not (sitemaps && ${keep})
          and (sitemap_seen_at is null or sitemap_seen_at < ${progress.started}::timestamptz)`);
      if (prune) await dropStaleFiles(tx, projectId, prune);
    } else if (prune) await dropStaleFiles(tx, projectId, prune);
    // Done (even with a broken file): the next read is a day later, so a
    // broken sitemap isn't fetched every few minutes.
    await tx.execute(sql`
      insert into site_reader_state (project_id, sitemaps_read_at, sitemap_progress)
      values (${projectId}, ${done ? now().toISOString() : null}::timestamptz, ${done ? null : JSON.stringify(progress)}::jsonb)
      on conflict (project_id) do update set
        sitemaps_read_at = coalesce(excluded.sitemaps_read_at, site_reader_state.sitemaps_read_at),
        sitemap_progress = excluded.sitemap_progress, updated_at = now()`);
  });
  return {
    pages: walked.pages,
    complete,
    stopped: walked.stopped,
    prune,
  };
}

/** Max sitemap files fetched in a single fast-refresh (< 24h) pass so hourly indexes can't flood a site. */
const FAST_REFRESH_MAX_FILES = 50;

/**
 * Reads sitemap rules with a faster refresh interval (< 24h) that are due
 * between daily reads (or while a multi-day read is paused), updating their
 * pages and returning a partial prune (when no multi-day read is active) so
 * removed pages leave their groups too without affecting other sitemaps.
 */
export async function readDueSitemapRules(
  db: Db,
  projectId: string,
  settings: Settings,
  origin: string,
  site: Session,
  options: {
    log: (m: string) => void;
    now: () => Date;
    limits?: Partial<WalkLimits>;
    activeProgress?: Progress | null;
  },
): Promise<{ pages: number; stopped: string | null; prune: SitemapPrune | null } | null> {
  const fast = (await ruleSchedules(db, projectId)).filter(
    (s) => s.refreshHours < DEFAULT_SITEMAP_REFRESH_HOURS,
  );
  if (!fast.length) return null;
  const { log, now, activeProgress } = options;
  if (activeProgress?.sources) site.allowSources(activeProgress.sources);
  try {
    await site.allowFromHosts();
  } catch (error) {
    if (!(error instanceof OutOfTime || error instanceof StopReading)) throw error;
  }
  const known = fast.some((s) => !s.value.includes("/"))
    ? [
        ...(await knownFiles(db, projectId)).map((k) => k.url),
        ...site.robotsSitemaps().map(normalFileUrl),
      ]
    : [];
  const timestamps = await fileTimestamps(db, projectId);
  const dueUrls: string[] = [];
  const seenUrl = new Set<string>();
  for (const s of fast) {
    const url = ruleFileUrl(s.value, origin, known);
    if (seenUrl.has(url) || !site.sitemapAllowed(url)) continue;
    const ts = timestamps.get(url);
    if (ts?.lastAttemptAt && now().getTime() - ts.lastAttemptAt < s.refreshHours * HOUR) continue;
    seenUrl.add(url);
    dueUrls.push(url);
  }
  if (!dueUrls.length) return null;

  const seenAt = activeProgress?.started ?? now().toISOString();
  const seenInActive = new Set((activeProgress?.seen ?? []).map(normalFileUrl));
  const activeDeferred = activeProgress?.deferred?.map(normalFileUrl);
  const walked: Walked = { seen: new Set(), records: new Map() };
  let totalPages = 0;
  let stopped: string | null = null;
  let filesLeft = Math.min(FAST_REFRESH_MAX_FILES, options.limits?.files ?? FAST_REFRESH_MAX_FILES);
  for (const url of dueUrls) {
    if (!site.timeLeft() || filesLeft <= 0) break;
    if (walked.seen.has(url)) continue;
    // If the active multi-day read already read this file before pausing, Day 2
    // won't read it again: use `replace` at `seenAt` (preserving deferred files)
    // so new entries in this file get `seenAt` and merge cleanly on Day 2.
    // Otherwise Day 2 will still read this file: use `add-paused` so untouched
    // pages keep their pre-read `seen_at` and Day 2 drops stale files.
    const mode = activeProgress ? (seenInActive.has(url) ? "replace" : "add-paused") : "add";
    const progress: Progress = {
      version: SITEMAP_PROGRESS_VERSION,
      started: seenAt,
      queue: [{ url, depth: 0 }],
      seen: [],
      failed: false,
    };
    const walk = await walkSitemaps(progress, {
      settings,
      allowed: site.sitemapAllowed,
      get: site.get,
      lastError: site.lastError,
      timeLeft: site.timeLeft,
      beforeDeadline: site.beforeDeadline,
      log,
      limits: {
        depth: SITEMAP_DEPTH,
        urls: Number.POSITIVE_INFINITY,
        perFile: MAX_SITEMAP_URLS,
        ...options.limits,
        files: filesLeft,
      },
      atLimit: "cut",
      save: async (pages) => {
        await saveSitemapPages(
          db,
          projectId,
          settings,
          seenAt,
          pages,
          mode,
          mode === "replace" ? activeDeferred : undefined,
        );
        totalPages += pages.size;
      },
      addParents: (file, parents) => addSitemapParents(db, projectId, file, parents),
      hadPages: (file) => hadPages(db, projectId, file),
      walked,
    });
    filesLeft -= walk.files;
    markPending(walked.records, walk.pending);
    if (walk.stopped) {
      stopped = walk.stopped;
      break;
    }
  }
  const pruneFiles = new Map([...walked.records].map(([url, r]) => [url, readCleanly(r)]));
  const hasClean = !activeProgress && [...pruneFiles.values()].some(Boolean);
  const prune: SitemapPrune | null = hasClean
    ? { since: seenAt, files: pruneFiles, everyFile: false }
    : null;
  await db.transaction(async (tx) => {
    await holdPageRules(tx, projectId, settings);
    await saveFileRecords(tx, projectId, walked.records, null, now());
    await answeredSince(tx, projectId, walked.records);
    if (prune) await dropStaleFiles(tx, projectId, prune);
  });
  return { pages: totalPages, stopped, prune };
}
