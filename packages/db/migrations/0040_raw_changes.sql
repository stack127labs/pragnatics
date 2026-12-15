-- Raw-row change tracking for raw data retention (packages/sync/src/retention.ts).
--
-- Retention saves a month of raw rows as totals in many short steps, often
-- over several runs, and imports can write between them. A fingerprint of
-- the rows could not see a change that was undone between two checks (a
-- visitor re-imported US, then CA, then US again: totals saved meanwhile
-- kept CA's numbers). So every write to the raw rows retention reads is
-- counted instead, by these triggers, in the same transaction as the write.
--
-- raw_changes: one row per (connector, month) retention is saving, made at
-- the month's first step with the window of raw rows the month's saved
-- totals read (from_at to to_at: its days and the weeks that run into the
-- months next to it, in time_zone). `changes` goes up by one on every
-- statement that inserts, removes or changes a value retention saves of a
-- row in that window (a pageview or event, its visit's traffic source, entry
-- page and engagement, its visitor's place, technology and first seen time).
-- `seen` is `changes` when the month's current try started: retention moves
-- raw_kept_from past the month only when they are still equal, else it saves
-- the whole month again (`tries` counts the tries; too many pause it).
--
-- Every raw write also takes a shared advisory lock on the connector
-- (`trace-raw:<connector id>`), and retention's first and last step of a
-- month take it exclusively (for well under a second), so a write that was
-- running while the month's row was made is always either seen by every
-- step or counted.
CREATE TABLE "raw_changes" (
	"connector_id" uuid NOT NULL,
	"month" date NOT NULL,
	"time_zone" text NOT NULL,
	"from_at" timestamp with time zone NOT NULL,
	"to_at" timestamp with time zone NOT NULL,
	"changes" bigint DEFAULT 0 NOT NULL,
	"seen" bigint DEFAULT 0 NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "raw_changes_pkey" PRIMARY KEY("connector_id","month")
);--> statement-breakpoint
ALTER TABLE "raw_changes" ADD CONSTRAINT "raw_changes_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- The month mark of the fingerprint this replaces.
DELETE FROM "totals_day_state" WHERE "kind" = 'retention#raw';--> statement-breakpoint
CREATE FUNCTION "raw_changes_lock"(ids uuid[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  id uuid;
BEGIN
  FOREACH id IN ARRAY coalesce(ids, '{}') LOOP
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('trace-raw:' || id::text, 0));
  END LOOP;
END
$$;--> statement-breakpoint
-- Pageviews and events: the row's own time.
CREATE FUNCTION "raw_changes_rows"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM raw_changes_lock(array(SELECT DISTINCT connector_id FROM new_rows));
    IF TG_TABLE_NAME = 'pageviews' THEN
      UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
        SELECT 1 FROM new_rows r WHERE r.connector_id = w.connector_id
          AND r.viewed_at >= w.from_at AND r.viewed_at < w.to_at);
    ELSE
      UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
        SELECT 1 FROM new_rows r WHERE r.connector_id = w.connector_id
          AND r.occurred_at >= w.from_at AND r.occurred_at < w.to_at);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM raw_changes_lock(array(SELECT DISTINCT connector_id FROM old_rows));
    IF TG_TABLE_NAME = 'pageviews' THEN
      UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
        SELECT 1 FROM old_rows r WHERE r.connector_id = w.connector_id
          AND r.viewed_at >= w.from_at AND r.viewed_at < w.to_at);
    ELSE
      UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
        SELECT 1 FROM old_rows r WHERE r.connector_id = w.connector_id
          AND r.occurred_at >= w.from_at AND r.occurred_at < w.to_at);
    END IF;
  ELSE
    -- Only a change of a value retention saves counts (an import writes
    -- rows again unchanged; an event's properties being fetched is no change).
    -- Old and new rows pair by id (the row's time can change too: a row moved
    -- from one day to another changes both days), and a change counts for
    -- every window the old row or the new row is in.
    PERFORM raw_changes_lock(array(
      SELECT connector_id FROM new_rows UNION SELECT connector_id FROM old_rows));
    IF TG_TABLE_NAME = 'pageviews' THEN
      UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
        SELECT 1 FROM old_rows o JOIN new_rows n ON n.id = o.id
        WHERE ((o.connector_id = w.connector_id AND o.viewed_at >= w.from_at AND o.viewed_at < w.to_at)
            OR (n.connector_id = w.connector_id AND n.viewed_at >= w.from_at AND n.viewed_at < w.to_at))
          AND (o.connector_id, o.viewed_at, o.visit_id, o.visitor_id, o.kind, o.page_key, o.page_title)
            IS DISTINCT FROM (n.connector_id, n.viewed_at, n.visit_id, n.visitor_id, n.kind, n.page_key, n.page_title));
    ELSE
      UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
        SELECT 1 FROM old_rows o JOIN new_rows n ON n.id = o.id
        WHERE ((o.connector_id = w.connector_id AND o.occurred_at >= w.from_at AND o.occurred_at < w.to_at)
            OR (n.connector_id = w.connector_id AND n.occurred_at >= w.from_at AND n.occurred_at < w.to_at))
          AND (o.connector_id, o.occurred_at, o.visit_id, o.visitor_id, o.name, o.page_key,
               o.engagement_only, o.is_key_event, o.revenue)
            IS DISTINCT FROM (n.connector_id, n.occurred_at, n.visit_id, n.visitor_id, n.name,
               n.page_key, n.engagement_only, n.is_key_event, n.revenue));
    END IF;
  END IF;
  RETURN NULL;
END
$$;--> statement-breakpoint
-- A visit's values count for its rows: those between its start and end (a
-- day either side to be safe).
CREATE FUNCTION "raw_changes_visits"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM raw_changes_lock(array(SELECT DISTINCT connector_id FROM new_rows));
  UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
    SELECT 1 FROM old_rows o JOIN new_rows n ON n.id = o.id
    WHERE n.connector_id = w.connector_id
      AND least(o.started_at, n.started_at) - interval '1 day' < w.to_at
      AND greatest(o.ended_at, n.ended_at) + interval '1 day' >= w.from_at
      AND (o.channel, o.utm_source, o.utm_medium, o.utm_campaign, o.entry_page_key, o.engaged)
        IS DISTINCT FROM (n.channel, n.utm_source, n.utm_medium, n.utm_campaign, n.entry_page_key, n.engaged));
  RETURN NULL;
END
$$;--> statement-breakpoint
-- A visitor's values count for every row of theirs, from the day before
-- they were first seen on (not only to last_seen_at: no import has to keep
-- it past their last row).
CREATE FUNCTION "raw_changes_visitors"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM raw_changes_lock(array(SELECT DISTINCT connector_id FROM new_rows));
  UPDATE raw_changes w SET changes = w.changes + 1 WHERE EXISTS (
    SELECT 1 FROM old_rows o JOIN new_rows n ON n.id = o.id
    WHERE n.connector_id = w.connector_id
      AND least(o.first_seen_at, n.first_seen_at) - interval '1 day' < w.to_at
      AND (o.country, o.region, o.city, o.device, o.browser, o.os, o.first_seen_at)
        IS DISTINCT FROM (n.country, n.region, n.city, n.device, n.browser, n.os, n.first_seen_at));
  RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "pageviews_raw_changes_insert" AFTER INSERT ON "pageviews"
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_rows();--> statement-breakpoint
CREATE TRIGGER "pageviews_raw_changes_update" AFTER UPDATE ON "pageviews"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_rows();--> statement-breakpoint
CREATE TRIGGER "pageviews_raw_changes_delete" AFTER DELETE ON "pageviews"
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_rows();--> statement-breakpoint
CREATE TRIGGER "events_raw_changes_insert" AFTER INSERT ON "events"
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_rows();--> statement-breakpoint
CREATE TRIGGER "events_raw_changes_update" AFTER UPDATE ON "events"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_rows();--> statement-breakpoint
CREATE TRIGGER "events_raw_changes_delete" AFTER DELETE ON "events"
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_rows();--> statement-breakpoint
CREATE TRIGGER "visits_raw_changes_update" AFTER UPDATE ON "visits"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_visits();--> statement-breakpoint
CREATE TRIGGER "visitors_raw_changes_update" AFTER UPDATE ON "visitors"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION raw_changes_visitors();
