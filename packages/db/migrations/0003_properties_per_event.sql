DROP INDEX "events_pending_properties_idx";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "properties_fetched_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "events_pending_properties_idx" ON "events" USING btree ("connector_id","occurred_at","id") WHERE has_properties and properties_fetched_at is null;--> statement-breakpoint
-- Hand-written: carry over progress from the old time cursor for properties.
-- Events behind that cursor were already handled (some had no properties).
UPDATE "events" e SET "properties_fetched_at" = now()
FROM "sync_state" s
WHERE s.connector_id = e.connector_id AND s.stream = 'properties'
  AND e.has_properties AND e.occurred_at < s.cursor;--> statement-breakpoint
UPDATE "events" e SET "properties_fetched_at" = now()
WHERE e.has_properties AND e.properties_fetched_at IS NULL
  AND EXISTS (SELECT 1 FROM "event_properties" p WHERE p.event_id = e.id AND p.occurred_at = e.occurred_at);--> statement-breakpoint
DELETE FROM "sync_state" WHERE stream = 'properties';
