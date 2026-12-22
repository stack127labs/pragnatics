// The shapes of Bing's crawl answers (packages/stats/src/bing.ts).
import type { BingMeta } from "../bing-page.ts";

// ---------------------------------------------------------------------------
// Bing: the API's answers (packages/stats/src/bing.ts)
// ---------------------------------------------------------------------------

export type DayCount = "crawled" | "crawlErrors" | "timeouts" | "dnsFailures" | "malware";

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
