-- Sitemap groups prune each group on its own (packages/site-reader/src/reader.ts).
--
-- site_sitemap_files.gone_reads: full daily sitemap reads in a row (each
-- read to the end) in which the file answered 404 or 410, or listed no pages
-- after listing some. At 3 the file counts as gone, so the groups its rules
-- lead to can drop the pages it listed. Any other answer sets it back to 0.
-- gone_at: when gone_reads last went up; it goes up at most once in 20 hours.
-- A constant default and a null column: adding them doesn't rewrite the table.
ALTER TABLE "site_sitemap_files" ADD COLUMN "gone_reads" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "site_sitemap_files" ADD COLUMN "gone_at" timestamp with time zone;
