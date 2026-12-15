// The Page report's plain rules (routes/page-report/): the address, the
// search box (suggestions, keys, recent searches), the chips under the
// title, which sections can show, the live check's states, the search
// engines put together, the SEO checklist, revenue by currency and the extra
// Quick glance tiles. No React here, so it is easy to test.
//
// Contract: GET /api/projects/:project/page-report?url=,
// GET …/page-report/suggest?q=&limit=8, POST …/page-report/check {url}, and
// the stats, Search Console, Bing and ad answers filtered to the page's key
// (docs/api.md).

import type { AdsDayPoint, AdsPageAnswer, AdsTotalsAnswer } from "./ads-page.ts";
import { noDataText as adsNoDataText, money } from "./ads-page.ts";
import { type CompareKey, compactNumber, fullNumber, type StepKey } from "./analytics.ts";
import { ApiError } from "./api.ts";
import type { BingMeta, BingTotalsAnswer, BingWeekPoint } from "./bing-page.ts";
import { addDays } from "./date-range.ts";
import type { GscDayPoint, GscTotalsAnswer } from "./gsc-page.ts";
import {
  CAN_STILL_CHANGE,
  type QuickGlanceMetric,
  type SeriesPoint,
  STILL_PROCESSING,
  withFreshLabel,
} from "./quick-glance.ts";
import {
  countOf,
  countText,
  ctrText,
  positionText,
  round,
  type SearchNumbers,
} from "./search-numbers.ts";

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

export {
  type PageReportSearch,
  pageSearch,
  parsePageReportSearch,
  withPage,
} from "./page-report-search.ts";

/** A full address (http, https, or a host with a dot and a path), not part of a path. */
export function looksLikeUrl(text: string): boolean {
  const t = text.trim();
  if (/^https?:\/\//i.test(t)) return true;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/|$)/i.test(t);
}

// ---------------------------------------------------------------------------
// The search box (a combobox): which option is active, what Enter opens
// ---------------------------------------------------------------------------

export interface BoxOption {
  /** What the report opens with: a page key or the address. */
  value: string;
  /** What the row shows. */
  label: string;
  /** "2,140 views", or "Recent". */
  detail?: string;
}

/**
 * Suggestions as options, in the API's order (most viewed first, then pages
 * the site reader knows). No count when the project has no analytics answer
 * (`views: null`): never "0 views" for a number nobody has.
 */
export const suggestionOptions = (pages: Suggestion[]): BoxOption[] =>
  pages.map((p) => ({
    value: p.pageKey,
    label: p.pageKey,
    ...(typeof p.views === "number"
      ? { detail: `${fullNumber(p.views)} ${p.views === 1 ? "view" : "views"}` }
      : {}),
  }));

export type BoxAction =
  | { type: "move"; active: number }
  | { type: "pick"; index: number }
  | { type: "open"; value: string }
  | { type: "close" }
  | { type: "none" };

/**
 * A key in the box. Arrows move through the options (wrapping; −1 is the
 * text itself), Enter picks the active option or else opens the typed
 * text (a path or a pasted address), Escape closes the list.
 */
export function boxKey(
  key: string,
  { active, count, open, text }: { active: number; count: number; open: boolean; text: string },
): BoxAction {
  switch (key) {
    case "ArrowDown":
      if (!count) return { type: "none" };
      return { type: "move", active: !open ? 0 : active + 1 >= count ? -1 : active + 1 };
    case "ArrowUp":
      if (!count) return { type: "none" };
      return { type: "move", active: !open ? count - 1 : active <= -1 ? count - 1 : active - 1 };
    case "Enter":
      if (open && active >= 0 && active < count) return { type: "pick", index: active };
      return text.trim() ? { type: "open", value: text.trim() } : { type: "none" };
    case "Escape":
      return open ? { type: "close" } : { type: "none" };
    default:
      return { type: "none" };
  }
}

// ---------------------------------------------------------------------------
// Recent searches, kept in this browser (localStorage)
// ---------------------------------------------------------------------------

export const RECENT_KEY = "pragnatics-page-report-recent";
export const RECENT_MAX = 6;

type Store = Pick<Storage, "getItem" | "setItem">;

const localStore = (): Store | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

const recentKey = (projectId: string) => `${RECENT_KEY}:${projectId}`;

/** The project's recent searches, newest first; [] when there are none or storage is blocked. */
export function readRecent(projectId: string, store: Store | null = localStore()): string[] {
  try {
    const raw = store?.getItem(recentKey(projectId));
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list)
      ? list.filter((v): v is string => typeof v === "string" && !!v.trim()).slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

/** The list with this search first, once, at most RECENT_MAX long. */
export const addRecent = (list: string[], value: string): string[] =>
  [value, ...list.filter((v) => v !== value)].slice(0, RECENT_MAX);

/** Saves a search first in the project's list; the new list (kept in memory when storage fails). */
export function saveRecent(
  projectId: string,
  value: string,
  store: Store | null = localStore(),
): string[] {
  const next = addRecent(readRecent(projectId, store), value);
  try {
    store?.setItem(recentKey(projectId), JSON.stringify(next));
  } catch {
    // Private windows and full storage: the list just isn't kept.
  }
  return next;
}

export const recentOptions = (list: string[]): BoxOption[] =>
  list.map((v) => ({ value: v, label: v, detail: "Recent" }));

// ---------------------------------------------------------------------------
// Sections and what each one needs
// ---------------------------------------------------------------------------

export const SECTIONS = [
  { id: "traffic", label: "Traffic" },
  { id: "search", label: "Search" },
  { id: "indexing", label: "Indexing" },
  { id: "links", label: "Links" },
  { id: "revenue", label: "Revenue" },
  { id: "technical", label: "Technical" },
  { id: "seo", label: "SEO" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

/** The element id a jump link and a chip go to. */
export const sectionAnchor = (id: SectionId) => `page-report-${id}`;

/**
 * The one line a section shows when its source isn't connected; null when
 * it can show. Technical and SEO read the page itself, so they always can.
 */
export function connectLine(id: SectionId, sources: PageReportSources | undefined): string | null {
  const s = sources;
  switch (id) {
    case "traffic":
      return s?.analytics
        ? null
        : "Connect Umami, Google Analytics or the Pragnatics tag to see this page's visitors.";
    case "search":
      return s?.gsc || s?.bing
        ? null
        : "Connect Google Search Console or Bing to see this page's clicks and search terms.";
    case "indexing":
      return s?.gsc || s?.bing || s?.siteReader
        ? null
        : "Connect Google Search Console to see whether this page is indexed, or Bing to see its crawl data.";
    case "revenue":
      return s?.ads ? null : "Connect an ad network to see this page's revenue.";
    case "links":
      return s?.bing
        ? null
        : s?.gsc
          ? "Google's API gives no backlinks. Connect Bing to see the sites that link here."
          : "Connect Bing to see the sites that link here.";
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// The chips under the title
// ---------------------------------------------------------------------------

export type Tone = "good" | "warn" | "bad" | "neutral";

export interface StatusChip {
  id: string;
  label: string;
  tone: Tone;
  /** The section the chip jumps to. */
  section?: SectionId;
  /** A page group: its dashboard. */
  groupId?: string;
}

const STATUS_NAMES: Record<number, string> = {
  200: "OK",
  301: "Moved",
  302: "Found",
  303: "See other",
  304: "Not modified",
  307: "Moved for now",
  308: "Moved",
  400: "Bad request",
  401: "Needs sign-in",
  403: "Forbidden",
  404: "Not found",
  410: "Gone",
  429: "Too many requests",
  500: "Server error",
  502: "Bad gateway",
  503: "Unavailable",
  504: "Timed out",
};

/** "200 OK", "404 Not found", "503". */
export const statusText = (status: number) =>
  STATUS_NAMES[status] ? `${status} ${STATUS_NAMES[status]}` : String(status);

export const statusTone = (status: number | null | undefined): Tone =>
  typeof status !== "number" || status <= 0
    ? "neutral"
    : status < 300
      ? "good"
      : status < 400
        ? "warn"
        : "bad";

/**
 * The address asked redirects: its first answer was a redirect (3xx) and the
 * check went on to another address. `status` is that first answer; the rest of
 * the check (the final status, title, SEO details) is the final address's.
 */
export function redirectOf(c: LiveCheck | null): { status: number; to: string } | null {
  const first = c?.chain[0];
  if (!c || !first || c.chain.length < 2 || first.status < 300 || first.status >= 400) return null;
  return { status: first.status, to: c.finalUrl ?? (c.chain.at(-1) as { url: string }).url };
}

/**
 * The chips, in order: the status (the live check's, else the site
 * reader's), Google's and Bing's index, the sitemap, then a chip per page
 * group. Problems are amber or red. Sources not connected have no chip.
 */
export function statusChips(report: PageReport, check: LiveCheck | null): StatusChip[] {
  const chips: StatusChip[] = [];
  const problem = check ? checkProblem(check) : null;
  if (problem?.unread)
    chips.push({
      id: "status",
      label: problem.tooBig ? "Too large to read" : "Didn't load",
      tone: "bad",
      section: "technical",
    });
  else if (redirectOf(check)) {
    // The address asked is a redirect: its own status, not the final page's 200.
    const moved = redirectOf(check) as { status: number };
    chips.push({
      id: "status",
      label: statusText(moved.status),
      tone: "warn",
      section: "technical",
    });
  } else {
    const status = check?.status ?? report.siteReader?.status ?? null;
    if (typeof status === "number" && status > 0)
      chips.push({
        id: "status",
        label: statusText(status),
        tone: statusTone(status),
        section: "technical",
      });
  }
  if (report.sources.gsc) {
    const indexed = report.google?.indexed;
    chips.push({
      id: "google",
      label:
        indexed === true
          ? "Indexed by Google"
          : indexed === false
            ? "Not indexed by Google"
            : report.google?.inspectedAt
              ? "Google: inspected, state unknown"
              : "Google: not inspected",
      tone: indexed === true ? "good" : indexed === false ? "warn" : "neutral",
      section: "indexing",
    });
  }
  if (report.sources.bing) {
    const status = report.bing?.status ?? null;
    chips.push({
      id: "bing",
      label: BING_CHIP[status ?? "none"],
      tone: status === "in_results" ? "good" : "neutral",
      section: "indexing",
    });
  }
  // A redirect or an error page doesn't belong in a sitemap: "not in sitemap" is only a problem for a live page.
  const live =
    !redirectOf(check) &&
    !((check?.status ?? report.siteReader?.status ?? 0) >= 400) &&
    !report.siteReader?.redirectTo;
  if (report.siteReader)
    chips.push(
      report.siteReader.inSitemap
        ? { id: "sitemap", label: "In sitemap", tone: "neutral", section: "indexing" }
        : {
            id: "sitemap",
            label: "Not in sitemap",
            tone: live ? "warn" : "neutral",
            section: "indexing",
          },
    );
  for (const g of report.groups)
    chips.push({ id: `group-${g.id}`, label: g.name, tone: "neutral", groupId: g.id });
  return chips;
}

/** The Bing chip. Bing gives no index status per page, so never "not indexed". */
const BING_CHIP: Record<BingStatus | "none", string> = {
  in_results: "In Bing results",
  crawled: "Crawled by Bing",
  discovered: "Discovered by Bing",
  none: "Bing: no data yet",
};

/** The Bing card's line: what Bing's numbers show, honestly. */
export const BING_STATUS_TEXT: Record<BingStatus | "none", string> = {
  in_results: "Shown in Bing search results",
  crawled: "Crawled by Bing",
  discovered: "Found by Bing, no crawl date given",
  none: "Bing hasn't given search or crawl data for this page",
};

export const bingStatusText = (bing: BingInfo | null | undefined) =>
  BING_STATUS_TEXT[bing?.status ?? "none"];

// ---------------------------------------------------------------------------
// The live check
// ---------------------------------------------------------------------------

/** The line for a page over the size limit (the server's check stops reading it). */
export const TOO_BIG_TEXT = "The page is larger than 2 MB, so it wasn't read in full.";

/**
 * What went wrong with a check, if anything. `unread`: the page itself gave
 * no answer to read (no status, or only a redirect's), so its status isn't
 * known. `tooBig`: it was over the size limit.
 */
export function checkProblem(
  c: LiveCheck,
): { text: string; unread: boolean; tooBig: boolean } | null {
  if (!c.error) return null;
  const tooBig = /larger than [\d.]+ ?MB/i.test(c.error);
  const unread = c.status === null || (c.status >= 300 && c.status < 400);
  return { text: tooBig ? TOO_BIG_TEXT : c.error, unread, tooBig };
}

export type CheckView =
  | { state: "checking" }
  | { state: "done"; check: LiveCheck }
  | { state: "failed"; message: string }
  | { state: "idle" };

/** The server's text for a refused check (429: checked too often), else a plain line. */
export function checkErrorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 429)
    return error.message || "Checked too often. Try again in a minute.";
  if (error instanceof ApiError && error.message) return error.message;
  return "The page couldn't be checked just now.";
}

export function checkView(m: {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data: LiveCheck | undefined;
}): CheckView {
  if (m.isPending) return { state: "checking" };
  if (m.isError) return { state: "failed", message: checkErrorText(m.error) };
  if (m.data) return { state: "done", check: m.data };
  return { state: "idle" };
}

/** "14:03" in the project's time zone (24-hour). */
export function clockText(at: string, timeZone: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(d);
  } catch {
    return d.toISOString().slice(11, 16);
  }
}

/** "3 Dec 2026" for a day or a time (null: "—"). */
export function dayText(at: string | null | undefined): string {
  if (!at) return "—";
  const d = new Date(at.length === 10 ? `${at}T12:00:00Z` : at);
  if (Number.isNaN(d.getTime())) return at;
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);
}

/** "84 KB", "1.2 MB". */
export function sizeText(bytes: number | null | undefined): string {
  if (typeof bytes !== "number") return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The address without the scheme and the last slash: what a person reads. */
export const shortUrl = (url: string) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "") || url;

/** "Self", "Another page: /x", or "None". */
export function canonicalText(canonical: string | null | undefined, url: string | null): string {
  if (!canonical) return "None";
  const strip = (u: string) => shortUrl(u).replace(/[?#].*$/, "");
  if (url && strip(canonical) === strip(url)) return "Self";
  return shortUrl(canonical);
}

/** Old addresses (page keys) that land here (the site reader's), each once. */
export const redirectRows = (reader: SiteReaderInfo | null): string[] => [
  ...new Set((reader?.redirectsHere ?? []).filter((k) => typeof k === "string" && k)),
];

// ---------------------------------------------------------------------------
// SEO details
// ---------------------------------------------------------------------------

export const TITLE_MAX = 60;
export const DESCRIPTION_MAX = 155;

export interface CheckItem {
  id: string;
  ok: boolean;
  text: string;
  /** Why, in the line's ⓘ: "Search results may cut it after about 155 characters." */
  tip?: string;
}

const chars = (s: string | null | undefined) => (s ? [...s.trim()].length : 0);

/** The checklist under the search-result preview: teal ✓ or amber !, one plain line each. */
export function seoChecklist(c: LiveCheck): CheckItem[] {
  const title = chars(c.title);
  const desc = chars(c.description);
  const h1 = c.h1.filter((h) => h.trim()).length;
  const og = [
    ["title", c.og.title],
    ["description", c.og.description],
    ["image", c.og.image],
  ] as const;
  const missing = og.filter(([, v]) => !v?.trim()).map(([k]) => k);
  return [
    {
      id: "title",
      ok: title > 0 && title <= TITLE_MAX,
      text:
        title === 0
          ? "No title"
          : title > TITLE_MAX
            ? `Title · ${title} characters, may be cut`
            : `Title · ${title} characters`,
      ...(title > TITLE_MAX
        ? { tip: `Search results may cut a title after about ${TITLE_MAX} characters.` }
        : {}),
    },
    {
      id: "description",
      ok: desc > 0 && desc <= DESCRIPTION_MAX,
      text:
        desc === 0
          ? "No meta description"
          : desc > DESCRIPTION_MAX
            ? `Meta description · ${desc} characters, may be cut`
            : `Meta description · ${desc} characters`,
      ...(desc > DESCRIPTION_MAX
        ? {
            tip: `Search results may cut a description after about ${DESCRIPTION_MAX} characters.`,
          }
        : {}),
    },
    {
      id: "h1",
      ok: h1 === 1,
      text:
        h1 === 1
          ? "One main heading (H1)"
          : h1 === 0
            ? "No main heading (H1)"
            : `${h1} main headings (H1): use one`,
    },
    {
      id: "schema",
      ok: c.schemaTypes.length > 0,
      text: c.schemaTypes.length
        ? `Structured data: ${c.schemaTypes.join(", ")}`
        : "No structured data (schema)",
    },
    {
      id: "og",
      ok: missing.length === 0,
      text:
        missing.length === 0
          ? "Social preview: title, description and image (Open Graph)"
          : missing.length === 3
            ? "No social preview tags (Open Graph)"
            : `Social preview has no ${listText(missing)} (Open Graph)`,
    },
  ];
}

/** "a", "a and b", "a, b and c". */
export const listText = (items: readonly string[]) =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** The search result's breadcrumb: "example.com › blog › how-to-pick-a-tent". */
export function serpCrumb(url: string): string {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean).map(decodeSafe);
    return [u.hostname.replace(/^www\./, ""), ...parts].join(" › ");
  } catch {
    return url;
  }
}

function decodeSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** A search result cuts long text with "…". */
export const cut = (text: string, max: number) => {
  const c = [...text.trim()];
  return c.length > max
    ? `${c
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : c.join("");
};

// ---------------------------------------------------------------------------
// Search: Google and Bing together
// ---------------------------------------------------------------------------

/** Both engines' numbers for the period: clicks and impressions add up, positions don't. */
export interface EngineTotals {
  clicks: number;
  impressions: number;
  /** Clicks ÷ impressions, 0 to 1. */
  ctr: number | null;
  google: SearchNumbers | null;
  bing: SearchNumbers | null;
  atLeast: boolean;
}

export function engineTotals(
  google: SearchNumbers | null | undefined,
  bing: SearchNumbers | null | undefined,
): EngineTotals | null {
  if (!google && !bing) return null;
  const clicks = (google?.clicks ?? 0) + (bing?.clicks ?? 0);
  const impressions = (google?.impressions ?? 0) + (bing?.impressions ?? 0);
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : null,
    google: google ?? null,
    bing: bing ?? null,
    atLeast: !!google?.atLeast || !!bing?.atLeast,
  };
}

/** Position over both engines, weighted by impressions (as the API combines connectors). */
export function weightedPosition(
  parts: { position: number | null; impressions: number | null }[],
): number | null {
  let sum = 0;
  let weight = 0;
  for (const p of parts) {
    if (p.position === null || !p.impressions) continue;
    sum += p.position * p.impressions;
    weight += p.impressions;
  }
  return weight > 0 ? round(sum / weight, 1) : null;
}

/** One search term with each engine's clicks and position. */
export interface MergedTerm {
  term: string;
  googleClicks: number | null;
  googlePosition: number | null;
  bingClicks: number | null;
  bingPosition: number | null;
  /** Bing's per-page terms are "at least" these. */
  bingAtLeast: boolean;
  total: number;
}

interface TermRow {
  name: string;
  clicks: number;
  position: number | null;
  atLeast?: boolean;
}

/**
 * Google's queries and Bing's terms as one list, matched by the term (any
 * case, spaces trimmed), most total clicks first, then by name.
 */
export function mergeTerms(google: TermRow[], bing: TermRow[]): MergedTerm[] {
  const byTerm = new Map<string, MergedTerm>();
  const keyOf = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const get = (name: string) => {
    const key = keyOf(name);
    let row = byTerm.get(key);
    if (!row) {
      row = {
        term: name.trim(),
        googleClicks: null,
        googlePosition: null,
        bingClicks: null,
        bingPosition: null,
        bingAtLeast: false,
        total: 0,
      };
      byTerm.set(key, row);
    }
    return row;
  };
  for (const g of google) {
    const row = get(g.name);
    row.googleClicks = (row.googleClicks ?? 0) + g.clicks;
    row.googlePosition = g.position;
  }
  for (const b of bing) {
    const row = get(b.name);
    row.bingClicks = (row.bingClicks ?? 0) + b.clicks;
    row.bingPosition = b.position;
    if (b.atLeast) row.bingAtLeast = true;
  }
  for (const row of byTerm.values()) row.total = (row.googleClicks ?? 0) + (row.bingClicks ?? 0);
  return [...byTerm.values()].sort((a, b) => b.total - a.total || a.term.localeCompare(b.term));
}

/** One step of the search chart: each engine's clicks. */
export interface EngineStep {
  time: string;
  google: number | null;
  bing: number | null;
}

const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/**
 * The search chart's steps. Bing gives a page's numbers per week only, so
 * when Bing has numbers in the range the chart is by Bing's weeks (Google's
 * days added up into them). Google's days before or after Bing's weeks get
 * 7-day steps of their own, lined up with Bing's, Google only (`googleOnly`),
 * so the bars always add up to the tiles. With Google alone, or Bing with no
 * numbers in the range, it is by day.
 */
export function engineSteps(
  gDays: GscDayPoint[] | undefined,
  bWeeks: BingWeekPoint[] | undefined,
): { step: "day" | "week"; points: EngineStep[]; googleOnly: boolean } {
  const weeks = [...(bWeeks ?? [])].sort((a, b) => a.from.localeCompare(b.from));
  const first = weeks[0];
  const last = weeks.at(-1);
  if (first && last && weeks.some((w) => w.clicks !== null)) {
    const points: EngineStep[] = weeks.map((w) => ({
      time: w.from,
      google: gDays ? sumDays(gDays, w.from, w.to, (d) => d.clicks) : null,
      bing: w.clicks,
    }));
    const outside = new Map<string, number>();
    const start0 = dayNumber(first.from);
    for (const d of gDays ?? []) {
      if (d.date >= first.from && d.date <= last.to) continue;
      const start = addDays(first.from, Math.floor((dayNumber(d.date) - start0) / 7) * 7);
      outside.set(start, (outside.get(start) ?? 0) + d.clicks);
    }
    for (const [time, google] of outside) points.push({ time, google, bing: null });
    points.sort((a, b) => a.time.localeCompare(b.time));
    return { step: "week", points, googleOnly: outside.size > 0 };
  }
  return {
    step: "day",
    googleOnly: false,
    points: (gDays ?? []).map((d) => ({ time: d.date, google: d.clicks, bing: null })),
  };
}

function sumDays<T extends { date: string }>(
  days: T[],
  from: string,
  to: string,
  value: (d: T) => number | null,
): number | null {
  let sum = 0;
  let any = false;
  for (const d of days) {
    if (d.date < from || d.date > to) continue;
    const v = value(d);
    if (v === null) continue;
    sum += v;
    any = true;
  }
  return any ? sum : null;
}

// ---------------------------------------------------------------------------
// Google's inspection history (gsc/inspection?page=KEY)
// ---------------------------------------------------------------------------

/** One of Google's answers for a URL of the page, kept when it changed. */
export interface InspectionRow {
  page: string;
  day: string;
  verdict: string | null;
  coverageState: string | null;
}

export interface InspectionHistoryAnswer {
  pages: InspectionRow[];
}

/** How many of Google's answers the Google card lists. */
export const HISTORY_MAX = 5;

/**
 * The newest answers first, at most HISTORY_MAX: the day, what Google said,
 * and the URL when the page has more than one (http, www and slash forms are
 * separate URLs to Google).
 */
export function inspectionHistory(
  rows: InspectionRow[] | undefined,
): { key: string; day: string; text: string; url: string | null }[] {
  const list = [...(rows ?? [])].sort((a, b) => b.day.localeCompare(a.day));
  const many = new Set(list.map((r) => r.page)).size > 1;
  return list.slice(0, HISTORY_MAX).map((r) => ({
    key: `${r.page} ${r.day}`,
    day: r.day,
    text: r.coverageState ?? r.verdict ?? "No state given",
    url: many ? r.page : null,
  }));
}

// ---------------------------------------------------------------------------
// Bing's numbers for one page (bing/page)
// ---------------------------------------------------------------------------

/** One of the page's Bing weeks: Bing's own page row, or summed from its search terms (`atLeast`). */
export interface BingPageWeek {
  page: string;
  week: string;
  clicks: number;
  impressions: number;
  position: number | null;
  atLeast: boolean;
}

/** GET bing/page?page=KEY: the page's weeks, search terms, page info and backlinks. */
export interface BingPageAnswer {
  meta: BingMeta;
  page: string;
  weeks: BingPageWeek[];
  terms: {
    term: string;
    clicks: number;
    impressions: number;
    position: number | null;
    weeks: number;
  }[];
}

function bingSum(rows: BingPageWeek[], weekCount: number): SearchNumbers | null {
  if (!rows.length) return null;
  const clicks = rows.reduce((n, r) => n + r.clicks, 0);
  const impressions = rows.reduce((n, r) => n + r.impressions, 0);
  const weeksWithRows = new Set(rows.map((r) => r.week)).size;
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? clicks / impressions : null,
    position: weightedPosition(rows),
    // Summed from search terms in some week, or no row at all in some: Bing's real numbers are
    // higher. The MCP's page numbers use the same rule (packages/stats/src/page-report.ts, bingWeeksAtLeast).
    atLeast: rows.some((r) => r.atLeast) || weeksWithRows < weekCount,
  };
}

/** Every counted week (Bing's Fridays) of an answer, with the page's numbers or nulls. */
function bingWeekPoints(a: BingPageAnswer): BingWeekPoint[] {
  const { from, count } = a.meta.weeks;
  if (!from || !count) return [];
  const byWeek = new Map<string, BingPageWeek[]>();
  for (const r of a.weeks) byWeek.set(r.week, [...(byWeek.get(r.week) ?? []), r]);
  return Array.from({ length: count }, (_, i) => {
    const start = addDays(from, 7 * i);
    const week = addDays(start, 7);
    const n = bingSum(byWeek.get(week) ?? [], 1);
    return {
      week,
      from: start,
      to: addDays(start, 6),
      clicks: n?.clicks ?? null,
      impressions: n?.impressions ?? null,
      ctr: n?.ctr ?? null,
      position: n?.position ?? null,
    };
  });
}

/**
 * The page's Bing numbers in the totals shape the search tiles and chart
 * read: summed over the counted weeks (a URL of the page per row, so rows
 * of one week add up), `atLeast` when a week was summed from search terms or
 * is missing. `previous`: the same for the compared period, when asked, with
 * its whole weeks in `meta.previous` (`partial` when they are not as many as
 * the range's: its clicks then aren't compared, as on the Bing page).
 */
export function bingPageTotals(
  now: BingPageAnswer,
  previous?: BingPageAnswer | null,
): BingTotalsAnswer {
  const n = now.meta.weeks.count;
  const m = previous?.meta.weeks.count ?? 0;
  return {
    meta: previous
      ? {
          ...now.meta,
          previous: {
            ...previous.meta.range,
            weeks: previous.meta.weeks,
            ...(n && m && n !== m ? { partial: true } : {}),
          },
        }
      : now.meta,
    totals: bingSum(now.weeks, now.meta.weeks.count),
    ...(previous ? { previous: bingSum(previous.weeks, previous.meta.weeks.count) } : {}),
    days: [],
    weeks: bingWeekPoints(now),
  };
}

// ---------------------------------------------------------------------------
// Revenue: never added across currencies
// ---------------------------------------------------------------------------

/** One ad connector's part: the page's numbers and the site's, in its currency. */
export interface NetworkRevenue {
  id: string;
  name: string;
  currency: string | null;
  /** The page's revenue (exact text); null when the network has none for it. */
  revenue: string | null;
  /** The site's revenue in the same days. */
  siteRevenue: string | null;
  /** The page's own pageviews (the primary analytics connector), same days. */
  pageviews: number | null;
  /** The days this network's answer covers (`meta.from`, `meta.to`): networks report late, each its own. */
  from: string | null;
  to: string | null;
  days: AdsDayPoint[];
  /** The network left pages out on a day and this page had no row: its revenue is at least this. */
  atLeast?: boolean;
  /** Why the network has no revenue for the range ("No ad revenue for 7 Dec 2026 yet. …"), else null. */
  noData?: string | null;
}

export function networkRevenue(
  id: string,
  name: string,
  page: AdsPageAnswer | undefined,
  site: AdsTotalsAnswer | undefined,
): NetworkRevenue {
  return {
    id,
    name,
    currency: page?.currency ?? site?.currency ?? page?.meta.currency ?? null,
    revenue: page?.totals?.revenue ?? null,
    siteRevenue: site?.totals?.revenue ?? null,
    pageviews: page?.totals?.pageviews ?? null,
    from: page?.meta?.from ?? site?.meta?.from ?? null,
    to: page?.meta?.to ?? site?.meta?.to ?? null,
    days: page?.days ?? [],
    atLeast: !!page?.totals?.atLeast,
    noData: adsNoDataText(
      page?.meta?.range ? page.meta : site?.meta?.range ? site.meta : undefined,
    ),
  };
}

/**
 * The Revenue section's line when no network has revenue for the page: why,
 * when the networks have no day in the range yet ("No ad revenue for 7 Dec
 * 2026 yet. The newest day is 6 Dec 2026."), else that the page had none.
 */
export function revenueEmptyText(networks: NetworkRevenue[]): string {
  const reasons = networks.map((n) => n.noData);
  if (reasons.length && reasons.every((r) => !!r)) return reasons[0] as string;
  return "No ad revenue from this page in this range.";
}

/** True when every network covers the same days (none, or one, always does). */
export const sameDays = (networks: Pick<NetworkRevenue, "from" | "to">[]) =>
  networks.every((n) => n.from === networks[0]?.from && n.to === networks[0]?.to);

/** Revenue per 1,000 views, or null without views. */
const rpmOf = (revenue: number, views: number | null | undefined) =>
  typeof views === "number" && views > 0 ? (revenue / views) * 1000 : null;

/** "8 Nov – 5 Dec", with the years when they differ ("28 Dec 2026 – 3 Jan 2027"). */
export function spanText(from: string, to: string): string {
  const fmt = (day: string, year: boolean) => {
    const d = new Date(`${day}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return day;
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      ...(year ? { year: "numeric" } : {}),
      timeZone: "UTC",
    }).format(d);
  };
  const years = from.slice(0, 4) !== to.slice(0, 4);
  return from === to ? fmt(from, false) : `${fmt(from, years)} – ${fmt(to, years)}`;
}

/**
 * The days the revenue covers, from each network's answer: "Revenue for 8 Nov – 5 Dec
 * (ad networks report a few days late)", or each network's days when they differ.
 */
/** Why the revenue's days can end before the range: the tooltip by its days. */
export const REVENUE_LATE =
  "Ad networks report a few days late, so the newest days of the range may not be in yet.";

/** The revenue's days in short, by the network bar: "7 Nov – 6 Dec", or each network's. */
export function revenueDays(networks: NetworkRevenue[]): string | null {
  const known = networks.filter(
    (n): n is NetworkRevenue & { from: string; to: string } => !!n.from && !!n.to,
  );
  if (!known.length) return null;
  if (sameDays(known)) return spanText(known[0].from, known[0].to);
  return known.map((n) => `${n.name} ${spanText(n.from, n.to)}`).join(", ");
}

export function revenueDaysLine(networks: NetworkRevenue[]): string | null {
  const known = networks.filter(
    (n): n is NetworkRevenue & { from: string; to: string } => !!n.from && !!n.to,
  );
  if (!known.length) return null;
  const late = "(ad networks report a few days late)";
  if (sameDays(known)) return `Revenue for ${spanText(known[0].from, known[0].to)} ${late}`;
  return `Revenue for ${known.map((n) => `${n.name} ${spanText(n.from, n.to)}`).join(", ")} ${late}`;
}

/** One currency's revenue: never mixed with another. */
export interface CurrencyRevenue {
  currency: string | null;
  revenue: number;
  siteRevenue: number | null;
  /**
   * Revenue per 1,000 of the page's views, only when the group's networks cover the same
   * days; otherwise null and each network has its own (`rpmApart`).
   */
  rpm: number | null;
  /** The networks cover different days: no overall RPM, see each network's. */
  rpmApart: boolean;
  /** The page's views in the group's days (null when the networks' days differ). */
  views: number | null;
  /** The page's share of the site's revenue, 0 to 100. */
  share: number | null;
  /** Each network's revenue, and its RPM over its own days and pageviews. */
  networks: { id: string; name: string; revenue: number; rpm: number | null; atLeast?: boolean }[];
  /** A network left pages out on a day the page had no row: revenue, RPM and share are at least these. */
  atLeast?: boolean;
}

/**
 * The networks grouped by currency, biggest first. Each network's RPM is its
 * revenue ÷ the page's views in its own days × 1,000. The group's RPM is the
 * same over its summed revenue only when every network covers the same days;
 * revenue summed over networks is never divided by one network's views.
 */
export function revenueByCurrency(networks: NetworkRevenue[]): CurrencyRevenue[] {
  const members = new Map<string, NetworkRevenue[]>();
  const groups = new Map<string, CurrencyRevenue>();
  for (const n of networks) {
    if (n.revenue === null) continue;
    const key = n.currency ?? "";
    let g = groups.get(key);
    if (!g) {
      g = {
        currency: n.currency,
        revenue: 0,
        siteRevenue: 0,
        rpm: null,
        rpmApart: false,
        views: null,
        share: null,
        networks: [],
      };
      groups.set(key, g);
      members.set(key, []);
    }
    members.get(key)?.push(n);
    const value = Number(n.revenue);
    g.revenue += value;
    g.networks.push({
      id: n.id,
      name: n.name,
      revenue: value,
      rpm: rpmOf(value, n.pageviews),
      ...(n.atLeast ? { atLeast: true } : {}),
    });
    if (n.atLeast) g.atLeast = true;
    g.siteRevenue =
      g.siteRevenue === null || n.siteRevenue === null
        ? null
        : g.siteRevenue + Number(n.siteRevenue);
  }
  return [...groups]
    .map(([key, g]) => {
      const list = members.get(key) ?? [];
      const same = sameDays(list);
      const views = same
        ? (list.find((n) => typeof n.pageviews === "number")?.pageviews ?? null)
        : null;
      return { g, same, views };
    })
    .map(({ g, same, views }) => ({
      ...g,
      revenue: round(g.revenue, 6),
      rpm: same ? rpmOf(g.revenue, views) : null,
      rpmApart: !same,
      views,
      share:
        g.siteRevenue && g.siteRevenue > 0
          ? Math.min(100, (g.revenue / g.siteRevenue) * 100)
          : null,
      networks: g.networks.sort((a, b) => b.revenue - a.revenue),
    }))
    .sort((a, b) => b.revenue - a.revenue);
}

/**
 * The page's views as the ad answers count them, when every network with views covers
 * the same days; null when their days differ (each network's RPM uses its own views).
 */
export function pageViewsOf(networks: NetworkRevenue[]): number | null {
  const counted = networks.filter((n) => typeof n.pageviews === "number");
  return sameDays(counted) ? (counted[0]?.pageviews ?? null) : null;
}

/** The note when a currency's networks cover different days, so no overall RPM is shown. */
export const RPM_APART_NOTE =
  "The ad networks cover different days, so RPM is shown per network, each over its own days, with no overall RPM.";

/** The note when the networks use more than one currency. */
export const currencyNote = (groups: CurrencyRevenue[]) =>
  groups.length > 1
    ? `The ad networks pay in different currencies (${groups.map((g) => g.currency ?? "unknown").join(", ")}), so their revenue is shown apart, never added up.`
    : null;

/** "3.4%", "<0.1%". */
export function percentText(v: number | null): string | null {
  if (v === null) return null;
  if (v === 0) return "0%";
  if (v < 0.05) return "<0.1%";
  return `${v.toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// The extra Quick glance tiles: search and revenue next to the traffic
// ---------------------------------------------------------------------------

/**
 * Days put into the chart's steps: each day goes to the last step that
 * starts on or before it (`starts`: the traffic chart's times, by day, week
 * or month). With no steps, or hourly steps (search and ad days have no
 * hours), each day is its own step.
 */
/** A YYYY-MM-DD date moved by whole days. */
function shiftDay(date: string, days: number): string {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + days);
  return t.toISOString().slice(0, 10);
}

/** The month after a YYYY-MM month. */
function shiftMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

export function stepsOf(starts: string[], step: StepKey): string[] | null {
  if (!starts.length || step === "hour") return null;
  return starts.map((t) => t.slice(0, 10));
}

export function bucket<T extends { date: string }>(
  days: T[],
  starts: string[] | null,
): { time: string; days: T[] }[] {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  if (!starts) return sorted.map((d) => ({ time: d.date, days: [d] }));
  const out = starts.map((time) => ({ time, days: [] as T[] }));
  for (const d of sorted) {
    let i = -1;
    for (let k = 0; k < starts.length; k++) if ((starts[k] as string) <= d.date) i = k;
    if (i >= 0) out[i]?.days.push(d);
  }
  return out;
}

const pctChange = (from: number | null, to: number | null) =>
  from === null || to === null || from === 0 ? null : ((to - from) / from) * 100;

export const SEARCH_CLICKS_ID = "search-clicks";
export const SEARCH_POSITION_ID = "search-position";
/** Bing's position, when Google's has SEARCH_POSITION_ID. */
export const SEARCH_BING_POSITION_ID = "search-position-bing";
export const REVENUE_ID = "revenue";
export const RPM_ID = "rpm";

interface SearchTileInput {
  google: GscTotalsAnswer | undefined;
  bing: BingTotalsAnswer | undefined;
  hasGoogle: boolean;
  hasBing: boolean;
  /** The traffic chart's step starts and step. */
  starts: string[];
  step: StepKey;
  compare: CompareKey;
}

const engineSub = (g: boolean, b: boolean) =>
  g && b ? "Google + Bing" : g ? "Google" : b ? "Bing" : undefined;

/**
 * The engines that have numbers in one period but not the other ("no earlier Bing data"),
 * or null when both periods have the same engines. Their clicks can't be compared.
 */
export function engineGap(now: EngineTotals, was: EngineTotals): string | null {
  const engines = [
    ["Google", !!now.google, !!was.google],
    ["Bing", !!now.bing, !!was.bing],
  ] as const;
  const missing = (when: string, n: boolean, w: boolean) => {
    const names = engines.filter((e) => e[1] === n && e[2] === w).map((e) => e[0]);
    return names.length ? `no ${when} ${names.join(" or ")} data` : null;
  };
  const notes = [missing("earlier", true, false), missing("current", false, true)].filter(Boolean);
  return notes.length ? notes.join("; ") : null;
}

/**
 * An engine whose compared period has data for a different number of days
 * (Bing: whole weeks) than the range: how much ("5 days"), as the search
 * pages say it. Its clicks are then not compared: a sum over fewer days is
 * not a drop.
 */
function unevenEngine(
  a: GscTotalsAnswer | BingTotalsAnswer | undefined,
  unit: "day" | "week",
): string | null {
  const prev = a?.meta?.previous;
  if (!a?.previous || !prev?.partial) return null;
  const n = unit === "week" ? (prev as { weeks?: { count: number } }).weeks?.count : prev.days;
  return n === undefined ? "a different number of days" : countOf(n, unit);
}

/** A change only between two exact numbers: never from or to an "at least". */
const exactChange = (
  was: { clicks: number; atLeast: boolean } | null,
  now: { clicks: number; atLeast: boolean } | null,
) => (now && was && !now.atLeast && !was.atLeast ? pctChange(was.clicks, now.clicks) : null);

/**
 * Search clicks (Google and Bing added up), then each engine's average
 * position on its own tile (never one number for both: each engine ranks the
 * page its own way). When Bing has numbers in the range, clicks chart by
 * Bing's weeks (engineSteps: Google's days outside them are steps of their
 * own), so the tile charts by week whatever the traffic chart's step. Google's
 * position follows the traffic chart's steps; Bing's is by its weeks.
 */
export function searchTiles(input: SearchTileInput): QuickGlanceMetric[] {
  const { google, bing, hasGoogle, hasBing, compare } = input;
  const sub = engineSub(hasGoogle, hasBing);
  const now = engineTotals(google?.totals, bing?.totals);
  const earlierOn = compare !== "none";
  const was = earlierOn ? engineTotals(google?.previous, bing?.previous) : null;
  // An engine with numbers now but none earlier (or the other way round) would show its whole
  // count as growth: then no change and no "vs", with one short note on the tile.
  const missingEarlier = was && now ? engineGap(now, was) : null;
  // An engine whose two periods have data for different numbers of days:
  // no change. With one engine its earlier clicks say how many days ("50 in
  // 5 days", as on the search pages); with both, the tile's note says it.
  const uneven = was
    ? (
        [
          ["Google", unevenEngine(google, "day")],
          ["Bing", unevenEngine(bing, "week")],
        ] as const
      ).filter((e): e is readonly ["Google" | "Bing", string] => e[1] !== null)
    : [];
  const alone = !(hasGoogle && hasBing);
  const unevenNote = alone
    ? null
    : uneven.map(([name, n]) => `earlier ${name} data covers ${n}`).join("; ") || null;
  const clicksSub = missingEarlier ?? unevenNote ?? undefined;

  const weekly = engineSteps(google?.days, hasBing ? bing?.weeks : undefined);
  const starts = stepsOf(input.starts, input.step);
  const gSteps = google ? bucket(google.days, starts) : [];
  let clicks: SeriesPoint[] = [];
  let clicksStep: StepKey | undefined;
  if (weekly.step === "week") {
    clicksStep = "week";
    clicks = weekly.points.map((p) => ({
      time: p.time,
      value: p.google === null && p.bing === null ? null : (p.google ?? 0) + (p.bing ?? 0),
    }));
  } else if (google) {
    if (!starts) clicksStep = "day";
    clicks = gSteps.map((s) => ({
      time: s.time,
      value: s.days.length ? s.days.reduce((n, d) => n + d.clicks, 0) : null,
      ...(s.days.some((d) => d.fresh) ? { fresh: true } : {}),
    }));
  }

  const tiles: QuickGlanceMetric[] = [
    {
      id: SEARCH_CLICKS_ID,
      label: "Search clicks",
      ...(sub ? { source: sub } : {}),
      ...(clicksSub ? { sub: clicksSub } : {}),
      value: now ? countText(now.clicks, now.atLeast) : null,
      earlier:
        was && !missingEarlier
          ? `${countText(was.clicks, was.atLeast)}${alone && uneven[0] ? ` in ${uneven[0][1]}` : ""}`
          : null,
      change: missingEarlier || uneven.length ? null : exactChange(was, now),
      better: "up",
      current: clicks,
      earlierSeries: [],
      formatValue: fullNumber,
      formatAxis: compactNumber,
      ...(clicksStep ? { step: clicksStep } : {}),
    },
  ];

  const positionTile = (
    id: string,
    engine: "Google" | "Bing",
    pos: number | null | undefined,
    wasPos: number | null | undefined,
    series: SeriesPoint[],
    step: StepKey | undefined,
  ): QuickGlanceMetric => {
    const diff =
      typeof pos === "number" && typeof wasPos === "number" ? round(pos - wasPos, 1) : null;
    return {
      id,
      label: "Avg position",
      source: engine,
      value: typeof pos === "number" ? positionText(pos) : null,
      // The engine answered and has no position: it showed the page in no search.
      ...(pos === null ? { note: `${engine} showed it in no search in this range.` } : {}),
      // No earlier position: no "vs —".
      earlier: earlierOn && typeof wasPos === "number" ? positionText(wasPos) : null,
      change: diff,
      ...(diff !== null ? { changeLabel: Math.abs(diff).toFixed(1) } : {}),
      better: "down",
      current: series,
      earlierSeries: [],
      formatValue: positionText,
      formatAxis: (v) => (Number.isInteger(v) ? String(v) : positionText(v)),
      reverseAxis: true,
      ...(step ? { step } : {}),
    };
  };
  if (hasGoogle)
    tiles.push(
      positionTile(
        SEARCH_POSITION_ID,
        "Google",
        google?.totals?.position,
        google?.previous?.position,
        gSteps.map((s) => ({
          time: s.time,
          value: weightedPosition(
            s.days.map((d) => ({ position: d.position, impressions: d.impressions })),
          ),
        })),
        starts ? undefined : "day",
      ),
    );
  if (hasBing)
    tiles.push(
      positionTile(
        hasGoogle ? SEARCH_BING_POSITION_ID : SEARCH_POSITION_ID,
        "Bing",
        bing?.totals?.position,
        bing?.previous?.position,
        (bing?.weeks ?? []).map((w) => ({ time: w.from, value: w.position })),
        "week",
      ),
    );
  return withFreshLabel(tiles, STILL_PROCESSING);
}

interface RevenueTileInput {
  groups: CurrencyRevenue[];
  networks: NetworkRevenue[];
  /** The page's views per traffic step (for RPM by step), by the step's start. */
  viewsByStep: Map<string, number | null>;
  starts: string[];
  step: StepKey;
}

/**
 * Revenue and RPM. In one currency: the sum, and a series by the traffic
 * chart's steps. In several: no number (they can't be added up); the Revenue
 * section shows each currency apart.
 */
export function revenueTiles(input: RevenueTileInput): QuickGlanceMetric[] {
  const { groups, networks } = input;
  const one = groups.length === 1 ? (groups[0] as CurrencyRevenue) : null;
  const mixed = groups.length > 1;
  const currency = one?.currency ?? null;
  const starts = stepsOf(input.starts, input.step);
  const ownStep: StepKey | undefined = starts ? undefined : "day";
  const days = one
    ? networks.filter((n) => (n.currency ?? null) === currency).flatMap((n) => n.days)
    : [];
  const steps = bucket(days, starts);
  const revenue: SeriesPoint[] = steps.map((s) => {
    const values = s.days.map((d) => d.revenue).filter((v): v is string => v !== null);
    return {
      time: s.time,
      value: values.length ? values.reduce((n, v) => n + Number(v), 0) : null,
      ...(s.days.some((d) => d.fresh) ? { fresh: true } : {}),
    };
  });
  // Networks report late: a step that reaches past the last day every network has (or starts
  // before the first) has revenue for fewer days than its views. No RPM for it, so a step's
  // RPM never divides part of its revenue by all of its views.
  const covering = one ? networks.filter((n) => (n.currency ?? null) === currency) : [];
  const coverFrom = covering
    .map((n) => n.from)
    .reduce<string | null>((m, d) => (d && (!m || d > m) ? d : m), null);
  const coverTo = covering.some((n) => !n.to)
    ? null
    : covering
        .map((n) => n.to as string)
        .reduce<string | null>((m, d) => (!m || d < m ? d : m), null);
  const stepEnd = (i: number): string => {
    const next = starts?.[i + 1];
    if (next) return shiftDay(next, -1);
    const start = steps[i]?.time as string;
    if (input.step === "week") return shiftDay(start, 6);
    if (input.step === "month") return shiftDay(`${shiftMonth(start.slice(0, 7))}-01`, -1);
    return start;
  };
  const covered = (i: number) =>
    !starts ||
    !coverTo ||
    ((!coverFrom || (steps[i]?.time as string) >= coverFrom) && stepEnd(i) <= coverTo);
  const rpm: SeriesPoint[] = revenue.map((p, i) => {
    const views = starts ? input.viewsByStep.get(p.time) : null;
    return {
      time: p.time,
      value:
        p.value !== null && typeof views === "number" && views > 0 && covered(i)
          ? (p.value / views) * 1000
          : null,
    };
  });
  const fmt = (v: number) => money(v, currency) ?? "—";
  const sub = mixed ? `${groups.length} currencies` : undefined;
  const common = {
    earlier: null,
    change: null,
    better: "up" as const,
    earlierSeries: [],
    formatValue: fmt,
    formatAxis: fmt,
    ...(ownStep ? { step: ownStep } : {}),
    freshLabel: CAN_STILL_CHANGE,
  };
  return [
    {
      id: REVENUE_ID,
      label: "Revenue",
      ...(sub ? { sub } : {}),
      value: one ? money(one.revenue, currency) : null,
      current: one ? revenue : [],
      ...common,
    },
    {
      id: RPM_ID,
      label: "RPM",
      ...(sub ? { sub } : {}),
      value: one ? money(one.rpm, currency) : null,
      // Networks on different days: no overall RPM (the Revenue section shows each one's).
      current: one && !one.rpmApart ? rpm : [],
      ...common,
    },
  ];
}

// ---------------------------------------------------------------------------
// Backlinks
// ---------------------------------------------------------------------------

export type BacklinksView =
  | { state: "list"; total: number; siteCount: number; sites: { domain: string; links: number }[] }
  | { state: "unavailable"; text: string }
  | { state: "connect"; text: string }
  | { state: "none" };

/** Bing reads links weekly for its most-linked pages only: 0 elsewhere isn't "no links". */
export const BACKLINKS_TOP_ONLY =
  "Bing hasn't listed any links to this page. It lists links for a site's most-linked pages only.";

export function backlinksView(report: PageReport): BacklinksView {
  const b = report.backlinks;
  if (b && "unavailable" in b) return { state: "unavailable", text: b.unavailable };
  if (b && "total" in b) {
    if (b.total === 0) return { state: "unavailable", text: BACKLINKS_TOP_ONLY };
    return { state: "list", total: b.total, siteCount: b.siteCount, sites: b.sites };
  }
  const line = connectLine("links", report.sources);
  if (line) return { state: "connect", text: line };
  return { state: "none" };
}

/** GET bing/backlinks?page=KEY: every link Bing lists now, with its anchor text. */
export interface BacklinkListAnswer {
  total: number;
  empty: boolean;
  backlinks: {
    page: string;
    pageKey: string;
    sourceUrl: string;
    anchorText: string | null;
    /** The day Pragnatics first saw the link (or its current anchor text). */
    since: string;
  }[];
}

/** "36 links from 14 sites". */
export const backlinksLine = (total: number, sites: number) =>
  `${fullNumber(total)} ${total === 1 ? "link" : "links"} from ${fullNumber(sites)} ${sites === 1 ? "site" : "sites"}`;

export { ctrText };
