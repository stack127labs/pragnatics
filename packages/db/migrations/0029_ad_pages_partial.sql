-- Ad revenue fix seen on a live Mediavine account (docs/trace-ads.md).
-- A network can list only part of its pages for a day by its own choice
-- (Mediavine lists only its top pages per day, with has_more false), so the
-- page rows add up to less than the day's revenue. New flag
-- ad_day_state.pages_partial; the sync sets it after reading a day's pages
-- (packages/sync/src/ads.ts, partialPages), and this sets it once for days
-- already read. Not for capped days (their own flag says it).
-- No ad_daily row is changed: all-zero rows before a connector's first real
-- day (Mediavine sends them for every day before the site joined) stay as
-- sent; the answers start the connector's history at its first real day.
-- Safe to run again, and quick: the ad tables are small (one row per
-- connector and day, pages per day).
ALTER TABLE "ad_day_state" ADD COLUMN IF NOT EXISTS "pages_partial" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "ad_day_state" s
SET "pages_partial" = (
  NOT s."pages_capped"
  AND coalesce(d."revenue", 0) - coalesce(
    (SELECT sum(p."revenue") FROM "ad_pages" p
      WHERE p."connector_id" = s."connector_id" AND p."date" = s."date"), 0)
    > greatest(0.01, coalesce(d."revenue", 0) * 0.01)
)
FROM "ad_daily" d
WHERE s."pages" AND s."pages_cursor" IS NULL
  AND d."connector_id" = s."connector_id" AND d."date" = s."date";
