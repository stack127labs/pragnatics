// Reading sitemap rules' files on demand (a preview, a rule just saved, a reload).
import {
  holdPageRules,
  PageRulesChanged,
  projectPageRules,
  schema,
  sitemapFileNamed,
  sitemapRuleValue,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { normalFileUrl, siteOrigin } from "./addresses.ts";
import {
  answeredSince,
  hadPages,
  LISTS_ELSEWHERE,
  markPending,
  readCleanly,
  saveFileRecords,
  type Walked,
} from "./file-records.ts";
import { applyGroups, PRUNE_SITEMAP_MEMBERS, queryError, type SitemapPrune } from "./groups.ts";
import { MAX_SITEMAP_URLS } from "./limits.ts";
import { connectorSitemaps, knownFiles, ruleFileUrl } from "./rule-files.ts";
import {
  claim,
  currentProgress,
  OutOfTime,
  type Progress,
  SITEMAP_PROGRESS_VERSION,
  StopReading,
  session,
} from "./session.ts";
import { addSitemapParents, dropStaleFiles, saveSitemapPages } from "./sitemap-pages.ts";
import { walkSitemaps } from "./sitemap-walk.ts";
import type { Db, ReadOptions } from "./types.ts";

/** Limits for reading one sitemap rule's file now (a preview, or a rule just saved). */
export const FILE_READ_LIMITS = {
  /** Sitemap files: the file and, for an index, its files. */
  files: 50,
  /** An index's files, and their files: no deeper. */
  depth: 2,
  /** Pages recorded in all. */
  urls: 50_000,
};

export interface SitemapFileResult {
  /** The rule's value, as asked. */
  file: string;
  /** The address read; null when it couldn't be worked out. */
  url: string | null;
  /**
   * `read`: read in full. `partial`: stopped at a limit or out of time.
   * `failed`: couldn't be read. `blocked`: robots.txt asks Pragnatics not to
   * read it. `elsewhere`: on another site, never requested.
   */
  status: "read" | "partial" | "failed" | "blocked" | "elsewhere";
  /** Pages recorded from it. */
  pages: number;
  /** Sitemap files read (more than 1 for an index). */
  files: number;
  /** Why it is partial or wasn't read. */
  reason?: string;
  /** True on a forced reload when removed pages couldn't be pruned yet (daily read in progress). */
  pruneSkipped?: boolean;
}

export interface SitemapFilesResult {
  /** `busy`: another run is reading the site. `skipped`: it can't be read (see `reason`). */
  status: "done" | "busy" | "skipped";
  reason?: string;
  files: SitemapFileResult[];
}

/**
 * Reads the sitemap files of sitemap rules now, for a preview or a rule just
 * saved, with the reader's own rules: only the project's hostnames,
 * robots.txt first, paced, size and time limits, and an index followed only
 * below the file (FILE_READ_LIMITS). Pages are recorded as the daily read
 * records them, then added to the groups, so saved groups count them at
 * once; nothing is taken away unless `prune` is set (manual reload). Holds the
 * site's claim, so it never runs with another read of the site.
 */
export async function readSitemapFiles(
  db: Db,
  projectId: string,
  files: string[],
  options: ReadOptions & {
    /** Pages recorded so far from a file, as the read goes. */
    onProgress?: (file: string, pages: number) => void;
    limits?: Partial<typeof FILE_READ_LIMITS>;
    /** Manual reload: drop pages removed from files that read cleanly (all or only named values). */
    prune?: boolean | readonly string[];
  },
): Promise<SitemapFilesResult> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const limits = { ...FILE_READ_LIMITS, ...options.limits };
  const results: SitemapFileResult[] = files.map((file) => ({
    file,
    url: null,
    status: "failed",
    pages: 0,
    files: 0,
  }));
  const rules = await projectPageRules(db, projectId);
  if (!options.origin && !siteOrigin(rules))
    return {
      status: "skipped",
      reason:
        "the project's page rules have no hostnames (they come from its primary analytics connector)",
      files: results,
    };
  if (!(await claim(db, projectId, options.deadline, now)))
    return { status: "busy", reason: "Another run is reading this site", files: results };
  const [state] = await db
    .select()
    .from(schema.siteReaderState)
    .where(eq(schema.siteReaderState.projectId, projectId));
  const site = session(db, projectId, rules, state, options, now);
  const { timeLeft } = site;
  /** Every file this read fetches, once, whichever rule's file led to it. */
  const walked: Walked = { seen: new Set(), records: new Map() };
  let recordsSaved = false;
  try {
    let origin: string;
    try {
      origin = await site.start();
    } catch (error) {
      if (error instanceof OutOfTime)
        return {
          status: "skipped",
          reason: "the site asks for a wait between requests that goes past the time left",
          files: results,
        };
      if (!(error instanceof StopReading)) throw error;
      return { status: "skipped", reason: error.message, files: results };
    }
    site.allowSitemapsFrom(await connectorSitemaps(db, projectId));
    // Every hostname's robots.txt (kept a day): a file it points to
    // elsewhere may be reached through the rule's index.
    try {
      await site.allowFromHosts();
    } catch (error) {
      if (!(error instanceof OutOfTime || error instanceof StopReading)) throw error;
    }
    const robotsFiles = site.robotsSitemaps();
    // Recorded as seen by a full read still going on, so it keeps these pages
    // (an older reader's progress is started over, so it isn't one).
    const activeProgress = currentProgress(state?.sitemapProgress);
    const pruneAll = options.prune === true;
    const pruneWanted = Array.isArray(options.prune)
      ? new Set(options.prune.map(sitemapRuleValue))
      : null;
    const isForced = (file: string) =>
      pruneAll || (pruneWanted ? pruneWanted.has(sitemapRuleValue(file)) : false);
    const canPrune = Boolean(
      (pruneAll || (pruneWanted && pruneWanted.size > 0)) && !activeProgress,
    );
    const seenAt = activeProgress?.started ?? now().toISOString();
    const seenInActive = new Set((activeProgress?.seen ?? []).map(normalFileUrl));
    const activeDeferred = activeProgress?.deferred?.map(normalFileUrl);
    const forcedWalked = new Set<string>();
    // A bare file name: a file read before (as ruleFileUrls finds it), else one robots.txt lists.
    const known = [
      ...(await knownFiles(db, projectId)).map((k) => k.url),
      ...robotsFiles.map(normalFileUrl),
    ];
    /** Each address is read once, however many values name it. */
    const byUrl = new Map<string, SitemapFileResult>();
    for (const result of results) {
      const url = ruleFileUrl(result.file, origin, known);
      result.url = url;
      const forced = isForced(result.file);
      // Read already (files are read one after another): the same answer.
      const same = byUrl.get(url);
      if (same) {
        Object.assign(result, { ...same, file: result.file });
        if (forced) {
          forcedWalked.add(url);
          if (!canPrune && result.status === "read") result.pruneSkipped = true;
        }
        continue;
      }
      byUrl.set(url, result);
      if (!site.sitemapAllowed(url)) {
        result.status = "elsewhere";
        result.reason = `it is on another site (${(() => {
          try {
            return new URL(url).host;
          } catch {
            return url;
          }
        })()})`;
        continue;
      }
      // Read in this read already, below another rule's index file: as it went.
      const before = walked.seen.has(url) ? walked.records.get(url) : undefined;
      if (walked.seen.has(url)) {
        result.files = 1;
        result.pages = before?.pages ?? 0;
        result.status =
          before?.status === "ok" ? "read" : before?.status === "partial" ? "partial" : "failed";
        if (before?.error) result.reason = before.error;
        if (forced) {
          forcedWalked.add(url);
          if (!canPrune && result.status === "read") result.pruneSkipped = true;
        }
        continue;
      }
      if (!timeLeft()) {
        result.reason = "out of time before it was read";
        continue;
      }
      const progress: Progress = {
        version: SITEMAP_PROGRESS_VERSION,
        started: seenAt,
        queue: [{ url, depth: 0 }],
        seen: [],
        failed: false,
      };
      const saveMode = activeProgress ? (seenInActive.has(url) ? "replace" : "add-paused") : "add";
      const seenBefore = new Set(walked.seen);
      try {
        const walk = await walkSitemaps(progress, {
          settings: rules,
          allowed: site.sitemapAllowed,
          get: site.get,
          lastError: site.lastError,
          timeLeft,
          beforeDeadline: site.beforeDeadline,
          log,
          limits: { perFile: MAX_SITEMAP_URLS, ...limits },
          atLimit: "cut",
          save: async (pages) => {
            await saveSitemapPages(
              db,
              projectId,
              rules,
              seenAt,
              pages,
              saveMode,
              saveMode === "replace" ? activeDeferred : undefined,
            );
            result.pages += pages.size;
            options.onProgress?.(result.file, result.pages);
          },
          addParents: (file, parents) => addSitemapParents(db, projectId, file, parents),
          hadPages: (file) => hadPages(db, projectId, file),
          walked,
        });
        // Not read again later: an index with files left is partial now.
        markPending(walked.records, walk.pending);
        if (forced) {
          for (const u of walked.seen) if (!seenBefore.has(u)) forcedWalked.add(u);
        }
        result.files = walk.files;
        if (walk.stopped) throw new StopReading(walk.stopped);
        if (walk.files === 0 && !walk.firstFailure && !walk.finished)
          result.reason = "out of time before it was read";
        else if (walk.files === 0) {
          const why = walk.firstFailure ?? site.lastError() ?? "no response";
          result.status = /robots\.txt/.test(why) ? "blocked" : "failed";
          result.reason = why;
        } else if (walk.cut === "files")
          Object.assign(result, {
            status: "partial",
            reason: `only its first ${limits.files} sitemap files are read now`,
          });
        else if (walk.cut === "urls")
          Object.assign(result, {
            status: "partial",
            reason: `only its first ${limits.urls} pages are read now`,
          });
        else if (!walk.finished)
          Object.assign(result, { status: "partial", reason: "out of time" });
        else if (walk.deep)
          Object.assign(result, {
            status: "partial",
            reason: `only sitemap files up to ${limits.depth} ${limits.depth === 1 ? "level" : "levels"} below it are read now`,
          });
        else if (progress.failed)
          Object.assign(result, {
            status: "partial",
            reason: "some of its sitemap files couldn't be read",
          });
        else if (walk.elsewhere)
          Object.assign(result, { status: "partial", reason: LISTS_ELSEWHERE });
        else {
          result.status = "read";
          if (forced && !canPrune) result.pruneSkipped = true;
        }
      } catch (error) {
        // The site is failing, or the page rules changed meanwhile: don't
        // try the other files now.
        if (!(error instanceof StopReading || error instanceof PageRulesChanged)) throw error;
        result.reason = error.message;
        break;
      }
    }
    // On manual reload (prune), drop stale entries only for the forced files
    // that read cleanly BEFORE recounting pages and applying groups so removed
    // pages disappear at once without touching non-forced files in the batch.
    const pruneFiles = new Map(
      [...walked.records].map(([url, r]) => [url, forcedWalked.has(url) && readCleanly(r)]),
    );
    const reloadPrune: SitemapPrune | null =
      canPrune && [...pruneFiles.values()].some(Boolean)
        ? { since: seenAt, files: pruneFiles, everyFile: false }
        : null;
    if (reloadPrune) {
      await db.transaction(async (tx) => {
        await holdPageRules(tx, projectId, rules);
        await saveFileRecords(tx, projectId, walked.records);
        await answeredSince(tx, projectId, walked.records);
        await dropStaleFiles(tx, projectId, reloadPrune);
      });
      recordsSaved = true;
    }
    // Each file's pages, once each: with files below it read for an earlier
    // rule (reached again), and a page two of its files list counted once.
    const read = results.filter((r) => r.url && (r.status === "read" || r.status === "partial"));
    if (read.length) {
      const counts = await db.execute<{ url: string; pages: number }>(sql`
        select x.url, count(s.page_key)::int as pages
        from jsonb_array_elements_text(${JSON.stringify([...new Set(read.map((r) => r.url))])}::jsonb) x(url)
        left join site_pages s on s.project_id = ${projectId} and s.in_sitemap and x.url = any(s.sitemaps)
        group by x.url`);
      const pages = new Map(counts.map((c) => [c.url, c.pages]));
      for (const r of read) r.pages = pages.get(r.url as string) ?? r.pages;
    }
    // The groups whose sitemap rules name a file this read reached take its
    // pages (only those groups: other groups' pages didn't change).
    const groupRules = await db.execute<{ group_id: string; value: string }>(sql`
      select distinct r.group_id, r.value from page_group_rules r
      join page_groups g on g.id = r.group_id and g.project_id = ${projectId}
      where r.kind = 'sitemap'`);
    const reached = [...walked.seen];
    const groups = new Set(
      groupRules
        .filter((r) => reached.some((f) => sitemapFileNamed(f, r.value)))
        .map((r) => r.group_id),
    );
    await applyGroups(
      db,
      projectId,
      [],
      { groups: [...groups] },
      reloadPrune ? { prune: PRUNE_SITEMAP_MEMBERS ? reloadPrune : null, log } : {},
    ).catch((error) => log(`Site reader: could not update group pages (${queryError(error)})`));
    return { status: "done", files: results };
  } finally {
    if (!recordsSaved) {
      await db
        .transaction(async (tx) => {
          await saveFileRecords(tx, projectId, walked.records);
          await answeredSince(tx, projectId, walked.records);
        })
        .catch((error) =>
          log(
            `Site reader: could not save how sitemap files were read (${(error as Error).message})`,
          ),
        );
    }
    // The daily read's last problem stays as it is.
    await site.close(undefined);
  }
}
