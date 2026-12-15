ALTER TABLE "sync_checks" ADD COLUMN "details" jsonb;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "device" text;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "browser" text;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "os" text;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "screen" text;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "language" text;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "visitors" ADD COLUMN "city" text;--> statement-breakpoint
ALTER TABLE "visits" ADD COLUMN "bounce_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "events_connector_time_idx" ON "events" USING btree ("connector_id","occurred_at");--> statement-breakpoint
CREATE INDEX "pageviews_connector_time_idx" ON "pageviews" USING btree ("connector_id","viewed_at");--> statement-breakpoint
-- Previous CLI versions saved 90 by default, with no way to tell whether it was chosen.
UPDATE connectors SET config = config - 'propertiesDays'
WHERE type = 'umami' AND config->'propertiesDays' = '90'::jsonb;
--> statement-breakpoint
DELETE FROM sync_state WHERE stream = 'checks'
  AND connector_id IN (SELECT id FROM connectors WHERE type = 'umami');
