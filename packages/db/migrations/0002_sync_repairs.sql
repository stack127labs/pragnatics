CREATE TABLE "sync_rejects" (
	"connector_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source_id" text NOT NULL,
	"reason" text NOT NULL,
	"raw" jsonb,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_rejects_pkey" PRIMARY KEY("connector_id","kind","source_id"),
	CONSTRAINT "sync_rejects_kind_check" CHECK (kind in ('pageview', 'event', 'properties'))
);
--> statement-breakpoint
ALTER TABLE "sync_checks" DROP CONSTRAINT "sync_checks_status_check";--> statement-breakpoint
ALTER TABLE "sync_checks" ADD COLUMN "repairs" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_rejects" ADD CONSTRAINT "sync_rejects_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_checks" ADD CONSTRAINT "sync_checks_status_check" CHECK (status in ('match', 'mismatch', 'source_less', 'source_empty'));