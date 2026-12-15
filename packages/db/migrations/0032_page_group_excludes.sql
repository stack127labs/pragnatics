-- Exclude rules for page groups (docs/trace-stats.md, section 6): a page that
-- matches one is never in the group, even when listed. exclude_exact is one
-- page: one row per spelling of its page key (value), all with the same
-- `page` (the key as written), which is the rule people see and remove. Two
-- exclude_exact rules may share a spelling, so `page` joins the unique key
-- (null for other kinds: those stay unique by value). The key is a unique
-- index on md5 hashes: a page and its spelling can be up to 2,000 characters
-- each, too long for a btree index row. No rows change.
ALTER TABLE "page_group_rules" DROP CONSTRAINT "page_group_rules_kind_check";--> statement-breakpoint
ALTER TABLE "page_group_rules" ADD CONSTRAINT "page_group_rules_kind_check" CHECK (kind in ('starts_with', 'ends_with', 'contains', 'sitemap', 'exclude_starts_with', 'exclude_ends_with', 'exclude_contains', 'exclude_exact'));--> statement-breakpoint
ALTER TABLE "page_group_rules" DROP CONSTRAINT "page_group_rules_unique";--> statement-breakpoint
ALTER TABLE "page_group_rules" ADD COLUMN "page" text;--> statement-breakpoint
CREATE UNIQUE INDEX "page_group_rules_unique" ON "page_group_rules" USING btree ("group_id","kind",md5(coalesce("page", '')),md5("value"));
