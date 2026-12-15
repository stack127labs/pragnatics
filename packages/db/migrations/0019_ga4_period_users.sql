CREATE TABLE "ga4_period_state" (
	"connector_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"period" text NOT NULL,
	"start" date NOT NULL,
	"through" date NOT NULL,
	"complete" boolean NOT NULL,
	"read_id" text NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ga4_period_state_pkey" PRIMARY KEY("connector_id","kind","period","start"),
	CONSTRAINT "ga4_period_state_kind_check" CHECK (kind in ('page', 'landing', 'channel', 'source', 'medium', 'campaign', 'source_medium', 'country', 'region', 'city', 'device', 'browser', 'os', 'event')),
	CONSTRAINT "ga4_period_state_period_check" CHECK (period in ('week', 'month'))
);
--> statement-breakpoint
CREATE TABLE "ga4_period_users" (
	"connector_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"period" text NOT NULL,
	"start" date NOT NULL,
	"value" text NOT NULL,
	"medium" text DEFAULT '' NOT NULL,
	"page_key" text,
	"users" integer NOT NULL,
	CONSTRAINT "ga4_period_users_pkey" PRIMARY KEY("connector_id","kind","period","start","value","medium"),
	CONSTRAINT "ga4_period_users_kind_check" CHECK (kind in ('page', 'landing', 'channel', 'source', 'medium', 'campaign', 'source_medium', 'country', 'region', 'city', 'device', 'browser', 'os', 'event')),
	CONSTRAINT "ga4_period_users_period_check" CHECK (period in ('week', 'month'))
);
--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "ga4_period_state" ADD CONSTRAINT "ga4_period_state_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_period_users" ADD CONSTRAINT "ga4_period_users_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history', 'gsc_daily', 'gsc_history', 'gsc_weekly', 'ga4_daily', 'ga4_history', 'ga4_periods'));