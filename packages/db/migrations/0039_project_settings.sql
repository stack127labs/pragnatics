-- Project settings (second audit E2, G1, F2), and ad days read again.
--
-- week_start: the day the project's weeks start on, as JavaScript counts
-- days (1 Monday, the default and what every project had; 0 Sunday; 6
-- Saturday). "This week", "last week" and weekly chart steps follow it.
--
-- raw_keep_months: how many months of raw rows (pageviews, events, event
-- properties) the project's website analytics connectors keep; null keeps
-- everything (the default). A connector shared by several projects keeps the
-- longest any of them asks for.
--
-- connectors.raw_kept_from: the first of a website analytics connector's days
-- still kept as raw rows. Before removing a month of raw rows, retention saves
-- its daily totals, breakdowns and exact week and month visitors in the
-- totals tables, and moves this day forward; those days then answer as
-- totals days, and no import brings their raw rows back. Null: nothing removed.
--
-- totals_period_visitors.period `day`: before removing a month, retention
-- also saves one value's exact visitors per day for the fields whose
-- breakdowns keep several fields per row (channel, UTM fields, country,
-- region, device, browser, OS), and weeks of the week starts its projects use.
--
-- totals_period_visitors.new_visitors: the visitors of a saved week, month
-- or day (and of one value) first seen in it, as the raw answers count new
-- visitors; null for periods a service stored itself.
--
-- totals_breakdowns kinds `page_month` and `entry_page_month`: a saved
-- month's pages and entry pages, one row per page dated the 1st (its days keep
-- only the most viewed pages and an (other) row, so the long tail of pages
-- takes less space than its raw rows).
--
-- The period and kind checks of the two totals tables only allow more
-- values: they are added NOT VALID, so the tables are not read under the
-- lock this migration holds until it ends (every row passed the narrower
-- check). runMigrations validates them right after, under a lock that lets
-- reads and writes go on (VALIDATE_AFTER, packages/db/src/migrate.ts).
--
-- Slugs: the API and the CLI now make a slug from any script (accents
-- dropped, Cyrillic and Greek romanised, else a short ID), so the trigger
-- takes a slug given on insert as the wanted one and adds "-2", "-3"… when it
-- is taken, as it does for a slug it makes from the name. Existing slugs stay.
ALTER TABLE "projects" ADD COLUMN "week_start" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_week_start_check" CHECK ("week_start" in (0, 1, 6));--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "raw_keep_months" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_raw_keep_months_check" CHECK ("raw_keep_months" is null or "raw_keep_months" between 3 and 120);--> statement-breakpoint
ALTER TABLE "connectors" ADD COLUMN "raw_kept_from" date;--> statement-breakpoint
ALTER TABLE "totals_period_visitors" DROP CONSTRAINT "totals_period_visitors_period_check";--> statement-breakpoint
ALTER TABLE "totals_period_visitors" ADD CONSTRAINT "totals_period_visitors_period_check" CHECK ("period" in ('day', 'week', 'month')) NOT VALID;--> statement-breakpoint
ALTER TABLE "totals_period_visitors" ADD COLUMN "new_visitors" integer;--> statement-breakpoint
ALTER TABLE "totals_breakdowns" DROP CONSTRAINT "totals_breakdowns_kind_check";--> statement-breakpoint
ALTER TABLE "totals_breakdowns" ADD CONSTRAINT "totals_breakdowns_kind_check" CHECK ("kind" in ('page', 'entry_page', 'traffic', 'place', 'tech', 'event', 'page_split', 'page_month', 'entry_page_month')) NOT VALID;--> statement-breakpoint
-- Ad days: a day is final only once the network marks it final (Mediavine)
-- or 45 days after its month's end (AD_FINAL, packages/sync/src/ads.ts
-- dayFinal). Days marked final under the old rule (older than the last 3
-- days) inside that window are fresh again, so the next daily job reads their
-- totals again (a Mediavine day the network marked final is final again after it).
UPDATE "ad_day_state" SET "state" = 'fresh'
WHERE "state" = 'final'
  AND (date_trunc('month', "date") + interval '1 month' - interval '1 day')::date + 45 >= current_date;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "project_slug_fill"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  base text;
  candidate text;
  n integer := 1;
BEGIN
  -- One project at a time, so two made at once never pick the same slug.
  -- Each query below sees what the other made once it has committed.
  PERFORM pg_advisory_xact_lock(hashtextextended('trace:project-slug', 0));
  base := coalesce(nullif(NEW.slug, ''), project_slug_from_name(NEW.name));
  candidate := base;
  WHILE EXISTS (SELECT 1 FROM projects WHERE slug = candidate) LOOP
    n := n + 1;
    candidate := base || '-' || n;
  END LOOP;
  NEW.slug := candidate;
  RETURN NEW;
END
$$;
