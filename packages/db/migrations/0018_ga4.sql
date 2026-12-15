CREATE TABLE "ga4_daily" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"active_users" integer NOT NULL,
	"new_users" integer NOT NULL,
	"total_users" integer NOT NULL,
	"sessions" integer NOT NULL,
	"engaged_sessions" integer NOT NULL,
	"page_views" integer NOT NULL,
	"events" integer NOT NULL,
	"engagement_seconds" double precision NOT NULL,
	"avg_session_seconds" double precision,
	"bounce_rate" double precision,
	"key_events" double precision NOT NULL,
	"revenue" double precision NOT NULL,
	"split_cut" boolean DEFAULT false NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ga4_daily_pkey" PRIMARY KEY("connector_id","date")
);
--> statement-breakpoint
CREATE TABLE "ga4_events" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"event_name" text NOT NULL,
	"event_count" integer NOT NULL,
	"total_users" integer NOT NULL,
	"key_events" double precision NOT NULL,
	CONSTRAINT "ga4_events_pkey" PRIMARY KEY("connector_id","date","event_name")
);
--> statement-breakpoint
CREATE TABLE "ga4_geo" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"country" text NOT NULL,
	"region" text NOT NULL,
	"city" text NOT NULL,
	"sessions" integer NOT NULL,
	"active_users" integer NOT NULL,
	"page_views" integer NOT NULL,
	CONSTRAINT "ga4_geo_pkey" PRIMARY KEY("connector_id","date","country","region","city")
);
--> statement-breakpoint
CREATE TABLE "ga4_landing_pages" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"landing_page" text NOT NULL,
	"page_key" text NOT NULL,
	"sessions" integer NOT NULL,
	"engaged_sessions" integer NOT NULL,
	"active_users" integer NOT NULL,
	"key_events" double precision NOT NULL,
	CONSTRAINT "ga4_landing_pages_pkey" PRIMARY KEY("connector_id","date","landing_page")
);
--> statement-breakpoint
CREATE TABLE "ga4_page_split" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"page_path" text NOT NULL,
	"page_key" text NOT NULL,
	"channel_group" text NOT NULL,
	"country" text NOT NULL,
	"device" text NOT NULL,
	"page_views" integer NOT NULL,
	"sessions" integer NOT NULL,
	"events" integer NOT NULL,
	CONSTRAINT "ga4_page_split_pkey" PRIMARY KEY("connector_id","date","page_path","channel_group","country","device")
);
--> statement-breakpoint
CREATE TABLE "ga4_pages" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"page_path" text NOT NULL,
	"page_key" text NOT NULL,
	"title" text,
	"page_views" integer NOT NULL,
	"active_users" integer NOT NULL,
	"sessions" integer NOT NULL,
	"engagement_seconds" double precision NOT NULL,
	"key_events" double precision NOT NULL,
	CONSTRAINT "ga4_pages_pkey" PRIMARY KEY("connector_id","date","page_path")
);
--> statement-breakpoint
CREATE TABLE "ga4_sources" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"source" text NOT NULL,
	"medium" text NOT NULL,
	"campaign" text NOT NULL,
	"channel_group" text NOT NULL,
	"sessions" integer NOT NULL,
	"engaged_sessions" integer NOT NULL,
	"active_users" integer NOT NULL,
	"new_users" integer NOT NULL,
	"key_events" double precision NOT NULL,
	"revenue" double precision NOT NULL,
	CONSTRAINT "ga4_sources_pkey" PRIMARY KEY("connector_id","date","source","medium","campaign","channel_group")
);
--> statement-breakpoint
CREATE TABLE "ga4_tech" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"device" text NOT NULL,
	"browser" text NOT NULL,
	"os" text NOT NULL,
	"sessions" integer NOT NULL,
	"active_users" integer NOT NULL,
	"page_views" integer NOT NULL,
	CONSTRAINT "ga4_tech_pkey" PRIMARY KEY("connector_id","date","device","browser","os")
);
--> statement-breakpoint
CREATE TABLE "ga4_users" (
	"connector_id" uuid NOT NULL,
	"period" text NOT NULL,
	"start" date NOT NULL,
	"active_users" integer NOT NULL,
	"total_users" integer NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ga4_users_pkey" PRIMARY KEY("connector_id","period","start"),
	CONSTRAINT "ga4_users_period_check" CHECK (period in ('week', 'month'))
);
--> statement-breakpoint
ALTER TABLE "sync_rejects" DROP CONSTRAINT "sync_rejects_kind_check";--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "ga4_daily" ADD CONSTRAINT "ga4_daily_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_events" ADD CONSTRAINT "ga4_events_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_geo" ADD CONSTRAINT "ga4_geo_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_landing_pages" ADD CONSTRAINT "ga4_landing_pages_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_page_split" ADD CONSTRAINT "ga4_page_split_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_pages" ADD CONSTRAINT "ga4_pages_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_sources" ADD CONSTRAINT "ga4_sources_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_tech" ADD CONSTRAINT "ga4_tech_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ga4_users" ADD CONSTRAINT "ga4_users_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ga4_page_split_page_key_idx" ON "ga4_page_split" USING btree ("connector_id","page_key","date");--> statement-breakpoint
CREATE INDEX "ga4_pages_page_key_idx" ON "ga4_pages" USING btree ("connector_id","page_key","date");--> statement-breakpoint
ALTER TABLE "sync_rejects" ADD CONSTRAINT "sync_rejects_kind_check" CHECK (kind in ('pageview', 'event', 'properties', 'bing', 'github', 'gsc', 'ga4'));--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history', 'gsc_daily', 'gsc_history', 'gsc_weekly', 'ga4_daily', 'ga4_history'));