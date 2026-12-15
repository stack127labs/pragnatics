-- When a day's GA4 page report was copied up to (docs/trace-ga4.md, section
-- 12): day rows of totals_day_state with kind 'read:page' keep the instant
-- the copied rows hold the day's numbers up to. A nullable column without a
-- default changes only the catalog: no table rewrite, a short lock.
ALTER TABLE "totals_day_state" ADD COLUMN "in_until" timestamp with time zone;
