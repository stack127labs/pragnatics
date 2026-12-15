-- Pragnatics tag: two more drop reasons in the hour counts. invalid: rows
-- the database refused for their data (dropped alone, the rest of the
-- batch written). lost: hits not kept while the database was down or too
-- much was waiting. Columns with a constant default: no rewrite.
ALTER TABLE "tag_hit_counts" ADD COLUMN "invalid" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tag_hit_counts" ADD COLUMN "lost" integer DEFAULT 0 NOT NULL;
