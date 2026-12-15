-- Ad revenue (docs/trace-ads.md): the network's own totals per day and per
-- page and day for every ad connector (AdSense, Mediavine, Ezoic, Raptive),
-- the per-day read state, and the short-lived Google sign-in for AdSense.
-- New tables, and two new sync streams and one reject kind.
CREATE TABLE "ad_daily" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"currency" text NOT NULL,
	"revenue" numeric,
	"impressions" bigint,
	"clicks" bigint,
	"pageviews" bigint,
	CONSTRAINT "ad_daily_pkey" PRIMARY KEY("connector_id","date")
);
--> statement-breakpoint
CREATE TABLE "ad_day_state" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"state" text NOT NULL,
	"pages" boolean DEFAULT false NOT NULL,
	"pages_capped" boolean DEFAULT false NOT NULL,
	"pages_cursor" text,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ad_day_state_pkey" PRIMARY KEY("connector_id","date"),
	CONSTRAINT "ad_day_state_state_check" CHECK (state in ('fresh', 'final'))
);
--> statement-breakpoint
CREATE TABLE "ad_oauth_flows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"state_hash" text NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"verifier_encrypted" text NOT NULL,
	"return_to" text NOT NULL,
	"refresh_encrypted" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ad_oauth_flows_state_unique" UNIQUE("state_hash")
);
--> statement-breakpoint
CREATE TABLE "ad_pages" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"page" text NOT NULL,
	"page_key" text NOT NULL,
	"currency" text NOT NULL,
	"revenue" numeric,
	"impressions" bigint,
	"clicks" bigint,
	"pageviews" bigint,
	CONSTRAINT "ad_pages_pkey" PRIMARY KEY("connector_id","date","page")
);
--> statement-breakpoint
ALTER TABLE "sync_rejects" DROP CONSTRAINT "sync_rejects_kind_check";--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "ad_daily" ADD CONSTRAINT "ad_daily_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD CONSTRAINT "ad_day_state_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_oauth_flows" ADD CONSTRAINT "ad_oauth_flows_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_oauth_flows" ADD CONSTRAINT "ad_oauth_flows_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ad_pages" ADD CONSTRAINT "ad_pages_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ad_day_state_fresh_idx" ON "ad_day_state" USING btree ("connector_id") WHERE state = 'fresh';--> statement-breakpoint
CREATE INDEX "ad_oauth_flows_project_idx" ON "ad_oauth_flows" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "ad_pages_page_key_idx" ON "ad_pages" USING btree ("connector_id","page_key","date");--> statement-breakpoint
ALTER TABLE "sync_rejects" ADD CONSTRAINT "sync_rejects_kind_check" CHECK (kind in ('pageview', 'event', 'properties', 'bing', 'github', 'gsc', 'ga4', 'ads'));--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history', 'gsc_daily', 'gsc_history', 'gsc_weekly', 'ga4_daily', 'ga4_history', 'ga4_periods', 'ads_daily', 'ads_history', 'ads_daily_pages'));