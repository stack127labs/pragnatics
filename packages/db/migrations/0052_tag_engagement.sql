-- Visible time of Pragnatics' tag's engagement pings (engagement-only events),
-- in ms. Null for every other event. Visit time counts it.
ALTER TABLE "events" ADD COLUMN "engagement_ms" integer;--> statement-breakpoint
-- NOT VALID: the column is new, so every stored row is null and passes; this
-- skips a scan of every events partition under an exclusive lock. New and
-- changed rows are checked as usual. The DB allows up to 24 h (86,400,000 ms)
-- as a schema upper bound; the tag server currently caps each ping at 30 min
-- (TAG_LIMITS.engagedMs = 1,800,000 ms).
ALTER TABLE "events" ADD CONSTRAINT "events_engagement_ms_check" CHECK ("engagement_ms" is null or ("engagement_ms" > 0 and "engagement_ms" <= 86400000)) NOT VALID;
