CREATE TABLE "sync_checks" (
	"connector_id" uuid NOT NULL,
	"day" text NOT NULL,
	"trace" jsonb NOT NULL,
	"source" jsonb NOT NULL,
	"status" text NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_checks_pkey" PRIMARY KEY("connector_id","day"),
	CONSTRAINT "sync_checks_status_check" CHECK (status in ('match', 'mismatch', 'source_less'))
);
--> statement-breakpoint
CREATE TABLE "sync_runs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "sync_runs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"connector_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	CONSTRAINT "sync_runs_status_check" CHECK (status in ('running', 'success', 'partial', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "sync_state" (
	"connector_id" uuid NOT NULL,
	"stream" text NOT NULL,
	"cursor" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sync_state_pkey" PRIMARY KEY("connector_id","stream"),
	CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks'))
);
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "has_properties" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sync_checks" ADD CONSTRAINT "sync_checks_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sync_runs_connector_started_idx" ON "sync_runs" USING btree ("connector_id","started_at");--> statement-breakpoint
CREATE INDEX "events_pending_properties_idx" ON "events" USING btree ("connector_id","occurred_at") WHERE has_properties;