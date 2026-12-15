// Sitemap files read on demand: when a group preview (or a rule just saved)
// names a sitemap file the site reader hasn't read lately, the server reads
// that file now (readSitemapFiles), instead of waiting for the daily read.
// A preview waits a short while for it; a longer read goes on in the
// background and the preview says how far it got, so the app asks again.
// One read per project at a time (and the site's claim keeps it apart from
// the worker); files asked for meanwhile wait in a queue and are read next.
// Files are known by their address (ruleFileUrl: no fragment, host in lower
// case, dots resolved), so two spellings of one file are one read, and each
// address is read at most once a minute, so previews can't hammer a site.
// Previews are bounded too: at most 5 files of one preview start a read, 20
// files a project in 10 minutes, and 20 files wait per project (200 in all).
// Saved rules' files come first and are tried again while the site is taken.

import {
  type Database,
  sitemapFileMatchSql,
  sitemapFilesNamed,
  sitemapRuleValue,
} from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { Fetcher } from "./fetcher.ts";
import {
  applyGroups,
  applyProjectGroups,
  LISTS_ELSEWHERE,
  readSitemapFiles,
  ruleFileUrls,
  type SitemapFileResult,
} from "./reader.ts";

type Db = Pick<Database, "execute" | "select" | "transaction">;

/** What a preview knows about one sitemap rule's file. */
export interface SitemapFileState {
  /** The rule's value, as stored (`sitemaps/blog.xml`). */
  file: string;
  /**
   * `read`: its pages are known. `reading`: a read is going on (or waits for
   * another file of the site); ask again in a few seconds. `busy`: another
   * run is reading the site; ask again later. `failed`: it can't be read
   * now (the note says why), including when too many files were asked for.
   */
  state: "read" | "reading" | "busy" | "failed";
  /** Pages recorded from it so far. */
  pages: number;
  /** What to tell the person, or null when there is nothing to say. */
  note: string | null;
  /** Machine-readable reason for special UI handling (for example off-domain link to settings). */
  code?: "other_domain";
}

export interface SitemapReadsOptions {
  /** Where sites are served. Default: `https://` and the project's first hostname. Local testing only. */
  origin?: string;
  /** A fetcher for each read. Default: the polite fetcher (one request a second). */
  fetcher?: () => Fetcher;
  /** How long a preview waits for a read. Default 15 seconds. */
  waitMs?: number;
  /** How long one read may take in all. Default 3 minutes. */
  readMs?: number;
  /** A file is read at most this often. Default a minute. */
  cooldownMs?: number;
  /** Minimum gap between manual reloads of the same file. Default 15 seconds. */
  reloadCooldownMs?: number;
  /** A saved rule's file, when another run holds the site: tried again after this long. Default a minute. */
  retryMs?: number;
  /** …at most this many times. Default 10. */
  retries?: number;
  /** At most this many files' last reads are remembered (the oldest go first). Default 2,000. */
  maxOutcomes?: number;
  /** At most this many files of one preview start a read. Default 5. */
  previewFiles?: number;
  /** At most this many files read for previews per project in `budgetMs`. Default 20. */
  previewBudget?: number;
  /** Default 10 minutes. */
  budgetMs?: number;
  /** At most this many files wait per project. Default 20. */
  queuedPerProject?: number;
  /** …and in all. Default 200. */
  queuedInAll?: number;
  /** At most this many projects' preview budgets are remembered. Default 1,000. */
  maxBudgets?: number;
  log?: (message: string) => void;
}

const DAY = 24 * 3_600_000;
/** The note on a file not read because too many were asked for. */
export const TOO_MANY =
  "Too many sitemap files to read now, so some aren't read yet: ask again in a few minutes. Once their rules are saved, the site reader reads them in its daily read.";
/** At most this many files in one read; the others wait for the next one. */
const FILES_PER_READ = 5;

type Outcome = {
  /** Remembered until then: a day for a file read in full, else the cooldown. */
  until: number;
  /** `limited`: a preview's file that waited, put out of the queue by a saved rule's file. */
  status: SitemapFileResult["status"] | "busy" | "skipped" | "limited";
  url: string | null;
  pages: number;
  reason?: string;
  pruneSkipped?: boolean;
};
/** A file waiting to be read: a rule value naming it, whether a saved rule wants it, and whether to prune removed pages. */
type Wanted = { value: string; saved: boolean; prune?: boolean };

const hostOf = (url: string | null) => {
  try {
    return new URL(url ?? "").host;
  } catch {
    return "not this one";
  }
};
const fmt = (n: number) => n.toLocaleString("en-US");
const pagesText = (n: number) => `${fmt(n)} ${n === 1 ? "page" : "pages"}`;
/** A rule's value as shown: a full URL as is, a path with its first slash, escapes read (`café.xml`). */
const shown = (file: string) => {
  let text = file;
  try {
    text = decodeURI(file);
  } catch {}
  return /^https?:\/\//i.test(text) ? text : `/${text}`;
};

export class SitemapReads {
  /** The read going on for each project, by the addresses it reads. */
  private jobs = new Map<
    string,
    { keys: Set<string>; pruningKeys: Set<string>; done: Promise<void> }
  >();
  /** Files waiting for the next read of each project, by address. */
  private queued = new Map<string, Map<string, Wanted>>();
  /** How each address's last read went, by `project address`, oldest first. */
  private outcomes = new Map<string, Outcome>();
  /** When each address was last manually reloaded (`force`), by `project address`, oldest first. */
  private lastForced = new Map<string, number>();
  /**
   * Saved rules' files not read yet (the site was taken), by `project
   * address`, with the tries left. Kept while a preview's read of the same
   * file goes on or its `busy` answer is remembered, so the retries go on.
   */
  private saved = new Map<string, { value: string; retries: number }>();
  /** A retry waiting to start, by `project address`. */
  private timers = new Map<string, NodeJS.Timeout>();
  /** When previews last started reads, per project (the budget). */
  private spent = new Map<string, number[]>();

  constructor(
    private db: Db,
    private options: SitemapReadsOptions = {},
  ) {}

  /**
   * The state of each file, reading the ones not read lately. With `wait`,
   * waits for the read up to `waitMs`; without, starts it and answers at once.
   * `saved`: the files of rules just saved, read first, and tried again
   * while another run holds the site. Otherwise (a preview) the limits apply.
   */
  async files(
    projectId: string,
    files: string[],
    { wait, saved = false, force = false }: { wait: boolean; saved?: boolean; force?: boolean },
  ): Promise<SitemapFileState[]> {
    const want = [...new Set(files.map(sitemapRuleValue))];
    if (!want.length) return [];
    const urls = await ruleFileUrls(this.db, projectId, want, this.options.origin);
    const keyOf = (value: string) => urls?.get(value) ?? value;
    const known = await this.known(projectId, want, keyOf);
    let asked = false;
    /** Files of this preview not read now: too many asked for. */
    const limited = new Set<string>();
    /** Files of a forced reload skipped because they were just reloaded seconds ago. */
    const cooledDown = new Set<string>();
    /** Files where a forced reload waited on an already-running non-pruning read. */
    const joinedNonPruning = new Set<string>();
    let started = 0;
    for (const value of want) {
      const key = keyOf(value);
      const id = `${projectId} ${key}`;
      const queued = this.queued.get(projectId)?.get(key);
      if (saved) {
        this.saved.set(id, { value, retries: this.options.retries ?? 10 });
        if (queued) queued.saved = true;
        // Put out of the queue for a saved rule's file: a saved rule reads it.
        if (this.outcome(projectId, key)?.status === "limited") this.outcomes.delete(id);
      }
      if (force && queued) queued.prune = true;
      if (force) {
        const running = this.jobs.get(projectId);
        if (running?.keys.has(key) && !running.pruningKeys.has(key)) joinedNonPruning.add(key);
      }
      if (force && !this.inRead(projectId, key) && this.forceCooledDown(projectId, key)) {
        cooledDown.add(key);
        continue;
      }
      if (!this.needsRead(projectId, key, known.get(value), force)) {
        // Being read or queued: that read's end decides. The site was taken
        // a moment ago: tried again later. Else read lately: nothing to do.
        if (saved && !this.inRead(projectId, key)) {
          if (this.outcome(projectId, key)?.status === "busy") this.retry(projectId, key);
          else this.saved.delete(id);
        }
        continue;
      }
      if (!saved && (started >= (this.options.previewFiles ?? 5) || !this.spend(projectId))) {
        limited.add(key);
        continue;
      }
      if (!this.enqueue(projectId, key, { value, saved, ...(force ? { prune: true } : {}) })) {
        if (saved) this.retry(projectId, key);
        else {
          limited.add(key);
          this.spent.get(projectId)?.pop(); // not read: given back
        }
        continue;
      }
      if (force) this.rememberForced(projectId, key);
      if (!saved) started++;
      asked = true;
    }
    this.pump(projectId);
    if (wait) await this.settle(projectId, want.map(keyOf));
    const waiting = want.some((v) => this.inRead(projectId, keyOf(v)));
    const after = asked || waiting ? await this.known(projectId, want, keyOf) : known;
    return want.map((v) => {
      const key = keyOf(v);
      const st = this.state(
        projectId,
        v,
        key,
        after.get(v) ?? { pages: 0, fresh: false },
        limited.has(key),
      );
      if (cooledDown.has(key)) {
        return {
          ...st,
          note: "Just reloaded — wait a few seconds before reloading again.",
        };
      }
      if (force && st.state === "read" && !st.note) {
        if (this.outcome(projectId, key)?.pruneSkipped) {
          return {
            ...st,
            note: "Pages checked. Removed pages will update once the site's daily read finishes.",
          };
        }
        if (joinedNonPruning.has(key)) {
          return {
            ...st,
            note: "Pages checked. Click Reload again to remove dropped pages.",
          };
        }
      }
      return st;
    });
  }

  /**
   * A sitemap rule was saved: its group takes the pages already known from
   * its file at once, and the file is read now unless it was read lately
   * (again later, a few times, when another run holds the site).
   */
  async ruleSaved(projectId: string, value: string, groupId?: string) {
    // Only the saved group (a whole project with many groups on one big
    // sitemap is millions of rows); without one, every group.
    if (groupId) await applyGroups(this.db, projectId, [], { groups: [groupId] });
    else await applyProjectGroups(this.db, projectId);
    await this.files(projectId, [value], { wait: false, saved: true });
  }

  /** Until the reads of a project (and the files queued behind them) are done (tests). */
  async idle(projectId: string) {
    for (let job = this.jobs.get(projectId); job; job = this.jobs.get(projectId)) await job.done;
  }

  /** Stops the retries waiting to start (tests, shutting down). */
  close() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  /**
   * Pages recorded from each file, and whether it is fresh: read in full in
   * the last day (site_sitemap_files.last_ok_at), by the daily read or a read
   * on demand. A read that failed or stopped short doesn't count, and
   * neither do other files listing the same pages.
   */
  private async known(projectId: string, files: string[], keyOf: (value: string) => string) {
    const asked = files.map((value) => ({ value, key: keyOf(value) }));
    // The recorded files each value names, also ones an older read stored
    // in another spelling (sitemapFilesNamed), and the address it is read at.
    const named = await sitemapFilesNamed(this.db, projectId, files);
    const pairs = [...named, ...asked.map((a) => ({ value: a.value, file: a.key }))];
    const rows = await this.db.execute<{ value: string; pages: number; fresh: boolean }>(sql`
      with n as materialized (
        select * from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) n(value text, file text)
      )
      select v.value,
        (select count(distinct s.page_key)::int
          from site_pages s cross join lateral unnest(s.sitemaps) sf(f)
          join n on n.value = v.value and n.file = sf.f
          where s.project_id = ${projectId} and s.in_sitemap) as pages,
        exists (select 1 from site_sitemap_files sf where sf.project_id = ${projectId}
          and (sf.url = v.key or ${sitemapFileMatchSql(sql.raw("sf.url"), sql.raw("v.value"))})
          and sf.last_ok_at > now() - interval '1 day') as fresh
      from jsonb_to_recordset(${JSON.stringify(asked)}::jsonb) v(value text, key text)`);
    return new Map(rows.map((r) => [r.value, { pages: r.pages, fresh: r.fresh }]));
  }

  private outcome(projectId: string, key: string) {
    const id = `${projectId} ${key}`;
    const o = this.outcomes.get(id);
    if (o && o.until <= Date.now()) this.outcomes.delete(id);
    return o && o.until > Date.now() ? o : null;
  }

  private remember(projectId: string, key: string, o: Omit<Outcome, "until">) {
    // A file read in full stays read for a day (the daily read takes over),
    // and so does one cut at a limit or listing a file on another site
    // (reading it again gets no further);
    // anything else is tried again after the cooldown.
    const keep =
      (o.status === "read" && o.pages > 0) ||
      (o.status === "partial" && (o.reason?.startsWith("only") || o.reason === LISTS_ELSEWHERE))
        ? DAY
        : (this.options.cooldownMs ?? 60_000);
    const id = `${projectId} ${key}`;
    this.outcomes.delete(id);
    this.outcomes.set(id, { ...o, until: Date.now() + keep });
    // Oldest first: past the cap, the oldest are forgotten (at worst read again).
    for (const old of this.outcomes.keys()) {
      if (this.outcomes.size <= (this.options.maxOutcomes ?? 2_000)) break;
      this.outcomes.delete(old);
    }
  }

  /** Whether a file is being read or waits for the next read. */
  private inRead(projectId: string, key: string) {
    return !!this.jobs.get(projectId)?.keys.has(key) || !!this.queued.get(projectId)?.has(key);
  }

  private forceCooledDown(projectId: string, key: string) {
    const id = `${projectId} ${key}`;
    const minGap = this.options.reloadCooldownMs ?? 15_000;
    const at = this.lastForced.get(id);
    if (at === undefined) return false;
    if (Date.now() - at >= minGap) {
      this.lastForced.delete(id);
      return false;
    }
    return true;
  }

  private rememberForced(projectId: string, key: string) {
    const id = `${projectId} ${key}`;
    this.lastForced.delete(id);
    this.lastForced.set(id, Date.now());
    for (const old of this.lastForced.keys()) {
      if (this.lastForced.size <= (this.options.maxOutcomes ?? 2_000)) break;
      this.lastForced.delete(old);
    }
  }

  private needsRead(
    projectId: string,
    key: string,
    known?: { pages: number; fresh: boolean },
    force = false,
  ) {
    if (this.inRead(projectId, key)) return false;
    if (force) return true;
    if (known?.fresh) return false;
    return !this.outcome(projectId, key);
  }

  /**
   * A preview's read out of the project's budget; false when it is spent.
   * Budgets with no read in the window are forgotten, and at most
   * `maxBudgets` are kept (the least used go first: at worst, a project
   * reads a little sooner).
   */
  private spend(projectId: string) {
    const since = Date.now() - (this.options.budgetMs ?? 10 * 60_000);
    for (const [id, times] of this.spent) if (!times.some((t) => t > since)) this.spent.delete(id);
    const times = (this.spent.get(projectId) ?? []).filter((t) => t > since);
    this.spent.delete(projectId);
    const ok = times.length < (this.options.previewBudget ?? 20);
    if (ok) times.push(Date.now());
    if (times.length) this.spent.set(projectId, times);
    for (const old of this.spent.keys()) {
      if (this.spent.size <= (this.options.maxBudgets ?? 1_000)) break;
      this.spent.delete(old);
    }
    return ok;
  }

  /** How many projects' preview budgets are remembered (tests). */
  get budgets() {
    return this.spent.size;
  }

  /**
   * Queues a file, within the limits on waiting files. A saved rule's file
   * takes the place of a preview's when they are reached. False when there
   * is no room.
   */
  private enqueue(projectId: string, key: string, wanted: Wanted) {
    const queue = this.queued.get(projectId) ?? new Map<string, Wanted>();
    if (queue.has(key)) return true;
    const inAll = () => [...this.queued.values()].reduce((n, q) => n + q.size, 0);
    const full = () =>
      queue.size >= (this.options.queuedPerProject ?? 20) ||
      inAll() >= (this.options.queuedInAll ?? 200);
    if (full()) {
      if (!wanted.saved) return false;
      // The newest preview file waits for another preview: this project's,
      // or (when only the limit in all is reached) any project's.
      const pools =
        queue.size >= (this.options.queuedPerProject ?? 20)
          ? [queue]
          : [queue, ...this.queued.values()];
      const from = pools.find((q) => [...q.values()].some((w) => !w.saved));
      const drop = from && [...from].reverse().find(([, w]) => !w.saved)?.[0];
      if (!from || drop === undefined) return false;
      from.delete(drop);
      // Its preview says so: too many files to read now.
      const owner = [...this.queued].find(([, q]) => q === from)?.[0] ?? projectId;
      this.remember(owner, drop, { status: "limited", url: drop, pages: 0 });
      if (full()) return false;
    }
    this.queued.set(projectId, queue);
    queue.set(key, wanted);
    return true;
  }

  /** Waits (up to waitMs) while any of these files is read or queued. */
  private async settle(projectId: string, keys: string[]) {
    const end = Date.now() + (this.options.waitMs ?? 15_000);
    for (;;) {
      const job = this.jobs.get(projectId);
      const left = end - Date.now();
      if (!job || left <= 0 || !keys.some((k) => this.inRead(projectId, k))) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        job.done,
        new Promise((r) => {
          timer = setTimeout(r, left);
        }),
      ]);
      clearTimeout(timer);
    }
  }

  /** Starts the next read of a project, when none is going on and files wait: saved rules' first. */
  private pump(projectId: string) {
    if (this.jobs.has(projectId)) return;
    const queue = this.queued.get(projectId);
    if (!queue?.size) {
      this.queued.delete(projectId);
      return;
    }
    const batch = [...queue]
      .sort(([, a], [, b]) => Number(b.saved) - Number(a.saved))
      .slice(0, FILES_PER_READ);
    for (const [key] of batch) queue.delete(key);
    this.start(projectId, new Map(batch));
  }

  private start(projectId: string, batch: Map<string, Wanted>) {
    const log = this.options.log ?? (() => {});
    const keyOf = new Map([...batch].map(([key, w]) => [w.value, key]));
    const pruneFiles = [...batch.values()].filter((w) => w.prune).map((w) => w.value);
    const pruningKeys = new Set([...batch].filter(([, w]) => w.prune).map(([k]) => k));
    const done = (async () => {
      try {
        const read = await readSitemapFiles(
          this.db,
          projectId,
          [...batch.values()].map((w) => w.value),
          {
            deadline: new Date(Date.now() + (this.options.readMs ?? 180_000)),
            origin: this.options.origin,
            fetcher: this.options.fetcher?.(),
            log,
            ...(pruneFiles.length ? { prune: pruneFiles } : {}),
          },
        );
        for (const f of read.files) {
          const key = keyOf.get(f.file) ?? f.file;
          this.remember(
            projectId,
            key,
            read.status === "done"
              ? f
              : { status: read.status, url: f.url, pages: 0, reason: read.reason },
          );
          // A saved rule's file (even one a preview asked for first): tried
          // again while the site is taken, forgotten once read.
          if (read.status === "busy") this.retry(projectId, key);
          else this.saved.delete(`${projectId} ${key}`);
        }
        log(
          `Sitemap read: ${read.files.map((f) => `${f.file} ${f.status}, ${f.pages} pages`).join("; ")}${read.reason ? ` (${read.reason})` : ""}`,
        );
      } catch (error) {
        log(`Sitemap read failed: ${(error as Error).message}`);
        for (const key of batch.keys()) {
          this.remember(projectId, key, {
            status: "failed",
            url: null,
            pages: 0,
            reason: "an error in Pragnatics",
          });
          this.saved.delete(`${projectId} ${key}`);
        }
      } finally {
        this.jobs.delete(projectId);
        this.pump(projectId);
      }
    })();
    this.jobs.set(projectId, { keys: new Set(batch.keys()), pruningKeys, done });
  }

  /**
   * A saved rule's file the site kept from being read (another run held it,
   * or no room in the queue): queued again later, while tries are left.
   * Nothing for a file no saved rule wants.
   */
  private retry(projectId: string, key: string) {
    const id = `${projectId} ${key}`;
    const wanted = this.saved.get(id);
    if (!wanted || this.timers.has(id)) return;
    if (wanted.retries <= 0) {
      this.saved.delete(id);
      return;
    }
    wanted.retries--;
    const timer = setTimeout(() => {
      this.timers.delete(id);
      // Read or queued meanwhile: that read's end decides.
      if (this.inRead(projectId, key)) return;
      if (!this.enqueue(projectId, key, { value: wanted.value, saved: true }))
        return this.retry(projectId, key);
      this.pump(projectId);
    }, this.options.retryMs ?? 60_000);
    timer.unref?.();
    this.timers.set(id, timer);
  }

  private state(
    projectId: string,
    file: string,
    key: string,
    known: { pages: number; fresh: boolean },
    limited: boolean,
  ): SitemapFileState {
    const name = shown(file);
    const { pages } = known;
    const base = { file, pages };
    if (limited)
      return {
        ...base,
        state: "failed",
        // One note for all of them (a preview shows each note once).
        note: TOO_MANY,
      };
    if (this.jobs.get(projectId)?.keys.has(key))
      return {
        ...base,
        state: "reading",
        note: `Still reading ${name}: ${pagesText(pages)} so far.`,
      };
    // Queued: read when the read going on is done.
    if (this.queued.get(projectId)?.has(key))
      return {
        ...base,
        state: "reading",
        note: `Waiting to read ${name}: another sitemap file of this site is read first.`,
      };
    const o = this.outcome(projectId, key);
    if (known.fresh && (!o || o.status === "read"))
      return { ...base, state: "read", note: pages ? null : `${name} has no pages of this site.` };
    // Not read and not queued: asked again, it is read.
    if (!o)
      return {
        ...base,
        state: "reading",
        note: `Waiting to read ${name}: ask again in a moment.`,
      };
    switch (o.status) {
      case "limited":
        return { ...base, state: "failed", note: TOO_MANY };
      case "read":
        return {
          ...base,
          state: "read",
          note: o.pages || pages ? null : `${name} has no pages of this site.`,
        };
      case "partial":
        return {
          ...base,
          state: "read",
          note:
            o.reason === "out of time"
              ? `${name}: ${pagesText(o.pages)} read before the time ran out. The site reader reads the rest in its daily read.`
              : o.reason?.startsWith("only")
                ? `${name}: ${pagesText(o.pages)} read; ${o.reason}. The site reader reads the rest in its daily read.`
                : o.reason === LISTS_ELSEWHERE
                  ? `${name}: ${pagesText(o.pages)} read; ${o.reason}.`
                  : `${name}: ${pagesText(o.pages)} read, but some of its sitemap files couldn't be read.`,
        };
      case "busy":
        return {
          ...base,
          state: "busy",
          note: `The site reader is reading this site right now, so ${name} is read after it. Counts here are what is known so far.`,
        };
      case "blocked":
        return {
          ...base,
          state: "failed",
          note: `The site's robots.txt asks Pragnatics not to read ${name}, so its pages can't be counted.`,
        };
      case "elsewhere": {
        const host = hostOf(o.url);
        return {
          ...base,
          state: "failed",
          code: "other_domain",
          note: `${name} is on another domain (${host}), so Pragnatics won't read it. Use a sitemap on this project's domain, or add ${host} in Project settings.`,
        };
      }
      case "skipped":
        return {
          ...base,
          state: "failed",
          note: o.reason?.startsWith("robots.txt")
            ? `Couldn't read ${name}: the site's ${o.reason}, so Pragnatics doesn't read the site for now. Try again in a few minutes.`
            : `Couldn't read ${name}: ${o.reason ?? "the site can't be read"}.`,
        };
      default:
        return {
          ...base,
          state: "failed",
          note: `Couldn't read ${name} (${o.reason ?? "no answer"}), so its pages can't be counted yet.${o.url && /^HTTP 4/.test(o.reason ?? "") ? ` Check that ${o.url} opens in a browser.` : ""}`,
        };
    }
  }
}
