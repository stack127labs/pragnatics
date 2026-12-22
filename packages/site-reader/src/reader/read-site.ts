// One run of the reader over a project's site: sitemaps, due pages, old URLs, then groups.

import { PageRulesChanged, pageRulesKey, projectPageRules, schema } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { siteOrigin, urlForKey } from "./addresses.ts";
import { applyGroups, PRUNE_SITEMAP_MEMBERS, queryError, type SitemapPrune } from "./groups.ts";
import { SITEMAP_EVERY_MS } from "./limits.ts";
import { dueForReading, oldUrls, readPage, skipOldUrl } from "./page-read.ts";
import { connectorSitemaps, scheduledRuleFiles } from "./rule-files.ts";
import { readDueSitemapRules, readSitemaps } from "./scheduled-sitemaps.ts";
import {
  claim,
  currentProgress,
  OutOfTime,
  SITEMAP_PROGRESS_VERSION,
  StopReading,
  session,
} from "./session.ts";
import { crawlDelayNote } from "./status.ts";
import type { Db, ReadOptions, ReadResult } from "./types.ts";

/**
 * The projects whose site the reader reads: every website project whose page
 * rules (from its primary analytics connector) name a hostname. By name.
 */
export async function readableSites(db: Db) {
  const projects = await db.execute<{ id: string; name: string }>(sql`
    select id, name from projects where type = 'website' order by name, id`);
  const sites: { id: string; name: string }[] = [];
  for (const p of projects) if (siteOrigin(await projectPageRules(db, p.id))) sites.push(p);
  return sites;
}

/** Reads one project's site until the deadline. Safe to stop at any time and to run again. */
export async function readSite(
  db: Db,
  projectId: string,
  options: ReadOptions,
): Promise<ReadResult> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const result: ReadResult = {
    status: "done",
    sitemapPages: null,
    pagesRead: 0,
    oldUrlsChecked: 0,
    groupPagesAdded: 0,
  };
  const [project] = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  if (!project) throw new Error(`No project with ID ${projectId}`);
  const rules = await projectPageRules(db, projectId);
  const [{ sitemapRules = 0 } = {}] = await db.execute<{ sitemapRules: number }>(sql`
    select count(*)::int as "sitemapRules" from page_group_rules r join page_groups g on g.id = r.group_id
    where g.project_id = ${projectId} and r.kind = 'sitemap'`);
  if (project.type !== "website")
    return { ...result, status: "skipped", reason: "Only website projects have a site to read" };
  const levels = project.breadcrumbLevels.filter((l) => l >= 1);
  // Page groups from the site (breadcrumb levels or sitemap rules): only then
  // are old URLs checked and groups filled. Every website project's pages are
  // read for internal links.
  const forGroups = levels.length > 0 || sitemapRules > 0;
  if (!options.origin && !siteOrigin(rules))
    return {
      ...result,
      status: "skipped",
      reason:
        "The project's page rules have no hostnames (they come from its primary analytics connector)",
    };

  // Claim the project so two runs never read at once. The claim expires by itself.
  if (!(await claim(db, projectId, options.deadline, now)))
    return { ...result, status: "skipped", reason: "Another run is reading this site" };

  const [state] = await db
    .select()
    .from(schema.siteReaderState)
    .where(eq(schema.siteReaderState.projectId, projectId));
  const site = session(db, projectId, rules, state, options, now);
  const { get, timeLeft } = site;
  let stopped: string | null = null;
  /**
   * A sitemap read done this run: groups whose sitemap files all read
   * cleanly drop pages those files no longer list.
   */
  let prune: SitemapPrune | null = null;

  try {
    // The first hostname's robots.txt first: it decides http or https, and a
    // site whose rules can't be read isn't read at all.
    const origin = await site.start();
    // Sitemap files the site points to elsewhere (its robots.txt files,
    // Search Console, Bing) may be read; their pages still count only on
    // the site's own hostnames.
    site.allowSitemapsFrom(await connectorSitemaps(db, projectId));

    // Progress from an older reader (no version) lacks what was left unread
    // (files on another site, limits), so it can't prove a read complete:
    // the read starts over from robots.txt, with a new start time.
    let saved = currentProgress(state?.sitemapProgress);
    if (state?.sitemapProgress && !saved)
      log("Site reader: sitemap progress from an older version; the sitemap read starts over");
    if (saved?.rules !== undefined && saved.rules !== pageRulesKey(rules)) {
      // Made with other page rules: its pages and files were judged by them.
      // (Progress saved before it kept them is cleared by the re-count.)
      log("Site reader: the page rules changed since the sitemap read began; it starts over");
      saved = null;
    }
    const paused = saved?.pausedUntil ? now().getTime() < Date.parse(saved.pausedUntil) : false;
    if (paused) result.pausedUntil = saved?.pausedUntil;
    const due = saved
      ? !paused
      : Boolean(state?.sitemapProgress) ||
        !state?.sitemapsReadAt ||
        now().getTime() - state.sitemapsReadAt.getTime() >= SITEMAP_EVERY_MS;
    if (due) {
      // A read that goes on: the places elsewhere its robots.txt files
      // allowed for sitemap files (kept with it, and read again from each
      // hostname's robots.txt), so files queued from there are still read.
      if (saved) {
        site.allowSources(saved.sources);
        await site.allowFromHosts();
      }
      let progress = saved;
      if (!progress) {
        const queue = await site.startFiles();
        const { later, deferred } = await scheduledRuleFiles(db, projectId, origin, site, now());
        progress = {
          version: SITEMAP_PROGRESS_VERSION,
          started: now().toISOString(),
          rules: pageRulesKey(rules),
          queue,
          seen: [],
          failed: false,
          // Then the files sitemap rules name that robots.txt doesn't lead to.
          later,
          ...(deferred.length ? { deferred } : {}),
        };
      }
      // A hostname whose robots.txt couldn't be read: its sitemaps aren't
      // known, so this read can't take pages off the list.
      if (!saved && site.hostsDown()) progress.incomplete = true;
      const read = await readSitemaps(db, projectId, rules, origin, progress, site, {
        log,
        now,
        limits: options.sitemapLimits,
      });
      result.sitemapPages = read.pages;
      prune = read.prune;
      if (progress.pausedUntil) {
        result.pausedUntil = progress.pausedUntil;
        log(
          `Site reader: read ${progress.dayFiles} sitemap files today; the read goes on after ${progress.pausedUntil}`,
        );
      }
      if (read.stopped) throw new StopReading(read.stopped);
    } else if (timeLeft()) {
      // Between daily reads (or while a multi-day read is paused at the daily
      // cap): re-read any sitemap rules with a faster refresh (< 24h) that are
      // due. Capped to FAST_REFRESH_MAX_FILES per run; skips pruning while a
      // multi-day read is in progress so nothing interferes with it.
      const fast = await readDueSitemapRules(db, projectId, rules, origin, site, {
        log,
        now,
        limits: options.sitemapLimits,
        activeProgress: saved,
      });
      if (fast) {
        result.sitemapPages = fast.pages;
        prune = fast.prune;
        if (fast.stopped) throw new StopReading(fast.stopped);
      }
    }

    // Pages to read for internal links and breadcrumbs: new ones first, then
    // changed ones, failed reads due again, and pages without a last-changed
    // date about every 30 days.
    while (timeLeft()) {
      const batch = await db.execute<{ page_key: string; url: string }>(sql`
        select page_key, url from site_pages
        where project_id = ${projectId} and in_sitemap and ${dueForReading(now())}
        order by read_at is not null, read_failures > 0, lastmod desc nulls last, page_key limit 50`);
      if (batch.length === 0) break;
      let read = 0;
      for (const page of batch) {
        if (!timeLeft() || !(await readPage(db, projectId, rules, page, get, now))) break;
        result.pagesRead++;
        read++;
      }
      if (read < batch.length) break;
    }

    // Old URLs with traffic (in the primary analytics connector: its
    // pageviews, or its daily page totals for sources without single
    // pageviews, such as GA4) that aren't in the sitemap: where do they
    // redirect? Failed reads are tried again later, like sitemap pages.
    while (forGroups && rules.connectorId && timeLeft()) {
      const batch = await oldUrls(db, projectId, rules, rules.connectorId, now());
      if (batch.length === 0) break;
      let read = 0;
      for (const page_key of batch) {
        if (!timeLeft()) break;
        const url = urlForKey(page_key, rules, origin);
        if (url) {
          if (
            !(await readPage(db, projectId, rules, { page_key, url }, get, now, rules.connectorId))
          )
            break;
          result.oldUrlsChecked++;
        } else await skipOldUrl(db, projectId, rules, rules.connectorId, page_key, now);
        read++;
      }
      if (read < batch.length) break;
    }
    // The 5th failed request in a row was the last one asked: it is recorded, and the run stops.
    const stop = site.stopReason();
    if (stop) throw new StopReading(stop);
    // Sitemap files still to read, after the daily limit: more to do, tomorrow.
    if (!timeLeft() || result.pausedUntil) result.status = "more";
  } catch (error) {
    if (error instanceof OutOfTime) result.status = "more";
    // The page rules changed during the read: nothing built with the old
    // ones was saved, and the next read starts with the new ones.
    else if (error instanceof StopReading || error instanceof PageRulesChanged) {
      // Keys read with the old page rules: nothing leaves a group on them.
      if (error instanceof PageRulesChanged) prune = null;
      result.status = "stopped";
      result.reason = error.message;
      stopped = error.message;
    } else throw error;
  } finally {
    if (forGroups)
      result.groupPagesAdded = await applyGroups(db, projectId, levels, undefined, {
        prune: PRUNE_SITEMAP_MEMBERS ? prune : null,
        log,
      }).catch((error) => {
        log(`Site reader: could not add group pages (${queryError(error)})`);
        return 0;
      });
    await site.close(stopped);
  }
  const note = crawlDelayNote(site.crawlDelay());
  if (note) result.note = note;
  log(
    `Site reader: ${result.sitemapPages === null ? "" : `${result.sitemapPages} sitemap pages, `}${result.pagesRead} pages read, ${result.oldUrlsChecked} old URLs checked, ${result.groupPagesAdded} group pages added`,
  );
  return result;
}
