// The page group dashboard's plain rules (routes/groups/dashboard.tsx): the
// group filter the page always adds and never shows as a chip, the "Share of
// site" tile, the Pages card's "no views" line, the "How visits reach" bar,
// the search engines' index bars, and the Revenue card's numbers. No React
// here, so it is easy to test.
//
// Contract: docs/api.md, "Page groups" (`…/groups/GROUP/pages?noViews=1`,
// `…/groups/GROUP/reach`, `…/groups/GROUP/health`) and the stats, Search
// Console, Bing and ad answers filtered with `group=ID`.

import { type AdsNumbers, money } from "./ads-page.ts";
import {
  type AnalyticsSearch,
  type CompareKey,
  filtersOf,
  fullNumber,
  type OverTimeAnswer,
  type OverviewAnswer,
  type PageFilter,
  PREPARING,
  withFilters,
} from "./analytics.ts";
import type { SparkPoint } from "./cards.ts";
import type { BarPart } from "./crawl.ts";
import type { GroupPage } from "./page-groups.ts";
import {
  type Chip,
  IN_PROGRESS,
  type QuickGlanceMetric,
  type SeriesPoint,
  tileChip,
} from "./quick-glance.ts";

// ---------------------------------------------------------------------------
// The group filter
// ---------------------------------------------------------------------------

/**
 * The filters the person set (the chips): everything in the address but a
 * group filter. This page is one group, so a group filter in the address (a
 * link from the Analytics page) is left out and never shown.
 */
export const pageFiltersOf = (s: AnalyticsSearch): PageFilter[] =>
  filtersOf(s).filter((f) => f.field !== "group");

/** The address as the stats calls see it: the person's filters and this group. */
export const groupSearch = (s: AnalyticsSearch, groupId: string): AnalyticsSearch =>
  withFilters(s, [...pageFiltersOf(s), { field: "group", values: [groupId] }]);

/** The site as the stats calls see it: the person's filters, no group. */
export const siteSearch = (s: AnalyticsSearch): AnalyticsSearch => withFilters(s, pageFiltersOf(s));

/** Adds the group filter to a Search Console, Bing or ad network query. Null stays null. */
export function withGroup(p: URLSearchParams | null, groupId: string): URLSearchParams | null {
  if (!p) return null;
  const next = new URLSearchParams(p);
  next.append("filter", `group=${groupId}`);
  return next;
}

/** The range of a stats query (`range`, or `from` and `to`), for the group's own routes. */
export function rangeParams(p: URLSearchParams | null): URLSearchParams | null {
  if (!p) return null;
  const next = new URLSearchParams();
  for (const k of ["connector", "range", "from", "to"]) {
    const v = p.get(k);
    if (v) next.set(k, v);
  }
  return next;
}

// ---------------------------------------------------------------------------
// Share of site
// ---------------------------------------------------------------------------

export const SHARE_ID = "share";

/** A share (0 to 100) as the tile writes it: "9.7%", "<0.1%", "0%". */
export function shareText(share: number | null): string | null {
  if (share === null) return null;
  if (share === 0) return "0%";
  if (share < 0.05) return "<0.1%";
  return `${share.toFixed(1)}%`;
}

/** The group's pageviews as a percent of the site's. Null without both, or with a site of 0. */
export function shareOf(group: number | null | undefined, site: number | null | undefined) {
  if (typeof group !== "number" || typeof site !== "number" || site <= 0) return null;
  return Math.min(100, (group / site) * 100);
}

/** "0.4 pt", "−1.2 pt": a share's change in points. */
const pointsText = (d: number) => `${Math.abs(d).toFixed(1)} pt`;

/**
 * The "Share of site" tile: the group's pageviews as a share of the site's
 * (the same range and filters, without the group), and over time point by
 * point. The change is in points, from the numbers shown.
 */
export function shareMetric(
  group: OverviewAnswer | undefined,
  site: OverviewAnswer | undefined,
  groupTime: OverTimeAnswer | undefined,
  siteTime: OverTimeAnswer | undefined,
  compare: CompareKey,
): QuickGlanceMetric {
  // Until the site's overview comes, the tile is there with "—" (no tile moves in).
  const now = group && site ? shareOf(group.current.pageviews, site.current.pageviews) : null;
  const earlierOn = compare !== "none" && !!group?.previous && !!site?.previous;
  const was = earlierOn ? shareOf(group.previous?.pageviews, site.previous?.pageviews) : null;
  const shownNow = now === null ? null : Number(now.toFixed(1));
  const shownWas = was === null ? null : Number(was.toFixed(1));
  const change = shownNow !== null && shownWas !== null ? shownNow - shownWas : null;

  // The site's points by time: the two answers have the same steps.
  const siteAt = new Map((siteTime?.points ?? []).map((p) => [p.time, p]));
  // A step still going on for either answer: its share can still change.
  const current: SeriesPoint[] = (groupTime?.points ?? []).map((p) => {
    const value = shareOf(p.current.pageviews, siteAt.get(p.time)?.current.pageviews);
    const fresh = (p.incomplete || siteAt.get(p.time)?.incomplete) && value !== null;
    return { time: p.time, value, ...(fresh ? { fresh: true } : {}) };
  });
  const earlierSeries: SeriesPoint[] =
    compare === "none"
      ? []
      : (groupTime?.points ?? []).map((p) => ({
          time: p.previousTime ?? p.time,
          value: shareOf(p.previous?.pageviews, siteAt.get(p.time)?.previous?.pageviews),
        }));
  const format = (v: number) => shareText(v) ?? "—";
  return {
    id: SHARE_ID,
    label: "Share of site",
    sub: "pageviews",
    value: shareText(now),
    earlier: earlierOn ? (shareText(was) ?? "—") : null,
    change,
    changeLabel: change === null ? undefined : pointsText(change),
    better: "up",
    current,
    earlierSeries,
    freshLabel: IN_PROGRESS,
    formatValue: format,
    formatAxis: (v) => `${Math.round(v * 10) / 10}%`,
  };
}

/**
 * The Traffic section's "Share of site" line (from shareMetric): the share,
 * its change in points with the earlier share only when both are known
 * (never "vs —"), and the share over time for a small line.
 */
export function shareLine(m: QuickGlanceMetric): {
  value: string;
  chip: Chip | null;
  earlier: string | null;
  spark: SparkPoint[];
} {
  const known = m.value !== null && m.earlier !== null && m.earlier !== "—" ? m.earlier : null;
  const chip = known ? tileChip({ ...m, earlier: known }) : null;
  return {
    value: m.value ?? "—",
    chip,
    earlier: chip ? known : null,
    spark: m.current.map((p) => ({ value: p.value, ...(p.fresh ? { fresh: true } : {}) })),
  };
}

// ---------------------------------------------------------------------------
// Pages with no views
// ---------------------------------------------------------------------------

/** `GET …/groups/GROUP/pages?noViews=1`: the group's pages with no views in the range. */
export interface NoViewsAnswer {
  group: { id: string; name: string };
  /** Pages with no views in the range (with this search). */
  total: number;
  /** Every page in the group. */
  pages: GroupPage[];
  more: boolean;
  /** Every page of the group, when the answer gives it. */
  groupPages?: number;
  meta: { notes: string[] };
}

/**
 * The Pages card's last line: "36 of 398 pages had no views in this period".
 * Null while either count is unknown or the group has no pages.
 */
export function noViewsText(none: number | null | undefined, all: number | null | undefined) {
  if (typeof none !== "number" || typeof all !== "number" || all <= 0) return null;
  if (none === 0) return "Every page in this group had views in this period.";
  return `${fullNumber(none)} of ${fullNumber(all)} ${all === 1 ? "page" : "pages"} had no views in this period`;
}

// ---------------------------------------------------------------------------
// How visits reach the group
// ---------------------------------------------------------------------------

/** `GET …/groups/GROUP/reach`: the group's visits by where they started. */
export interface ReachAnswer {
  group: { id: string; name: string };
  /** Visits with a pageview of the group; null when totals days are in the range. */
  visits: number | null;
  /** Of those, visits whose entry page is in the group (null: not known). */
  startedInGroup: number | null;
  /** Of those, visits that entered on another page (null on totals days). */
  cameFromOther: number | null;
  exact: boolean;
  /** startedInGroup is a lowest number (some entry pages were pooled). */
  startedAtLeast?: boolean;
  /** The counting copy is still being built: nothing is known yet. */
  notReady?: boolean;
  /** `counted`: the instants the numbers read, first to last (ISO, [from, to)). */
  meta: { notes: string[]; counted?: { from: string; to: string } | null };
}

const REACH_COLOR = { here: "hsl(var(--brand-default))", other: "var(--chart-2)" };

/**
 * The bar's two parts: visits that started on a page of the group, and visits
 * that came from other pages. When either can't be counted (totals days keep
 * no visit paths) there is no bar: no parts, and the card says why.
 */
export function reachParts(a: ReachAnswer | undefined, groupName: string): BarPart[] {
  if (!a || a.startedInGroup === null || a.cameFromOther === null) return [];
  const total = a.startedInGroup + a.cameFromOther;
  if (total === 0) return [];
  return [
    {
      id: "here",
      label: `Started on a ${groupName} page`,
      count: a.startedInGroup,
      share: a.startedInGroup / total,
      color: REACH_COLOR.here,
    },
    {
      id: "other",
      label: "Came from other pages",
      count: a.cameFromOther,
      share: a.cameFromOther / total,
      color: REACH_COLOR.other,
    },
  ];
}

/**
 * The card's line instead of the bar, with its reason for the ⓘ: numbers
 * still being prepared, no visits, or no way to count where visits started
 * ("At least 1,204 visits started on a page of this group.", why: "Visits
 * that started on other pages can't be counted for these dates.").
 */
export function reachEmpty(a: ReachAnswer | undefined): { text: string; why: string | null } {
  if (a?.notReady) return { text: PREPARING, why: null };
  if (a && (a.startedInGroup === null || a.cameFromOther === null)) {
    if (a.startedInGroup !== null)
      return {
        text: `${a.startedAtLeast ? "At least " : ""}${fullNumber(a.startedInGroup)} ${a.startedInGroup === 1 ? "visit" : "visits"} started on a page of this group.`,
        why: "Visits that started on other pages can't be counted for these dates.",
      };
    return { text: "Where these visits started can't be counted for these dates.", why: null };
  }
  return { text: "No visits to this group in this range.", why: null };
}

/** Under the bar when its numbers leave some hours of the range out (exact false). */
export const reachNote = (a: ReachAnswer | undefined, parts: number): string | null =>
  a && parts > 0 && !a.exact ? "These numbers cover only the hours with data in this range." : null;

/** "6,120 visits" on the title's right. */
export const visitsText = (n: number | null | undefined) =>
  typeof n === "number" ? `${fullNumber(n)} ${n === 1 ? "visit" : "visits"}` : undefined;

// ---------------------------------------------------------------------------
// What the search engines know of the group's pages
// ---------------------------------------------------------------------------

/** `GET …/groups/GROUP/health`. */
export interface HealthAnswer {
  group: { id: string; name: string };
  pages: { total: number; bySource: Record<string, number> };
  views: { withViews: number; withoutViews: number } | null;
  /** Null without Search Console. */
  google: {
    indexed: number;
    notIndexed: number;
    notInspected: number;
    byStatus?: Record<string, number>;
    asOf: string | null;
  } | null;
  /** Null without Bing. `inResults` and `crawled` overlap; `neither` is the rest. */
  bing: {
    inResults: number;
    crawled: number;
    neither: number;
    weeks?: { from: string | null; to: string | null; count: number };
  } | null;
  /**
   * Pragnatics' own site reader: each page's answer when it was last read.
   * Null when it hasn't read any of the group's pages.
   */
  site?: {
    ok: number;
    redirects: number;
    notFound: number;
    errors: number;
    blocked: number;
    notRead: number;
  } | null;
  meta: { notes: string[] };
}

const share = (n: number, total: number) => (total > 0 ? n / total : null);

/**
 * The site check's bar (Pragnatics' own reads of the group's pages): what
 * each page answered when last read. The problems only when there are some,
 * so a healthy group reads as two plain lines; no parts before any read.
 */
export function siteParts(h: HealthAnswer | undefined): BarPart[] {
  const site = h?.site;
  if (!site) return [];
  const total =
    site.ok + site.redirects + site.notFound + site.errors + site.blocked + site.notRead;
  if (total === 0) return [];
  const part = (id: string, label: string, count: number, color: string, sub?: string) => ({
    id,
    label,
    ...(sub ? { sub } : {}),
    count,
    share: share(count, total),
    color,
  });
  return [
    part("ok", "Opens fine", site.ok, "hsl(var(--brand-default))"),
    site.redirects > 0 && part("redirects", "Redirects", site.redirects, "var(--chart-2)"),
    site.notFound > 0 &&
      part("not_found", "Not found", site.notFound, "var(--chart-status-warning)", "404 or 410"),
    site.errors > 0 &&
      part(
        "errors",
        "Errors",
        site.errors,
        "var(--chart-status-destructive)",
        "5xx, other 4xx, or failed read",
      ),
    site.blocked > 0 &&
      part("blocked", "Blocked", site.blocked, "var(--chart-4)", "robots.txt asks not to read it"),
    part(
      "not_read",
      "Not read yet",
      site.notRead,
      "var(--chart-muted)",
      "Pragnatics reads pages a few at a time",
    ),
  ].filter((p): p is BarPart => !!p);
}

/**
 * Google's bar: Indexed, then Google's own answer for each inspected page
 * that isn't indexed (Redirects, Not indexed, Unknown to Google, Other; each
 * only when some page has it), then Not inspected. They add up to the
 * group's pages. An older answer without `byStatus` shows one "Not indexed"
 * part for all of those. No parts for a group with no pages.
 */
export function googleParts(h: HealthAnswer | undefined): BarPart[] {
  const g = h?.google;
  if (!g) return [];
  const total = g.indexed + g.notIndexed + g.notInspected;
  if (total === 0) return [];
  const part = (id: string, label: string, count: number, color: string, sub?: string) => ({
    id,
    label,
    ...(sub ? { sub } : {}),
    count,
    share: share(count, total),
    color,
  });
  const indexed = part("indexed", "Indexed", g.indexed, "hsl(var(--brand-default))");
  const notInspected = part(
    "not_inspected",
    "Not inspected",
    g.notInspected,
    "var(--chart-muted)",
    "Pragnatics inspects some pages each week",
  );
  const by = g.byStatus;
  if (!by)
    return [
      indexed,
      part(
        "not_indexed",
        "Not indexed",
        g.notIndexed,
        "var(--chart-status-warning)",
        "inspected; redirects, not indexed or unknown to Google",
      ),
      notInspected,
    ];
  const redirect = by.redirect ?? 0;
  const notIndexed = by.not_indexed ?? 0;
  const unknown = by.unknown ?? 0;
  const other = by.other ?? 0;
  // Counts that don't split (none of Google's answers kept): the whole as Not indexed.
  const unsplit = redirect + notIndexed + unknown + other === 0 && g.notIndexed > 0;
  return [
    indexed,
    redirect > 0 &&
      part(
        "redirect",
        "Redirects",
        redirect,
        "var(--chart-2)",
        "Google follows them to another address",
      ),
    (notIndexed > 0 || unsplit) &&
      part(
        "not_indexed",
        "Not indexed",
        unsplit ? g.notIndexed : notIndexed,
        "var(--chart-status-warning)",
        "Google knows them and left them out",
      ),
    unknown > 0 &&
      part(
        "unknown",
        "Unknown to Google",
        unknown,
        "var(--chart-4)",
        "Google has never seen these addresses",
      ),
    other > 0 && part("other", "Other", other, "var(--chart-muted-fill)", "Google gave no state"),
    notInspected,
  ].filter((p): p is BarPart => !!p);
}

/**
 * Bing's bar, in parts that don't overlap (Bing has no index status per
 * page, so nothing here says "indexed"): in Bing's results (its weekly top
 * 100 pages), crawled but not in those results, and neither. "In results"
 * and "crawled" overlap in the answer, so the middle part is the pages in
 * either list less the ones in results.
 */
export function bingParts(h: HealthAnswer | undefined): BarPart[] {
  const b = h?.bing;
  if (!b) return [];
  const total = (h?.pages.total ?? 0) || b.inResults + b.crawled + b.neither;
  if (total === 0) return [];
  const either = Math.max(0, total - b.neither);
  const crawledOnly = Math.max(0, either - b.inResults);
  return [
    {
      id: "in_results",
      label: "In Bing results",
      // No whole Friday-to-Thursday week in the range: 0 here means "not known".
      sub:
        b.weeks?.count === 0
          ? "needs a range with a full Friday–Thursday week"
          : "in Bing's top 100 pages in a week of the range",
      count: b.inResults,
      share: share(b.inResults, total),
      color: "hsl(var(--brand-default))",
    },
    {
      id: "crawled",
      label: "Crawled, not in top results",
      sub: "Bing gave a crawl date",
      count: crawledOnly,
      share: share(crawledOnly, total),
      color: "var(--chart-2)",
    },
    {
      id: "neither",
      label: "No word from Bing",
      sub: "Bing reports on its top pages only",
      count: b.neither,
      share: share(b.neither, total),
      color: "var(--chart-muted)",
    },
  ];
}

// ---------------------------------------------------------------------------
// Revenue
// ---------------------------------------------------------------------------

/**
 * Revenue per 1,000 views for the card's top line: per 1,000 of the site's
 * own pageviews when known (Pragnatics RPM), else the networks' own.
 */
export function rpmOf(n: Pick<AdsNumbers, "pragnaticsRpm" | "rpm"> | null | undefined) {
  if (!n) return null;
  return n.pragnaticsRpm ?? n.rpm ?? null;
}

/** The Revenue card's top line: total revenue and revenue per 1,000 views, written. */
export function revenueLine(n: AdsNumbers | null | undefined, currency: string | null) {
  return {
    total: n ? money(n.revenue, currency) : null,
    rpm: money(rpmOf(n), currency),
  };
}

// ---------------------------------------------------------------------------
// Search engines
// ---------------------------------------------------------------------------

export type Engine = "google" | "bing";

/** The engines whose tab the Search card offers: only the connected ones, Google first. */
export function enginesOf(types: readonly string[]): Engine[] {
  const out: Engine[] = [];
  if (types.includes("gsc")) out.push("google");
  if (types.includes("bing")) out.push("bing");
  return out;
}

export const ENGINE_NAME: Record<Engine, string> = { google: "Google", bing: "Bing" };

/** One search query (Search Console) or search term (Bing) of the group's pages. */
export interface QueryRow {
  name: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
  atLeast?: boolean;
}

type RawQuery = Partial<QueryRow> & { query?: string; term?: string; value?: string };

/**
 * The rows of `gsc/queries` (`queries`) or `bing/terms` (`terms`), whichever
 * the answer has, as one shape. Rows without a name are left out.
 */
export function queryRows(a: Record<string, unknown> | undefined): QueryRow[] {
  const raw = (a?.queries ?? a?.terms ?? a?.rows ?? []) as RawQuery[];
  return raw.flatMap((r) => {
    const name = r.query ?? r.term ?? r.value ?? r.name;
    if (!name) return [];
    return [
      {
        name,
        clicks: r.clicks ?? 0,
        impressions: r.impressions ?? 0,
        ctr: r.ctr ?? null,
        position: r.position ?? null,
        ...(r.atLeast ? { atLeast: true } : {}),
      },
    ];
  });
}

/**
 * Why revenue can't be added up across the project's ad networks (their
 * currencies differ), from the networks' currencies; null when it can.
 */
export function currenciesNote(currencies: (string | null)[]): string | null {
  const known = [...new Set(currencies.filter((c): c is string => !!c))];
  return known.length > 1
    ? `The ad networks use different currencies (${known.join(", ")}), so their revenue can't be added up.`
    : null;
}
