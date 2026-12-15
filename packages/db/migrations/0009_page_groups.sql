CREATE TABLE "page_group_pages" (
	"group_id" uuid NOT NULL,
	"page_key" text NOT NULL,
	"source" text NOT NULL,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_group_pages_pkey" PRIMARY KEY("group_id","page_key","source"),
	CONSTRAINT "page_group_pages_source_check" CHECK (source in ('manual', 'import', 'sitemap', 'breadcrumb', 'redirect'))
);
--> statement-breakpoint
CREATE TABLE "page_group_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"group_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_group_rules_unique" UNIQUE("group_id","kind","value"),
	CONSTRAINT "page_group_rules_kind_check" CHECK (kind in ('starts_with', 'ends_with', 'contains', 'sitemap'))
);
--> statement-breakpoint
CREATE TABLE "page_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"breadcrumb_level" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "page_groups_project_name_unique" UNIQUE("project_id","name")
);
--> statement-breakpoint
ALTER TABLE "page_group_pages" ADD CONSTRAINT "page_group_pages_group_id_page_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."page_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_group_rules" ADD CONSTRAINT "page_group_rules_group_id_page_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."page_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "page_groups" ADD CONSTRAINT "page_groups_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;