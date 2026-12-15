-- Site reader state for reading any site in full (docs/trace-stats.md,
-- section 6): a page's failed reads in a row (tried again after a day, 3
-- days, then a week), and per project the site's Crawl-delay (shown as a
-- quiet note), when the last request was sent (so the wait holds across
-- runs) and each hostname's robots.txt (kept a day). A page whose last
-- read failed (a server error, 429, or no answer: an address read with no
-- status) starts with 1 failure, so it is tried again a day after that
-- read; other pages start with 0. Old URLs the reader could not make an
-- address for (their url is the page key) were skipped, not failed.
ALTER TABLE "site_pages" ADD COLUMN "read_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "site_reader_state" ADD COLUMN "crawl_delay" double precision;--> statement-breakpoint
ALTER TABLE "site_reader_state" ADD COLUMN "last_request_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_reader_state" ADD COLUMN "robots" jsonb;--> statement-breakpoint
UPDATE "site_pages" SET "read_failures" = 1
WHERE "read_at" IS NOT NULL
  AND ("status" >= 500 OR "status" = 429 OR ("status" IS NULL AND "url" ~* '^https?://'));
