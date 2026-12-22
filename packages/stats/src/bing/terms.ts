// Bing search terms: the top terms list, one term's pages, and one term's positions on one page.
import { sql } from "drizzle-orm";
import { ctr, round } from "./numbers.ts";
import { BING_NOTES, type BingQuery, type Db } from "./question.ts";
import { resolve } from "./resolve.ts";
import { inWeeks } from "./weeks.ts";

// ---------------------------------------------------------------------------
// Search terms (top 100 per week)
// ---------------------------------------------------------------------------

export async function bingTerms(db: Db, q: BingQuery) {
  const filtered = (q.filters ?? []).length > 0;
  const { own, weeks, meta, limit, offset, whereOn } = await resolve(
    db,
    q,
    [
      filtered ? BING_NOTES.filteredTerms : BING_NOTES.top100,
      BING_NOTES.weeks,
      BING_NOTES.position,
    ],
    { combine: true, filters: true },
  );
  // Filtered: the matching pages' terms (bing_page_terms), summed: at least.
  const table = sql.raw(filtered ? "bing_page_terms" : "bing_terms");
  const rows = await db.execute<{
    term: string;
    clicks: number;
    impressions: number;
    position: number | null;
    weeks: number;
  }>(sql`
    select term, sum(clicks)::int as clicks, sum(impressions)::int as impressions,
      sum(position * impressions) / nullif(sum(impressions) filter (where position is not null), 0)
        as position,
      count(distinct week)::int as weeks
    from ${table} where ${own()} and ${inWeeks(weeks)}
      and ${whereOn(sql.raw(`${filtered ? "bing_page_terms" : "bing_terms"}.page_key`))}
    group by term order by clicks desc, impressions desc, term
    limit ${limit} offset ${offset}`);
  return {
    meta,
    terms: rows.map((r) => ({
      ...r,
      ctr: ctr(r.clicks, r.impressions),
      position: round(r.position),
      ...(filtered ? { atLeast: true, top100: false } : { top100: true }),
    })),
  };
}

/** One search term: its daily numbers, its weeks in the top 100, and its pages. */
export async function bingTerm(db: Db, q: BingQuery & { term: string }) {
  const { own, from, to, weeks, meta, limit } = await resolve(
    db,
    q,
    [BING_NOTES.termsForPages, BING_NOTES.weeks, BING_NOTES.position],
    { combine: true },
  );
  const days = await db.execute<{ day: string; clicks: number; impressions: number }>(sql`
    select day::text, sum(clicks)::int as clicks, sum(impressions)::int as impressions
    from bing_term_daily
    where ${own()} and term = ${q.term} and day between ${from} and ${to}
    group by day order by day`);
  const top100 = await db.execute<{
    week: string;
    clicks: number;
    impressions: number;
    position: number | null;
  }>(sql`
    select week::text, sum(clicks)::int as clicks, sum(impressions)::int as impressions,
      sum(position * impressions) / nullif(sum(impressions) filter (where position is not null), 0)
        as position
    from bing_terms
    where ${own()} and term = ${q.term} and ${inWeeks(weeks)}
    group by week order by week`);
  const pages = await db.execute<{
    page: string;
    pageKey: string;
    clicks: number;
    impressions: number;
    position: number | null;
  }>(sql`
    select page, min(page_key) as "pageKey", sum(clicks)::int as clicks,
      sum(impressions)::int as impressions,
      sum(position * impressions) / nullif(sum(impressions) filter (where position is not null), 0)
        as position
    from bing_page_terms
    where ${own()} and term = ${q.term} and ${inWeeks(weeks)}
    group by page order by clicks desc, impressions desc, page limit ${limit}`);
  return {
    meta,
    term: q.term,
    /** Days without a row had no Bing data (Bing leaves them out). */
    days: [...days],
    /** Weeks this term was in Bing's top 100. */
    top100Weeks: top100.map((w) => ({ ...w, position: round(w.position) })),
    pages: pages.map((p) => ({ ...p, position: round(p.position) })),
  };
}

// ---------------------------------------------------------------------------
// Position details for one term on one page
// ---------------------------------------------------------------------------

export async function bingPositions(db: Db, q: BingQuery & { page: string; term: string }) {
  const { own, weeks, meta } = await resolve(
    db,
    q,
    [
      BING_NOTES.termsForPages,
      BING_NOTES.weeks,
      "Clicks and impressions at each result position. Bing's API can show fewer weeks than its Position details screen.",
    ],
    { combine: true },
  );
  const where = sql`${own()} and term = ${q.term}
    and (page = ${q.page} or page_key = ${q.page}) and ${inWeeks(weeks)}`;
  const positions = await db.execute<{ position: number; clicks: number; impressions: number }>(
    sql`select position, sum(clicks)::int as clicks, sum(impressions)::int as impressions
      from bing_positions where ${where} group by position order by position`,
  );
  const rows = await db.execute(sql`
    select week::text, position, sum(clicks)::int as clicks, sum(impressions)::int as impressions
    from bing_positions where ${where}
    group by week, position order by week, position`);
  return { meta, page: q.page, term: q.term, positions: [...positions], weeks: [...rows] };
}
