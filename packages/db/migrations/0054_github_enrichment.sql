-- Store repo creation date and license, issue/PR comments and reactions,
-- and weekly code frequency (lines added/removed) for GitHub repos.
ALTER TABLE "github_repo_daily" ADD COLUMN "repo_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_repo_daily" ADD COLUMN "license" text;--> statement-breakpoint
ALTER TABLE "github_issues" ADD COLUMN "comments" integer;--> statement-breakpoint
ALTER TABLE "github_issues" ADD COLUMN "reactions" integer;--> statement-breakpoint
CREATE TABLE "github_code_frequency" (
	"connector_id" uuid NOT NULL,
	"week" date NOT NULL,
	"additions" integer DEFAULT 0 NOT NULL,
	"deletions" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "github_code_frequency_pkey" PRIMARY KEY("connector_id","week")
);--> statement-breakpoint
ALTER TABLE "github_code_frequency" ADD CONSTRAINT "github_code_frequency_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;
