-- Page addresses for every kind of site (docs/trace-website-analytics.md,
-- "Page addresses"): two page rules that can be set, the query string of
-- events, and a re-count of stored page keys.
--
-- - merge_slashes: /page and /page/ are one page (as before, so true).
-- - merge_hostnames: every hostname of a connector is one site. New
--   connectors keep hostnames after the first apart (false). A connector that
--   already lists two or more hostnames merged them, so it keeps merging
--   (true) and its keys don't change; its project settings can turn it off.
--   So does a connector with no hostnames whose stored pages are on more
--   than one hostname (pageviews, events, GA4 pages, Search Console, Bing
--   and ad network URLs; www., port and case aside): empty hostnames made
--   every hostname one site, and the hostnames filled in later must not
--   split them. The other website connectors of its projects too, so the
--   project keeps one set of rules (with one hostname or none, merging
--   changes no key).
-- - events.url_query: allowlisted query parameters go into events' page keys,
--   as for pageviews. Events stored before have none (a re-import adds it).
-- - page_keys_recount: every website connector re-counts its stored page keys
--   once with the new builder, which writes each path one way (/café and
--   /caf%C3%A9 are one page). Its project's empty hostnames are filled from
--   the service first. The worker does it in steps and can stop at any step.
ALTER TABLE "connectors" ADD COLUMN "merge_slashes" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "connectors" ADD COLUMN "merge_hostnames" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "connectors" ADD COLUMN "page_keys_recount" jsonb;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "url_query" text;--> statement-breakpoint
UPDATE "connectors" c SET "merge_hostnames" = true
WHERE (
	SELECT count(DISTINCT regexp_replace(regexp_replace(regexp_replace(lower(trim(h)), '\.$', ''), '^www\.', ''), ':\d+$', ''))
	FROM unnest(c."hostnames") AS h
	WHERE trim(h) <> ''
) > 1;--> statement-breakpoint
WITH "empty" AS (
	SELECT "id" FROM "connectors" WHERE "type" <> 'github' AND cardinality("hostnames") = 0
), "seen" AS (
	SELECT e."id", x."h" FROM "empty" e, LATERAL (
		SELECT "hostname" AS "h" FROM "pageviews" WHERE "connector_id" = e."id"
		UNION SELECT "hostname" FROM "events" WHERE "connector_id" = e."id"
		UNION SELECT substring("path" FROM '(?i)^https?://([^/?#]+)') FROM "totals_breakdowns"
			WHERE "connector_id" = e."id" AND "kind" = 'page'
		UNION SELECT substring("page" FROM '(?i)^https?://([^/?#]+)') FROM "gsc_pages" WHERE "connector_id" = e."id"
		UNION SELECT substring("page" FROM '(?i)^https?://([^/?#]+)') FROM "bing_pages" WHERE "connector_id" = e."id"
		UNION SELECT substring("page" FROM '(?i)^(?:https?:)?//([^/?#]+)') FROM "ad_pages" WHERE "connector_id" = e."id"
	) x
), "several" AS (
	SELECT "id" FROM "seen"
	WHERE nullif(trim("h"), '') IS NOT NULL
	GROUP BY "id"
	HAVING count(DISTINCT regexp_replace(regexp_replace(regexp_replace(regexp_replace(
		lower(trim("h")), '^.*@', ''), ':\d+$', ''), '\.+$', ''), '^www\.', '')) > 1
)
UPDATE "connectors" c SET "merge_hostnames" = true
WHERE c."type" <> 'github' AND (
	c."id" IN (SELECT "id" FROM "several")
	OR c."id" IN (
		SELECT o."connector_id" FROM "project_connectors" l
		JOIN "project_connectors" o ON o."project_id" = l."project_id"
		WHERE l."connector_id" IN (SELECT "id" FROM "several")
	)
);--> statement-breakpoint
UPDATE "connectors" SET "page_keys_recount" = jsonb_build_object(
	'requestedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
	'fillHostnames', cardinality("hostnames") = 0
)
WHERE "type" <> 'github';
