-- Ad metrics that are never lost (docs/trace-ads.md, section 1c):
-- ad_metric_groups keeps the optional metric groups a network refused for a
-- connector (not asked again until the catalog version changes);
-- ad_day_state.pages_metrics_version says which catalog version a day's page
-- rows have in full, apart from its totals (metrics_version), and
-- pages_metrics_failed whether a part of the page rows being read came
-- without some metrics; metrics_tries,
-- metrics_tries_version and metrics_tried_at count reads that came back
-- without some metrics (a group failed), so such days are read again a few
-- times, spaced out, not forever; ad_pages_next holds a day's page rows while
-- they are read again in parts, so the stored ones stay in view until the new
-- list is complete. The sync stream ads_reread (migration 0030) is no longer
-- used: its rows are removed. A day whose pages were being read in parts
-- before this (pages_cursor) had its earlier parts written straight to
-- ad_pages, not to ad_pages_next: its place is cleared, so its pages are read
-- again from the first part (going on would swap in only the later parts).
-- No ad number changes.
CREATE TABLE "ad_metric_groups" (
	"connector_id" uuid NOT NULL,
	"group" text NOT NULL,
	"version" integer NOT NULL,
	"refused_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_metric_groups_pkey" PRIMARY KEY("connector_id","group")
);
--> statement-breakpoint
CREATE TABLE "ad_pages_next" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"page" text NOT NULL,
	"page_key" text NOT NULL,
	"currency" text NOT NULL,
	"revenue" numeric,
	"impressions" bigint,
	"clicks" bigint,
	"pageviews" bigint,
	"metrics" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "ad_pages_next_pkey" PRIMARY KEY("connector_id","date","page")
);
--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "pages_metrics_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "pages_metrics_failed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "metrics_tries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "metrics_tries_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "metrics_tried_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ad_metric_groups" ADD CONSTRAINT "ad_metric_groups_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_pages_next" ADD CONSTRAINT "ad_pages_next_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
DELETE FROM "sync_state" WHERE "stream" = 'ads_reread';--> statement-breakpoint
UPDATE "ad_day_state" SET "pages_cursor" = NULL WHERE "pages_cursor" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history', 'gsc_daily', 'gsc_history', 'gsc_weekly', 'ga4_daily', 'ga4_history', 'ga4_periods', 'ads_daily', 'ads_history', 'ads_daily_pages'));