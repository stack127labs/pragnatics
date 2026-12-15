-- Renames the last database names that still used the old working name.
-- Pragnatics' own tag is now connector type 'pragnatics', the stored check
-- totals column is "pragnatics", and the functions and advisory locks use
-- pragnatics names (the TypeScript side takes the same lock keys).
UPDATE "connectors" SET "type" = 'pragnatics' WHERE "type" = 'trace';--> statement-breakpoint
ALTER TABLE "sync_checks" RENAME COLUMN "trace" TO "pragnatics";--> statement-breakpoint
-- Each stored difference ({metric, value?, trace, source}) gets the same name.
UPDATE "sync_checks" SET "details" = (
  SELECT jsonb_agg(
    CASE WHEN d.e ? 'trace' THEN (d.e - 'trace') || jsonb_build_object('pragnatics', d.e -> 'trace') ELSE d.e END
    ORDER BY d.i)
  FROM jsonb_array_elements("details") WITH ORDINALITY AS d(e, i)
)
WHERE CASE
  WHEN jsonb_typeof("details") = 'array' THEN
    EXISTS (SELECT 1 FROM jsonb_array_elements("details") AS x(e) WHERE x.e ? 'trace')
  ELSE false
END;--> statement-breakpoint
-- Saved OAuth clients, consents and tokens keep working under the renamed scope.
UPDATE "oauth_client" SET "scopes" = array_replace("scopes", 'trace:read', 'pragnatics:read')
WHERE 'trace:read' = ANY("scopes");--> statement-breakpoint
UPDATE "oauth_client" SET "client_credentials_scopes" = array_replace("client_credentials_scopes", 'trace:read', 'pragnatics:read')
WHERE 'trace:read' = ANY("client_credentials_scopes");--> statement-breakpoint
UPDATE "oauth_resource" SET "allowed_scopes" = array_replace("allowed_scopes", 'trace:read', 'pragnatics:read')
WHERE 'trace:read' = ANY("allowed_scopes");--> statement-breakpoint
UPDATE "oauth_consent" SET "scopes" = array_replace("scopes", 'trace:read', 'pragnatics:read')
WHERE 'trace:read' = ANY("scopes");--> statement-breakpoint
UPDATE "oauth_access_token" SET "scopes" = array_replace("scopes", 'trace:read', 'pragnatics:read')
WHERE 'trace:read' = ANY("scopes");--> statement-breakpoint
UPDATE "oauth_refresh_token" SET "scopes" = array_replace("scopes", 'trace:read', 'pragnatics:read')
WHERE 'trace:read' = ANY("scopes");--> statement-breakpoint
-- Creates the monthly partitions of every partitioned raw table ("pageviews",
-- "events", "event_properties") that cover from_ts .. to_ts (inclusive months),
-- in UTC. Partitions are named like pageviews_y2026m11. Safe to call repeatedly.
-- Returns how many partitions were created.
CREATE OR REPLACE FUNCTION "pragnatics_ensure_partitions"(from_ts timestamptz, to_ts timestamptz)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  parent text;
  month_start timestamp;
  last_month timestamp := date_trunc('month', to_ts AT TIME ZONE 'UTC');
  part_name text;
  created integer := 0;
BEGIN
  IF from_ts > to_ts THEN
    RAISE EXCEPTION 'from_ts (%) is after to_ts (%)', from_ts, to_ts;
  END IF;
  FOREACH parent IN ARRAY ARRAY['pageviews', 'events', 'event_properties'] LOOP
    month_start := date_trunc('month', from_ts AT TIME ZONE 'UTC');
    WHILE month_start <= last_month LOOP
      part_name := parent || '_' || to_char(month_start, '"y"YYYY"m"MM');
      IF to_regclass(format('public.%I', part_name)) IS NULL THEN
        EXECUTE format(
          'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
          part_name,
          parent,
          to_char(month_start, 'YYYY-MM-DD') || ' 00:00:00+00',
          to_char(month_start + interval '1 month', 'YYYY-MM-DD') || ' 00:00:00+00'
        );
        created := created + 1;
      END IF;
      month_start := month_start + interval '1 month';
    END LOOP;
  END LOOP;
  RETURN created;
END;
$$;--> statement-breakpoint
DROP FUNCTION IF EXISTS "trace_ensure_partitions"(timestamptz, timestamptz);--> statement-breakpoint
-- Same as 0040, with the lock key packages/sync/src/retention.ts takes.
CREATE OR REPLACE FUNCTION "raw_changes_lock"(ids uuid[]) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  id uuid;
BEGIN
  FOREACH id IN ARRAY coalesce(ids, '{}') LOOP
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('pragnatics-raw:' || id::text, 0));
  END LOOP;
END
$$;--> statement-breakpoint
-- Same as 0039, with the new lock key.
CREATE OR REPLACE FUNCTION "project_slug_fill"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  base text;
  candidate text;
  n integer := 1;
BEGIN
  -- One project at a time, so two made at once never pick the same slug.
  -- Each query below sees what the other made once it has committed.
  PERFORM pg_advisory_xact_lock(hashtextextended('pragnatics:project-slug', 0));
  base := coalesce(nullif(NEW.slug, ''), project_slug_from_name(NEW.name));
  candidate := base;
  WHILE EXISTS (SELECT 1 FROM projects WHERE slug = candidate) LOOP
    n := n + 1;
    candidate := base || '-' || n;
  END LOOP;
  NEW.slug := candidate;
  RETURN NEW;
END
$$;
