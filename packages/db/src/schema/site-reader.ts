// What the site reader knows of a site: its pages, links, reading state and sitemap files.

import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core";
import { oneOf, updatedAt, utc } from "./columns.ts";
import { projects } from "./projects.ts";

/** What the site reader learned about each page. */
export const sitePages = pgTable(
  "site_pages",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    pageKey: text("page_key").notNull(),
    url: text("url").notNull(),
    /** The sitemap files that list this page. Empty: not in any sitemap (an old URL with traffic). */
    sitemaps: text("sitemaps").array().notNull().default(sql`'{}'::text[]`),
    /** The sitemap read that last listed this page (site_reader_state.sitemap_progress.started). */
    sitemapSeenAt: utc("sitemap_seen_at"),
    /** Last-changed date from the sitemap. */
    lastmod: utc("lastmod"),
    inSitemap: boolean("in_sitemap").notNull().default(false),
    /** When the page itself was last read, and its HTTP status. */
    readAt: utc("read_at"),
    status: integer("status"),
    /** Breadcrumb names by level: [Home, Docs, Setup]. */
    breadcrumbs: text("breadcrumbs").array(),
    /** The page key an old URL redirects to. */
    redirectTo: text("redirect_to"),
    /**
     * Reads in a row that failed (no answer, a server error, 429). The page is
     * tried again a day, 3 days, then a week after the last try; 0 once read.
     */
    readFailures: integer("read_failures").notNull().default(0),
    /**
     * When the page's links to the site's own pages (site_links) were last
     * saved: a read that answered. Null: read before links were kept, or
     * never read; such a page is read again (the first full pass).
     */
    linksReadAt: utc("links_read_at"),
    /**
     * Links to the site's own pages its last read found but didn't save: an
     * address too long to keep, or past the most kept for one page. 0: every
     * link saved. Above 0, internal links are not complete (cards/links).
     */
    linksLeftOut: integer("links_left_out").notNull().default(0),
  },
  (t) => [
    primaryKey({ name: "site_pages_pkey", columns: [t.projectId, t.pageKey] }),
    index("site_pages_redirect_idx").on(t.projectId, t.redirectTo),
    index("site_pages_sitemap_idx").on(t.projectId, t.pageKey).where(sql`in_sitemap`),
    index("site_pages_due_read_idx").on(t.projectId, t.inSitemap, t.readAt),
    index("site_pages_sitemaps_gin_idx").using("gin", t.sitemaps),
  ],
);

/**
 * Links between a project's own pages, as the site reader found them on each
 * page it read: one row per linking page and linked
 * page, both page keys built with the project's page rules. A page's rows are
 * replaced each time it is read; a page that now answers with a redirect or
 * an error has none. Links to other sites are not kept.
 */
export const siteLinks = pgTable(
  "site_links",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The page the link is on. */
    fromKey: text("from_key").notNull(),
    /** The page it links to. */
    toKey: text("to_key").notNull(),
  },
  (t) => [
    primaryKey({ name: "site_links_pkey", columns: [t.projectId, t.fromKey, t.toKey] }),
    index("site_links_to_idx").on(t.projectId, t.toKey),
  ],
);

/** One row per project: when sitemaps were last read, a run's claim, and the last problem. */
export const siteReaderState = pgTable("site_reader_state", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  sitemapsReadAt: utc("sitemaps_read_at"),
  /** A sitemap read still in progress, carried over between runs. Null: none. */
  sitemapProgress: jsonb("sitemap_progress").$type<{
    /**
     * How the progress is written (SITEMAP_PROGRESS_VERSION in the site
     * reader). Progress without it, or another version, is from an older
     * reader that didn't keep what was left unread, so the read starts over.
     */
    version?: number;
    started: string;
    /**
     * The page rules the read started with (pageRulesKey). Progress made
     * with other rules is dropped: the read starts over with the new ones.
     */
    rules?: string;
    /**
     * `parents`: the index files that led to this file. `guess`: not listed
     * anywhere (`/sitemap.xml` of a hostname whose robots.txt names no
     * sitemap, or a bare-name rule's file at the site's root when the
     * reader read that name elsewhere before: `rule`), so a 404, a page that
     * isn't a sitemap or an empty one means there is none, not a failed
     * read. `offset`:
     * entries of this file handled already (it stopped part way, out of time
     * or with a full queue), so it is read on from there.
     */
    queue: {
      url: string;
      depth: number;
      parents?: string[];
      guess?: boolean | "rule";
      offset?: number;
    }[];
    seen: string[];
    failed: boolean;
    /** Files to read after the queue: sitemap rules' files robots.txt doesn't lead to. */
    later?: string[];
    /** Sitemap rule URLs deferred this daily read because their refresh_hours > 24 hasn't elapsed. */
    deferred?: string[];
    /**
     * Something was left unread on purpose (a limit, a file too deep, a file
     * on another site), so this read doesn't take pages off the list.
     */
    incomplete?: boolean;
    /** How each file read so far went, so an index read in an earlier run is finished once its files are. */
    files?: Record<
      string,
      {
        status: "ok" | "partial" | "failed";
        pages: number;
        error: string | null;
        /**
         * The file answered 404 or 410, or listed no pages after listing
         * some: full daily reads in a row that found it so, this one included.
         */
        gone?: number;
        /** A bare-name rule's guess at the root that failed: holds back only its own groups. */
        guess?: boolean;
      }
    >;
    /** Sitemap files read since `dayStarted`, for the daily limit. */
    dayStarted?: string;
    dayFiles?: number;
    /**
     * The daily limit of sitemap files is reached: the read goes on from the
     * queue after this time (a big site's sitemaps are read over several days).
     */
    pausedUntil?: string;
    /**
     * Places elsewhere (scheme, hostname and port) the site's robots.txt
     * files or search connectors point to for sitemap files, so files queued
     * from there are still read when the read goes on.
     */
    sources?: string[];
  }>(),
  /** A run holds the project until this time, so two runs never read at once. Expires by itself. */
  claimedUntil: utc("claimed_until"),
  lastError: text("last_error"),
  /** Seconds between requests the site asks for (robots.txt Crawl-delay, the longest of its hostnames). Null: none. */
  crawlDelay: doublePrecision("crawl_delay"),
  /** When the reader last sent a request, so the site's wait holds across runs. */
  lastRequestAt: utc("last_request_at"),
  /** Each hostname's robots.txt as last read (kept a day), by hostname. */
  robots:
    jsonb("robots").$type<
      Record<
        string,
        {
          /** `http:` when the hostname answers only over plain http. */
          scheme: "https:" | "http:";
          rules: { allow: boolean; pattern: string; length: number }[];
          sitemaps: string[];
          crawlDelay: number | null;
          readAt: string;
        }
      >
    >(),
  updatedAt: updatedAt(),
});

/** How a sitemap file's last read went: `partial` when part of it (or of the files below it) wasn't read. */
export const SITEMAP_FILE_STATUSES = ["ok", "partial", "failed"] as const;

/**
 * Each sitemap file the site reader tried to read, by the daily read or a
 * read on demand. A file is fresh when it
 * was read in full in the last day (last_ok_at), whatever other files list
 * the same pages.
 */
export const siteSitemapFiles = pgTable(
  "site_sitemap_files",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** The file's address, one spelling (no fragment, host in lower case). */
    url: text("url").notNull(),
    /** How the last read went. For an index: `ok` only when every file below it was read too. */
    status: text("status", { enum: SITEMAP_FILE_STATUSES }).notNull(),
    /** Pages its last read recorded (for an index, from the files below it: a page two of them list counts twice). */
    pages: integer("pages").notNull().default(0),
    /** Why the last read failed or was partial. */
    error: text("error"),
    lastAttemptAt: utc("last_attempt_at").notNull(),
    /** The last read in full. */
    lastOkAt: utc("last_ok_at"),
    /**
     * Full daily reads in a row (each read to the end) in which the file
     * answered 404 or 410, or listed no pages after listing some. At 3 it
     * counts as gone: its pages leave their sitemap groups. Any other answer
     * in a daily read (read fine, a 5xx, no answer), or a read on demand
     * that works, sets it back to 0. It goes up at most once in 20 hours.
     */
    goneReads: integer("gone_reads").notNull().default(0),
    /** When gone_reads last went up (null at 0). */
    goneAt: utc("gone_at"),
  },
  (t) => [
    primaryKey({ name: "site_sitemap_files_pkey", columns: [t.projectId, t.url] }),
    check("site_sitemap_files_status_check", oneOf(t.status.name, SITEMAP_FILE_STATUSES)),
  ],
);
