-- Pragnatics' own tag (connector type trace, docs/trace-script-tracker.md):
-- the salt of each connector's current salt period (visitor IDs), and hit
-- counts per hour, kept and dropped by reason, for the tag's status. Two new
-- empty tables: no rewrite, nothing locked for long.
CREATE TABLE "tag_hit_counts" (
	"connector_id" uuid NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"kept" integer DEFAULT 0 NOT NULL,
	"bots" integer DEFAULT 0 NOT NULL,
	"domains" integer DEFAULT 0 NOT NULL,
	"opt_out" integer DEFAULT 0 NOT NULL,
	"rate_limited" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "tag_hit_counts_pkey" PRIMARY KEY("connector_id","hour")
);
--> statement-breakpoint
CREATE TABLE "tag_salts" (
	"connector_id" uuid NOT NULL,
	"period" text NOT NULL,
	"salt" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tag_salts_pkey" PRIMARY KEY("connector_id","period")
);
--> statement-breakpoint
ALTER TABLE "tag_hit_counts" ADD CONSTRAINT "tag_hit_counts_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tag_salts" ADD CONSTRAINT "tag_salts_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;