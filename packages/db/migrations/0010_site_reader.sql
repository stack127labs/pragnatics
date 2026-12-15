CREATE TABLE "site_pages" (
	"project_id" uuid NOT NULL,
	"page_key" text NOT NULL,
	"url" text NOT NULL,
	"sitemaps" text[] DEFAULT '{}'::text[] NOT NULL,
	"sitemap_seen_at" timestamp with time zone,
	"lastmod" timestamp with time zone,
	"in_sitemap" boolean DEFAULT false NOT NULL,
	"read_at" timestamp with time zone,
	"status" integer,
	"breadcrumbs" text[],
	"redirect_to" text,
	CONSTRAINT "site_pages_pkey" PRIMARY KEY("project_id","page_key")
);
--> statement-breakpoint
CREATE TABLE "site_reader_state" (
	"project_id" uuid PRIMARY KEY NOT NULL,
	"sitemaps_read_at" timestamp with time zone,
	"sitemap_progress" jsonb,
	"claimed_until" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "breadcrumb_levels" integer[] DEFAULT '{}'::integer[] NOT NULL;--> statement-breakpoint
ALTER TABLE "site_pages" ADD CONSTRAINT "site_pages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_reader_state" ADD CONSTRAINT "site_reader_state_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "site_pages_redirect_idx" ON "site_pages" USING btree ("project_id","redirect_to");