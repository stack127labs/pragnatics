-- Each person's own order of the projects they can see (PUT
-- /api/projects/order, docs/trace-api.md). Projects without a row follow
-- in the default order (by name).
CREATE TABLE "project_order" (
	"user_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "project_order_pkey" PRIMARY KEY("user_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "project_order" ADD CONSTRAINT "project_order_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_order" ADD CONSTRAINT "project_order_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
