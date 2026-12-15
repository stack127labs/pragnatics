-- Mark bot hits collected by Pragnatics' own tag so the tag can always
-- collect all hits, hide bots by default, and show bot traffic combined
-- when the bot filter setting is turned off.
ALTER TABLE "visitors" ADD COLUMN "is_bot" boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE "visits" ADD COLUMN "is_bot" boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE "pageviews" ADD COLUMN "is_bot" boolean NOT NULL DEFAULT false;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "is_bot" boolean NOT NULL DEFAULT false;
