// Google's URL inspection answers as plain index statuses and attention groups, in TypeScript and in SQL.
import { sql } from "drizzle-orm";
import type { Db } from "./question.ts";

// ---------------------------------------------------------------------------
// URL inspection: plain statuses and the pages needing attention
// ---------------------------------------------------------------------------

/** Google's index state of a page, in plain words (from its verdict and coverage state). */
export const GSC_INDEX_STATUSES = {
  indexed: "Indexed",
  redirect: "Redirect",
  not_indexed: "Not indexed",
  unknown: "Unknown to Google",
  other: "No answer",
} as const;
export type GscIndexStatus = keyof typeof GSC_INDEX_STATUSES;

/** The groups of the "Pages needing attention" card. A page can be in more than one. */
export const GSC_ATTENTION = {
  not_indexed: "Not indexed",
  unknown: "Unknown to Google",
  canonical: "Canonical mismatch",
  fetch: "Fetch or robots.txt problem",
} as const;
export type GscAttention = keyof typeof GSC_ATTENTION;

export type GscInspectionState = {
  verdict: string | null;
  coverageState: string | null;
  robotsTxtState: string | null;
  pageFetchState: string | null;
  googleCanonical: string | null;
  userCanonical: string | null;
};

/**
 * The plain status: indexed (verdict PASS, or a coverage state starting
 * "Indexed" or "Submitted and indexed"), redirect ("Page with redirect"),
 * unknown ("URL is unknown to Google"), not indexed (any other state Google
 * gives: crawled or discovered but not indexed, noindex, 404, duplicates,
 * blocked, redirect errors, …) or other (Google gave no state).
 */
export function gscIndexStatus(r: Pick<GscInspectionState, "verdict" | "coverageState">) {
  const c = (r.coverageState ?? "").trim().toLowerCase();
  if (r.verdict === "PASS" || c.startsWith("indexed") || c.startsWith("submitted and indexed"))
    return "indexed" satisfies GscIndexStatus;
  if (c.includes("unknown to google")) return "unknown" satisfies GscIndexStatus;
  if (c === "page with redirect") return "redirect" satisfies GscIndexStatus;
  if (c || r.verdict === "FAIL") return "not_indexed" satisfies GscIndexStatus;
  return "other" satisfies GscIndexStatus;
}

/** Fetch states that are not a problem: fetched, or never fetched (an unknown page). */
const FETCH_FINE = new Set(["SUCCESSFUL", "PAGE_FETCH_STATE_UNSPECIFIED"]);

/** The attention groups a page is in. */
export function gscAttention(r: GscInspectionState): GscAttention[] {
  const status = gscIndexStatus(r);
  const out: GscAttention[] = [];
  if (status === "not_indexed") out.push("not_indexed");
  if (status === "unknown") out.push("unknown");
  if (r.googleCanonical && r.userCanonical && r.googleCanonical !== r.userCanonical)
    out.push("canonical");
  if ((r.pageFetchState && !FETCH_FINE.has(r.pageFetchState)) || r.robotsTxtState === "DISALLOWED")
    out.push("fetch");
  return out;
}

/** The characters JavaScript's trim takes off (white space and line ends), as a regex class. */
const JS_TRIMMED =
  "[\\t\\n\\v\\f\\r \\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]";

/** A coverage state as gscIndexStatus reads it: trimmed as JavaScript trims, lowercase (SQL). */
const COVERAGE = sql.raw(
  `lower(regexp_replace(coalesce(coverage_state, ''), '^${JS_TRIMMED}+|${JS_TRIMMED}+$', '', 'g'))`,
);

/** gscIndexStatus in SQL, on a gsc_url_inspection row. */
const STATUS_SQL = sql`(case
  when verdict = 'PASS' or ${COVERAGE} like 'indexed%' or ${COVERAGE} like 'submitted and indexed%'
    then 'indexed'
  when ${COVERAGE} like '%unknown to google%' then 'unknown'
  when ${COVERAGE} = 'page with redirect' then 'redirect'
  when ${COVERAGE} <> '' or verdict = 'FAIL' then 'not_indexed'
  else 'other' end)`;

/** gscAttention's canonical and fetch groups in SQL (the others are statuses). */
const CANONICAL_SQL = sql`(coalesce(google_canonical, '') <> '' and coalesce(user_canonical, '') <> ''
  and google_canonical <> user_canonical)`;
const FETCH_SQL = sql`((coalesce(page_fetch_state, '') <> ''
  and page_fetch_state not in (${sql.join(
    [...FETCH_FINE].map((f) => sql`${f}`),
    sql`, `,
  )})) or coalesce(robots_txt_state = 'DISALLOWED', false))`;

/**
 * Google's newest answer for every inspected URL of a connector, with its
 * plain status (`status`) and attention groups (`in_canonical`, `in_fetch`), as a
 * table to filter, count and page in the database: the inspection history
 * grows every week.
 */
export const latestSql = (connectorId: string) => sql`
  select *, ${STATUS_SQL} as status, ${CANONICAL_SQL} as in_canonical, ${FETCH_SQL} as in_fetch
  from (
    select distinct on (page) * from gsc_url_inspection
    where connector_id = ${connectorId} order by page, day desc
  ) l`;

/** The plain statuses from best to worst: a page key's best URL decides (gscPageKeyStatuses). */
const STATUS_RANK = ["indexed", "redirect", "not_indexed", "unknown", "other"] as const;

/**
 * Each inspected page key's plain status, from Google's newest answer per
 * URL of the connectors: the best of its URLs (indexed, then redirect,
 * not_indexed, unknown, other), and the newest day an answer of it changed.
 */
export async function gscPageKeyStatuses(db: Db, connectorIds: string[]) {
  if (!connectorIds.length) return [];
  const ids = sql.join(
    connectorIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rank = sql.raw(
    `(case status ${STATUS_RANK.map((st, i) => `when '${st}' then ${i}`).join(" ")} end)`,
  );
  return db.execute<{ pageKey: string; status: GscIndexStatus; day: string }>(sql`
    select page_key as "pageKey", (array_agg(status order by ${rank}))[1] as status,
      max(day)::text as day
    from (select *, ${STATUS_SQL} as status from (
      select distinct on (connector_id, page) * from gsc_url_inspection
      where connector_id in (${ids}) order by connector_id, page, day desc) l) x
    group by page_key`);
}
