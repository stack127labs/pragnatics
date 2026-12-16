-- Performance indexes for hot analytics, search, site-reader, sync, and GitHub queries.
CREATE INDEX IF NOT EXISTS "visits_connector_id_idx" ON "visits" ("connector_id", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "visits_visitor_ended_idx" ON "visits" ("visitor_id", "ended_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "visitors_connector_id_idx" ON "visitors" ("connector_id", "id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sync_runs_connector_started_desc_idx" ON "sync_runs" ("connector_id", "started_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sync_runs_connector_finished_ok_idx" ON "sync_runs" ("connector_id", "finished_at" DESC) WHERE status IN ('success', 'partial');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pageviews_connector_time_human_idx" ON "pageviews" ("connector_id", "viewed_at" DESC) WHERE NOT is_bot;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "events_connector_time_human_idx" ON "events" ("connector_id", "occurred_at" DESC) WHERE NOT is_bot;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_pages_sitemap_idx" ON "site_pages" ("project_id", "page_key") WHERE in_sitemap;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_pages_due_read_idx" ON "site_pages" ("project_id", "in_sitemap", "read_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_pages_sitemaps_gin_idx" ON "site_pages" USING GIN ("sitemaps");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bing_backlinks_page_key_idx" ON "bing_backlinks" ("connector_id", "page_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bing_pages_page_key_week_idx" ON "bing_pages" ("connector_id", "page_key", "week");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bing_positions_page_key_idx" ON "bing_positions" ("connector_id", "page_key", "term", "week");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bing_sitemaps_day_idx" ON "bing_sitemaps" ("connector_id", "day");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gsc_sitemaps_day_idx" ON "gsc_sitemaps" ("connector_id", "day");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bing_site_issues_day_idx" ON "bing_site_issues" ("connector_id", "day");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "gsc_url_inspection_latest_idx" ON "gsc_url_inspection" ("connector_id", "page", "day" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bing_url_info_latest_idx" ON "bing_url_info" ("connector_id", "page", "day" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_release_assets_release_idx" ON "github_release_assets" ("connector_id", "release_id", "asset_id", "day" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_issues_state_pr_idx" ON "github_issues" ("connector_id", "state", "is_pull_request");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_issues_created_idx" ON "github_issues" ("connector_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_issues_closed_idx" ON "github_issues" ("connector_id", "closed_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_issues_merged_idx" ON "github_issues" ("connector_id", "merged_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_discussions_created_idx" ON "github_discussions" ("connector_id", "created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_discussions_updated_idx" ON "github_discussions" ("connector_id", "updated_at");
