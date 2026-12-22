// The reader's time spans and size limits: how often, how many files, how many bytes.

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const SITEMAP_EVERY_MS = DAY;
/**
 * Sitemap files read a day. A site with more is read over several days, on
 * from the saved queue: nothing is left out, it only takes longer.
 */
export const SITEMAP_FILES_A_DAY = 1000;
/** Index levels followed below the first files (the protocol allows one; deeper is rare). */
export const SITEMAP_DEPTH = 10;
/** Pages read from one sitemap file: 10 times the protocol's 50,000, for memory's sake. */
export const MAX_SITEMAP_URLS = 500_000;
/**
 * Sitemap files waiting in the saved queue at most: one full index of the
 * protocol (50,000). An index listing more is read on from where it stopped
 * once the queued files are read.
 */
export const MAX_QUEUED_FILES = 50_000;
/** The protocol's limit for one sitemap file (uncompressed). */
export const MAX_SITEMAP_BYTES = 50_000_000;
export const MAX_PAGE_BYTES = 3_000_000;
/** Requests in a row that fail before a run stops: the site is probably down. */
export const MAX_FAILURES_IN_A_ROW = 5;
/** How long a hostname's robots.txt is kept before it is read again. */
export const ROBOTS_FOR_MS = DAY;
/** Old URLs with traffic looked up at a time (most visited first). */
export const OLD_URL_BATCH = 500;
