-- One analytics model for every source (docs/trace-analytics-model.md).
-- Moves every GA4 table into the totals tables, adds the engaged visit, key
-- events and revenue, and removes the finished legacy attribute upgrade.
DO $$
DECLARE
  legacy boolean := false;
BEGIN
  -- Old visit attributes not archived yet would be lost: stop instead.
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'visits'::regclass AND attname = 'device' AND NOT attisdropped)
    AND NOT EXISTS (SELECT 1 FROM upgrade_state WHERE step = 'visit attributes archived') THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM visits WHERE num_nonnulls(device, browser, os, screen, language, country, region, city) > 0)' INTO legacy;
    IF legacy THEN
      RAISE EXCEPTION 'The legacy visit attribute upgrade has not finished. Run pnpm db:migrate with the release before 0020 first.';
    END IF;
  END IF;
END $$;--> statement-breakpoint
CREATE TABLE "totals_breakdowns" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"kind" text NOT NULL,
	"path" text DEFAULT '' NOT NULL,
	"page_key" text,
	"title" text,
	"channel" text DEFAULT '' NOT NULL,
	"utm_source" text DEFAULT '' NOT NULL,
	"utm_medium" text DEFAULT '' NOT NULL,
	"utm_campaign" text DEFAULT '' NOT NULL,
	"country" text DEFAULT '' NOT NULL,
	"region" text DEFAULT '' NOT NULL,
	"city" text DEFAULT '' NOT NULL,
	"device" text DEFAULT '' NOT NULL,
	"browser" text DEFAULT '' NOT NULL,
	"os" text DEFAULT '' NOT NULL,
	"event" text DEFAULT '' NOT NULL,
	"visitors" integer,
	"visits" integer,
	"engaged_visits" integer,
	"pageviews" integer,
	"events" integer,
	"visit_seconds" double precision,
	"engagement_seconds" double precision,
	"new_visitors" integer,
	"key_events" double precision,
	"revenue" double precision,
	CONSTRAINT "totals_breakdowns_pkey" PRIMARY KEY("connector_id","kind","date","path","channel","utm_source","utm_medium","utm_campaign","country","region","city","device","browser","os","event"),
	CONSTRAINT "totals_breakdowns_kind_check" CHECK (kind in ('page', 'entry_page', 'traffic', 'place', 'tech', 'event', 'page_split'))
);
--> statement-breakpoint
CREATE TABLE "totals_day_state" (
	"connector_id" uuid NOT NULL,
	"period" text NOT NULL,
	"start" date NOT NULL,
	"kind" text NOT NULL,
	"final" boolean,
	"row_limit" boolean DEFAULT false NOT NULL,
	"other_rows" boolean DEFAULT false NOT NULL,
	"through" date,
	"complete" boolean,
	"read_id" text,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "totals_day_state_pkey" PRIMARY KEY("connector_id","period","start","kind"),
	CONSTRAINT "totals_day_state_period_check" CHECK (period in ('day', 'week', 'month'))
);
--> statement-breakpoint
CREATE TABLE "totals_days" (
	"connector_id" uuid NOT NULL,
	"date" date NOT NULL,
	"visitors" integer,
	"visits" integer,
	"engaged_visits" integer,
	"pageviews" integer,
	"events" integer,
	"visit_seconds" double precision,
	"engagement_seconds" double precision,
	"new_visitors" integer,
	"key_events" double precision,
	"revenue" double precision,
	"read_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "totals_days_pkey" PRIMARY KEY("connector_id","date")
);
--> statement-breakpoint
CREATE TABLE "totals_period_visitors" (
	"connector_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"period" text NOT NULL,
	"start" date NOT NULL,
	"value" text DEFAULT '' NOT NULL,
	"value2" text DEFAULT '' NOT NULL,
	"page_key" text,
	"visitors" integer NOT NULL,
	CONSTRAINT "totals_period_visitors_pkey" PRIMARY KEY("connector_id","kind","period","start","value","value2"),
	CONSTRAINT "totals_period_visitors_kind_check" CHECK (kind in ('site', 'page', 'entry_page', 'channel', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_source_medium', 'country', 'region', 'city', 'device', 'browser', 'os', 'event')),
	CONSTRAINT "totals_period_visitors_period_check" CHECK (period in ('week', 'month'))
);
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "is_key_event" boolean;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "revenue" double precision;--> statement-breakpoint
ALTER TABLE "visits" ADD COLUMN "engaged" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "totals_breakdowns" ADD CONSTRAINT "totals_breakdowns_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "totals_day_state" ADD CONSTRAINT "totals_day_state_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "totals_days" ADD CONSTRAINT "totals_days_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "totals_period_visitors" ADD CONSTRAINT "totals_period_visitors_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "totals_breakdowns_page_key_idx" ON "totals_breakdowns" USING btree ("connector_id","kind","page_key","date");--> statement-breakpoint
-- Day totals. Trace's events are custom actions only (docs/trace-analytics-model.md, 3.3):
-- GA4's page_view, session_start, first_visit and user_engagement are not events. A day's
-- events are its other event names; a day without a per-name split is null (0 stays 0).
INSERT INTO "totals_days" ("connector_id", "date", "visitors", "visits", "engaged_visits", "pageviews", "events",
  "visit_seconds", "engagement_seconds", "new_visitors", "key_events", "revenue", "read_at")
SELECT d.connector_id, d.date, d.active_users, d.sessions, d.engaged_sessions, d.page_views,
  CASE WHEN e.connector_id IS NOT NULL THEN e.custom WHEN d.events = 0 THEN 0 END,
  d.avg_session_seconds * d.sessions, d.engagement_seconds, d.new_users, d.key_events, d.revenue, d.read_at
FROM ga4_daily d
LEFT JOIN (
  SELECT connector_id, date, coalesce(sum(event_count) FILTER (WHERE event_name NOT IN
    ('page_view', 'session_start', 'first_visit', 'user_engagement')), 0) AS custom
  FROM ga4_events GROUP BY connector_id, date
) e ON e.connector_id = d.connector_id AND e.date = d.date;--> statement-breakpoint
-- Breakdowns, one kind per GA4 report. The page split's events are GA4's event count with
-- automatic events and no split by name: null.
INSERT INTO "totals_breakdowns" ("connector_id", "date", "kind", "path", "page_key", "title", "pageviews", "visitors", "visits", "engagement_seconds", "key_events")
SELECT connector_id, date, 'page', page_path, page_key, title, page_views, active_users, sessions, engagement_seconds, key_events FROM ga4_pages;--> statement-breakpoint
INSERT INTO "totals_breakdowns" ("connector_id", "date", "kind", "path", "page_key", "visits", "engaged_visits", "visitors", "key_events")
SELECT connector_id, date, 'entry_page', landing_page, page_key, sessions, engaged_sessions, active_users, key_events FROM ga4_landing_pages;--> statement-breakpoint
INSERT INTO "totals_breakdowns" ("connector_id", "date", "kind", "utm_source", "utm_medium", "utm_campaign", "channel", "visits", "engaged_visits", "visitors", "new_visitors", "key_events", "revenue")
SELECT connector_id, date, 'traffic', source, medium, campaign, channel_group, sessions, engaged_sessions, active_users, new_users, key_events, revenue FROM ga4_sources;--> statement-breakpoint
INSERT INTO "totals_breakdowns" ("connector_id", "date", "kind", "country", "region", "city", "visits", "visitors", "pageviews")
SELECT connector_id, date, 'place', country, region, city, sessions, active_users, page_views FROM ga4_geo;--> statement-breakpoint
INSERT INTO "totals_breakdowns" ("connector_id", "date", "kind", "device", "browser", "os", "visits", "visitors", "pageviews")
SELECT connector_id, date, 'tech', device, browser, os, sessions, active_users, page_views FROM ga4_tech;--> statement-breakpoint
INSERT INTO "totals_breakdowns" ("connector_id", "date", "kind", "event", "events", "visitors", "key_events")
SELECT connector_id, date, 'event', event_name, event_count, total_users, key_events FROM ga4_events
WHERE event_name NOT IN ('page_view', 'session_start', 'first_visit', 'user_engagement');--> statement-breakpoint
INSERT INTO "totals_breakdowns" ("connector_id", "date", "kind", "path", "page_key", "channel", "country", "device", "pageviews", "visits", "events")
SELECT connector_id, date, 'page_split', page_path, page_key, channel_group, country, device, page_views, sessions, NULL FROM ga4_page_split;--> statement-breakpoint
-- Exact visitors per ISO week and month: the site, then one value of a field.
INSERT INTO "totals_period_visitors" ("connector_id", "kind", "period", "start", "visitors")
SELECT connector_id, 'site', period, start, active_users FROM ga4_users;--> statement-breakpoint
INSERT INTO "totals_period_visitors" ("connector_id", "kind", "period", "start", "value", "value2", "page_key", "visitors")
SELECT connector_id,
  CASE kind WHEN 'landing' THEN 'entry_page' WHEN 'source' THEN 'utm_source' WHEN 'medium' THEN 'utm_medium'
    WHEN 'campaign' THEN 'utm_campaign' WHEN 'source_medium' THEN 'utm_source_medium' ELSE kind END,
  period, start, value, medium, page_key, users
FROM ga4_period_users
WHERE NOT (kind = 'event' AND value IN ('page_view', 'session_start', 'first_visit', 'user_engagement'));--> statement-breakpoint
-- What Trace knows about each day, week and month.
INSERT INTO "totals_day_state" ("connector_id", "period", "start", "kind", "final", "read_at")
SELECT d.connector_id, 'day', d.date, 'site',
  d.date < (d.read_at AT TIME ZONE coalesce(c.config ->> 'timeZone', 'UTC'))::date - 2, d.read_at
FROM ga4_daily d JOIN connectors c ON c.id = d.connector_id;--> statement-breakpoint
INSERT INTO "totals_day_state" ("connector_id", "period", "start", "kind", "row_limit")
SELECT connector_id, 'day', date, 'page_split', true FROM ga4_daily WHERE split_cut;--> statement-breakpoint
INSERT INTO "totals_day_state" ("connector_id", "period", "start", "kind", "other_rows")
SELECT connector_id, 'day', date, kind, true FROM (
  SELECT connector_id, date, 'page' AS kind FROM ga4_pages WHERE page_path = '(other)'
  UNION SELECT connector_id, date, 'entry_page' FROM ga4_landing_pages WHERE landing_page = '(other)'
  UNION SELECT connector_id, date, 'traffic' FROM ga4_sources WHERE '(other)' IN (source, medium, campaign, channel_group)
  UNION SELECT connector_id, date, 'place' FROM ga4_geo WHERE '(other)' IN (country, region, city)
  UNION SELECT connector_id, date, 'tech' FROM ga4_tech WHERE '(other)' IN (device, browser, os)
  UNION SELECT connector_id, date, 'event' FROM ga4_events WHERE event_name = '(other)'
  UNION SELECT connector_id, date, 'page_split' FROM ga4_page_split WHERE '(other)' IN (page_path, channel_group, country, device)
) o
ON CONFLICT ("connector_id", "period", "start", "kind") DO UPDATE SET "other_rows" = true;--> statement-breakpoint
INSERT INTO "totals_day_state" ("connector_id", "period", "start", "kind", "through", "complete", "read_id", "read_at")
SELECT connector_id, period, start,
  CASE kind WHEN 'landing' THEN 'entry_page' WHEN 'source' THEN 'utm_source' WHEN 'medium' THEN 'utm_medium'
    WHEN 'campaign' THEN 'utm_campaign' WHEN 'source_medium' THEN 'utm_source_medium' ELSE kind END,
  through, complete, read_id, read_at
FROM ga4_period_state;--> statement-breakpoint
-- Every row moved: stop before dropping anything if a count differs.
DO $$
DECLARE
  bad text;
BEGIN
  SELECT string_agg(name, ', ') INTO bad FROM (
    SELECT 'day totals' AS name WHERE (SELECT count(*) FROM ga4_daily) <> (SELECT count(*) FROM totals_days)
    UNION ALL SELECT 'pages' WHERE (SELECT count(*) FROM ga4_pages) <> (SELECT count(*) FROM totals_breakdowns WHERE kind = 'page')
    UNION ALL SELECT 'landing pages' WHERE (SELECT count(*) FROM ga4_landing_pages) <> (SELECT count(*) FROM totals_breakdowns WHERE kind = 'entry_page')
    UNION ALL SELECT 'sources' WHERE (SELECT count(*) FROM ga4_sources) <> (SELECT count(*) FROM totals_breakdowns WHERE kind = 'traffic')
    UNION ALL SELECT 'places' WHERE (SELECT count(*) FROM ga4_geo) <> (SELECT count(*) FROM totals_breakdowns WHERE kind = 'place')
    UNION ALL SELECT 'technology' WHERE (SELECT count(*) FROM ga4_tech) <> (SELECT count(*) FROM totals_breakdowns WHERE kind = 'tech')
    UNION ALL SELECT 'events' WHERE (SELECT count(*) FROM ga4_events WHERE event_name NOT IN ('page_view', 'session_start', 'first_visit', 'user_engagement'))
      <> (SELECT count(*) FROM totals_breakdowns WHERE kind = 'event')
    UNION ALL SELECT 'page split' WHERE (SELECT count(*) FROM ga4_page_split) <> (SELECT count(*) FROM totals_breakdowns WHERE kind = 'page_split')
    UNION ALL SELECT 'period users' WHERE (SELECT count(*) FROM ga4_users)
      + (SELECT count(*) FROM ga4_period_users WHERE NOT (kind = 'event' AND value IN ('page_view', 'session_start', 'first_visit', 'user_engagement')))
      <> (SELECT count(*) FROM totals_period_visitors)
    UNION ALL SELECT 'period state' WHERE (SELECT count(*) FROM ga4_period_state) <> (SELECT count(*) FROM totals_day_state WHERE period <> 'day')
    UNION ALL SELECT 'page views' WHERE (SELECT coalesce(sum(page_views), 0) FROM ga4_daily) <> (SELECT coalesce(sum(pageviews), 0) FROM totals_days)
    UNION ALL SELECT 'sessions' WHERE (SELECT coalesce(sum(sessions), 0) FROM ga4_daily) <> (SELECT coalesce(sum(visits), 0) FROM totals_days)
  ) x;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'Moving GA4 data into the totals tables lost rows: %', bad;
  END IF;
END $$;--> statement-breakpoint
-- A GA4 connector whose first copy is done: its copy state is ready.
UPDATE sync_runs r SET stats = r.stats || '{"dataCaughtUp": true}'::jsonb
FROM sync_state s
WHERE s.connector_id = r.connector_id AND s.stream = 'ga4_history' AND s.cursor IS NOT NULL
  AND r.finished_at IS NOT NULL AND r.finished_at >= s.cursor;--> statement-breakpoint
-- Visit time is first to last activity, pageviews and events (docs/trace-analytics-model.md,
-- 3.3), per visitor within the visit as in the visit summary. Visits without events keep
-- their first-to-last pageview time, which is the same.
UPDATE "visits" v SET "duration_seconds" = s.seconds
FROM (
  SELECT visit_id, sum(seconds)::int AS seconds FROM (
    SELECT a.visit_id, floor(extract(epoch FROM max(a.at) - min(a.at))) AS seconds
    FROM (
      SELECT p.visit_id, p.visitor_id, p.viewed_at AS at
      FROM pageviews p JOIN visits pv ON pv.id = p.visit_id
      WHERE p.viewed_at BETWEEN pv.started_at AND pv.ended_at
        AND EXISTS (SELECT 1 FROM events x WHERE x.visit_id = p.visit_id)
      UNION ALL
      SELECT e.visit_id, e.visitor_id, e.occurred_at
      FROM events e JOIN visits ev ON ev.id = e.visit_id
      WHERE e.occurred_at BETWEEN ev.started_at AND ev.ended_at
    ) a GROUP BY a.visit_id, a.visitor_id
  ) per_visitor GROUP BY visit_id
) s
WHERE v.id = s.visit_id AND v.summary_updated_at IS NOT NULL AND v.duration_seconds <> s.seconds;--> statement-breakpoint
-- Trace's engaged visit: 10 seconds or more, or 2 pageviews or more (no stored key events yet).
UPDATE "visits" SET "engaged" = ("duration_seconds" >= 10 OR "pageview_count" >= 2);--> statement-breakpoint
ALTER TABLE "visits" DROP COLUMN IF EXISTS "device", DROP COLUMN IF EXISTS "browser", DROP COLUMN IF EXISTS "os",
  DROP COLUMN IF EXISTS "screen", DROP COLUMN IF EXISTS "language", DROP COLUMN IF EXISTS "country",
  DROP COLUMN IF EXISTS "region", DROP COLUMN IF EXISTS "city";--> statement-breakpoint
DROP TABLE "ga4_daily" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_events" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_geo" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_landing_pages" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_page_split" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_pages" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_period_state" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_period_users" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_sources" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_tech" CASCADE;--> statement-breakpoint
DROP TABLE "ga4_users" CASCADE;--> statement-breakpoint
DROP TABLE "legacy_visit_attributes" CASCADE;--> statement-breakpoint
DROP TABLE "upgrade_state" CASCADE;--> statement-breakpoint
ALTER TABLE "visits" DROP COLUMN "bounce_count";--> statement-breakpoint
ALTER TABLE "visits" DROP COLUMN "is_bounce";
