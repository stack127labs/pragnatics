-- GA4 hours (docs/trace-ga4.md, section 12), before the first deploy:
-- - totals_hours_stage: rows of hour reads not finished yet. Every page of a
--   read is staged here, and its last page swaps them into totals_hours in
--   one transaction, so a read resumed after another read of the same days
--   never adds on top of it. A new, empty table.
-- - totals_hours loses its 16-column primary key (about half of each row's
--   bytes) for a small index; rows stay unique by how they are written.
--   The table is new in 0045 and not deployed yet: no rows to rebuild.
CREATE TABLE "totals_hours_stage" (
	"connector_id" uuid NOT NULL,
	"read_id" text NOT NULL,
	"staged_at" timestamp with time zone DEFAULT now() NOT NULL,
	"date" date NOT NULL,
	"kind" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"minutes" integer NOT NULL,
	"path" text DEFAULT '' NOT NULL,
	"page_key" text,
	"channel" text DEFAULT '' NOT NULL,
	"utm_source" text DEFAULT '' NOT NULL,
	"utm_medium" text DEFAULT '' NOT NULL,
	"utm_campaign" text DEFAULT '' NOT NULL,
	"country" text DEFAULT '' NOT NULL,
	"region" text DEFAULT '' NOT NULL,
	"city" text DEFAULT '' NOT NULL,
	"device" text DEFAULT '' NOT NULL,
	"browser" text DEFAULT '' NOT NULL,
	"os" text DEFAULT '' NOT NULL,
	"event" text DEFAULT '' NOT NULL,
	"visits" integer,
	"engaged_visits" integer,
	"pageviews" integer,
	"events" integer,
	"visit_seconds" double precision,
	"engagement_seconds" double precision,
	"new_visitors" integer,
	"key_events" double precision,
	"revenue" double precision,
	CONSTRAINT "totals_hours_stage_pkey" PRIMARY KEY("connector_id","read_id","kind","date","starts_at","path","channel","utm_source","utm_medium","utm_campaign","country","region","city","device","browser","os","event"),
	CONSTRAINT "totals_hours_stage_kind_check" CHECK (kind in ('site', 'page', 'entry_page', 'traffic', 'place', 'tech', 'event'))
);
--> statement-breakpoint
ALTER TABLE "totals_hours" DROP CONSTRAINT "totals_hours_pkey";--> statement-breakpoint
ALTER TABLE "totals_hours_stage" ADD CONSTRAINT "totals_hours_stage_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "totals_hours_day_idx" ON "totals_hours" USING btree ("connector_id","date","kind");