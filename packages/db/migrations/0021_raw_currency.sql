-- The currency of each event's revenue (GA4's BigQuery export: the property's
-- currency or US dollars). Null when the event has no revenue.
ALTER TABLE "events" ADD COLUMN "currency" text;