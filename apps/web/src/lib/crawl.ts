// The Crawl tab's rules, for the Bing and the Search Console connector pages
// (routes/bing/crawl.tsx, routes/gsc/crawl.tsx, the shared parts in
// routes/search/crawl.tsx), kept apart so they can be tested: the API's
// answers, the crawl tiles, the HTTP codes and index statuses as stacked bar
// parts, the sitemap tables (one look for Bing, Google and both side by
// side), the pages needing attention and the quiet notes.
//
// Two kinds of numbers, never mixed up:
//   day counts   pages crawled, crawl errors, timeouts: that day's count, so
//                a period is compared by its average per day (Bing leaves out
//                some days, so two periods can have different day counts)
//   snapshots    in index, links in, HTTP codes, blocked by robots.txt,
//                sitemaps, URL inspection: what the engine holds on one day,
//                never added up over days
//
// Contract: docs/api.md, "The Crawl tab" (Bing and Search Console) and
// "Sitemaps, Bing and Google side by side".

import type { TableCell, TableRow } from "../components/dashboard/TableCard.tsx";
import { type CompareKey, fullNumber } from "./analytics.ts";
import type { AnalyticsSearch } from "./analytics-search.ts";
import type { BingMeta } from "./bing-page.ts";
import { dayLabel, spanLabel } from "./date-range.ts";
import { sitemapShown } from "./page-groups.ts";
import type { QuickGlanceMetric, SeriesPoint } from "./quick-glance.ts";
import { alignSeries, lastOf, readableDays } from "./search-numbers.ts";

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

/** The connector page's tabs. Overview is the default and stays out of the address. */
export type ConnectorView = "overview" | "crawl";

export const viewOf = (s: Pick<AnalyticsSearch, "view">): ConnectorView =>
  s.view === "crawl" ? "crawl" : "overview";

/** The address with this tab: `?view=crawl`, Overview left out. Everything else stays. */
export function withView<S extends AnalyticsSearch>(s: S, view: ConnectorView): S {
  const next = { ...s };
  if (view === "crawl") next.view = "crawl";
  else delete next.view;
  return next;
}

/** Why Search Console's Crawl tab greys the range controls. */
export const NOT_A_RANGE = "Crawl data is the newest check, not a range";

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** The UTC day of a time the API gives ("2026-11-30T11:45:00.000Z" → "2026-11-30"). */
export const isoDay = (iso: string) => iso.slice(0, 10);

/** "30 Nov" in `year`, "12 Feb 2025" in another year. */
export function shortDay(day: string, year: string): string {
  return day.slice(0, 4) === year ? spanLabel(day, day, { year: false }) : dayLabel(day);
}

/** "29 Nov 10:46" (UTC): when a search engine last read something. */
export function dayTime(iso: string, year: string): string {
  return `${shortDay(isoDay(iso), year)} ${iso.slice(11, 16)}`;
}

/** A time as a number for a list column (ms since 1970), or null. */
export const timeValue = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** A list column's date from `timeValue`: "30 Nov" (UTC) in `year`. */
export const timeDay = (year: string) => (ms: number) =>
  shortDay(new Date(ms).toISOString().slice(0, 10), year);

// ---------------------------------------------------------------------------
// Bing: the API's answers (packages/stats/src/bing.ts)
// ---------------------------------------------------------------------------

type DayCount = "crawled" | "crawlErrors" | "timeouts" | "dnsFailures" | "malware";

export interface BingCrawlTotals {
  /** Days Bing has a crawl row for. */
  days: number;
  /** Days in the period Bing left out. */
  missingDays: string[];
  /** Sums ÷ days, rounded to 0.1: compare these. */
  perDay: Record<DayCount, number>;
  sums: Record<DayCount, number>;
  /** One day's value (newestDay), never added up. */
  blockedByRobots: number;
  newestDay: string;
}

export interface BingCrawlDay {
  day: string;
  crawled: number;
  inIndex: number;
  linksIn: number;
  crawlErrors: number;
  code2xx: number;
  code301: number;
  code302: number;
  code4xx: number;
  code5xx: number;
  otherCodes: number;
  blockedByRobots: number;
  timeouts: number;
  dnsFailures: number;
  malware: number;
}

export interface SnapshotChange {
  first: number;
  newest: number;
  change: number;
}

export type HttpCode = "2xx" | "301" | "302" | "4xx" | "5xx" | "other";

export interface BingCrawlAnswer {
  meta: BingMeta;
  totals: BingCrawlTotals | null;
  previous?: BingCrawlTotals | null;
  index: {
    from: string;
    to: string;
    inIndex: SnapshotChange | null;
    linksIn: SnapshotChange | null;
  } | null;
  http: {
    day: string;
    total: number;
    codes: { code: HttpCode; count: number; share: number | null }[];
  } | null;
  days: BingCrawlDay[];
  previousDays?: BingCrawlDay[];
}

export interface BingCrawlPage {
  page: string;
  pageKey: string;
  linksIn: number | null;
  documentSize: number | null;
  discoveredAt: string | null;
  lastCrawledAt: string | null;
  /** Null: Bing didn't say (it gives 0). Never shown. */
  httpStatus: number | null;
  since: string;
}

export interface BingCrawlPagesAnswer {
  meta: BingMeta;
  lastCheckAt: string | null;
  total: number;
  more: boolean;
  pages: BingCrawlPage[];
}

export interface BingSitemap {
  url: string;
  day: string;
  type: string | null;
  status: string | null;
  urlCount: number | null;
  isIndex: boolean;
  submittedAt: string | null;
  lastCrawledAt: string | null;
  gone: boolean;
  goneOn: string | null;
  firstSeen: string;
  startDay: string | null;
  startCount: number | null;
  growth: number | null;
}

export interface BingSitemapsAnswer {
  meta: BingMeta;
  totals: {
    sitemaps: number;
    urls: number;
    indexUrls: number;
    notSuccess: number;
    removed: number;
  };
  sitemaps: BingSitemap[];
}

export type BingIssueKind =
  | "crawl_issue"
  | "blocked_url"
  | "deep_link_block"
  | "query_parameter"
  | "connected_page";

export interface BingIssuesAnswer {
  meta: BingMeta;
  counts: Record<BingIssueKind, number>;
  empty: boolean;
  /** As Bing gives it: `{CrawlRate: number[24], CrawlBoostAvailable, CrawlBoostEnabled}`. */
  crawlSettings: unknown;
  issues: { kind: string; item: string; day: string; data: unknown }[];
}

export interface BingBacklinksAnswer {
  meta: BingMeta;
  total: number;
  empty: boolean;
  backlinks: {
    page: string;
    pageKey: string;
    sourceUrl: string;
    anchorText: string | null;
    since: string;
  }[];
}

// ---------------------------------------------------------------------------
// Bing: crawl overview (Quick glance)
// ---------------------------------------------------------------------------

/** A per-day average: "45,819" from 100 up, "32.1" under. */
export const perDayText = (n: number) =>
  Math.abs(n) >= 100 ? fullNumber(Math.round(n)) : fullNumber(Math.round(n * 10) / 10);

/** The change in % between two per-day averages, from the numbers as shown. */
function change(now: number, was: number): number | null {
  const shown = (v: number) => (Math.abs(v) >= 100 ? Math.round(v) : Math.round(v * 10) / 10);
  const a = shown(now);
  const b = shown(was);
  return b === 0 ? null : ((a - b) / b) * 100;
}

const CRAWL_TILES: { id: DayCount; label: string; better: "up" | "down" }[] = [
  { id: "crawled", label: "Pages crawled", better: "up" },
  { id: "crawlErrors", label: "Crawl errors", better: "down" },
  { id: "timeouts", label: "Timeouts", better: "down" },
];

type CrawlSeriesKey = DayCount | "blockedByRobots";

function crawlSeries(a: BingCrawlAnswer, key: CrawlSeriesKey, compare: CompareKey) {
  const current: SeriesPoint[] = a.days.map((d) => ({ time: d.day, value: d[key] }));
  const prev = a.meta.previous;
  if (compare === "none" || !prev || !a.previousDays?.length) return { current, earlier: [] };
  const earlier: SeriesPoint[] = a.previousDays.map((d) => ({ time: d.day, value: d[key] }));
  // Lined up by place in each period, so a missing day doesn't shift the line.
  return alignSeries(current, a.meta.range.start, earlier, prev.start);
}

/**
 * The crawl overview's four tiles: pages crawled, crawl errors and timeouts
 * per day (averages over the days Bing has, compared with the period
 * before's averages), and blocked by robots.txt (one day's value: the
 * period's newest crawl day, against the period before's newest).
 */
export function crawlMetrics(a: BingCrawlAnswer, compare: CompareKey): QuickGlanceMetric[] {
  const now = a.totals;
  const was = compare === "none" ? null : (a.previous ?? null);
  const tiles = CRAWL_TILES.map((t): QuickGlanceMetric => {
    const s = crawlSeries(a, t.id, compare);
    return {
      id: t.id,
      label: t.label,
      sub: "a day",
      value: now ? perDayText(now.perDay[t.id]) : null,
      earlier: was ? perDayText(was.perDay[t.id]) : null,
      change: now && was ? change(now.perDay[t.id], was.perDay[t.id]) : null,
      better: t.better,
      current: s.current,
      earlierSeries: s.earlier,
      formatValue: fullNumber,
    };
  });
  const s = crawlSeries(a, "blockedByRobots", compare);
  const day = now ? spanLabel(now.newestDay, now.newestDay, { year: false }) : undefined;
  tiles.push({
    id: "blockedByRobots",
    label: "Blocked by robots.txt",
    sub: day ? `on ${day}` : undefined,
    value: now ? fullNumber(now.blockedByRobots) : null,
    earlier: was ? fullNumber(was.blockedByRobots) : null,
    change:
      now && was
        ? was.blockedByRobots === 0
          ? null
          : ((now.blockedByRobots - was.blockedByRobots) / was.blockedByRobots) * 100
        : null,
    better: "down",
    current: s.current,
    earlierSeries: s.earlier,
    formatValue: fullNumber,
  });
  return tiles;
}

/** "26 and 27 Oct 2026", "3, 4 and 9 Oct 2026": days as people say them. */
export function daysList(days: string[]): string {
  if (!days.length) return "";
  const labels = days.map((d, i) => {
    const next = days[i + 1];
    // The month (and year) only where it changes.
    if (next && next.slice(0, 7) === d.slice(0, 7)) return String(Number(d.slice(8)));
    return dayLabel(d);
  });
  if (labels.length === 1) return labels[0] as string;
  return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
}

/**
 * The quiet line over the crawl chart: which days are missing and why the
 * tiles compare averages ("Bing has no crawl numbers for 26 and 27 Oct 2026,
 * so the period before has 28 days. Changes compare averages per day."). The
 * snapshot tile is said too. Null when nothing is missing and blocked by
 * robots.txt isn't the selected tile.
 */
/**
 * The line instead of the crawl numbers when the range has days but Bing gave
 * no crawl numbers for any of them ("Bing has no crawl numbers for 4 Dec
 * 2026."), never dashes next to "vs". Null otherwise.
 */
export function noCrawlText(a: BingCrawlAnswer | undefined): string | null {
  if (!a || a.totals || a.meta.range.noData) return null;
  return `Bing has no crawl numbers for ${spanLabel(a.meta.range.start, lastOf(a.meta.range))}.`;
}

export function crawlNote(a: BingCrawlAnswer | undefined, compare: CompareKey, selected: string) {
  if (!a?.totals) return null;
  const parts: string[] = [];
  const lack = (t: BingCrawlTotals | null | undefined, which: string) =>
    t?.missingDays.length
      ? `Bing has no crawl numbers for ${daysList(t.missingDays)}, so ${which} has ${t.days} ${t.days === 1 ? "day" : "days"}.`
      : null;
  const own = lack(a.totals, "this period");
  const prev = a.meta.previous;
  // The period before has days, but Bing gave no crawl numbers for any of them.
  const none =
    compare !== "none" && prev && !prev.noData && a.previous === null
      ? `Bing has no crawl numbers for ${spanLabel(prev.start, lastOf(prev))}, so there is nothing to compare with.`
      : null;
  const was = compare === "none" || none ? null : lack(a.previous, "the period before");
  if (own) parts.push(own);
  if (none) parts.push(none);
  if (was) parts.push(was);
  if ((own && !none) || was) parts.push("Changes compare averages per day.");
  if (selected === "blockedByRobots")
    parts.push(
      "Blocked by robots.txt is what Bing holds on one day, not a count per day: the tile shows the newest day.",
    );
  return parts.length ? parts.join(" ") : null;
}

// ---------------------------------------------------------------------------
// Bing: index (in index, links in)
// ---------------------------------------------------------------------------

export type IndexMeasure = "inIndex" | "linksIn";

/** "+1,887", "−12", "0". */
export const signed = (n: number) =>
  n > 0 ? `+${fullNumber(n)}` : n < 0 ? `−${fullNumber(-n)}` : "0";

/** The Index card's number, its change since the range's first crawl day, and the chart's points. */
export function indexView(a: BingCrawlAnswer | undefined, measure: IndexMeasure) {
  const snap = a?.index?.[measure];
  if (!a?.index || !snap) return null;
  return {
    value: fullNumber(snap.newest),
    on: spanLabel(a.index.to, a.index.to, { year: false }),
    change: snap.change,
    changeText: signed(snap.change),
    since: spanLabel(a.index.from, a.index.from, { year: false }),
    points: a.days.map((d) => ({ time: d.day, value: d[measure] })),
  };
}

// ---------------------------------------------------------------------------
// Stacked bar parts: HTTP codes (Bing) and index statuses (Search Console)
// ---------------------------------------------------------------------------

/** One part of a stacked bar and its legend row. */
export interface BarPart {
  id: string;
  label: string;
  /** A quiet second line or words after the label. */
  sub?: string;
  count: number;
  /** 0 to 1 of the bar's total, or null with no total. */
  share: number | null;
  /** A CSS colour from the theme. */
  color: string;
}

const HTTP_CODE_ORDER: readonly HttpCode[] = ["2xx", "301", "302", "4xx", "5xx", "other"];
export const HTTP_ERROR_CODES: readonly HttpCode[] = ["4xx", "5xx"];

/** Which HTTP codes the daily chart shows: all (`null`), errors (`4xx` + `5xx`), or one code. */
export type HttpFilter = HttpCode | "errors" | null;

const HTTP_LOOK: Record<HttpCode, { label: string; sub?: string; color: string }> = {
  "2xx": { label: "Success (2xx)", color: "var(--chart-1)" },
  "301": { label: "Moved (301)", color: "var(--chart-2)" },
  "302": { label: "Moved for now (302)", color: "var(--chart-4)" },
  "4xx": { label: "Not found or refused (4xx)", color: "var(--chart-status-warning)" },
  "5xx": { label: "Server error (5xx)", color: "var(--chart-status-destructive)" },
  other: { label: "Other", sub: "codes Bing doesn't name", color: "var(--chart-muted)" },
};

const HTTP_DAY_FIELD: Record<
  HttpCode,
  "code2xx" | "code301" | "code302" | "code4xx" | "code5xx" | "otherCodes"
> = {
  "2xx": "code2xx",
  "301": "code301",
  "302": "code302",
  "4xx": "code4xx",
  "5xx": "code5xx",
  other: "otherCodes",
};

/** The HTTP codes Bing holds on one day, in the API's fixed order. */
export function httpParts(http: BingCrawlAnswer["http"]): BarPart[] {
  return (http?.codes ?? []).map((c) => ({
    id: c.code,
    ...HTTP_LOOK[c.code],
    count: c.count,
    share: c.share,
  }));
}

/** Which code IDs are active under `filter` (all codes when `null`). */
export function httpFilterCodes(filter: HttpFilter): readonly HttpCode[] {
  if (filter === null) return HTTP_CODE_ORDER;
  if (filter === "errors") return HTTP_ERROR_CODES;
  return [filter];
}

/** The HTTP chart menu's choices: every code (`all`), the errors together, or one code. */
export type HttpChoice = "all" | "errors" | HttpCode;

/** A menu choice as the chart's filter (`all`: no filter). */
export const httpFilterOf = (choice: HttpChoice): HttpFilter => (choice === "all" ? null : choice);

/** Plain label describing what the filtered daily HTTP chart shows. */
export function httpFilterLabel(filter: HttpFilter): string {
  if (filter === null) return "All responses";
  if (filter === "errors") return "Errors (4xx + 5xx)";
  return HTTP_LOOK[filter].label;
}

/** Plain line shown in place of the daily chart when every day in the filter is 0. */
export function httpEmptyText(filter: HttpFilter): string {
  if (filter === null) return "Bing held no HTTP responses on any day in this range.";
  if (filter === "errors") return "Bing held no 4xx or 5xx responses on any day in this range.";
  return `Bing held no ${HTTP_LOOK[filter].label} responses on any day in this range.`;
}

export interface HttpDailySeries {
  code: HttpCode;
  label: string;
  color: string;
  values: number[];
}

/** Daily snapshot series for the HTTP responses stacked bar chart, filtered by `filter`. */
export function httpDailySeries(
  days: readonly BingCrawlDay[],
  filter: HttpFilter,
): { days: string[]; series: HttpDailySeries[]; allZero: boolean } {
  const codes = httpFilterCodes(filter);
  const series = codes.map((code) => ({
    code,
    label: HTTP_LOOK[code].label,
    color: HTTP_LOOK[code].color,
    values: days.map((d) => d[HTTP_DAY_FIELD[code]]),
  }));
  const allZero = days.length > 0 && series.every((s) => s.values.every((v) => v === 0));
  return {
    days: days.map((d) => d.day),
    series,
    allZero,
  };
}

/** "91.4%", "<0.1%", "0%". */
export function shareLabel(share: number | null): string {
  if (share === null) return "";
  if (share === 0) return "0%";
  const pct = share * 100;
  if (pct < 0.1) return "<0.1%";
  // Rounded half up (91.35 → 91.4), not by toFixed's binary floating point.
  return `${(Math.round(pct * 10 + 1e-9) / 10).toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Sitemaps: one table look for Bing, Google and both side by side
// ---------------------------------------------------------------------------

/**
 * The sitemap's path as shown, host and scheme left out ("/sitemaps/blog.xml"),
 * escapes decoded ("/café.xml", not "/caf%C3%A9.xml").
 */
export function sitemapPath(url: string): string {
  let path = url;
  try {
    const u = new URL(url);
    path = `${u.pathname}${u.search}`;
  } catch {}
  return sitemapShown(path);
}

/** A table cell and row (components/dashboard/TableCard.tsx). */
export type Cell = TableCell;
export type SitemapRow = TableRow;

const dash: Cell = { text: "—", quiet: true };
const num = (n: number | null | undefined): Cell =>
  n === null || n === undefined ? dash : { text: fullNumber(n) };

/**
 * The order sitemap rows show in: listed ones first (an index first, then
 * the most URLs first, then by path), gone ones last (the same way). The API
 * lists them by URL.
 */
export function sitemapOrder<T>(
  rows: T[],
  of: (r: T) => { gone: boolean; index: boolean; urls: number | null; path: string },
): T[] {
  return [...rows].sort((x, y) => {
    const a = of(x);
    const b = of(y);
    return (
      Number(a.gone) - Number(b.gone) ||
      Number(b.index) - Number(a.index) ||
      (b.urls ?? -1) - (a.urls ?? -1) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    );
  });
}

/** The day most rows count growth from ("Since 23 Nov"), or null. */
/**
 * `GET bing/sitemaps` for the page's range (`range=…` or `from`/`to`), so
 * growth counts from the range's start. Never the page filter.
 */
export const bingSitemapsPath = (projectId: string, range: string | null) =>
  `/projects/${encodeURIComponent(projectId)}/bing/sitemaps${range ? `?${range}` : ""}`;

export function growthStart(rows: BingSitemap[]): string | null {
  const seen = new Map<string, number>();
  for (const r of rows)
    if (!r.gone && r.startDay) seen.set(r.startDay, (seen.get(r.startDay) ?? 0) + 1);
  return [...seen].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] ?? null;
}

/**
 * Bing's sitemaps as table rows: status, URLs, growth since the range's
 * start (or since Pragnatics first saw it), submitted and last read. Gone
 * ones (at the end, from the API) say "Gone 1 Dec" in Status, with their
 * last URL count and last read; no growth.
 */
export function bingSitemapRows(rows: BingSitemap[], year: string): SitemapRow[] {
  const ordered = sitemapOrder(rows, (s) => ({
    gone: s.gone,
    index: s.isIndex,
    urls: s.urlCount,
    path: s.url,
  }));
  return ordered.map((s) => ({
    id: s.url,
    name: sitemapPath(s.url),
    index: s.isIndex,
    gone: s.gone,
    cells: {
      status: s.gone
        ? { text: s.goneOn ? `Gone ${shortDay(s.goneOn, year)}` : "Gone" }
        : s.status
          ? { text: s.status, tone: s.status === "Success" ? undefined : "down" }
          : dash,
      urls: num(s.urlCount),
      growth:
        s.gone || s.growth === null
          ? dash
          : s.growth === 0
            ? { text: "0", quiet: true }
            : { text: signed(s.growth), tone: s.growth > 0 ? "up" : "down" },
      submitted: !s.gone && s.submittedAt ? { text: shortDay(isoDay(s.submittedAt), year) } : dash,
      read: s.lastCrawledAt
        ? {
            text: dayTime(s.lastCrawledAt, year),
            title: `${dayLabel(isoDay(s.lastCrawledAt))} ${s.lastCrawledAt.slice(11, 16)} UTC`,
          }
        : dash,
    },
  }));
}

export interface GscSitemap {
  path: string;
  day: string;
  type: string | null;
  isIndex: boolean;
  isPending: boolean | null;
  lastSubmitted: string | null;
  lastDownloaded: string | null;
  warnings: number | null;
  errors: number | null;
  urls: number | null;
  gone: boolean;
  goneOn: string | null;
}

export interface GscSitemapsAnswer {
  totals: {
    sitemaps: number;
    urls: number;
    indexUrls: number;
    errors: number;
    warnings: number;
    pending: number;
    removed: number;
  };
  sitemaps: GscSitemap[];
}

/** A count of problems: "0" quiet, more in red. */
const problems = (n: number | null): Cell =>
  n === null ? dash : n === 0 ? { text: "0", quiet: true } : { text: fullNumber(n), tone: "down" };

/**
 * Google's sitemaps as table rows: URLs (as of Google's last read),
 * submitted, last read, errors and warnings. "Pending" while Google hasn't
 * read it yet; gone ones greyed at the end ("Gone 1 Dec" in Last read).
 */
export function gscSitemapRows(rows: GscSitemap[], year: string): SitemapRow[] {
  const ordered = sitemapOrder(rows, (s) => ({
    gone: s.gone,
    index: s.isIndex,
    urls: s.urls,
    path: s.path,
  }));
  return ordered.map((s) => ({
    id: s.path,
    name: sitemapPath(s.path),
    index: s.isIndex,
    gone: s.gone,
    cells: {
      urls: num(s.urls),
      submitted: s.lastSubmitted ? { text: shortDay(isoDay(s.lastSubmitted), year) } : dash,
      read: s.gone
        ? { text: s.goneOn ? `Gone ${shortDay(s.goneOn, year)}` : "Gone" }
        : s.isPending
          ? { text: "Pending", quiet: true }
          : s.lastDownloaded
            ? { text: shortDay(isoDay(s.lastDownloaded), year) }
            : dash,
      errors: problems(s.errors),
      warnings: problems(s.warnings),
    },
  }));
}

export interface BothSitemapsAnswer {
  connectors: {
    bing: { id: string; name: string; site: string } | null;
    gsc: { id: string; name: string; site: string } | null;
  };
  totals: {
    bing: { sitemaps: number; urls: number } | null;
    google: { sitemaps: number; urls: number } | null;
    onlyBing: number | null;
    onlyGoogle: number | null;
  };
  sitemaps: {
    path: string;
    bing: {
      listed: boolean;
      url: string | null;
      isIndex: boolean;
      urlCount: number | null;
      status: string | null;
      lastCrawledAt: string | null;
    } | null;
    google: {
      listed: boolean;
      url: string | null;
      isIndex: boolean;
      urls: number | null;
      errors: number | null;
      warnings: number | null;
      lastDownloaded: string | null;
    } | null;
  }[];
}

/** The engines a project has (a side is null without its connector). */
export function bothSides(a: BothSitemapsAnswer) {
  return { bing: a.totals.bing !== null, google: a.totals.google !== null };
}

/**
 * Both engines' sitemaps by path: Bing's URLs and Google's, and when each
 * last read it. A sitemap an engine doesn't list says "not at Bing" or "not
 * at Google" (quiet), never 0. A side the project has no connector for
 * leaves its columns out (the card's columns follow `bothSides`).
 */
export function bothSitemapRows(a: BothSitemapsAnswer, year: string): SitemapRow[] {
  const ordered = sitemapOrder(a.sitemaps, (s) => ({
    gone: false,
    index: !!(s.bing?.isIndex || s.google?.isIndex),
    urls: Math.max(s.bing?.urlCount ?? -1, s.google?.urls ?? -1),
    path: s.path,
  }));
  return ordered.map((s) => {
    const cells: Record<string, Cell> = {};
    if (s.bing) {
      cells.bingUrls = s.bing.listed ? num(s.bing.urlCount) : { text: "not at Bing", quiet: true };
      cells.bingRead =
        s.bing.listed && s.bing.lastCrawledAt
          ? { text: shortDay(isoDay(s.bing.lastCrawledAt), year) }
          : dash;
    }
    if (s.google) {
      cells.googleUrls = s.google.listed
        ? num(s.google.urls)
        : { text: "not at Google", quiet: true };
      cells.googleRead =
        s.google.listed && s.google.lastDownloaded
          ? { text: shortDay(isoDay(s.google.lastDownloaded), year) }
          : dash;
    }
    return {
      id: s.path,
      name: s.path,
      index: !!(s.bing?.isIndex || s.google?.isIndex),
      cells,
    };
  });
}

/** The URLs and sitemaps line on a sitemap card's right: "15 sitemaps · 9,519 URLs". */
export const sitemapsLine = (sitemaps: number, urls: number) =>
  `${fullNumber(sitemaps)} ${sitemaps === 1 ? "sitemap" : "sitemaps"} · ${fullNumber(urls)} URLs`;

/**
 * The quiet note under a sitemap table: why an index isn't added, and what
 * "Gone" means. "The index's 9,519 URLs are its sitemaps' URLs again, so they
 * aren't added to the total."
 */
export function sitemapsNote(
  engine: "Bing" | "Google",
  indexUrls: number,
  gone: { goneOn: string | null }[],
): string[] {
  const out: string[] = [];
  if (indexUrls > 0)
    out.push(
      `An index sitemap lists the other sitemaps, so its ${fullNumber(indexUrls)} URLs are theirs again and aren't added to the total.`,
    );
  const days = [...new Set(gone.map((g) => g.goneOn).filter((d): d is string => !!d))].sort();
  if (days.length)
    out.push(`Gone: ${engine} stopped listing it on ${daysList(days)}; its last numbers are kept.`);
  return out;
}

// ---------------------------------------------------------------------------
// Bing: site issues, backlinks and crawl settings (quiet notes when empty)
// ---------------------------------------------------------------------------

export const ISSUE_LISTS: { kind: BingIssueKind; title: string; plural: string }[] = [
  { kind: "crawl_issue", title: "Crawl issues", plural: "crawl issues" },
  { kind: "blocked_url", title: "Blocked URLs", plural: "blocked URLs" },
  { kind: "deep_link_block", title: "Deep link blocks", plural: "deep link blocks" },
  { kind: "query_parameter", title: "URL parameters", plural: "URL parameters" },
  { kind: "connected_page", title: "Connected pages", plural: "connected pages" },
];

/** "a, b or c". */
const orList = (items: string[]) =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`;

/**
 * The quiet notes for Bing's lists that are empty: empty means "Bing's API
 * lists none", never "no problems". Lists with rows get a card instead.
 */
export function emptyListNotes(
  issues: BingIssuesAnswer | undefined,
  backlinks: BingBacklinksAnswer | undefined,
  crawl: BingCrawlAnswer | undefined,
): string[] {
  const out: string[] = [];
  if (issues) {
    const none = ISSUE_LISTS.filter((l) => issues.counts[l.kind] === 0).map((l) => l.plural);
    const errors = crawl?.totals?.sums.crawlErrors ?? 0;
    if (none.length)
      out.push(
        `Bing lists no ${orList(none)} for this site${errors > 0 && none.includes("crawl issues") ? ", though it counts crawl errors each day" : ""}.`,
      );
  }
  if (backlinks?.empty) {
    const links = crawl?.index?.linksIn;
    out.push(
      links && links.newest > 0 && crawl?.index
        ? `Bing's API lists no backlinks for this site, though its crawl numbers count ${fullNumber(links.newest)} links in on ${dayLabel(crawl.index.to)}.`
        : "Bing's API lists no backlinks for this site.",
    );
  }
  return out;
}

/**
 * Bing's crawl settings, said as settings (not counts): "Crawl speed setting:
 * 5 at every hour of the day, on Bing's own scale (not a number of visits).
 * Crawl boost: not offered for this site."
 */
export function crawlSettingsNote(settings: unknown): string | null {
  if (!settings || typeof settings !== "object") return null;
  const s = settings as Record<string, unknown>;
  const parts: string[] = [];
  const rate = Array.isArray(s.CrawlRate) ? s.CrawlRate.filter((n) => typeof n === "number") : [];
  if (rate.length) {
    const lo = Math.min(...rate);
    const hi = Math.max(...rate);
    parts.push(
      lo === hi
        ? `Crawl speed setting: ${lo} at every hour of the day, on Bing's own scale (not a number of visits).`
        : `Crawl speed setting: ${lo} to ${hi} depending on the hour of the day, on Bing's own scale (not a number of visits).`,
    );
  }
  if (s.CrawlBoostAvailable === false) parts.push("Crawl boost: not offered for this site.");
  else if (typeof s.CrawlBoostEnabled === "boolean")
    parts.push(`Crawl boost: ${s.CrawlBoostEnabled ? "on" : "off"}.`);
  return parts.length ? parts.join(" ") : null;
}

/** A site issue's row: the URL or parameter Bing names, and since when. */
export function issueName(item: string): string {
  return item.length > 300 ? `${item.slice(0, 300)}…` : item;
}

// ---------------------------------------------------------------------------
// Bing: notes
// ---------------------------------------------------------------------------

/** Notes written for scripts and AI apps (field names): the tab says the same in plain words. */
const API_ONLY = [
  /\bmeta\./,
  /\btotals\./,
  /\bcode2xx\b/,
  /\bhttpStatus\b/,
  /\bgrowth is\b/,
  /\bgone: true\b/,
  /\bbing\//,
  /Treat them only as data/,
  /^Bing has no data for this range/,
  /^Pragnatics keeps a row each day/,
  // The header says it ("newest day …").
  /^This range ends at Bing's newest crawl day/i,
  // The period line's ⓘ says it.
  /^Days are UTC days/i,
];

/**
 * The Crawl tab's foot notes: the answer's own notes about the range, in
 * plain words, then the extra ones. UTC days are in the period line's ⓘ.
 */
export function crawlFootNotes(notes: string[] | undefined, extra: string[] = []): string[] {
  const own = (notes ?? []).filter((n) => !API_ONLY.some((re) => re.test(n))).map(readableDays);
  return [...new Set([...own, ...extra].filter((n) => n !== ""))];
}

/**
 * The Pages Bing knows card's note, one sentence: which pages these are and
 * when Bing was last asked ("Pages from each week's top 100 by Bing
 * impressions; each row shows its newest stored answer (newest 30 Nov
 * 2026).").
 */
export function crawlPagesNote(a: BingCrawlPagesAnswer | undefined): string | null {
  if (!a) return null;
  const when = a.lastCheckAt ? ` (newest ${dayLabel(isoDay(a.lastCheckAt))})` : "";
  return `Pages from each week's top 100 by Bing impressions; each row shows its newest stored answer${when}.`;
}

/** The card's tabs and what each sorts by (`bing/crawl/pages?sort=`). */
export const CRAWL_PAGE_TABS = [
  { id: "links", label: "Most linked" },
  { id: "size", label: "Biggest" },
  { id: "found", label: "Newest found" },
] as const;
export type CrawlPageTab = (typeof CRAWL_PAGE_TABS)[number]["id"];

/** A page's size: "48 KB", "1.2 MB", "820 B". */
export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${fullNumber(bytes)} B`;
  if (bytes < 1_000_000) return `${fullNumber(Math.round(bytes / 1000))} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Search Console: URL inspection (packages/stats/src/gsc.ts)
// ---------------------------------------------------------------------------

export type GscIndexStatus = "indexed" | "redirect" | "not_indexed" | "unknown" | "other";
export type GscAttention = "not_indexed" | "unknown" | "canonical" | "fetch";

/** What the Crawl tab reads from a Search Console answer's meta. */
export interface GscCrawlMeta {
  connector: { id: string; name: string; site: string };
}

export interface GscInspectionSummary {
  meta?: GscCrawlMeta;
  asOf: string | null;
  lastCheckAt: string | null;
  total: number;
  statuses: {
    status: GscIndexStatus;
    label: string;
    count: number;
    share: number | null;
    reasons: { coverageState: string; count: number }[];
  }[];
  attention: { group: GscAttention; label: string; count: number }[];
}

export interface GscInspectionPage {
  page: string;
  pageKey: string;
  day: string;
  verdict: string | null;
  coverageState: string | null;
  lastCrawlAt: string | null;
  status: GscIndexStatus;
  attention: GscAttention[];
  daysSinceCrawl: number | null;
}

export interface GscInspectionAnswer {
  meta?: GscCrawlMeta;
  asOf: string | null;
  lastCheckAt: string | null;
  total: number;
  more: boolean;
  pages: GscInspectionPage[];
}

const STATUS_LOOK: Record<GscIndexStatus, { label: string; sub: string; color: string }> = {
  indexed: { label: "Indexed", sub: "In Google", color: "hsl(var(--brand-default))" },
  redirect: {
    label: "Redirects",
    sub: "Fine: Google follows them to another address",
    color: "var(--chart-2)",
  },
  not_indexed: {
    label: "Not indexed",
    sub: "Google knows them and left them out",
    color: "var(--chart-status-warning)",
  },
  unknown: {
    label: "Unknown to Google",
    sub: "Google has never seen these addresses",
    color: "var(--chart-muted)",
  },
  other: { label: "No answer", sub: "Google gave no state", color: "var(--chart-muted-fill)" },
};

/**
 * The Index status card's bar and checklist, in plain words. Not indexed
 * names Google's own reasons ("Crawled - currently not indexed"). The first
 * four always show (a 0 is a real 0: Google answered for every URL); "No
 * answer" only when some URL has it. None at all before any page is inspected.
 */
export function statusParts(s: GscInspectionSummary | undefined): BarPart[] {
  // No page inspected yet: no parts, so the card says so (never four clean 0s).
  if (!s || s.total === 0) return [];
  return s.statuses
    .filter((x) => x.status !== "other" || x.count > 0)
    .map((x) => {
      const look = STATUS_LOOK[x.status];
      const reasons =
        x.status === "not_indexed" && x.reasons.length
          ? x.reasons
              .map((r) => (r.count > 1 ? `${r.coverageState} (${r.count})` : r.coverageState))
              .join(", ")
          : null;
      return {
        id: x.status,
        label: look.label,
        sub: reasons ? `Google says: ${reasons}` : look.sub,
        count: x.count,
        share: x.share,
        color: look.color,
      };
    });
}

/** The attention tiles' words: what each group means, for the tile's second line. */
export const ATTENTION_LOOK: Record<GscAttention, { label: string; empty: string }> = {
  not_indexed: { label: "Not indexed", empty: "none" },
  unknown: { label: "Unknown to Google", empty: "none" },
  canonical: { label: "Canonical mismatch", empty: "none" },
  fetch: { label: "Fetch problems", empty: "none" },
};

/** "1 page", "8 pages", "none". */
export const pagesCount = (n: number) => (n === 0 ? "none" : n === 1 ? "page" : "pages");

/** The tile picked first: the first group with pages, else none. */
export function firstAttention(s: GscInspectionSummary | undefined): GscAttention | null {
  return s?.attention.find((a) => a.count > 0)?.group ?? null;
}

/** "checked 1 Dec 2026" from when the latest check finished (else the newest answer's day). */
export function checkedText(a: { lastCheckAt: string | null; asOf: string | null } | undefined) {
  const at = a?.lastCheckAt ? isoDay(a.lastCheckAt) : a?.asOf;
  return at ? dayLabel(at) : null;
}

/**
 * The Last crawled card's rows: pages Google never crawled first (one quiet
 * line with how many), then the crawled ones oldest first, with how many
 * days ago (counted to when the check ran).
 */
export function lastCrawledRows(pages: GscInspectionPage[]) {
  const never = pages.filter((p) => !p.lastCrawlAt);
  const crawled = pages
    .filter((p) => p.lastCrawlAt)
    .sort((a, b) =>
      (a.lastCrawlAt as string) === (b.lastCrawlAt as string)
        ? a.page < b.page
          ? -1
          : 1
        : (a.lastCrawlAt as string) < (b.lastCrawlAt as string)
          ? -1
          : 1,
    );
  return { never: never.length, crawled };
}

/** The quiet line when Google hasn't been asked about any page yet. */
export const NO_INSPECTION = "No pages inspected yet. Pragnatics asks Google once a week.";

/**
 * The offset of the next page of `GET inspection`: how many URLs came so
 * far, or undefined when the last answer had no `more`.
 */
export function nextInspectionOffset(
  last: { more: boolean },
  all: { pages: unknown[] }[],
): number | undefined {
  return last.more ? all.reduce((n, a) => n + a.pages.length, 0) : undefined;
}

/** "/stats" for a URL on the site's own host, else the whole URL ("http://example.com/"). */
export function inspectedName(page: string, pageKey: string, site: string | undefined): string {
  try {
    const u = new URL(page);
    const s = site
      ? new URL(site.startsWith("sc-domain:") ? `https://${site.slice(10)}/` : site)
      : null;
    if (s && u.protocol === "https:" && u.host === s.host) return pageKey || u.pathname;
  } catch {
    // Not a URL: as it is.
  }
  return page;
}

/** The note about sitelinks, when Google reports pages unknown that still get impressions. */
export const SITELINK_NOTE =
  "Pages shown as sitelinks under another result (such as /wiki or /articles under the home page) can get impressions while Google reports them unknown: a sitelink needs no index entry of its own.";

/** Days ago from a day: "today" when 0. */
export const daysAgoText = (n: number) => (n === 0 ? "today" : fullNumber(n));
