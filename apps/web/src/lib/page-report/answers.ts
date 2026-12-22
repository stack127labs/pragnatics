// The shapes of the Page report's API answers, the API paths, and the test for a full address.

// ---------------------------------------------------------------------------
// The API's answers
// ---------------------------------------------------------------------------

export interface PageReportSources {
  analytics: boolean;
  gsc: boolean;
  bing: boolean;
  ads: boolean;
  siteReader: boolean;
}

export interface SiteReaderInfo {
  inSitemap: boolean;
  sitemaps: string[];
  lastReadAt: string | null;
  status: number | null;
  redirectTo: string | null;
  /** Page keys the site reader saw redirect to this page (up to 20). */
  redirectsHere: string[];
  breadcrumbs: unknown;
}

export interface GoogleInfo {
  indexed: boolean | null;
  verdict: string | null;
  coverage: string | null;
  lastCrawl: string | null;
  googleCanonical: string | null;
  userCanonical: string | null;
  robots: string | null;
  /** The UTC day Pragnatics first saw this answer, YYYY-MM-DD. */
  inspectedAt: string | null;
}

/**
 * Bing gives no index status per page: `in_results` means the page had Bing
 * impressions in the last 12 weeks (top 100 rows or its search terms), `crawled` that Bing's page info has a
 * last crawl, `discovered` page info without a crawl, null nothing at all.
 */
export type BingStatus = "in_results" | "crawled" | "discovered";

export interface BingInfo {
  /** True only with Bing impressions in the last 12 weeks; otherwise null (never "not indexed"). */
  indexed: boolean | null;
  status: BingStatus | null;
  lastCrawl: string | null;
  crawlErrors: number | null;
  discoveredAt: string | null;
}

export type Backlinks =
  | {
      source: "bing";
      total: number;
      /** Every distinct linking site; `sites` lists the top 20 only. */
      siteCount: number;
      sites: { domain: string; links: number }[];
    }
  | { unavailable: string };

export interface PageReport {
  input: string;
  pageKey: string | null;
  url: string | null;
  onSite: boolean;
  reason?: string;
  /** The project has no domains: an address is read by its path alone, and the live check can't run. */
  noDomains?: boolean;
  /** Not in the contract: a stored title, used when the server sends one. */
  title?: string | null;
  groups: { id: string; name: string }[];
  sources: PageReportSources;
  siteReader: SiteReaderInfo | null;
  google: GoogleInfo | null;
  bing: BingInfo | null;
  backlinks: Backlinks | null;
}

export interface Suggestion {
  pageKey: string;
  url: string | null;
  /** Pageviews in the last 30 days; null when the project has no analytics answer. */
  views: number | null;
}

export interface SuggestAnswer {
  pages: Suggestion[];
}

export interface LiveCheck {
  checkedAt: string;
  cached: boolean;
  url: string;
  finalUrl: string | null;
  chain: { url: string; status: number }[];
  status: number | null;
  responseMs: number | null;
  bytes: number | null;
  contentType: string | null;
  error?: string | null;
  canonical: string | null;
  robotsMeta: string | null;
  xRobotsTag: string | null;
  lang: string | null;
  title: string | null;
  description: string | null;
  h1: string[];
  schemaTypes: string[];
  og: { title: string | null; description: string | null; image: string | null };
}

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/page-report`;

export const reportPath = (projectId: string, url: string) =>
  `${base(projectId)}?url=${encodeURIComponent(url)}`;
export const suggestPath = (projectId: string, q: string, limit = SUGGEST_LIMIT) =>
  `${base(projectId)}/suggest?q=${encodeURIComponent(q)}&limit=${limit}`;
export const checkPath = (projectId: string) => `${base(projectId)}/check`;

export const SUGGEST_LIMIT = 8;
/** The pause in typing before suggestions are asked for. */
export const SUGGEST_DELAY_MS = 200;

/** A full address (http, https, or a host with a dot and a path), not part of a path. */
export function looksLikeUrl(text: string): boolean {
  const t = text.trim();
  if (/^https?:\/\//i.test(t)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/|$)/i.test(t);
}
