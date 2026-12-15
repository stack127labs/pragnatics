CREATE TABLE "legacy_visit_attributes" (
	"visit_id" bigint PRIMARY KEY NOT NULL,
	"visitor_id" bigint NOT NULL,
	"single_visitor" boolean NOT NULL,
	"attributes" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "upgrade_state" (
	"step" text PRIMARY KEY NOT NULL,
	"cursor" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pageviews" ADD COLUMN "kind" text DEFAULT 'pageview' NOT NULL;--> statement-breakpoint
ALTER TABLE "pageviews" ADD COLUMN "source_campaign" jsonb;--> statement-breakpoint
ALTER TABLE "sync_checks" ADD COLUMN "repair_cursor" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "legacy_attributes_pending" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "legacy_visit_attributes" ADD CONSTRAINT "legacy_visit_attributes_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "legacy_visit_attributes" ADD CONSTRAINT "legacy_visit_attributes_visitor_id_visitors_id_fk" FOREIGN KEY ("visitor_id") REFERENCES "public"."visitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "legacy_visit_attributes_visitor_idx" ON "legacy_visit_attributes" USING btree ("visitor_id");