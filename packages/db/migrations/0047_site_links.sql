-- Internal links (docs/trace-database.md, site_links): the links between a
-- project's own pages, saved by the site reader on each page it reads. A new,
-- empty table. site_pages.links_read_at: when a page's links were last saved;
-- null for every page now, so the reader reads each page once more (the
-- first full pass). A nullable column with no default: no rewrite.
CREATE TABLE "site_links" (
	"project_id" uuid NOT NULL,
	"from_key" text NOT NULL,
	"to_key" text NOT NULL,
	CONSTRAINT "site_links_pkey" PRIMARY KEY("project_id","from_key","to_key")
);
--> statement-breakpoint
ALTER TABLE "site_pages" ADD COLUMN "links_read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_links" ADD CONSTRAINT "site_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "site_links_to_idx" ON "site_links" USING btree ("project_id","to_key");
