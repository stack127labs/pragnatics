// The walk through sitemap files and indexes from a queue, within limits and a deadline.
import type { Fetched } from "../fetcher.ts";
import { parseSitemap } from "../parse.ts";
import { keyFor, normalFileUrl } from "./addresses.ts";
import {
  type FileRecord,
  GONE_READS,
  LISTS_ELSEWHERE,
  readCleanly,
  type Walked,
} from "./file-records.ts";
import { MAX_QUEUED_FILES, MAX_SITEMAP_BYTES } from "./limits.ts";
import { type Get, NOT_NOW, type Progress, StopReading } from "./session.ts";
import type { SitemapPage } from "./sitemap-pages.ts";
import type { Settings, WalkLimits } from "./types.ts";

/** What a walk through sitemap files is given, beside its progress. */
type WalkInput = {
  settings: Settings;
  /** Whether a sitemap file may be read: on the site, or where the site points for its sitemaps. */
  allowed: (url: string) => boolean;
  get: Get;
  /** Why the last request failed ("url: why"), for a file that got no answer. */
  lastError?: () => string | null;
  timeLeft: () => boolean;
  /** Time left for work without a request (handling a file already fetched). */
  beforeDeadline?: () => boolean;
  log: (m: string) => void;
  limits: WalkLimits;
  /**
   * `pause` (the daily read): at the files limit the walk stops for the day
   * and goes on from its queue later; nothing is left out. `cut` (a read on
   * demand): the files limit leaves the rest unread.
   */
  atLimit: "pause" | "cut";
  save: (pages: Map<string, SitemapPage>) => Promise<void>;
  /**
   * A file already read (or one of its files) was reached again from other
   * index files: these are added to its pages' files.
   */
  addParents: (file: string, parents: string[]) => Promise<void>;
  /** Whether a file listed pages before (its last read, or pages still on the list from it). */
  hadPages: (url: string) => Promise<boolean>;
  /**
   * Full daily reads in a row that found a file gone, this one included
   * (goneReads). Given by the daily read only: a file gone (404, 410, no
   * pages after some) is counted in its record, and at GONE_READS it no
   * longer holds back the files above it.
   */
  goneReads?: (url: string) => Promise<number>;
  /**
   * The files to read for a value in `later` (none when this walk already
   * read it). `guess`: a 404 or 410 there means there is no such file, not
   * a failed read (unless it listed pages before).
   */
  laterFiles?: (value: string, seen: Set<string>) => { url: string; guess?: boolean }[];
  walked?: Walked;
};

/**
 * Walks sitemap files from the queue (following sitemap indexes) until done,
 * out of time or at a limit, handing each file's pages to `save`. A page
 * keeps the file it is in and the index files that led there, so a rule on
 * an index file takes the pages of its files. When the queue is empty, the
 * files in `later` are read too (sitemap rules' files that robots.txt
 * doesn't lead to). `progress` is updated, so a walk can go on in the next
 * run (or the next day, at the daily limit). `walked` keeps how each file
 * went: an index is `ok` only when every file below it was read too.
 *
 * A file that listed pages before and now reads as 0 entries (a broken
 * file, a page of errors) is a failed read: its pages stay on the list.
 * With `goneReads` (the daily read), such a file or one that answers 404 or
 * 410 is counted as gone; gone on GONE_READS full reads in a row, it is still
 * a failed read (the project's read isn't complete) but the index files
 * above it aren't held back by it.
 */
export async function walkSitemaps(progress: Progress, input: WalkInput) {
  const { settings, get, timeLeft, log, limits, save, addParents } = input;
  const beforeDeadline = input.beforeDeadline ?? (() => true);
  const laterFiles = input.laterFiles ?? (() => []);
  const { seen, records } = input.walked ?? { seen: new Set(progress.seen), records: new Map() };
  const onSite = input.allowed;
  const maxQueued = limits.queued ?? MAX_QUEUED_FILES;
  /** Files read for the limit: this walk's, and in a daily read today's earlier runs' too. */
  let counted = input.atLimit === "pause" ? (progress.dayFiles ?? 0) : progress.seen.length;
  let urls = 0;
  /** Why the walk stopped short, if it did. */
  let cut: "files" | "urls" | null = null;
  /** Whether an index listed files deeper than the depth limit (left unread). */
  let deep = false;
  /** Whether an index listed a file on another site (never requested). */
  let elsewhere = false;
  /** The daily limit is reached: the walk goes on another day. */
  let paused = false;
  /** Why the run stops (5 failed requests in a row), if it does. */
  let stopped: string | null = null;
  const merged = (a: string[] | undefined, b: string[]) => [...new Set([...(a ?? []), ...b])];

  // The queue, looked up by file and by the index files above each file,
  // so a big index's files are queued in time that grows with their number.
  type Entry = Progress["queue"][number];
  const byUrl = new Map<string, Entry>();
  const below = new Map<string, Set<Entry>>();
  const index = (e: Entry) => {
    if (!byUrl.has(e.url)) byUrl.set(e.url, e);
    for (const p of e.parents ?? []) {
      const set = below.get(p) ?? new Set<Entry>();
      below.set(p, set);
      set.add(e);
    }
  };
  const unindex = (e: Entry) => {
    if (byUrl.get(e.url) === e) byUrl.delete(e.url);
    for (const p of e.parents ?? []) below.get(p)?.delete(e);
  };
  const addParentsTo = (e: Entry, parents: string[]) => {
    if (parents.every((p) => e.parents?.includes(p))) return;
    unindex(e);
    e.parents = merged(e.parents, parents);
    index(e);
  };
  const reindex = () => {
    byUrl.clear();
    below.clear();
    for (const e of progress.queue) index(e);
  };
  const take = () => {
    const e = progress.queue.shift();
    if (e) unindex(e);
    return e;
  };
  reindex();

  /** These files (index files above a file) weren't read in full after all. */
  const short = (files: string[], why: string) => {
    for (const url of files) {
      const r = records.get(url);
      if (r?.status === "ok") Object.assign(r, { status: "partial", error: why });
    }
  };
  /**
   * A file listed by more than one index keeps every index that led to it:
   * queued files (it, and files below it) take the new ones, and pages
   * already recorded from it get them too, without reading it again.
   */
  const reachedAgain = async (url: string, parents: string[]) => {
    if (!parents.length) return;
    const queued = byUrl.get(url);
    if (queued) addParentsTo(queued, parents);
    for (const e of [...(below.get(url) ?? [])]) addParentsTo(e, parents);
    await addParents(url, parents);
    if (!onSite(url)) short(parents, LISTS_ELSEWHERE);
    const r = records.get(url);
    if (!r) return;
    for (const p of parents) {
      const above = records.get(p);
      if (above) above.pages += r.pages;
    }
    if (r.status !== "ok") {
      if (!r.guess) progress.failed = true;
      if (!readCleanly(r)) short(parents, "some of its sitemap files couldn't be read");
    }
  };
  /** Files read and pages recorded, and why the first file couldn't be read (single reads). */
  const done = { files: 0, pages: 0, firstFailure: null as string | null };
  const fail = (url: string, parents: string[], why: string, guess = false) => {
    if (!guess) progress.failed = true;
    if (done.files === 0 && !done.firstFailure) done.firstFailure = why;
    records.set(url, { status: "failed", pages: 0, error: why, ...(guess ? { guess } : {}) });
    short(parents, "some of its sitemap files couldn't be read");
    log(`Site reader: could not read sitemap ${url} (${why})`);
  };
  /**
   * The file is gone (404, 410) or lists no pages after listing some: a
   * failed read. In a daily read it is counted; gone on GONE_READS full
   * reads in a row, it no longer holds back the index files above it.
   */
  const gone = async (url: string, parents: string[], why: string, what = why) => {
    const count = input.goneReads ? await input.goneReads(url) : 0;
    if (count < GONE_READS) {
      fail(url, parents, why);
      if (count) (records.get(url) as FileRecord).gone = count;
      return;
    }
    progress.failed = true;
    if (done.files === 0 && !done.firstFailure) done.firstFailure = why;
    records.set(url, {
      status: "failed",
      pages: 0,
      error: `${what} on ${count} full reads in a row, so it counts as gone: its pages leave their sitemap groups`,
      gone: count,
    });
    log(`Site reader: sitemap ${url} counts as gone (${what} on ${count} full reads in a row)`);
  };
  /** Entries handled between checks of the deadline. */
  const CHECK_EVERY = 1000;

  while (timeLeft()) {
    if (!progress.queue.length && progress.later?.length) {
      // One read a file, however many values lead to it: a guess only when
      // every value that leads to it guesses.
      const extra = new Map<string, Entry>();
      for (const f of progress.later.flatMap((value) => laterFiles(value, seen))) {
        const had = extra.get(f.url);
        if (had && !f.guess) delete had.guess;
        else if (!had)
          extra.set(f.url, {
            url: f.url,
            depth: 0,
            ...(f.guess ? { guess: "rule" as const } : {}),
          });
      }
      progress.queue = [...extra.values()];
      progress.later = [];
      reindex();
    }
    const next = progress.queue[0];
    if (!next) break;
    const parents = next.parents ?? [];
    if (seen.has(next.url)) {
      take();
      await reachedAgain(next.url, parents);
      continue;
    }
    if (counted >= limits.files && onSite(next.url)) {
      if (input.atLimit === "pause") {
        // Read on from here another day.
        paused = true;
        break;
      }
      take();
      seen.add(next.url);
      log(`Site reader: stopped after ${limits.files} sitemap files`);
      short([next.url, ...parents], `only its first ${limits.files} sitemap files are read`);
      for (const e of progress.queue) short(e.parents ?? [], "not all its sitemap files are read");
      progress.queue = [];
      progress.later = [];
      reindex();
      cut = "files";
      progress.incomplete = true;
      break;
    }
    if (!onSite(next.url)) {
      take();
      seen.add(next.url);
      log(`Site reader: skipped sitemap ${next.url}, which is on another site`);
      elsewhere = true;
      progress.incomplete = true;
      short(parents, LISTS_ELSEWHERE);
      continue;
    }
    let response: Fetched | null;
    try {
      response = await get(next.url, true, MAX_SITEMAP_BYTES, "sitemap");
    } catch (error) {
      // 5 failed requests in a row: this file stays first in the queue.
      if (!(error instanceof StopReading)) throw error;
      stopped = error.message;
      break;
    }
    // The site's wait goes past the deadline: this file is read in the next run.
    if (response?.status === NOT_NOW) break;
    take();
    seen.add(next.url);
    counted++;
    if (input.atLimit === "pause") progress.dayFiles = counted;
    /** Entries handled in an earlier run (a file read on from where it stopped). */
    const offset = next.offset ?? 0;
    // A guess (a hostname's /sitemap.xml, a bare-name rule's file at the
    // root) that never listed pages: an answer that isn't a sitemap with
    // entries (404, 410, a page of HTML, an empty file) means there is no
    // such file, not a failed read. A rule's guess that fails (5xx, no
    // answer) holds back only the groups whose rules led to it.
    const guessed = Boolean(next.guess) && !(await input.hadPages(next.url));
    const ruleGuess = guessed && next.guess === "rule";
    const noFile = () =>
      log(`Site reader: ${next.url} isn't a sitemap file, so there is none there`);
    if (response?.status === -1) {
      fail(next.url, parents, "robots.txt asks Pragnatics not to read it", ruleGuess);
      continue;
    }
    if (guessed && (response?.status === 404 || response?.status === 410)) {
      noFile();
      continue;
    }
    if (response?.status === 404 || response?.status === 410) {
      await gone(next.url, parents, `HTTP ${response.status}`);
      continue;
    }
    if (guessed && response?.status === 200 && !response.body) {
      noFile();
      continue;
    }
    if (!response?.body || response.status !== 200) {
      fail(
        next.url,
        parents,
        response
          ? `HTTP ${response.status}`
          : (input.lastError?.()?.replace(/^.*?: /, "") ?? "no response"),
        ruleGuess,
      );
      continue;
    }
    let parsed: ReturnType<typeof parseSitemap>;
    try {
      parsed = parseSitemap(response.body);
    } catch (error) {
      if (guessed) noFile();
      else fail(next.url, parents, (error as Error).message);
      continue;
    }
    if (guessed && !parsed.entries.length) {
      noFile();
      continue;
    }
    // A web page where a sitemap that listed pages was (a firewall or
    // "checking your browser" page, a login page): the site didn't serve the
    // sitemap, so it is a failed read, never a sign the file is gone.
    if (!parsed.entries.length && notSitemap(response.body) && (await input.hadPages(next.url))) {
      fail(
        next.url,
        parents,
        "it answered a web page, not a sitemap, and listed pages before, so its pages are kept until it reads right",
      );
      continue;
    }
    if (!parsed.entries.length && (await input.hadPages(next.url))) {
      await gone(
        next.url,
        parents,
        "it lists no pages now but listed pages before, so its pages are kept until it reads right",
        "it listed no pages",
      );
      continue;
    }
    if (!offset) {
      done.files++;
      records.set(next.url, { status: "ok", pages: 0, error: null });
    } else if (!records.has(next.url))
      records.set(next.url, { status: "ok", pages: 0, error: null });
    const files = [next.url, ...parents];
    const pages = new Map<string, SitemapPage>();
    if (parsed.entries.length > limits.perFile) {
      progress.incomplete = true;
      short(files, `only the first ${limits.perFile} entries of a sitemap file are read`);
    }
    const entries = parsed.entries.slice(0, limits.perFile);
    /**
     * Where this file's entries stop for now: out of time (read on from
     * here in the next run) or a full queue (read on once its files are read).
     */
    let stopAt: { at: number; why: "time" | "queue" } | null = null;
    for (let i = offset; i < entries.length; i++) {
      if ((i - offset) % CHECK_EVERY === CHECK_EVERY - 1 && !beforeDeadline()) {
        stopAt = { at: i, why: "time" };
        break;
      }
      const entry = entries[i] as (typeof entries)[number];
      if (parsed.kind === "index") {
        if (next.depth >= limits.depth) {
          deep = true;
          progress.incomplete = true;
          short(files, `only sitemap files up to ${limits.depth} levels below it are read`);
          continue;
        }
        const url = normalFileUrl(entry.loc);
        // Listed by another index too: one read, with both indexes.
        const queued = byUrl.get(url);
        if (queued) addParentsTo(queued, files);
        else {
          if (progress.queue.length >= maxQueued) {
            stopAt = { at: i, why: "queue" };
            break;
          }
          const e: Entry = { url, depth: next.depth + 1, parents: files };
          progress.queue.push(e);
          index(e);
        }
        continue;
      }
      if (urls >= limits.urls) {
        cut = "urls";
        break;
      }
      // Only pages on the site's own hostnames count, wherever the file is.
      const key = keyFor(entry.loc, settings);
      if (key && !pages.has(key)) {
        pages.set(key, { url: entry.loc, sitemaps: files, lastmod: entry.lastmod });
        urls++;
      }
    }
    await save(pages);
    done.pages += pages.size;
    for (const url of files) {
      const r = records.get(url);
      if (r) r.pages += pages.size;
    }
    if (stopAt) {
      // Not read in full yet: read again later, on from this entry. Out of
      // time, it is read first in the next run; with a full queue, after the
      // files already queued.
      seen.delete(next.url);
      const again: Entry = { ...next, offset: stopAt.at };
      if (stopAt.why === "time") progress.queue.unshift(again);
      else progress.queue.push(again);
      index(again);
      if (stopAt.why === "time") break;
      log(
        `Site reader: ${maxQueued} sitemap files are queued; the rest of ${next.url} is read once they are`,
      );
      continue;
    }
    if (cut === "urls") {
      log(`Site reader: stopped after ${limits.urls} sitemap pages`);
      short(files, `only its first ${limits.urls} pages are read`);
      for (const e of progress.queue) short(e.parents ?? [], "not all its sitemap files are read");
      progress.queue = [];
      progress.later = [];
      reindex();
      progress.incomplete = true;
      break;
    }
  }
  progress.seen = [...seen];
  if (deep) log(`Site reader: left sitemap files more than ${limits.depth} levels deep unread`);
  return {
    ...done,
    cut,
    deep,
    elsewhere,
    paused,
    stopped,
    /**
     * Index files with files still to read (out of time): not read in full
     * yet. Left as they are in `walked`, so a read that goes on can finish them.
     */
    pending: new Set(
      progress.queue.flatMap((e) => [...(e.parents ?? []), ...(e.offset ? [e.url] : [])]),
    ),
    finished: progress.queue.length === 0 && !progress.later?.length,
  };
}

/** An HTML page, not a sitemap or feed (no urlset, sitemapindex, rss or feed root). */
function notSitemap(body: string): boolean {
  const text = body.replace(/^\uFEFF/, "").slice(0, 4096);
  return (
    /<html[\s>]|<!doctype html/i.test(text) &&
    !/<(?:[a-z0-9]+:)?(?:urlset|sitemapindex|rss|feed)[\s>]/i.test(text)
  );
}
