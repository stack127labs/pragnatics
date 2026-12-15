CREATE TABLE "connectors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"type" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secret_encrypted" text,
	"visit_definition" text,
	"salt_period" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connectors_status_check" CHECK (status in ('active', 'paused', 'error')),
	CONSTRAINT "connectors_visit_definition_check" CHECK (visit_definition is null or visit_definition in ('source', 'inactivity_30m')),
	CONSTRAINT "connectors_salt_period_check" CHECK (salt_period is null or salt_period in ('day', 'week', 'month', 'fixed'))
);
--> statement-breakpoint
CREATE TABLE "event_properties" (
	"id" bigint GENERATED ALWAYS AS IDENTITY (sequence name "event_properties_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_id" bigint NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"project_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value_type" text NOT NULL,
	"text_value" text,
	"number_value" numeric,
	"boolean_value" boolean,
	"date_value" timestamp with time zone,
	CONSTRAINT "event_properties_pkey" PRIMARY KEY("id","occurred_at"),
	CONSTRAINT "event_properties_event_key_unique" UNIQUE("event_id","occurred_at","key"),
	CONSTRAINT "event_properties_value_type_check" CHECK (value_type in ('text', 'number', 'boolean', 'date', 'list')),
	CONSTRAINT "event_properties_value_check" CHECK ((
        (value_type in ('text', 'list') and text_value is not null and number_value is null and boolean_value is null and date_value is null)
        or (value_type = 'number' and number_value is not null and text_value is null and boolean_value is null and date_value is null)
        or (value_type = 'boolean' and boolean_value is not null and text_value is null and number_value is null and date_value is null)
        or (value_type = 'date' and date_value is not null and text_value is null and number_value is null and boolean_value is null)
      ))
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigint GENERATED ALWAYS AS IDENTITY (sequence name "events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone NOT NULL,
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"visit_id" bigint NOT NULL,
	"visitor_id" bigint NOT NULL,
	"source_event_id" text NOT NULL,
	"name" text NOT NULL,
	"hostname" text,
	"url_path" text,
	"page_key" text,
	CONSTRAINT "events_pkey" PRIMARY KEY("id","occurred_at"),
	CONSTRAINT "events_source_unique" UNIQUE("connector_id","source_event_id","occurred_at")
) PARTITION BY RANGE ("occurred_at");
--> statement-breakpoint
CREATE TABLE "pageviews" (
	"id" bigint GENERATED ALWAYS AS IDENTITY (sequence name "pageviews_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"viewed_at" timestamp with time zone NOT NULL,
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"visit_id" bigint NOT NULL,
	"visitor_id" bigint NOT NULL,
	"source_pageview_id" text NOT NULL,
	"hostname" text,
	"url_path" text NOT NULL,
	"url_query" text,
	"page_key" text NOT NULL,
	"page_title" text,
	"referrer_domain" text,
	"referrer_path" text,
	CONSTRAINT "pageviews_pkey" PRIMARY KEY("id","viewed_at"),
	CONSTRAINT "pageviews_source_unique" UNIQUE("connector_id","source_pageview_id","viewed_at")
) PARTITION BY RANGE ("viewed_at");
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'website' NOT NULL,
	"time_zone" text DEFAULT 'UTC' NOT NULL,
	"hostnames" text[] DEFAULT '{}'::text[] NOT NULL,
	"lowercase_paths" boolean DEFAULT true NOT NULL,
	"query_allowlist" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_kind_check" CHECK (kind in ('website', 'app', 'repo', 'other'))
);
--> statement-breakpoint
CREATE TABLE "visitors" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "visitors_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"source_visitor_id" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "visitors_source_unique" UNIQUE("connector_id","source_visitor_id")
);
--> statement-breakpoint
CREATE TABLE "visits" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "visits_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"project_id" uuid NOT NULL,
	"connector_id" uuid NOT NULL,
	"visitor_id" bigint NOT NULL,
	"source_visit_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"device" text,
	"browser" text,
	"os" text,
	"screen" text,
	"language" text,
	"country" text,
	"region" text,
	"city" text,
	"referrer_domain" text,
	"referrer_path" text,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_content" text,
	"utm_term" text,
	"click_id_type" text,
	"entry_page_key" text,
	"exit_page_key" text,
	"pageview_count" integer DEFAULT 0 NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"duration_seconds" integer DEFAULT 0 NOT NULL,
	"is_bounce" boolean DEFAULT false NOT NULL,
	"channel" text,
	"summary_updated_at" timestamp with time zone,
	CONSTRAINT "visits_source_unique" UNIQUE("connector_id","source_visit_id")
);
--> statement-breakpoint
ALTER TABLE "connectors" ADD CONSTRAINT "connectors_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_properties" ADD CONSTRAINT "event_properties_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_properties" ADD CONSTRAINT "event_properties_event_fk" FOREIGN KEY ("event_id","occurred_at") REFERENCES "public"."events"("id","occurred_at") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_visitor_id_visitors_id_fk" FOREIGN KEY ("visitor_id") REFERENCES "public"."visitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pageviews" ADD CONSTRAINT "pageviews_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pageviews" ADD CONSTRAINT "pageviews_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pageviews" ADD CONSTRAINT "pageviews_visit_id_visits_id_fk" FOREIGN KEY ("visit_id") REFERENCES "public"."visits"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pageviews" ADD CONSTRAINT "pageviews_visitor_id_visitors_id_fk" FOREIGN KEY ("visitor_id") REFERENCES "public"."visitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visitors" ADD CONSTRAINT "visitors_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visitors" ADD CONSTRAINT "visitors_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_connector_id_connectors_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connectors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visits" ADD CONSTRAINT "visits_visitor_id_visitors_id_fk" FOREIGN KEY ("visitor_id") REFERENCES "public"."visitors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "connectors_project_idx" ON "connectors" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "event_properties_project_key_idx" ON "event_properties" USING btree ("project_id","key","occurred_at");--> statement-breakpoint
CREATE INDEX "events_project_time_idx" ON "events" USING btree ("project_id","occurred_at");--> statement-breakpoint
CREATE INDEX "events_project_name_idx" ON "events" USING btree ("project_id","name","occurred_at");--> statement-breakpoint
CREATE INDEX "events_visit_idx" ON "events" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "pageviews_project_time_idx" ON "pageviews" USING btree ("project_id","viewed_at","visitor_id");--> statement-breakpoint
CREATE INDEX "pageviews_project_page_idx" ON "pageviews" USING btree ("project_id","page_key","viewed_at");--> statement-breakpoint
CREATE INDEX "pageviews_visit_idx" ON "pageviews" USING btree ("visit_id");--> statement-breakpoint
CREATE INDEX "visitors_project_idx" ON "visitors" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "visits_project_started_idx" ON "visits" USING btree ("project_id","started_at");--> statement-breakpoint
CREATE INDEX "visits_visitor_idx" ON "visits" USING btree ("visitor_id");
--> statement-breakpoint
-- Hand-written (Drizzle cannot express partitions). Creates the monthly
-- partitions of every partitioned raw table ("pageviews", "events",
-- "event_properties") that cover from_ts .. to_ts (inclusive months), in UTC.
-- Partitions are named like pageviews_y2026m11. Safe to call repeatedly.
-- Returns how many partitions were created.
CREATE FUNCTION "trace_ensure_partitions"(from_ts timestamptz, to_ts timestamptz)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  parent text;
  month_start timestamp;
  last_month timestamp := date_trunc('month', to_ts AT TIME ZONE 'UTC');
  part_name text;
  created integer := 0;
BEGIN
  IF from_ts > to_ts THEN
    RAISE EXCEPTION 'from_ts (%) is after to_ts (%)', from_ts, to_ts;
  END IF;
  FOREACH parent IN ARRAY ARRAY['pageviews', 'events', 'event_properties'] LOOP
    month_start := date_trunc('month', from_ts AT TIME ZONE 'UTC');
    WHILE month_start <= last_month LOOP
      part_name := parent || '_' || to_char(month_start, '"y"YYYY"m"MM');
      IF to_regclass(format('public.%I', part_name)) IS NULL THEN
        EXECUTE format(
          'CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
          part_name,
          parent,
          to_char(month_start, 'YYYY-MM-DD') || ' 00:00:00+00',
          to_char(month_start + interval '1 month', 'YYYY-MM-DD') || ' 00:00:00+00'
        );
        created := created + 1;
      END IF;
      month_start := month_start + interval '1 month';
    END LOOP;
  END LOOP;
  RETURN created;
END;
$$;
--> statement-breakpoint
SELECT "trace_ensure_partitions"(now(), now() + interval '1 month');
