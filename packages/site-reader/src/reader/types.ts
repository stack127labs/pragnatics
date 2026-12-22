// Types shared by the whole reader: the database it needs, the page rules, a read's options and result, and a walk's limits.
import type { Database, PageRules } from "@pragnatics/db";
import type { Fetcher } from "../fetcher.ts";

export type Db = Pick<Database, "execute" | "select" | "transaction">;

export interface ReadResult {
  status: "done" | "more" | "skipped" | "stopped";
  /** Why it skipped or stopped. */
  reason?: string;
  sitemapPages: number | null;
  pagesRead: number;
  oldUrlsChecked: number;
  groupPagesAdded: number;
  /** A quiet note for the app, such as the site's long Crawl-delay (crawlDelayNote). */
  note?: string;
  /**
   * The sitemap read reached its daily limit of files and goes on after this
   * time, from its saved queue (status `more`: files are still to read).
   */
  pausedUntil?: string;
}

export interface ReadOptions {
  deadline: Date;
  /**
   * Where the site is served. Default `https://` (or `http://` when the
   * site answers only there) and the first hostname of the page rules.
   * Local testing only: every request for the project's hostnames (sitemap
   * URLs in full, index files' entries) goes here, path and query kept, so a
   * test never reaches the real site.
   */
  origin?: string;
  /**
   * Local testing only: requests for these origins (`https://example.com`)
   * go to the given origin instead (`http://127.0.0.1:4000`), path and
   * query kept. Lets a test serve several hostnames, a sitemap host
   * elsewhere, or a site whose https doesn't answer.
   */
  routes?: Record<string, string>;
  fetcher?: Fetcher;
  log?: (message: string) => void;
  now?: () => Date;
  /** Limits of the daily sitemap read (tests only). */
  sitemapLimits?: Partial<WalkLimits>;
}

export type Settings = PageRules;

/** Limits of one walk through sitemap files. */
export type WalkLimits = {
  /** Sitemap files read. */
  files: number;
  /** Index levels followed below the first files. */
  depth: number;
  /** Pages recorded in all. */
  urls: number;
  /** Pages read from one file. */
  perFile: number;
  /**
   * Sitemap files waiting in the queue at most (MAX_QUEUED_FILES). An index
   * listing more is read on from where it stopped once they are read.
   */
  queued?: number;
};
