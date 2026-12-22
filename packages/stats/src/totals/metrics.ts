import type { TotalsNumber } from "@pragnatics/analytics";
import type { DateRange } from "../range.ts";
import type { Breakdown } from "./breakdowns.ts";
import { TOTALS_NOTES } from "./notes.ts";
import type { Totals } from "./question.ts";
import type { Sums } from "./sums.ts";
import { type Bounds, periodOf } from "./visitors.ts";

export interface TotalsMetrics {
  /** The connector's own visitors when exact, else null (see visitorsAtLeast and visitorsAtMost). */
  visitors: number | null;
  visitorsAtLeast?: number;
  /** Null when some day's visitors are unknown. */
  visitorsAtMost?: number | null;
  /** Null when rows of several pages (or events) were added (TOTALS_NOTES.split): see visitsAtLeast and visitsAtMost. */
  visits: number | null;
  visitsAtLeast?: number;
  visitsAtMost?: number | null;
  pageviews: number | null;
  pagesPerVisit: number | null;
  bounceRate: number | null;
  avgVisitDuration: number | null;
  events: number | null;
  engagedVisits: number | null;
  engagementRate: number | null;
  newVisitors: number | null;
  keyEvents: number | null;
  revenue: number | null;
}

const NONE: Bounds = { atLeast: 0, atMost: 0 };

/**
 * Overview numbers of a period whose page reports are not copied yet
 * (pagesNotIn): every number from the days unknown, not 0, but the
 * connector's own visitors and visits of the period asked (askedVisitors).
 * Visitors (and new visitors) the connector stored for the period's exact
 * week or month (`stored`, periodVisitors) are not from the days: kept. The
 * answer's note and change are lateMarks' (stats.ts), which keeps these as
 * they are.
 */
export const pagesBlanked = new WeakSet<object>();

/**
 * Chart steps' numbers GA4 itself counted for exactly that step, by name
 * (visitors, newVisitors, visits): stored for the step's exact week or month
 * (periodVisitors), or asked (askedSteps). Not summed from the days, so a
 * step whose page reports aren't copied yet keeps them (lateSteps,
 * stats.ts), as blankOf does.
 */
export const countedSteps = new WeakMap<object, Set<string>>();

/** Marks `names` of a step's numbers as GA4's own count of the step (countedSteps). */
export function ga4Counted(m: object, ...names: string[]) {
  const set = countedSteps.get(m) ?? new Set<string>();
  for (const n of names) set.add(n);
  countedSteps.set(m, set);
}

export function blankOf(m: TotalsMetrics, stored: Bounds | undefined): TotalsMetrics {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(m))
    if (!/(AtLeast|AtMost)$/.test(k)) out[k] = typeof v === "number" ? null : v;
  if (stored && stored.atLeast === stored.atMost) {
    out.visitors = m.visitors;
    if (typeof stored.newVisitors === "number") out.newVisitors = m.newVisitors;
  }
  const blank = out as unknown as TotalsMetrics;
  pagesBlanked.add(blank);
  return blank;
}

/**
 * Breakdowns whose new visitors cannot be added up from saved days: a visitor
 * first seen on one day who comes back to another page (or by another
 * traffic source) on a later day is new in the raw answers of a range
 * holding both days, but in no saved day's row. Places and technology belong
 * to the visitor, so their days add up.
 */
const NEW_BY_DAY_ONLY = new Set(["page", "entry_page", "traffic", "page_split"]);

/**
 * Whether new visitors of [start, end) are unknown from a breakdown's saved
 * days (NEW_BY_DAY_ONLY): days raw data retention saved, a range that is
 * not one day, and no stored week or month answers it.
 */
export const newUnknown = (t: Totals, b: Breakdown, range: DateRange) =>
  !!t.keptFrom &&
  b.kind !== null &&
  NEW_BY_DAY_ONLY.has(b.kind) &&
  range.start < t.keptFrom &&
  periodOf(range.start, range.end) !== "day";

const NEW_NOTE =
  "newVisitors is null here: on days raw data retention saved, a page's (or traffic source's) new visitors are kept for each day, stored week and calendar month, and a visitor first seen on one day who comes back on a later day is not in the later day's new visitors, so other ranges cannot add them up.";

/** The note on new visitors that are unknown, once. */
export function newNote(m: { notes: string[] }, list: TotalsMetrics[], unknown: boolean[]) {
  if (list.some((x, i) => unknown[i] && x.newVisitors === null) && !m.notes.includes(NEW_NOTE))
    m.notes.splice(Math.max(m.notes.indexOf(TOTALS_NOTES.untrusted), 0), 0, NEW_NOTE);
}

export function metricsOf(
  s: Sums | undefined,
  has: Set<TotalsNumber>,
  visitors?: Bounds,
  /** The days' new visitors do not add up for this range (newUnknown). */
  newOpen = false,
): TotalsMetrics {
  // No rows: nothing happened (0). A row with null: some day lacks the number (null).
  const value = (n: TotalsNumber, v: number | null | undefined) =>
    has.has(n) ? (s ? (v ?? null) : 0) : null;
  // Rows of several pages (or events) together: a visit can be in two of them.
  const split = Boolean(s?.split);
  const shared = (n: TotalsNumber, v: number | null | undefined) => (split ? null : value(n, v));
  const visits = shared("visits", s?.visits);
  const pageviews = value("pageviews", s?.pageviews);
  const engaged = shared("engaged_visits", s?.engaged);
  const duration = shared("visit_seconds", s?.duration);
  const bounds = visitors ?? (s ? { atLeast: s.atLeast ?? 0, atMost: s.atMost } : NONE);
  const rate = (n: number) => (visits ? Math.round((n / visits) * 1000) / 10 : null);
  const out: TotalsMetrics = {
    visitors: has.has("visitors") && bounds.atLeast === bounds.atMost ? bounds.atLeast : null,
    visits,
    pageviews,
    pagesPerVisit:
      visits && pageviews !== null ? Math.round((pageviews / visits) * 100) / 100 : null,
    bounceRate: engaged !== null && visits ? rate(visits - engaged) : null,
    avgVisitDuration: visits && duration !== null ? Math.round(duration / visits) : null,
    events: value("events", s?.events),
    engagedVisits: engaged,
    engagementRate: engaged !== null && visits ? rate(engaged) : null,
    // A stored period's own new visitors first; else the days added up
    // (none when no day had a visitor).
    newVisitors:
      typeof visitors?.newVisitors === "number" && has.has("new_visitors") && !split
        ? visitors.newVisitors
        : newOpen && s && s.atMost !== 0
          ? null
          : shared("new_visitors", s?.newVisitors),
    keyEvents: value("key_events", s?.keyEvents),
    revenue: value("revenue", s?.revenue),
  };
  if (split && has.has("visits")) {
    out.visitsAtLeast = s?.visitsAtLeast ?? 0;
    out.visitsAtMost = s?.visits ?? null;
  }
  if (has.has("visitors") && out.visitors === null) {
    out.visitorsAtLeast = bounds.atLeast;
    out.visitorsAtMost = bounds.atMost;
  }
  return out;
}

/** % change for each number, one decimal; null when either side has none. */
export function change(current: TotalsMetrics, previous: TotalsMetrics) {
  const out: Record<string, number | null> = {};
  for (const [name, a] of Object.entries(current)) {
    if (name.endsWith("AtLeast") || name.endsWith("AtMost")) continue;
    const b = (previous as unknown as Record<string, unknown>)[name];
    out[name] =
      typeof a !== "number" || typeof b !== "number" || !b
        ? null
        : Math.round(((a - b) / b) * 1000) / 10;
  }
  return out;
}
