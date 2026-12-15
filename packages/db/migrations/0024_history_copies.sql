-- History copies asked for from the app or the API (docs/trace-sync.md,
-- section 2): one row per connector, run in the background by the worker.
-- Also: sync errors keep only Trace's own words from now on, never a
-- service's answer text (docs/trace-sync.md, section 3). Older rows lose
-- what a service wrote: everything after their first HTTP status, after
-- "could not connect: ", after "BigQuery query failed: " and after
-- "bad <field>: " (a value from a service's row).
CREATE TABLE "history_copies" (
	"connector_id" uuid PRIMARY KEY NOT NULL,
	"request_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"requested_by" uuid,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"stop_requested_at" timestamp with time zone,
	"turns" integer DEFAULT 0 NOT NULL,
	"message" text,
	CONSTRAINT "history_copies_mode_check" CHECK (mode in ('estimate', 'copy', 'all')),
	CONSTRAINT "history_copies_status_check" CHECK (status in ('queued', 'running', 'estimated', 'main-ready', 'done', 'stopped'))
);
--> statement-breakpoint
ALTER TABLE "history_copies" ADD CONSTRAINT "history_copies_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "history_copies" ADD CONSTRAINT "history_copies_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- The same statements as packages/db/sql/trim-stored-errors.sql.
-- 1. Everything after an HTTP status ("HTTP 401 {"error": …}").
UPDATE "sync_runs" SET "error" = regexp_replace("error", '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')
  WHERE "error" ~ 'HTTP [0-9]{3}\M.' AND "error" !~ 'HTTP [0-9]{3} \(details removed\)$';--> statement-breakpoint
UPDATE "connector_credentials" SET "last_error" = regexp_replace("last_error", '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')
  WHERE "last_error" ~ 'HTTP [0-9]{3}\M.' AND "last_error" !~ 'HTTP [0-9]{3} \(details removed\)$';--> statement-breakpoint
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')
  WHERE "reason" ~ 'HTTP [0-9]{3}\M.' AND "reason" !~ 'HTTP [0-9]{3} \(details removed\)$';--> statement-breakpoint
-- 2. A network or JSON parser message after "could not connect: " (it can
--    quote an answer that was not JSON). Only a code like ECONNREFUSED stays.
UPDATE "sync_runs" SET "error" = regexp_replace("error", ' could not connect: .*$', ' could not connect (details removed)', 's')
  WHERE "error" ~ ' could not connect: ' AND "error" !~ ' could not connect: [A-Z][A-Z0-9_]*$';--> statement-breakpoint
UPDATE "connector_credentials" SET "last_error" = regexp_replace("last_error", ' could not connect: .*$', ' could not connect (details removed)', 's')
  WHERE "last_error" ~ ' could not connect: ' AND "last_error" !~ ' could not connect: [A-Z][A-Z0-9_]*$';--> statement-breakpoint
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", ' could not connect: .*$', ' could not connect (details removed)', 's')
  WHERE "reason" ~ ' could not connect: ' AND "reason" !~ ' could not connect: [A-Z][A-Z0-9_]*$';--> statement-breakpoint
-- 3. BigQuery's own message after a failed query job.
UPDATE "sync_runs" SET "error" = regexp_replace("error", 'BigQuery query failed: .*$', 'BigQuery query failed (details removed)', 's')
  WHERE "error" ~ 'BigQuery query failed: ';--> statement-breakpoint
UPDATE "connector_credentials" SET "last_error" = regexp_replace("last_error", 'BigQuery query failed: .*$', 'BigQuery query failed (details removed)', 's')
  WHERE "last_error" ~ 'BigQuery query failed: ';--> statement-breakpoint
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", 'BigQuery query failed: .*$', 'BigQuery query failed (details removed)', 's')
  WHERE "reason" ~ 'BigQuery query failed: ';--> statement-breakpoint
-- 4. The GA4 BigQuery check's message (connectors.config.bigQuery.message):
--    Google's text after the HTTP status. The next check (every 6 hours)
--    writes a new one.
UPDATE "connectors" SET "config" = jsonb_set("config", '{bigQuery,message}', to_jsonb(regexp_replace("config"->'bigQuery'->>'message', '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')))
  WHERE "config"->'bigQuery'->>'message' ~ 'HTTP [0-9]{3}\M.'
    AND "config"->'bigQuery'->>'message' !~ 'HTTP [0-9]{3} \(details removed\)$'
    AND "config"->'bigQuery'->>'message' !~ 'HTTP [0-9]{3}( [A-Z][A-Z_]+| [a-z]+[A-Z][A-Za-z]*)*\. (Give it|Turn on) ';--> statement-breakpoint
-- 5. A value from a service's row in a "bad <field>: <value>" reason (GA4
--    and Search Console rows set aside, and a run's "(first: …)" error).
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", '(bad [A-Za-z]+): .*$', '\1 (details removed)', 's')
  WHERE "reason" ~ 'bad [A-Za-z]+: ';--> statement-breakpoint
UPDATE "sync_runs" SET "error" = regexp_replace("error", '(bad [A-Za-z]+): [^)]*\)', '\1 (details removed))', 'g')
  WHERE "error" ~ 'bad [A-Za-z]+: [^)]*\)';
