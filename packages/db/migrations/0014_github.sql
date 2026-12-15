CREATE TABLE "github_commits" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"sha" text NOT NULL,
	"committed_at" timestamp with time zone NOT NULL,
	"authored_at" timestamp with time zone,
	"author" text,
	CONSTRAINT "github_commits_pkey" PRIMARY KEY("connector_id","sha")
);
--> statement-breakpoint
CREATE TABLE "github_contributors" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"login" text NOT NULL,
	"day" date NOT NULL,
	"commits" integer NOT NULL,
	"gone" boolean DEFAULT false NOT NULL,
	CONSTRAINT "github_contributors_pkey" PRIMARY KEY("connector_id","login","day")
);
--> statement-breakpoint
CREATE TABLE "github_discussions" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"category" text,
	"author" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"answered_at" timestamp with time zone,
	"closed" boolean DEFAULT false NOT NULL,
	CONSTRAINT "github_discussions_pkey" PRIMARY KEY("connector_id","number")
);
--> statement-breakpoint
CREATE TABLE "github_forks" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"fork_id" bigint NOT NULL,
	"full_name" text NOT NULL,
	"owner" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "github_forks_pkey" PRIMARY KEY("connector_id","fork_id")
);
--> statement-breakpoint
CREATE TABLE "github_issues" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"is_pull_request" boolean NOT NULL,
	"title" text NOT NULL,
	"state" text NOT NULL,
	"state_reason" text,
	"author" text,
	"labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"merged_at" timestamp with time zone,
	CONSTRAINT "github_issues_pkey" PRIMARY KEY("connector_id","number")
);
--> statement-breakpoint
CREATE TABLE "github_languages" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"day" date NOT NULL,
	"bytes" jsonb NOT NULL,
	CONSTRAINT "github_languages_pkey" PRIMARY KEY("connector_id","day")
);
--> statement-breakpoint
CREATE TABLE "github_popular" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"day" date NOT NULL,
	"item" text NOT NULL,
	"title" text,
	"count" integer NOT NULL,
	"uniques" integer NOT NULL,
	CONSTRAINT "github_popular_pkey" PRIMARY KEY("connector_id","kind","day","item"),
	CONSTRAINT "github_popular_kind_check" CHECK (kind in ('referrer', 'path'))
);
--> statement-breakpoint
CREATE TABLE "github_release_assets" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"asset_id" bigint NOT NULL,
	"day" date NOT NULL,
	"release_id" bigint NOT NULL,
	"name" text NOT NULL,
	"size" bigint NOT NULL,
	"downloads" integer NOT NULL,
	CONSTRAINT "github_release_assets_pkey" PRIMARY KEY("connector_id","asset_id","day")
);
--> statement-breakpoint
CREATE TABLE "github_releases" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"release_id" bigint NOT NULL,
	"tag" text NOT NULL,
	"name" text,
	"draft" boolean NOT NULL,
	"prerelease" boolean NOT NULL,
	"author" text,
	"created_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "github_releases_pkey" PRIMARY KEY("connector_id","release_id")
);
--> statement-breakpoint
CREATE TABLE "github_repo_daily" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"day" date NOT NULL,
	"full_name" text NOT NULL,
	"stars" integer NOT NULL,
	"forks" integer NOT NULL,
	"watchers" integer NOT NULL,
	"size" integer NOT NULL,
	"default_branch" text NOT NULL,
	"topics" text[] DEFAULT '{}'::text[] NOT NULL,
	"archived" boolean NOT NULL,
	"has_discussions" boolean NOT NULL,
	"pushed_at" timestamp with time zone,
	CONSTRAINT "github_repo_daily_pkey" PRIMARY KEY("connector_id","day")
);
--> statement-breakpoint
CREATE TABLE "github_runs" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"run_id" bigint NOT NULL,
	"workflow_id" bigint NOT NULL,
	"workflow" text,
	"event" text,
	"branch" text,
	"status" text,
	"conclusion" text,
	"attempt" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "github_runs_pkey" PRIMARY KEY("connector_id","run_id")
);
--> statement-breakpoint
CREATE TABLE "github_stars" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"login" text NOT NULL,
	"starred_at" timestamp with time zone NOT NULL,
	CONSTRAINT "github_stars_pkey" PRIMARY KEY("connector_id","login")
);
--> statement-breakpoint
CREATE TABLE "github_traffic" (
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"day" date NOT NULL,
	"views" integer DEFAULT 0 NOT NULL,
	"view_uniques" integer DEFAULT 0 NOT NULL,
	"clones" integer DEFAULT 0 NOT NULL,
	"clone_uniques" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "github_traffic_pkey" PRIMARY KEY("connector_id","day")
);
--> statement-breakpoint
ALTER TABLE "sync_rejects" DROP CONSTRAINT "sync_rejects_kind_check";--> statement-breakpoint
ALTER TABLE "sync_state" DROP CONSTRAINT "sync_state_stream_check";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "type" text DEFAULT 'website' NOT NULL;--> statement-breakpoint
ALTER TABLE "github_commits" ADD CONSTRAINT "github_commits_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_commits" ADD CONSTRAINT "github_commits_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_contributors" ADD CONSTRAINT "github_contributors_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_contributors" ADD CONSTRAINT "github_contributors_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_discussions" ADD CONSTRAINT "github_discussions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_discussions" ADD CONSTRAINT "github_discussions_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_forks" ADD CONSTRAINT "github_forks_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_forks" ADD CONSTRAINT "github_forks_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_issues" ADD CONSTRAINT "github_issues_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_issues" ADD CONSTRAINT "github_issues_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_languages" ADD CONSTRAINT "github_languages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_languages" ADD CONSTRAINT "github_languages_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_popular" ADD CONSTRAINT "github_popular_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_popular" ADD CONSTRAINT "github_popular_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_release_assets" ADD CONSTRAINT "github_release_assets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_release_assets" ADD CONSTRAINT "github_release_assets_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_releases" ADD CONSTRAINT "github_releases_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_releases" ADD CONSTRAINT "github_releases_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_repo_daily" ADD CONSTRAINT "github_repo_daily_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_repo_daily" ADD CONSTRAINT "github_repo_daily_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_runs" ADD CONSTRAINT "github_runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_runs" ADD CONSTRAINT "github_runs_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_stars" ADD CONSTRAINT "github_stars_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_stars" ADD CONSTRAINT "github_stars_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_traffic" ADD CONSTRAINT "github_traffic_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_traffic" ADD CONSTRAINT "github_traffic_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_commits_time_idx" ON "github_commits" USING btree ("connector_id","committed_at");--> statement-breakpoint
CREATE INDEX "github_forks_time_idx" ON "github_forks" USING btree ("connector_id","created_at");--> statement-breakpoint
CREATE INDEX "github_issues_updated_idx" ON "github_issues" USING btree ("connector_id","updated_at");--> statement-breakpoint
CREATE INDEX "github_runs_time_idx" ON "github_runs" USING btree ("connector_id","created_at");--> statement-breakpoint
CREATE INDEX "github_stars_time_idx" ON "github_stars" USING btree ("connector_id","starred_at");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_type_check" CHECK (type in ('website', 'github'));--> statement-breakpoint
ALTER TABLE "sync_rejects" ADD CONSTRAINT "sync_rejects_kind_check" CHECK (kind in ('pageview', 'event', 'properties', 'bing', 'github'));--> statement-breakpoint
ALTER TABLE "sync_state" ADD CONSTRAINT "sync_state_stream_check" CHECK (stream in ('data', 'properties', 'checks', 'bing_daily', 'bing_weekly', 'github_daily', 'github_history'));--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_kind_check";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "kind";