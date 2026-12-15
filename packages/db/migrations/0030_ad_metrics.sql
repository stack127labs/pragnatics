-- Every metric the ad networks give (docs/trace-ads.md, section 1c): one
-- jsonb column on ad_daily and ad_pages holds the numbers besides revenue,
-- impressions, clicks and pageviews, keyed by the ad metric catalog
-- (packages/core/src/ad-metrics.ts). ad_day_state.metrics_version says which
-- catalog version a day was read with: days read before this (0) are read
-- again once by the sync, totals and pages, paced like the first copy
-- (sync_state stream ads_reread holds its place until its pages are read).
-- No existing row changes. Safe to run again.
ALTER TABLE "sync_state" DROP CONSTRAINT IF EXISTS "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "ad_daily" ADD COLUMN IF NOT EXISTS "metrics" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN IF NOT EXISTS "metrics_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_pages" ADD COLUMN IF NOT EXISTS "metrics" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history', 'gsc_daily', 'gsc_history', 'gsc_weekly', 'ga4_daily', 'ga4_history', 'ga4_periods', 'ads_daily', 'ads_history', 'ads_daily_pages', 'ads_reread'));
