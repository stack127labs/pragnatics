-- Internal links left out (docs/trace-database.md, site_pages): how many of
-- a page's links to the site's own pages its last read found but didn't save
-- (an address too long to keep in an index, or past the most kept for one
-- page). Above 0, the site's internal links are not complete. A constant
-- default on a NOT NULL column is stored once in the catalog (Postgres 11+):
-- no table rewrite, only a short lock on a big site_pages.
ALTER TABLE "site_pages" ADD COLUMN "links_left_out" integer DEFAULT 0 NOT NULL;
