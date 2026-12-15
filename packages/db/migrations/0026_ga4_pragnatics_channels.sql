ALTER TABLE "totals_period_visitors" ALTER COLUMN "visitors" DROP NOT NULL;--> statement-breakpoint
-- GA4's channel groups as Pragnatics' channels (docs/trace-ga4.md, section 4).
-- Before, GA4's totals days kept GA4's names ("Organic Search", "AI Assistant")
-- while raw days have Pragnatics' ("Organic search", "AI assistants"), so a
-- mixed range listed both. The sync now maps them (packages/sync/src/ga4-channels.ts);
-- this renames what GA4 connectors stored before, once, without reading GA4
-- again. The table below is the same as GA4_CHANNEL_GROUPS (a test checks it):
-- case does not matter, Pragnatics' own names stay, "(other)" stays, and a
-- name not in it becomes Referral.
CREATE TEMP TABLE "ga4_channel_map" ("ga4" text PRIMARY KEY, "channel" text NOT NULL);--> statement-breakpoint
INSERT INTO "ga4_channel_map" ("ga4", "channel") VALUES
  ('organic search', 'Organic search'),
  ('organic shopping', 'Organic search'),
  ('ai assistant', 'AI assistants'),
  ('ai assistants', 'AI assistants'),
  ('organic social', 'Social'),
  ('organic video', 'Social'),
  ('social', 'Social'),
  ('paid search', 'Paid'),
  ('paid social', 'Paid'),
  ('paid video', 'Paid'),
  ('paid shopping', 'Paid'),
  ('paid other', 'Paid'),
  ('display', 'Paid'),
  ('cross-network', 'Paid'),
  ('audio', 'Paid'),
  ('paid', 'Paid'),
  ('email', 'Email'),
  ('direct', 'Direct'),
  ('referral', 'Referral'),
  ('affiliates', 'Referral'),
  ('sms', 'Referral'),
  ('mobile push notifications', 'Referral'),
  ('unassigned', 'Referral');--> statement-breakpoint
-- Breakdown rows with a channel (traffic, page_split) whose channel changes,
-- with the rows they now meet (same day and values, same new channel).
CREATE TEMP TABLE "ga4_channel_rows" AS
WITH r AS (
  SELECT b.*, coalesce(m.channel, 'Referral') AS new_channel
  FROM totals_breakdowns b
  JOIN connectors c ON c.id = b.connector_id AND c.type = 'ga4'
  LEFT JOIN ga4_channel_map m ON m.ga4 = lower(trim(b.channel))
  WHERE b.channel NOT IN ('', '(other)')
), moved AS (
  SELECT DISTINCT connector_id, kind, date, path, new_channel, utm_source, utm_medium,
    utm_campaign, country, region, city, device, browser, os, event
  FROM r WHERE channel <> new_channel
)
SELECT r.* FROM r JOIN moved USING (connector_id, kind, date, path, new_channel, utm_source,
  utm_medium, utm_campaign, country, region, city, device, browser, os, event);--> statement-breakpoint
DELETE FROM totals_breakdowns b USING ga4_channel_rows g
WHERE b.connector_id = g.connector_id AND b.kind = g.kind AND b.date = g.date AND b.path = g.path
  AND b.channel = g.channel AND b.utm_source = g.utm_source AND b.utm_medium = g.utm_medium
  AND b.utm_campaign = g.utm_campaign AND b.country = g.country AND b.region = g.region
  AND b.city = g.city AND b.device = g.device AND b.browser = g.browser AND b.os = g.os
  AND b.event = g.event;--> statement-breakpoint
-- Rows that became one: numbers that can be added are added (null when a row
-- lacks one), visitors are unknown (a person can be in both rows).
INSERT INTO totals_breakdowns (connector_id, date, kind, path, page_key, title, channel,
  utm_source, utm_medium, utm_campaign, country, region, city, device, browser, os, event,
  visitors, visits, engaged_visits, pageviews, events, visit_seconds, engagement_seconds,
  new_visitors, key_events, revenue)
SELECT connector_id, date, kind, path, max(page_key), max(title), new_channel,
  utm_source, utm_medium, utm_campaign, country, region, city, device, browser, os, event,
  CASE WHEN count(*) = 1 THEN max(visitors) END,
  CASE WHEN count(*) = count(visits) THEN sum(visits) END,
  CASE WHEN count(*) = count(engaged_visits) THEN sum(engaged_visits) END,
  CASE WHEN count(*) = count(pageviews) THEN sum(pageviews) END,
  CASE WHEN count(*) = count(events) THEN sum(events) END,
  CASE WHEN count(*) = count(visit_seconds) THEN sum(visit_seconds) END,
  CASE WHEN count(*) = count(engagement_seconds) THEN sum(engagement_seconds) END,
  CASE WHEN count(*) = count(new_visitors) THEN sum(new_visitors) END,
  CASE WHEN count(*) = count(key_events) THEN sum(key_events) END,
  CASE WHEN count(*) = count(revenue) THEN sum(revenue) END
FROM ga4_channel_rows
GROUP BY connector_id, kind, date, path, new_channel, utm_source, utm_medium, utm_campaign,
  country, region, city, device, browser, os, event;--> statement-breakpoint
-- GA4's own users per ISO week and month of a channel: a channel of one GA4
-- group is renamed and stays exact; several groups that became one channel
-- (Referral and Unassigned) cannot be added, so its users are unknown (null)
-- and answers give the range from the days. totals_day_state is unchanged:
-- each read stays complete and read as far as before.
CREATE TEMP TABLE "ga4_channel_periods" AS
WITH r AS (
  SELECT u.*, coalesce(m.channel, 'Referral') AS new_channel
  FROM totals_period_visitors u
  JOIN connectors c ON c.id = u.connector_id AND c.type = 'ga4'
  LEFT JOIN ga4_channel_map m ON m.ga4 = lower(trim(u.value))
  WHERE u.kind = 'channel' AND u.value NOT IN ('', '(other)')
), moved AS (
  SELECT connector_id, period, start, new_channel FROM r
  GROUP BY 1, 2, 3, 4 HAVING count(*) > 1 OR bool_or(value <> new_channel)
)
SELECT r.* FROM r JOIN moved USING (connector_id, period, start, new_channel);--> statement-breakpoint
DELETE FROM totals_period_visitors u USING ga4_channel_periods g
WHERE u.connector_id = g.connector_id AND u.kind = 'channel' AND u.period = g.period
  AND u.start = g.start AND u.value = g.value AND u.value2 = g.value2;--> statement-breakpoint
INSERT INTO totals_period_visitors (connector_id, kind, period, start, value, value2, page_key, visitors)
SELECT connector_id, 'channel', period, start, new_channel, '', NULL,
  CASE WHEN count(*) = 1 THEN max(visitors) END
FROM ga4_channel_periods
GROUP BY connector_id, period, start, new_channel;--> statement-breakpoint
-- The counting copy rewrites the months that changed (the worker's next refresh).
INSERT INTO analytics_dirty (connector_id, kind, part)
SELECT DISTINCT connector_id, 'totals_breakdowns', to_char(date, 'YYYY-MM') FROM ga4_channel_rows
UNION
SELECT DISTINCT connector_id, 'totals_period_visitors', to_char(start, 'YYYY-MM') FROM ga4_channel_periods
ON CONFLICT (connector_id, kind, part) DO UPDATE SET marked_at = now();--> statement-breakpoint
DROP TABLE "ga4_channel_rows";--> statement-breakpoint
DROP TABLE "ga4_channel_periods";--> statement-breakpoint
DROP TABLE "ga4_channel_map";
