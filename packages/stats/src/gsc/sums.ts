// How Search Console rows are summed and rounded, and the part of the site totals that query rows leave out (hidden queries, Google's row limit).
import { sql } from "drizzle-orm";
import type { Db } from "./question.ts";
import type { Resolved } from "./resolve.ts";

export const ctr = (clicks: number, impressions: number) =>
  impressions > 0 ? Math.round((clicks / impressions) * 10_000) / 10_000 : null;
export const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
/** A page URL's host, lowercase, www. left out (gsc_pages.page is Google's full URL). */
export const HOST = sql.raw(
  "regexp_replace(lower(substring(page from '^[A-Za-z][A-Za-z0-9+.-]*://([^/?#:]+)')), '^www\\.', '')",
);
/** Average position weighted by impressions. */
export const POSITION = sql.raw(
  "sum(position * impressions) / nullif(sum(impressions) filter (where position is not null), 0)",
);
export const SUMS = sql`sum(clicks)::int as clicks, sum(impressions)::int as impressions, ${POSITION} as position`;

export type Numbers = { clicks: number; impressions: number; position: number | null };
export const shaped = <T extends Numbers>(r: T) => ({
  ...r,
  ctr: ctr(r.clicks, r.impressions),
  position: round(r.position),
});

export type Part = { clicks: number; impressions: number };

/**
 * The part of the site totals missing from query rows, split in two: on days
 * whose query rows are complete it is hidden (anonymized) queries; on days
 * where Google's row limit cut the query rows it is unknown: hidden queries
 * and queries past the limit together, which Google does not tell apart.
 */
export const MISSING_SQL = (s: string) => sql`
  sum(${sql.raw(s)}hidden_clicks) filter (where not coalesce('query' = any(${sql.raw(s)}row_cap), false))::int as hc,
  sum(${sql.raw(s)}hidden_impressions) filter (where not coalesce('query' = any(${sql.raw(s)}row_cap), false))::int as hi,
  sum(${sql.raw(s)}hidden_clicks) filter (where 'query' = any(${sql.raw(s)}row_cap))::int as uc,
  sum(${sql.raw(s)}hidden_impressions) filter (where 'query' = any(${sql.raw(s)}row_cap))::int as ui,
  count(${sql.raw(s)}hidden_clicks) filter (where 'query' = any(${sql.raw(s)}row_cap))::int as ud`;
export type MissingRow = {
  hc: number | null;
  hi: number | null;
  uc: number | null;
  ui: number | null;
  ud: number | null;
};

/** The missing part as `hidden` and `unknown` (null when the type has no queries, or no such days). */
export function missingParts(t: MissingRow | undefined): {
  hidden: Part | null;
  unknown: (Part & { days: number }) | null;
} {
  const unknown = t?.uc == null ? null : { clicks: t.uc, impressions: t.ui ?? 0, days: t.ud ?? 0 };
  const hidden = t?.hc == null && !unknown ? null : { clicks: t?.hc ?? 0, impressions: t?.hi ?? 0 };
  return { hidden, unknown };
}

/** The site totals of the range and the part of them missing from query rows. */
export async function rangeTotals(
  db: Db,
  r: Resolved,
): Promise<{
  totals: ReturnType<typeof shaped<Numbers>>;
  hidden: Part | null;
  unknown: (Part & { days: number }) | null;
}> {
  const [t] = await db.execute<Numbers & MissingRow>(sql`
    select coalesce(sum(d.clicks), 0)::int as clicks, coalesce(sum(d.impressions), 0)::int as impressions,
      sum(d.position * d.impressions) / nullif(sum(d.impressions) filter (where d.position is not null), 0)
        as position,
      ${MISSING_SQL("s.")}
    from gsc_daily d left join gsc_day_state s on s.connector_id = d.connector_id
      and s.search_type = d.search_type and s.date = d.date
    where ${r.where("d.")} and d.date between ${r.from} and ${r.to}`);
  const totals = shaped({
    clicks: t?.clicks ?? 0,
    impressions: t?.impressions ?? 0,
    position: t?.position ?? null,
  });
  return { totals, ...missingParts(t) };
}

export const hiddenNote = (
  totals: { clicks: number; impressions: number },
  hidden: Part | null,
  unknown: (Part & { days: number }) | null = null,
) =>
  hidden
    ? `Google hides rare searches (anonymized queries): query rows leave them out, the totals include them. In this range ${hidden.clicks} of ${totals.clicks} clicks and ${hidden.impressions} of ${totals.impressions} impressions came from hidden queries${
        unknown
          ? `. On ${unknown.days} day(s) Google's row limit cut the query rows, so another ${unknown.clicks} clicks and ${unknown.impressions} impressions are unknown (row limit): hidden queries and queries past the limit together, which Google does not tell apart (unknown in the answer)`
          : ""
      }.`
    : "This search type has no queries in Google's data.";
