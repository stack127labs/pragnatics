-- GA4's own visits (sessions) next to its visitors for exact ranges
-- (docs/trace-ga4.md, section 11): asked in the same question as the users,
-- so a page group's visits are exact on totals days. A nullable column with
-- no default changes only the table's description (no rewrite, a brief
-- lock). Rows kept before it have no visits and are asked again when read.
ALTER TABLE "totals_range_visitors" ADD COLUMN "visits" integer;
