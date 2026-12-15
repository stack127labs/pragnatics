-- GA4's own visitors for exact ranges of its days (docs/trace-ga4.md,
-- section 11): asked ahead by the sync for the presets, or when someone reads
-- another range or filter, and kept while still true. New table only.
CREATE TABLE "totals_range_visitors" (
	"connector_id" uuid NOT NULL,
	"start" date NOT NULL,
	"last_day" date NOT NULL,
	"question" text NOT NULL,
	"asked" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"visitors" integer NOT NULL,
	"settled" boolean NOT NULL,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "totals_range_visitors_pkey" PRIMARY KEY("connector_id","start","last_day","question")
);
--> statement-breakpoint
ALTER TABLE "totals_range_visitors" ADD CONSTRAINT "totals_range_visitors_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;