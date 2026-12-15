-- The end-of-day check of ad page reads (docs/trace-ads.md, section 6):
-- no network keeps a day's page list still while it is read in parts, so
-- after the last part the sync checks the rows against facts read apart
-- from them (the network's row total, the day's revenue and impressions).
-- `pages_check` holds the check's bookkeeping while a read goes on; a day
-- that never passes is kept with `pages_incomplete` and read again later
-- (`pages_tries`, `pages_tried_at`). Existing days are left as they are.
ALTER TABLE "ad_day_state" ADD COLUMN "pages_check" jsonb;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "pages_incomplete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "pages_tries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ad_day_state" ADD COLUMN "pages_tried_at" timestamp with time zone;
