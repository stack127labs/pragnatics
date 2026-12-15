-- GA4 BigQuery raw days (docs/trace-ga4.md, section 10).
--
-- 1. ga4_export_rows: the raw rows each read of a recent day table wrote, so
--    a day read again replaces its rows: rows Google removed from a corrected
--    export are removed when the new read finishes.
CREATE TABLE "ga4_export_rows" (
	"connector_id" uuid NOT NULL,
	"day" date NOT NULL,
	"read" text NOT NULL,
	"kind" text NOT NULL,
	"source_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "ga4_export_rows_connector_id_day_read_kind_source_id_pk" PRIMARY KEY("connector_id","day","read","kind","source_id")
);
--> statement-breakpoint
ALTER TABLE "ga4_export_rows" ADD CONSTRAINT "ga4_export_rows_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
--
-- 2. Revenue.
-- GA4 BigQuery raw days: revenue as GA4's totalRevenue (the number GA4
-- report days use), not every event's value. Before this, every event's
-- event_value_in_usd was stored as revenue, so a lead event with a value
-- counted as money. Now only purchase, ecommerce_purchase, in_app_purchase,
-- app_store_subscription_convert, app_store_subscription_renew and
-- ad_impression add their value, and refund and app_store_refund take it
-- away (packages/connectors/src/ga4/bigquery-translate.ts,
-- GA4_REVENUE_EVENTS). Stored GA4 rows are fixed here from what they keep
-- (the event name and its USD value), so no day table is read again: other
-- events lose their revenue, refunds become negative. The counting copy's
-- days of every changed row are marked, so it reads them again.
--
-- One GA4 connector at a time: only its rows are read (by its index on
-- events, when they are a small share of all events), not every connector's.
DO $$
DECLARE
  ga4_id uuid;
BEGIN
  FOR ga4_id IN SELECT "id" FROM "connectors" WHERE "type" = 'ga4' LOOP
    WITH changed AS (
      UPDATE "events" e SET
        "revenue" = CASE WHEN e."name" IN ('refund', 'app_store_refund') THEN -abs(e."revenue") END,
        "currency" = CASE WHEN e."name" IN ('refund', 'app_store_refund') THEN e."currency" END
      WHERE e."connector_id" = ga4_id AND e."revenue" IS NOT NULL
        AND e."name" NOT IN ('purchase', 'ecommerce_purchase', 'in_app_purchase',
          'app_store_subscription_convert', 'app_store_subscription_renew', 'ad_impression')
        AND NOT (e."name" IN ('refund', 'app_store_refund') AND e."revenue" <= 0)
      RETURNING e."occurred_at"
    )
    INSERT INTO "analytics_dirty" ("connector_id", "kind", "part")
    SELECT DISTINCT ga4_id, 'events', to_char("occurred_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD')
    FROM changed
    ON CONFLICT ("connector_id", "kind", "part") DO UPDATE SET "marked_at" = now();
  END LOOP;
END
$$;
