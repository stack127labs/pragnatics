-- The page limit each capped ad day was read with (docs/trace-ads.md,
-- section 3), so raising a connector's page limit reads those days again,
-- once: the sync's reread job reads a capped day whose limit is below the
-- connector's current one. Days capped before this migration get the limit
-- they were read with: the connector's own pageLimit when it set one, else
-- the default then (5,000). Days not capped stay null.
ALTER TABLE "ad_day_state" ADD COLUMN "pages_limit" integer;--> statement-breakpoint
UPDATE "ad_day_state" s SET "pages_limit" = CASE
    WHEN c.config->>'pageLimit' ~ '^[0-9]{1,9}$' THEN (c.config->>'pageLimit')::integer
    ELSE 5000
  END
FROM "connectors" c
WHERE c.id = s.connector_id AND s.pages_capped;
