// The sitemap tables: one look for Bing, Google and both side by side, with their order, rows and notes.

import type { TableCell, TableRow } from "../../components/dashboard/TableCard.tsx";
import { fullNumber } from "../analytics.ts";
import { dayLabel } from "../date-range.ts";
import { sitemapShown } from "../page-groups.ts";
import type { BingSitemap } from "./bing-answers.ts";
import { signed } from "./bing-overview.ts";
import { daysList, dayTime, isoDay, shortDay } from "./tab.ts";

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
