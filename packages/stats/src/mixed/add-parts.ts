// Adds up the parts' numbers; visitors and revenue in different currencies are never added.
import type { Meta } from "../stats.ts";

// ---------------------------------------------------------------------------
// Adding up parts
// ---------------------------------------------------------------------------

type Numbers = Partial<Record<string, unknown>>;

const ADDED = [
  "visits",
  "pageviews",
  "events",
  "engagedVisits",
  "newVisitors",
  "keyEvents",
  "revenue",
  "entries",
  "exits",
] as const;

export const sum = (a: unknown, b: unknown) =>
  typeof a === "number" && typeof b === "number" ? a + b : null;

/** The visitors of a part as at least and at most (null at most: unknown). */
export function bounds(n: Numbers | null): { lo: number; hi: number | null } {
  if (!n) return { lo: 0, hi: 0 };
  if (typeof n.visitors === "number") return { lo: n.visitors, hi: n.visitors };
  const lo = typeof n.visitorsAtLeast === "number" ? n.visitorsAtLeast : 0;
  const hi = typeof n.visitorsAtMost === "number" ? n.visitorsAtMost : null;
  return { lo, hi };
}

/**
 * A part's visits as at least and at most: exact, or a range when its rows of
 * several pages could count a visit twice (totals.ts, TOTALS_NOTES.split).
 * Null when the part has no visits at all.
 */
function visitBounds(n: Numbers): { lo: number; hi: number | null } | null {
  if (typeof n.visits === "number") return { lo: n.visits, hi: n.visits };
  if (typeof n.visitsAtLeast === "number")
    return { lo: n.visitsAtLeast, hi: typeof n.visitsAtMost === "number" ? n.visitsAtMost : null };
  return null;
}

/**
 * Two parts' numbers together. A part with no row for a value (null) had
 * none of it. Rates and averages are worked out again from the sums. Visits
 * that are a range in one part are a range together (at least and at most
 * added), and the numbers made from visits are then null.
 */
export function addParts<T extends object>(first: T | null, second: T | null): T {
  const a = first as Numbers | null;
  const b = second as Numbers | null;
  if (!a || !b) {
    return { ...(a ?? b ?? {}) } as T;
  }
  const out: Numbers = { ...b };
  for (const key of ADDED)
    if (key in a || key in b) out[key] = key in a && key in b ? sum(a[key], b[key]) : null;
  delete out.visitsAtLeast;
  delete out.visitsAtMost;
  const va = visitBounds(a);
  const vb = visitBounds(b);
  const ranged = "visitsAtLeast" in a || "visitsAtLeast" in b;
  if (ranged && va && vb) {
    out.visits = null;
    out.visitsAtLeast = va.lo + vb.lo;
    out.visitsAtMost = va.hi === null || vb.hi === null ? null : va.hi + vb.hi;
    for (const key of ["engagedVisits", "newVisitors"] as const) if (key in out) out[key] = null;
  }
  const x = bounds(a);
  const y = bounds(b);
  out.visitors = null;
  out.visitorsAtLeast = Math.max(x.lo, y.lo);
  out.visitorsAtMost = x.hi === null || y.hi === null ? null : x.hi + y.hi;
  const visits = typeof out.visits === "number" ? out.visits : null;
  const engaged = typeof out.engagedVisits === "number" ? out.engagedVisits : null;
  const rate = (n: number) => (visits ? Math.round((n / visits) * 1000) / 10 : null);
  if ("pagesPerVisit" in out)
    out.pagesPerVisit =
      visits && typeof out.pageviews === "number"
        ? Math.round((out.pageviews / visits) * 100) / 100
        : null;
  if ("bounceRate" in out)
    out.bounceRate = engaged !== null && visits ? rate(visits - engaged) : null;
  if ("engagementRate" in out)
    out.engagementRate = engaged !== null && visits ? rate(engaged) : null;
  if ("avgVisitDuration" in out) {
    const time = (n: Numbers) =>
      typeof n.avgVisitDuration === "number" && typeof n.visits === "number"
        ? n.avgVisitDuration * n.visits
        : null;
    const ta = time(a);
    const tb = time(b);
    out.avgVisitDuration =
      visits && ta !== null && tb !== null ? Math.round((ta + tb) / visits) : null;
  }
  if (ranged)
    for (const key of ["pagesPerVisit", "bounceRate", "engagementRate", "avgVisitDuration"])
      if (key in out) out[key] = null;
  return out as T;
}

/** The parts' numbers together, in part order. */
export const addAll = <T extends object>(list: T[]): T | null =>
  list.reduce<T | null>((acc, x) => (acc ? addParts(acc, x) : { ...x }), null);

/** The currencies of the parts' revenue; more than one means revenue is never added. */
export function currencies(metas: Meta[]) {
  return [
    ...new Set(
      metas
        .flatMap((m) => (m.currency ? [m.currency] : (m.pendingCurrencies ?? [])))
        .filter((c): c is string => Boolean(c)),
    ),
  ].sort();
}

/** The note when revenue in different currencies is left out. */
export const currencyNote = (list: string[]) =>
  `revenue is null: these days have revenue in ${list.join(" and ")}, and Pragnatics never adds different currencies.`;

/** Revenue left out when the parts' currencies differ. */
export const noRevenue = <T extends { revenue?: number | null }>(row: T, clash: boolean): T =>
  clash ? { ...row, revenue: null } : row;
