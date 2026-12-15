CREATE TABLE "analytics_dirty" (
	"project_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"part" text NOT NULL,
	"marked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "analytics_dirty_pkey" PRIMARY KEY("project_id","kind","part")
);
--> statement-breakpoint
ALTER TABLE "events" DROP CONSTRAINT "events_source_unique";--> statement-breakpoint
ALTER TABLE "pageviews" DROP CONSTRAINT "pageviews_source_unique";--> statement-breakpoint
DROP INDEX "pageviews_project_page_idx";--> statement-breakpoint
ALTER TABLE "analytics_dirty" ADD CONSTRAINT "analytics_dirty_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_source_unique" UNIQUE("connector_id","occurred_at","source_event_id");--> statement-breakpoint
ALTER TABLE "pageviews" ADD CONSTRAINT "pageviews_source_unique" UNIQUE("connector_id","viewed_at","source_pageview_id");