-- GA4's own hours of totals days (docs/trace-ga4.md, section 12), so answers
-- can cut a connector's days at the project's midnight. A new, empty table:
-- creating it and its foreign key locks no existing rows (the key's check on
-- connectors runs over an empty table). The sync_state check is swapped for
-- one with the new streams ga4_hours and ga4_today (sync_state is a few rows per connector).
CREATE TABLE "totals_hours" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"kind" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"minutes" integer NOT NULL,
	"path" text DEFAULT '' NOT NULL,
	"page_key" text,
	"channel" text DEFAULT '' NOT NULL,
	"utm_source" text DEFAULT '' NOT NULL,
	"utm_medium" text DEFAULT '' NOT NULL,
	"utm_campaign" text DEFAULT '' NOT NULL,
	"country" text DEFAULT '' NOT NULL,
	"region" text DEFAULT '' NOT NULL,
	"city" text DEFAULT '' NOT NULL,
	"device" text DEFAULT '' NOT NULL,
	"browser" text DEFAULT '' NOT NULL,
	"os" text DEFAULT '' NOT NULL,
	"event" text DEFAULT '' NOT NULL,
	"visits" integer,
	"engaged_visits" integer,
	"pageviews" integer,
	"events" integer,
	"visit_seconds" double precision,
	"engagement_seconds" double precision,
	"new_visitors" integer,
	"key_events" double precision,
	"revenue" double precision,
	CONSTRAINT "totals_hours_pkey" PRIMARY KEY("connector_id","kind","date","starts_at","path","channel","utm_source","utm_medium","utm_campaign","country","region","city","device","browser","os","event"),
	CONSTRAINT "totals_hours_kind_check" CHECK (kind in ('site', 'page', 'entry_page', 'traffic', 'place', 'tech', 'event'))
);
--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "totals_hours" ADD CONSTRAINT "totals_hours_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history', 'gsc_daily', 'gsc_history', 'gsc_weekly', 'ga4_daily', 'ga4_history', 'ga4_periods', 'ga4_hours', 'ga4_today', 'ads_daily', 'ads_history', 'ads_daily_pages'));