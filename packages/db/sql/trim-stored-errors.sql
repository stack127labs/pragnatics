-- Removes a service's answer text from stored errors. Migration 0024 runs the same statements once. Run it again
-- right after deploying, so rows an older worker wrote in between are
-- cleaned too. Safe to run any number of times: a second run changes nothing.
--
-- 1. Everything after an HTTP status ("HTTP 401 {"error": …}").
UPDATE "sync_runs" SET "error" = regexp_replace("error", '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')
  WHERE "error" ~ 'HTTP [0-9]{3}\M.' AND "error" !~ 'HTTP [0-9]{3} \(details removed\)$';
UPDATE "connector_credentials" SET "last_error" = regexp_replace("last_error", '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')
  WHERE "last_error" ~ 'HTTP [0-9]{3}\M.' AND "last_error" !~ 'HTTP [0-9]{3} \(details removed\)$';
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')
  WHERE "reason" ~ 'HTTP [0-9]{3}\M.' AND "reason" !~ 'HTTP [0-9]{3} \(details removed\)$';
-- 2. A network or JSON parser message after "could not connect: " (it can
--    quote an answer that was not JSON). Only a code like ECONNREFUSED stays.
UPDATE "sync_runs" SET "error" = regexp_replace("error", ' could not connect: .*$', ' could not connect (details removed)', 's')
  WHERE "error" ~ ' could not connect: ' AND "error" !~ ' could not connect: [A-Z][A-Z0-9_]*$';
UPDATE "connector_credentials" SET "last_error" = regexp_replace("last_error", ' could not connect: .*$', ' could not connect (details removed)', 's')
  WHERE "last_error" ~ ' could not connect: ' AND "last_error" !~ ' could not connect: [A-Z][A-Z0-9_]*$';
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", ' could not connect: .*$', ' could not connect (details removed)', 's')
  WHERE "reason" ~ ' could not connect: ' AND "reason" !~ ' could not connect: [A-Z][A-Z0-9_]*$';
-- 3. BigQuery's own message after a failed query job.
UPDATE "sync_runs" SET "error" = regexp_replace("error", 'BigQuery query failed: .*$', 'BigQuery query failed (details removed)', 's')
  WHERE "error" ~ 'BigQuery query failed: ';
UPDATE "connector_credentials" SET "last_error" = regexp_replace("last_error", 'BigQuery query failed: .*$', 'BigQuery query failed (details removed)', 's')
  WHERE "last_error" ~ 'BigQuery query failed: ';
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", 'BigQuery query failed: .*$', 'BigQuery query failed (details removed)', 's')
  WHERE "reason" ~ 'BigQuery query failed: ';
-- 4. The GA4 BigQuery check's message (connectors.config.bigQuery.message):
--    Google's text after the HTTP status. The next check (every 6 hours)
--    writes a new one.
UPDATE "connectors" SET "config" = jsonb_set("config", '{bigQuery,message}', to_jsonb(regexp_replace("config"->'bigQuery'->>'message', '(HTTP [0-9]{3})\M.*$', '\1 (details removed)', 's')))
  WHERE "config"->'bigQuery'->>'message' ~ 'HTTP [0-9]{3}\M.'
    AND "config"->'bigQuery'->>'message' !~ 'HTTP [0-9]{3} \(details removed\)$'
    AND "config"->'bigQuery'->>'message' !~ 'HTTP [0-9]{3}( [A-Z][A-Z_]+| [a-z]+[A-Z][A-Za-z]*)*\. (Give it|Turn on) ';
-- 5. A value from a service's row in a "bad <field>: <value>" reason (GA4
--    and Search Console rows set aside, and a run's "(first: …)" error).
UPDATE "sync_rejects" SET "reason" = regexp_replace("reason", '(bad [A-Za-z]+): .*$', '\1 (details removed)', 's')
  WHERE "reason" ~ 'bad [A-Za-z]+: ';
UPDATE "sync_runs" SET "error" = regexp_replace("error", '(bad [A-Za-z]+): [^)]*\)', '\1 (details removed))', 'g')
  WHERE "error" ~ 'bad [A-Za-z]+: [^)]*\)';
