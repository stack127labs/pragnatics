CREATE TABLE "sync_check_values" (
	"connector_id" uuid NOT NULL,
	"day" text NOT NULL,
	"metric" text NOT NULL,
	"value" text NOT NULL,
	"count" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_window_work" (
	"connector_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	CONSTRAINT "sync_window_work_connector_id_scope_key_pk" PRIMARY KEY("connector_id","scope","key")
);
--> statement-breakpoint
ALTER TABLE "sync_checks" DROP CONSTRAINT "sync_checks_status_check";--> statement-breakpoint
ALTER TABLE "sync_checks" ADD COLUMN "difference_count" bigint;--> statement-breakpoint
ALTER TABLE "sync_checks" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "sync_checks" ADD COLUMN "comparison" jsonb;--> statement-breakpoint
ALTER TABLE "sync_check_values" ADD CONSTRAINT "sync_check_values_connector_id_day_sync_checks_connector_id_day_fk" FOREIGN KEY ("connector_id","day") REFERENCES "public"."sync_checks"("connector_id","day") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_window_work" ADD CONSTRAINT "sync_window_work_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_check_values_key" ON "sync_check_values" USING btree ("connector_id","day","metric",md5("value"));--> statement-breakpoint
ALTER TABLE "sync_checks" ADD CONSTRAINT "sync_checks_status_check" CHECK (status in ('match', 'mismatch', 'source_less', 'source_empty', 'incomplete'));