-- Shared sources and one primary analytics source (docs/trace-primary-analytics.md).
-- Hand-ordered: the data steps need connectors.project_id and secret_encrypted,
-- so those are dropped last. Run with the worker stopped, after a full backup.

-- 1. Connectors get their source key and the page rules of their project.
ALTER TABLE "connectors" ADD COLUMN "source_key" text;--> statement-breakpoint
ALTER TABLE "connectors" ADD COLUMN "hostnames" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "connectors" ADD COLUMN "lowercase_paths" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "connectors" ADD COLUMN "query_allowlist" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
-- The same keys as sourceKey() in packages/db/src/sources.ts.
UPDATE "connectors" c SET
	"source_key" = CASE c."type"
		WHEN 'umami' THEN lower(regexp_replace(btrim(c."config"->>'baseUrl'), '/+$', '')) || '|' || lower(btrim(c."config"->>'websiteId'))
		WHEN 'bing' THEN c."config"->>'siteUrl'
		WHEN 'github' THEN c."config"->>'repoId'
	END,
	"hostnames" = p."hostnames",
	"lowercase_paths" = p."lowercase_paths",
	"query_allowlist" = p."query_allowlist"
FROM "projects" p WHERE p."id" = c."project_id";--> statement-breakpoint
DO $$
DECLARE
	problem text;
BEGIN
	SELECT string_agg(format('%s "%s" (%s)', "type", "name", "id"), ', ') INTO problem
	FROM "connectors" WHERE "source_key" IS NULL OR "source_key" = '';
	IF problem IS NOT NULL THEN
		RAISE EXCEPTION 'Trace cannot work out the source of these connectors: %. Fix their settings, then migrate again.', problem;
	END IF;
	SELECT string_agg(format('%s source %s is used by connectors %s', "type", "source_key", ids), '; ') INTO problem
	FROM (
		SELECT "type", "source_key", string_agg(format('"%s" (%s)', "name", "id"), ', ' ORDER BY "created_at") AS ids
		FROM "connectors" GROUP BY "type", "source_key" HAVING count(*) > 1
	) shared;
	IF problem IS NOT NULL THEN
		RAISE EXCEPTION 'Two connectors share one source: %. This migration does not merge connectors. Delete one of them (and its data), then migrate again.', problem;
	END IF;
END $$;--> statement-breakpoint
ALTER TABLE "connectors" ALTER COLUMN "source_key" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "connectors_source_unique" ON "connectors" USING btree ("type","source_key");--> statement-breakpoint

-- 2. Links between projects and connectors. Each website project's analytics
-- source (today at most one Umami connector) becomes its primary.
CREATE TABLE "project_connectors" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_connectors_pkey" PRIMARY KEY("project_id","connector_id")
);
--> statement-breakpoint
ALTER TABLE "project_connectors" ADD CONSTRAINT "project_connectors_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_connectors" ADD CONSTRAINT "project_connectors_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "project_connectors" ("project_id", "connector_id", "is_primary", "created_at")
SELECT c."project_id", c."id",
	p."type" = 'website' AND c."type" IN ('umami', 'trace') AND row_number() OVER (
		PARTITION BY c."project_id", c."type" IN ('umami', 'trace') ORDER BY c."created_at", c."id"
	) = 1,
	c."created_at"
FROM "connectors" c JOIN "projects" p ON p."id" = c."project_id";--> statement-breakpoint
CREATE INDEX "project_connectors_connector_idx" ON "project_connectors" USING btree ("connector_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_connectors_one_primary" ON "project_connectors" USING btree ("project_id") WHERE is_primary;--> statement-breakpoint

-- 3. Keys, one per project that added the connector.
CREATE TABLE "connector_credentials" (
	"connector_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"secret_encrypted" text NOT NULL,
	"last_ok_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connector_credentials_pkey" PRIMARY KEY("connector_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "connector_credentials" ADD CONSTRAINT "connector_credentials_link_fk" FOREIGN KEY ("project_id","connector_id") REFERENCES "public"."project_connectors"("project_id","connector_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "connector_credentials" ("connector_id", "project_id", "secret_encrypted", "created_at")
SELECT "id", "project_id", "secret_encrypted", "created_at" FROM "connectors"
WHERE "secret_encrypted" IS NOT NULL;--> statement-breakpoint

-- 4. The counting copy is laid out by connector now and is rebuilt in full
-- (docs/trace-analytics.md), so the old per-project marks are not needed.
DELETE FROM "analytics_dirty";--> statement-breakpoint
ALTER TABLE "analytics_dirty" DROP CONSTRAINT "analytics_dirty_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "analytics_dirty" DROP CONSTRAINT "analytics_dirty_pkey";
--> statement-breakpoint
ALTER TABLE "analytics_dirty" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "analytics_dirty" ADD COLUMN "connector_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "analytics_dirty" ADD CONSTRAINT "analytics_dirty_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "analytics_dirty" ADD CONSTRAINT "analytics_dirty_pkey" PRIMARY KEY("connector_id","kind","part");--> statement-breakpoint

-- 5. Data tables lose project_id: a project's data is the data of its linked
-- connectors. Keys and indexes that started with project_id move to
-- connector_id, unless a connector index with the same leading columns
-- exists already (pageviews and events by time, visitors). Event properties
-- belong to their event, so their project index goes without a replacement.
-- Partitioned tables (pageviews, events, event_properties) change on the parent.
DROP INDEX "connectors_project_idx";--> statement-breakpoint
DROP INDEX "event_properties_project_key_idx";--> statement-breakpoint
DROP INDEX "events_project_time_idx";--> statement-breakpoint
DROP INDEX "events_project_name_idx";--> statement-breakpoint
DROP INDEX "pageviews_project_time_idx";--> statement-breakpoint
DROP INDEX "visitors_project_idx";--> statement-breakpoint
DROP INDEX "visits_project_started_idx";--> statement-breakpoint
CREATE INDEX "events_connector_name_idx" ON "events" USING btree ("connector_id","name","occurred_at");--> statement-breakpoint
CREATE INDEX "visits_connector_started_idx" ON "visits" USING btree ("connector_id","started_at");--> statement-breakpoint
ALTER TABLE "visitors" DROP CONSTRAINT "visitors_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "visits" DROP CONSTRAINT "visits_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "pageviews" DROP CONSTRAINT "pageviews_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "events" DROP CONSTRAINT "events_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "event_properties" DROP CONSTRAINT "event_properties_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_backlinks" DROP CONSTRAINT "bing_backlinks_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_crawl_daily" DROP CONSTRAINT "bing_crawl_daily_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_daily" DROP CONSTRAINT "bing_daily_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_page_terms" DROP CONSTRAINT "bing_page_terms_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_pages" DROP CONSTRAINT "bing_pages_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_positions" DROP CONSTRAINT "bing_positions_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_site_issues" DROP CONSTRAINT "bing_site_issues_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_sitemaps" DROP CONSTRAINT "bing_sitemaps_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_term_daily" DROP CONSTRAINT "bing_term_daily_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_terms" DROP CONSTRAINT "bing_terms_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "bing_url_info" DROP CONSTRAINT "bing_url_info_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_commits" DROP CONSTRAINT "github_commits_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_contributors" DROP CONSTRAINT "github_contributors_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_discussions" DROP CONSTRAINT "github_discussions_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_forks" DROP CONSTRAINT "github_forks_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_issues" DROP CONSTRAINT "github_issues_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_languages" DROP CONSTRAINT "github_languages_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_popular" DROP CONSTRAINT "github_popular_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_release_assets" DROP CONSTRAINT "github_release_assets_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_releases" DROP CONSTRAINT "github_releases_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_repo_daily" DROP CONSTRAINT "github_repo_daily_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_runs" DROP CONSTRAINT "github_runs_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_stars" DROP CONSTRAINT "github_stars_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "github_traffic" DROP CONSTRAINT "github_traffic_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "visitors" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "visits" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "pageviews" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "events" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "event_properties" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_backlinks" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_crawl_daily" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_daily" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_page_terms" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_pages" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_positions" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_site_issues" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_sitemaps" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_term_daily" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_terms" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "bing_url_info" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_commits" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_contributors" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_discussions" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_forks" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_issues" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_languages" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_popular" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_release_assets" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_releases" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_repo_daily" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_runs" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_stars" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "github_traffic" DROP COLUMN "project_id";--> statement-breakpoint

-- 6. What moved off connectors and projects.
ALTER TABLE "connectors" DROP CONSTRAINT "connectors_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "connectors" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "connectors" DROP COLUMN "secret_encrypted";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "hostnames";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "lowercase_paths";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "query_allowlist";
