CREATE TABLE "bing_backlinks" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"page" text NOT NULL,
	"source_url" text NOT NULL,
	"day" date NOT NULL,
	"page_key" text NOT NULL,
	"anchor_text" text,
	"gone" boolean DEFAULT false NOT NULL,
	CONSTRAINT "bing_backlinks_pkey" PRIMARY KEY("connector_id","page","source_url","day")
);
--> statement-breakpoint
CREATE TABLE "bing_crawl_daily" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"day" date NOT NULL,
	"crawled" integer NOT NULL,
	"in_index" integer NOT NULL,
	"links_in" integer NOT NULL,
	"crawl_errors" integer NOT NULL,
	"code_2xx" integer NOT NULL,
	"code_301" integer NOT NULL,
	"code_302" integer NOT NULL,
	"code_4xx" integer NOT NULL,
	"code_5xx" integer NOT NULL,
	"other_codes" integer NOT NULL,
	"blocked_by_robots" integer NOT NULL,
	"timeouts" integer NOT NULL,
	"dns_failures" integer NOT NULL,
	"malware" integer NOT NULL,
	CONSTRAINT "bing_crawl_daily_pkey" PRIMARY KEY("connector_id","day")
);
--> statement-breakpoint
CREATE TABLE "bing_daily" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"day" date NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	CONSTRAINT "bing_daily_pkey" PRIMARY KEY("connector_id","day")
);
--> statement-breakpoint
CREATE TABLE "bing_page_terms" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"page" text NOT NULL,
	"week" date NOT NULL,
	"term" text NOT NULL,
	"page_key" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" real,
	CONSTRAINT "bing_page_terms_pkey" PRIMARY KEY("connector_id","page","week","term")
);
--> statement-breakpoint
CREATE TABLE "bing_pages" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"week" date NOT NULL,
	"page" text NOT NULL,
	"page_key" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" real,
	CONSTRAINT "bing_pages_pkey" PRIMARY KEY("connector_id","week","page")
);
--> statement-breakpoint
CREATE TABLE "bing_positions" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"page" text NOT NULL,
	"term" text NOT NULL,
	"week" date NOT NULL,
	"position" integer NOT NULL,
	"page_key" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	CONSTRAINT "bing_positions_pkey" PRIMARY KEY("connector_id","page","term","week","position")
);
--> statement-breakpoint
CREATE TABLE "bing_site_issues" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"item" text NOT NULL,
	"day" date NOT NULL,
	"data" jsonb,
	"gone" boolean DEFAULT false NOT NULL,
	CONSTRAINT "bing_site_issues_pkey" PRIMARY KEY("connector_id","kind","item","day"),
	CONSTRAINT "bing_site_issues_kind_check" CHECK (kind in ('crawl_issue', 'blocked_url', 'deep_link_block', 'query_parameter', 'connected_page', 'crawl_settings'))
);
--> statement-breakpoint
CREATE TABLE "bing_sitemaps" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"url" text NOT NULL,
	"day" date NOT NULL,
	"type" text,
	"status" text,
	"url_count" integer,
	"submitted_at" timestamp with time zone,
	"last_crawled_at" timestamp with time zone,
	"size" bigint,
	"compressed" boolean,
	"gone" boolean DEFAULT false NOT NULL,
	CONSTRAINT "bing_sitemaps_pkey" PRIMARY KEY("connector_id","url","day")
);
--> statement-breakpoint
CREATE TABLE "bing_term_daily" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"term" text NOT NULL,
	"day" date NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	CONSTRAINT "bing_term_daily_pkey" PRIMARY KEY("connector_id","term","day")
);
--> statement-breakpoint
CREATE TABLE "bing_terms" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"week" date NOT NULL,
	"term" text NOT NULL,
	"clicks" integer NOT NULL,
	"impressions" integer NOT NULL,
	"position" real,
	CONSTRAINT "bing_terms_pkey" PRIMARY KEY("connector_id","week","term")
);
--> statement-breakpoint
CREATE TABLE "bing_url_info" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"page" text NOT NULL,
	"day" date NOT NULL,
	"page_key" text NOT NULL,
	"discovered_at" timestamp with time zone,
	"last_crawled_at" timestamp with time zone,
	"http_status" integer,
	"document_size" bigint,
	"links_in" integer,
	CONSTRAINT "bing_url_info_pkey" PRIMARY KEY("connector_id","page","day")
);
--> statement-breakpoint
ALTER TABLE "sync_rejects" DROP CONSTRAINT "sync_rejects_kind_check";--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "bing_backlinks" ADD CONSTRAINT "bing_backlinks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_backlinks" ADD CONSTRAINT "bing_backlinks_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_crawl_daily" ADD CONSTRAINT "bing_crawl_daily_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_crawl_daily" ADD CONSTRAINT "bing_crawl_daily_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_daily" ADD CONSTRAINT "bing_daily_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_daily" ADD CONSTRAINT "bing_daily_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_page_terms" ADD CONSTRAINT "bing_page_terms_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_page_terms" ADD CONSTRAINT "bing_page_terms_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_pages" ADD CONSTRAINT "bing_pages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_pages" ADD CONSTRAINT "bing_pages_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_positions" ADD CONSTRAINT "bing_positions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_positions" ADD CONSTRAINT "bing_positions_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_site_issues" ADD CONSTRAINT "bing_site_issues_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_site_issues" ADD CONSTRAINT "bing_site_issues_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_sitemaps" ADD CONSTRAINT "bing_sitemaps_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_sitemaps" ADD CONSTRAINT "bing_sitemaps_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_term_daily" ADD CONSTRAINT "bing_term_daily_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_term_daily" ADD CONSTRAINT "bing_term_daily_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_terms" ADD CONSTRAINT "bing_terms_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_terms" ADD CONSTRAINT "bing_terms_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_url_info" ADD CONSTRAINT "bing_url_info_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_url_info" ADD CONSTRAINT "bing_url_info_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bing_page_terms_page_key_idx" ON "bing_page_terms" USING btree ("connector_id","page_key","week");--> statement-breakpoint
CREATE INDEX "bing_page_terms_term_idx" ON "bing_page_terms" USING btree ("connector_id","term","week");--> statement-breakpoint
CREATE INDEX "bing_pages_page_key_idx" ON "bing_pages" USING btree ("connector_id","page_key");--> statement-breakpoint
CREATE INDEX "bing_url_info_page_key_idx" ON "bing_url_info" USING btree ("connector_id","page_key");--> statement-breakpoint
ALTER TABLE "sync_rejects" ADD CONSTRAINT "sync_rejects_kind_check" CHECK (kind in ('pageview', 'event', 'properties', 'bing'));--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly'));