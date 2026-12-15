-- How each sitemap file's last read went (docs/trace-stats.md, section 6),
-- written by the site reader's daily read and by reads on demand (previews,
-- rules just saved). A file is fresh when it was read in full in the last
-- day (last_ok_at); before, freshness came from site_pages, so reading one
-- file made every other file listing the same pages look fresh. A new,
-- empty table: no rows change. Until a file is read again it is not fresh,
-- so a preview reads it once more (at most once a minute, within limits).
CREATE TABLE "site_sitemap_files" (
	"project_id" uuid NOT NULL,
	"url" text NOT NULL,
	"status" text NOT NULL,
	"pages" integer DEFAULT 0 NOT NULL,
	"error" text,
	"last_attempt_at" timestamp with time zone NOT NULL,
	"last_ok_at" timestamp with time zone,
	CONSTRAINT "site_sitemap_files_pkey" PRIMARY KEY("project_id","url"),
	CONSTRAINT "site_sitemap_files_status_check" CHECK (status in ('ok', 'partial', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "site_sitemap_files" ADD CONSTRAINT "site_sitemap_files_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;