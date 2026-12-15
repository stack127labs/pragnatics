CREATE TABLE "gsc_appearance" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"appearance" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_appearance_pkey" PRIMARY KEY("connector_id","search_type","date","appearance"),
	CONSTRAINT "gsc_appearance_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_branded" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"branded" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_branded_pkey" PRIMARY KEY("connector_id","search_type","date","branded"),
	CONSTRAINT "gsc_branded_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_countries" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"country" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_countries_pkey" PRIMARY KEY("connector_id","search_type","date","country"),
	CONSTRAINT "gsc_countries_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_daily" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_daily_pkey" PRIMARY KEY("connector_id","search_type","date"),
	CONSTRAINT "gsc_daily_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_day_state" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"state" text NOT NULL,
	"row_cap" text[] DEFAULT '{}'::text[] NOT NULL,
	"hidden_clicks" integer,
	"hidden_impressions" integer,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gsc_day_state_pkey" PRIMARY KEY("connector_id","search_type","date"),
	CONSTRAINT "gsc_day_state_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal')),
	CONSTRAINT "gsc_day_state_state_check" CHECK (state in ('fresh', 'final'))
);
--> statement-breakpoint
CREATE TABLE "gsc_devices" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"device" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_devices_pkey" PRIMARY KEY("connector_id","search_type","date","device"),
	CONSTRAINT "gsc_devices_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_hourly" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"date" date NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_hourly_pkey" PRIMARY KEY("connector_id","search_type","hour"),
	CONSTRAINT "gsc_hourly_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_pages" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"page" text NOT NULL,
	"page_key" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_pages_pkey" PRIMARY KEY("connector_id","search_type","date","page"),
	CONSTRAINT "gsc_pages_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_queries" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"query" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_queries_pkey" PRIMARY KEY("connector_id","search_type","date","query"),
	CONSTRAINT "gsc_queries_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_query_pages" (
	"connector_id" uuid NOT NULL,
	"search_type" text NOT NULL,
	"date" date NOT NULL,
	"query" text NOT NULL,
	"page" text NOT NULL,
	"page_key" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" double precision,
	CONSTRAINT "gsc_query_pages_pkey" PRIMARY KEY("connector_id","search_type","date","query","page"),
	CONSTRAINT "gsc_query_pages_search_type_check" CHECK (search_type in ('web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'))
);
--> statement-breakpoint
CREATE TABLE "gsc_sitemaps" (
	"connector_id" uuid NOT NULL,
	"path" text NOT NULL,
	"day" date NOT NULL,
	"type" text,
	"is_index" boolean,
	"is_pending" boolean,
	"last_submitted" timestamp with time zone,
	"last_downloaded" timestamp with time zone,
	"warnings" bigint,
	"errors" bigint,
	"contents" jsonb,
	"gone" boolean DEFAULT false NOT NULL,
	CONSTRAINT "gsc_sitemaps_pkey" PRIMARY KEY("connector_id","path","day")
);
--> statement-breakpoint
CREATE TABLE "gsc_url_inspection" (
	"connector_id" uuid NOT NULL,
	"page" text NOT NULL,
	"day" date NOT NULL,
	"page_key" text NOT NULL,
	"verdict" text,
	"coverage_state" text,
	"indexing_state" text,
	"robots_txt_state" text,
	"page_fetch_state" text,
	"last_crawl_at" timestamp with time zone,
	"google_canonical" text,
	"user_canonical" text,
	"crawled_as" text,
	"referring_urls" text[],
	"sitemaps" text[],
	CONSTRAINT "gsc_url_inspection_pkey" PRIMARY KEY("connector_id","page","day")
);
--> statement-breakpoint
ALTER TABLE "sync_rejects" DROP CONSTRAINT "sync_rejects_kind_check";--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "gsc_appearance" ADD CONSTRAINT "gsc_appearance_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_branded" ADD CONSTRAINT "gsc_branded_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_countries" ADD CONSTRAINT "gsc_countries_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily" ADD CONSTRAINT "gsc_daily_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_day_state" ADD CONSTRAINT "gsc_day_state_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_devices" ADD CONSTRAINT "gsc_devices_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_hourly" ADD CONSTRAINT "gsc_hourly_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_pages" ADD CONSTRAINT "gsc_pages_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_queries" ADD CONSTRAINT "gsc_queries_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_query_pages" ADD CONSTRAINT "gsc_query_pages_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_sitemaps" ADD CONSTRAINT "gsc_sitemaps_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_url_inspection" ADD CONSTRAINT "gsc_url_inspection_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gsc_day_state_fresh_idx" ON "gsc_day_state" USING btree ("connector_id") WHERE state = 'fresh';--> statement-breakpoint
CREATE INDEX "gsc_hourly_date_idx" ON "gsc_hourly" USING btree ("connector_id","search_type","date");--> statement-breakpoint
CREATE INDEX "gsc_pages_page_key_idx" ON "gsc_pages" USING btree ("connector_id","search_type","page_key","date");--> statement-breakpoint
CREATE INDEX "gsc_queries_query_idx" ON "gsc_queries" USING btree ("connector_id","search_type","query","date");--> statement-breakpoint
CREATE INDEX "gsc_query_pages_page_key_idx" ON "gsc_query_pages" USING btree ("connector_id","search_type","page_key","date");--> statement-breakpoint
CREATE INDEX "gsc_query_pages_query_idx" ON "gsc_query_pages" USING btree ("connector_id","search_type","query","date");--> statement-breakpoint
CREATE INDEX "gsc_url_inspection_page_key_idx" ON "gsc_url_inspection" USING btree ("connector_id","page_key");--> statement-breakpoint
ALTER TABLE "sync_rejects" ADD CONSTRAINT "sync_rejects_kind_check" CHECK (kind in ('pageview', 'event', 'properties', 'bing', 'github', 'gsc'));--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history', 'gsc_daily', 'gsc_history', 'gsc_weekly'));