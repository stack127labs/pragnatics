// The Indexing page's answer (`GET …/cards/indexing?site=1`,
// packages/stats/src/site-health.ts) and its plain rules: the tiles, the
// bars' parts (the group dashboard's, over every sitemap page) and the
// attention list's words, and which pages a clicked bar row lists
// (`?pages=`, `cards/indexing?site=1&part=`). No React here, so it is easy
// to test.

import { fullNumber } from "../../../lib/analytics.ts";
import { SITE_HEALTH_PARTS, type SiteHealthPart } from "../../../lib/analytics-search.ts";
import { OWN_SOURCE } from "../../../lib/cards.ts";
import { NO_INSPECTION } from "../../../lib/crawl.ts";
import { dayLabel, spanLabel } from "../../../lib/date-range.ts";
import {
  bingParts,
  type Engine,
  googleParts,
  type HealthAnswer,
  siteParts,
} from "../../../lib/group-dashboard.ts";

export { SITE_HEALTH_PARTS, type SiteHealthPart };

export type SiteProblem =
  | "error"
  | "not_found"
  | "blocked"
  | "not_indexed"
  | "unknown"
  | "redirect";

export interface SiteHealthAnswer {
  scope: { site: true };
  range: { start: string; end: string };
  pages: { total: number; sitemapsReadAt: string | null; reason?: string };
  google: {
    indexed: number;
    notIndexed: number;
    notInspected: number;
    inspected: number;
    byStatus: Record<string, number>;
    asOf: string | null;
  } | null;
  bing: {
    inResults: number;
    crawled: number;
    neither: number;
    weeks: { from: string | null; to: string | null; count: number };
    inIndex: { count: number; day: string } | null;
  } | null;
  site: {
    ok: number;
    redirects: number;
    notFound: number;
    errors: number;
    blocked: number;
    notRead: number;
  } | null;
  attention: {
    total: number;
    byProblem: Record<SiteProblem, number>;
    pages: SiteHealthPage[];
    more: boolean;
  };
  /** With `part=`: that bar row's pages (`attention` keeps the whole site's). */
  list?: { part: SiteHealthPart; total: number; pages: SiteHealthPage[]; more: boolean };
  notes: string[];
}

/** One page of the attention list, or of a bar row's list. */
export interface SiteHealthPage {
  pageKey: string;
  url: string;
  /** Worst first; none for a page that is fine. */
  problems: SiteProblem[];
  /** The HTTP status the site reader last got. */
  status?: number | null;
  /** The site reader's last read failed (a timeout, no answer). */
  failedRead?: boolean;
  /** Google's plain index status. */
  google?: string | null;
}

/** The search engines' source labels, as the Search section names them. */
export const GOOGLE_SOURCE = "Google";
export const BING_SOURCE = "Bing";

/** One tile of the row: its label, source, number (null: "No data") and the ⓘ's words. */
export interface IndexTile {
  id: "sitemap" | "google" | "bing" | "problems";
  label: string;
  source: string;
  /** Quiet words after the label: what the number is out of ("of 13 checked"). */
  sub?: string;
  /** The number as written; null shows a muted "No data". */
  value: string | null;
  tip: string;
  /** A status dot's colour beside the label, when the number is a problem. */
  dot?: string;
}

/**
 * The period line's ⓘ: Bing's days are UTC days. The line shows Bing's crawl
 * days (`shown`, both included); when the weeks "in results" counts reach
 * outside them (on "All time" Bing's search weeks start long before its crawl
 * days), one sentence names those weeks.
 */
export function periodTip(
  a: SiteHealthAnswer | undefined,
  shown: { start: string; end: string } | undefined,
): string {
  const tip = "Days are UTC days, as Bing gives them.";
  const w = a?.bing?.weeks;
  if (!shown || !w?.count || !w.from || !w.to) return tip;
  if (w.from >= shown.start && w.to <= shown.end) return tip;
  return `${tip} Pages in Bing's top 100 count its weeks ${spanLabel(w.from, w.to)}.`;
}

const pages = (n: number) => `${fullNumber(n)} ${n === 1 ? "page" : "pages"}`;

/**
 * The four tiles, always all four (a tile with nothing to show says "No
 * data", never 0): pages in sitemaps and pages with problems from the site
 * reader, Google's indexed pages from URL inspection, Bing's own index count.
 * Each is today's state, not a range, so none has a change.
 */
export function indexTiles(
  a: SiteHealthAnswer | undefined,
  has: { google: boolean; bing: boolean },
): IndexTile[] {
  const total = a?.pages.total ?? 0;
  const noPages = a?.pages.reason ?? "Pragnatics hasn't read this site's sitemaps yet.";
  const site = a?.site ?? null;
  // Redirects open fine: only pages that don't open count as broken.
  const broken = site ? site.notFound + site.errors + site.blocked : null;
  const dot =
    site && broken
      ? site.errors > 0
        ? "var(--chart-status-destructive)"
        : "var(--chart-status-warning)"
      : undefined;
  const g = a?.google ?? null;
  const inIndex = a?.bing?.inIndex ?? null;
  return [
    {
      id: "sitemap",
      label: "Pages in sitemaps",
      source: OWN_SOURCE,
      value: total > 0 ? fullNumber(total) : null,
      tip:
        total > 0
          ? "Every page listed in the site's sitemaps, as Pragnatics last read them."
          : noPages,
    },
    {
      id: "google",
      label: "Indexed by Google",
      source: GOOGLE_SOURCE,
      ...(g && g.inspected > 0 ? { sub: `of ${fullNumber(g.inspected)} checked` } : {}),
      value: g && g.inspected > 0 ? fullNumber(g.indexed) : null,
      tip: !has.google
        ? "Connect Google Search Console to see which pages Google has indexed."
        : g && g.inspected > 0
          ? `Sitemap pages Google says are indexed, out of the ${pages(g.inspected)} Pragnatics has asked Google about. It asks about some pages each week.`
          : NO_INSPECTION,
    },
    {
      id: "bing",
      label: "In Bing's index",
      source: BING_SOURCE,
      value: inIndex ? fullNumber(inIndex.count) : null,
      tip: !has.bing
        ? "Connect Bing Webmaster Tools to see how many pages Bing has indexed."
        : inIndex
          ? `Bing's own count of the site's pages in its index, on ${dayLabel(inIndex.day)}.`
          : "Bing hasn't sent an index count yet.",
    },
    {
      id: "problems",
      label: "Broken pages",
      source: OWN_SOURCE,
      value: broken === null ? null : fullNumber(broken),
      tip:
        broken === null
          ? total > 0
            ? "Pragnatics hasn't read the site's pages yet. It reads a few at a time."
            : noPages
          : "Sitemap pages that aren't found, answer with an error or failed read, or that robots.txt blocks, when Pragnatics last read them.",
      ...(dot ? { dot } : {}),
    },
  ];
}

/** The group dashboard's bars read a group's health answer: the site's, in that shape. */
function asHealth(a: SiteHealthAnswer | undefined): HealthAnswer | undefined {
  if (!a) return undefined;
  return {
    group: { id: "", name: "" },
    pages: { total: a.pages.total, bySource: {} },
    views: null,
    google: a.google,
    bing: a.bing,
    site: a.site,
    meta: { notes: [] },
  };
}

export const siteGoogleParts = (a: SiteHealthAnswer | undefined) => googleParts(asHealth(a));
export const siteBingParts = (a: SiteHealthAnswer | undefined) => bingParts(asHealth(a));
export const siteCheckParts = (a: SiteHealthAnswer | undefined) => siteParts(asHealth(a));

/** Each problem in the list's words, and its dot's colour (the bars' colours). */
export const PROBLEM_LOOK: Record<SiteProblem, { label: string; color: string }> = {
  error: { label: "Error", color: "var(--chart-status-destructive)" },
  not_found: { label: "Not found", color: "var(--chart-status-warning)" },
  blocked: { label: "Blocked by robots.txt", color: "var(--chart-4)" },
  not_indexed: { label: "Not indexed by Google", color: "var(--chart-status-warning)" },
  unknown: { label: "Unknown to Google", color: "var(--chart-status-warning)" },
  redirect: { label: "Redirects", color: "var(--chart-2)" },
};

/** A page's problems in plain words, worst first: "Not found, Unknown to Google". */
export const problemsText = (problems: SiteProblem[]) =>
  problems.map((p) => PROBLEM_LOOK[p].label).join(", ");

/** Where the attention list's problems come from: the site reader, and Google with Search Console. */
export const attentionSource = (google: boolean) =>
  google ? `${OWN_SOURCE} + Google` : OWN_SOURCE;

// ---------------------------------------------------------------------------
// A bar row's pages (`?pages=`)
// ---------------------------------------------------------------------------

/** Each bar's name in the list's chip: Google's and Bing's say whose, the site check's don't. */
const BAR_NAME: Record<string, string> = { google: "Google: ", bing: "Bing: ", site: "" };

/** Which bar a part is on, and its row's id there ("google.redirect": google, redirect). */
export function partOf(part: SiteHealthPart): { bar: "google" | "bing" | "site"; id: string } {
  const [bar, id] = part.split(".") as ["google" | "bing" | "site", string];
  return { bar, id };
}

/** A bar's row as a part, or null when the row isn't one the list can show. */
export function asPart(bar: "google" | "bing" | "site", id: string): SiteHealthPart | null {
  const part = `${bar}.${id}`;
  return (SITE_HEALTH_PARTS as readonly string[]).includes(part) ? (part as SiteHealthPart) : null;
}

/** The parts of one bar, as the bars show them. */
function barParts(a: SiteHealthAnswer | undefined, bar: "google" | "bing" | "site") {
  return bar === "google"
    ? siteGoogleParts(a)
    : bar === "bing"
      ? siteBingParts(a)
      : siteCheckParts(a);
}

/**
 * The part the address asks for, if the page can show it: its engine is
 * connected (the site check always is). Anything else: no part.
 */
export function shownPart(
  part: SiteHealthPart | undefined,
  engines: readonly Engine[],
): SiteHealthPart | null {
  if (!part) return null;
  const { bar } = partOf(part);
  return bar === "site" || engines.includes(bar) ? part : null;
}

/** A part's row on its bar: label, colour and count (null while the answer hasn't come). */
export function partRow(a: SiteHealthAnswer | undefined, part: SiteHealthPart) {
  const { bar, id } = partOf(part);
  const row = barParts(a, bar).find((p) => p.id === id);
  return row ? { label: row.label, color: row.color, count: row.count } : null;
}

/** The list's chip: "Not found · 12", "Google: Redirects · 42". */
export function partChip(a: SiteHealthAnswer | undefined, part: SiteHealthPart): string {
  const { bar } = partOf(part);
  const row = partRow(a, part);
  const count = a?.list?.part === part ? a.list.total : row?.count;
  const name = `${BAR_NAME[bar]}${row?.label ?? PART_LOOK[part].name}`;
  return count === undefined ? name : `${name} · ${fullNumber(count)}`;
}

const BRAND = "hsl(var(--brand-default))";
const MUTED = "var(--chart-muted)";
const WARNING = "var(--chart-status-warning)";

/** Each part's name and colour, as its bar row shows them (for a 0 the bar leaves out, too). */
const PART_LOOK: Record<SiteHealthPart, { name: string; color: string }> = {
  "site.ok": { name: "Opens fine", color: BRAND },
  "site.redirects": { name: "Redirects", color: "var(--chart-2)" },
  "site.not_found": { name: "Not found", color: WARNING },
  "site.errors": { name: "Errors", color: "var(--chart-status-destructive)" },
  "site.blocked": { name: "Blocked", color: "var(--chart-4)" },
  "site.not_read": { name: "Not read yet", color: MUTED },
  "google.indexed": { name: "Indexed", color: BRAND },
  "google.redirect": { name: "Redirects", color: "var(--chart-2)" },
  "google.not_indexed": { name: "Not indexed", color: WARNING },
  "google.unknown": { name: "Unknown to Google", color: "var(--chart-4)" },
  "google.other": { name: "Other", color: "var(--chart-muted-fill)" },
  "google.not_inspected": { name: "Not inspected", color: MUTED },
  "bing.in_results": { name: "In Bing results", color: BRAND },
  "bing.crawled": { name: "Crawled, not in top results", color: "var(--chart-2)" },
  "bing.neither": { name: "No word from Bing", color: MUTED },
};

/**
 * What a list row says on its right, with its dot's colour: its problems
 * ("Not found, Unknown to Google"; a failed read says so, not "Error"), or,
 * for a page with none, what the list is ("Opens fine", "Indexed", "In Bing
 * results"). Never blank.
 */
export function rowStatus(
  row: SiteHealthPage,
  part: SiteHealthPart | null,
): { label: string; color: string } {
  const worst = row.problems[0];
  if (worst) {
    const label = row.problems
      .map((p) => (p === "error" && row.failedRead ? "Failed to read" : PROBLEM_LOOK[p].label))
      .join(", ");
    return { label, color: PROBLEM_LOOK[worst].color };
  }
  if (part) return { label: PART_LOOK[part].name, color: PART_LOOK[part].color };
  return { label: "Opens fine", color: BRAND };
}

/** Which problem marks a page as in a part, for an answer without `list` (an older API). */
const PART_PROBLEM: Partial<Record<SiteHealthPart, SiteProblem>> = {
  "site.redirects": "redirect",
  "site.not_found": "not_found",
  "site.errors": "error",
  "site.blocked": "blocked",
  "google.not_indexed": "not_indexed",
  "google.unknown": "unknown",
};

/**
 * The first rows of a part's list: the answer's `list` when it is that
 * part's; from an answer without one (an API older than `part=`), the
 * attention rows with that part's problem, or none when no problem names it.
 */
export function partRows(
  a: SiteHealthAnswer | undefined,
  part: SiteHealthPart,
): { pages: SiteHealthPage[]; total: number; more: boolean } {
  if (a?.list?.part === part) return a.list;
  const problem = PART_PROBLEM[part];
  const pages = problem
    ? (a?.attention.pages ?? []).filter((r) => r.problems.includes(problem))
    : [];
  return { pages, total: pages.length, more: false };
}
