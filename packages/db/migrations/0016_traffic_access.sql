-- GitHub traffic is shown to a project only when its own token can read it
-- (docs/trace-primary-analytics.md, section 4).
ALTER TABLE "project_connectors" ADD COLUMN "traffic_access" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- Existing links keep the traffic they show today. No source is shared yet,
-- so a GitHub repo's key belongs to its one project: the link has traffic
-- access when that project has a key and the repo's latest daily sync could
-- read traffic. The next daily sync checks every key again.
UPDATE "project_connectors" l SET "traffic_access" = true
FROM "connectors" c
WHERE c."id" = l."connector_id" AND c."type" = 'github'
	AND EXISTS (
		SELECT 1 FROM "connector_credentials" k
		WHERE k."connector_id" = l."connector_id" AND k."project_id" = l."project_id")
	AND (
		SELECT NOT coalesce((r."stats"->'github'->>'noTrafficAccess')::boolean, false)
		FROM "sync_runs" r
		WHERE r."connector_id" = c."id" AND coalesce((r."stats"->'github'->>'daily')::boolean, false)
		ORDER BY r."started_at" DESC LIMIT 1);
