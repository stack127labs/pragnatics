// Search Console's URL inspection (packages/stats/src/gsc.ts): its answers, the index statuses as bar parts, and the texts for pages needing attention.

import { fullNumber } from "../analytics.ts";
import { dayLabel } from "../date-range.ts";
import type { BarPart } from "./http-codes.ts";
import { isoDay } from "./tab.ts";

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
