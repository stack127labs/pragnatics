// Turns Bing Webmaster API answers into Pragnatics rows.
//
// - The envelope of an answer (`{"d": …}` with a list or an object) must match,
//   or the sync stops with a ServiceFormatError.
// - Rows are checked one by one. A bad row is set aside (rejected), so one
//   strange row never blocks a sync.
// - Backlink and site issue rows are only known from Microsoft's docs (the
//   tested site had none), so they are read loosely and kept as Bing gives them.

import { z } from "zod";
import { ServiceFormatError } from "../types.ts";

/** A row Pragnatics could not read, set aside with its reason. */
export interface BingReject {
  sourceId: string;
  reason: string;
  raw: unknown;
}

export interface Translated<T> {
  rows: T[];
  rejected: BingReject[];
}

/** Rows a list may set aside before Pragnatics assumes Bing's format changed: over 10 and over 1%. */
const MAX_REJECTED = { rows: 10, share: 0.01 };

// ---------------------------------------------------------------------------
// Dates: Bing sends `/Date(1761264000000)/`, sometimes with a `+0000` offset.
// The number is milliseconds since 1970 in UTC.
// ---------------------------------------------------------------------------

const DATE = /^\/Date\((-?\d+)([+-]\d{4})?\)\/$/;

/** A Bing date as a Date, or null for a missing date (Bing sends year 1 for "never"). */
export function bingDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const match = DATE.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]));
  return date.getUTCFullYear() < 1990 ? null : date;
}

/** The UTC day (YYYY-MM-DD) of a Bing date. */
const dayOf = (date: Date) => date.toISOString().slice(0, 10);

const bingDay = z.string().transform((value, ctx) => {
  const date = bingDate(value);
  if (!date) {
    ctx.addIssue({ code: "custom", message: `not a Bing date: ${value.slice(0, 40)}` });
    return z.NEVER;
  }
  return dayOf(date);
});
const count = z.number().int().nonnegative();
const optionalDate = z.unknown().transform((value) => bingDate(value));

// ---------------------------------------------------------------------------
// Envelopes
// ---------------------------------------------------------------------------

const envelope = z.object({ d: z.unknown() });

/** The `d` of an answer, checked to be a list or an object. */
export function answerBody(method: string, value: unknown, kind: "list" | "object"): unknown {
  const parsed = envelope.safeParse(value);
  const body = parsed.success ? parsed.data.d : undefined;
  const ok =
    kind === "list"
      ? Array.isArray(body)
      : body !== null && typeof body === "object" && !Array.isArray(body);
  if (!ok)
    throw new ServiceFormatError(
      `Bing's answer to ${method} is not in the expected format (expected {"d": ${kind === "list" ? "[…]" : "{…}"}}). ` +
        "Bing may have changed its API: check for a Pragnatics update.",
    );
  return body;
}

function describe(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "unexpected format";
  const where = issue.path.length > 0 ? issue.path.join(".") : "row";
  return `${where}: ${issue.message}`;
}

/** Reads every row of a list answer, setting bad rows aside. */
function rows<T>(
  method: string,
  value: unknown,
  schema: z.ZodType<T>,
  id: (raw: unknown, index: number) => string = (_, i) => String(i),
): Translated<T> {
  const list = answerBody(method, value, "list") as unknown[];
  const out: Translated<T> = { rows: [], rejected: [] };
  list.forEach((raw, index) => {
    const parsed = schema.safeParse(raw);
    if (parsed.success) out.rows.push(parsed.data);
    else
      out.rejected.push({
        sourceId: `${method}:${id(raw, index)}`.slice(0, 500),
        reason: describe(parsed.error),
        raw,
      });
  });
  if (
    out.rejected.length > MAX_REJECTED.rows &&
    out.rejected.length > list.length * MAX_REJECTED.share
  )
    throw new ServiceFormatError(
      `Bing's answer to ${method} has ${out.rejected.length} of ${list.length} rows Pragnatics cannot read ` +
        `(first: ${out.rejected[0]?.reason}). Bing may have changed its API: check for a Pragnatics update.`,
    );
  return out;
}

const field = (raw: unknown, name: string) =>
  raw && typeof raw === "object" ? (raw as Record<string, unknown>)[name] : undefined;
const textId = (name: string) => (raw: unknown, index: number) => {
  const value = field(raw, name);
  return typeof value === "string" ? value : String(index);
};

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

export interface BingSite {
  url: string;
  verified: boolean;
}

const site = z.object({ Url: z.string().min(1), IsVerified: z.boolean() });

/** GetUserSites: the sites in the account. The verification codes are never kept. */
export function translateSites(value: unknown): BingSite[] {
  return rows("GetUserSites", value, site).rows.map((s) => ({
    url: s.Url,
    verified: s.IsVerified,
  }));
}

// ---------------------------------------------------------------------------
// Daily totals: GetRankAndTrafficStats (site) and GetQueryTrafficStats (one term)
// ---------------------------------------------------------------------------

export interface BingDay {
  day: string;
  clicks: number;
  impressions: number;
}

const dayRow = z
  .object({ Date: bingDay, Clicks: count, Impressions: count })
  .transform((r) => ({ day: r.Date, clicks: r.Clicks, impressions: r.Impressions }));

export function translateDays(method: string, value: unknown): Translated<BingDay> {
  return rows(method, value, dayRow, textId("Date"));
}

// ---------------------------------------------------------------------------
// Weekly lists: GetQueryStats (terms), GetPageStats (pages; the page URL is in
// `Query`) and GetPageQueryStats (terms of one page). `AvgClickPosition` is
// always -1, so only the impression position is kept.
// ---------------------------------------------------------------------------

export interface BingWeekRow {
  week: string;
  /** The search term, or the page URL for GetPageStats. */
  key: string;
  clicks: number;
  impressions: number;
  position: number | null;
}

const position = z
  .number()
  .nullish()
  .transform((v) => (v === undefined || v === null || v < 0 ? null : v));

const weekRow = z
  .object({
    Date: bingDay,
    Query: z.string().min(1),
    Clicks: count,
    Impressions: count,
    AvgImpressionPosition: position,
  })
  .transform((r) => ({
    week: r.Date,
    key: r.Query,
    clicks: r.Clicks,
    impressions: r.Impressions,
    position: r.AvgImpressionPosition,
  }));

export function translateWeeks(method: string, value: unknown): Translated<BingWeekRow> {
  return rows(method, value, weekRow, textId("Query"));
}

// ---------------------------------------------------------------------------
// Position details for one term on one page: GetQueryPageDetailStats
// ---------------------------------------------------------------------------

export interface BingPositionRow {
  week: string;
  position: number;
  clicks: number;
  impressions: number;
}

const positionRow = z
  .object({ Date: bingDay, Position: z.number().int(), Clicks: count, Impressions: count })
  .transform((r) => ({
    week: r.Date,
    position: r.Position,
    clicks: r.Clicks,
    impressions: r.Impressions,
  }));

export function translatePositions(value: unknown): Translated<BingPositionRow> {
  return rows("GetQueryPageDetailStats", value, positionRow);
}

// ---------------------------------------------------------------------------
// Crawl numbers per day: GetCrawlStats
// ---------------------------------------------------------------------------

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

/** A count Bing may leave out: read as 0. */
const crawlCount = count.nullish().transform((v) => v ?? 0);

const crawlRow = z
  .object({
    Date: bingDay,
    CrawledPages: count,
    InIndex: count,
    InLinks: crawlCount,
    CrawlErrors: crawlCount,
    Code2xx: crawlCount,
    Code301: crawlCount,
    Code302: crawlCount,
    Code4xx: crawlCount,
    Code5xx: crawlCount,
    AllOtherCodes: crawlCount,
    BlockedByRobotsTxt: crawlCount,
    ConnectionTimeout: crawlCount,
    DnsFailures: crawlCount,
    ContainsMalware: crawlCount,
  })
  .transform((r) => ({
    day: r.Date,
    crawled: r.CrawledPages,
    inIndex: r.InIndex,
    linksIn: r.InLinks,
    crawlErrors: r.CrawlErrors,
    code2xx: r.Code2xx,
    code301: r.Code301,
    code302: r.Code302,
    code4xx: r.Code4xx,
    code5xx: r.Code5xx,
    otherCodes: r.AllOtherCodes,
    blockedByRobots: r.BlockedByRobotsTxt,
    timeouts: r.ConnectionTimeout,
    dnsFailures: r.DnsFailures,
    malware: r.ContainsMalware,
  }));

export function translateCrawl(value: unknown): Translated<BingCrawlDay> {
  return rows("GetCrawlStats", value, crawlRow, textId("Date"));
}

// ---------------------------------------------------------------------------
// One page: GetUrlInfo
// ---------------------------------------------------------------------------

export interface BingUrlInfo {
  page: string;
  discoveredAt: Date | null;
  lastCrawledAt: Date | null;
  httpStatus: number | null;
  documentSize: number | null;
  linksIn: number | null;
}

const optionalCount = z
  .number()
  .int()
  .nullish()
  .transform((v) => v ?? null);

const urlInfo = z
  .object({
    Url: z.string().min(1),
    DiscoveryDate: optionalDate,
    LastCrawledDate: optionalDate,
    HttpStatus: optionalCount,
    DocumentSize: optionalCount,
    AnchorCount: optionalCount,
  })
  .transform((r) => ({
    page: r.Url,
    discoveredAt: r.DiscoveryDate,
    lastCrawledAt: r.LastCrawledDate,
    httpStatus: r.HttpStatus,
    documentSize: r.DocumentSize,
    linksIn: r.AnchorCount,
  }));

/** GetUrlInfo for one page. A page Bing does not know may come back without a URL: use `page`. */
export function translateUrlInfo(value: unknown, page: string): BingUrlInfo {
  const body = answerBody("GetUrlInfo", value, "object") as Record<string, unknown>;
  const parsed = urlInfo.safeParse({ ...body, Url: body.Url || page });
  if (!parsed.success)
    throw new ServiceFormatError(
      `Bing's answer to GetUrlInfo is not in the expected format (${describe(parsed.error)}). ` +
        "Bing may have changed its API: check for a Pragnatics update.",
    );
  return { ...parsed.data, page };
}

// ---------------------------------------------------------------------------
// Sitemaps: GetFeeds
// ---------------------------------------------------------------------------

export interface BingSitemap {
  url: string;
  type: string | null;
  status: string | null;
  urlCount: number | null;
  submittedAt: Date | null;
  lastCrawledAt: Date | null;
  size: number | null;
  compressed: boolean | null;
}

const text = z
  .string()
  .nullish()
  .transform((v) => v ?? null);

const feed = z
  .object({
    Url: z.string().min(1),
    Type: text,
    Status: text,
    UrlCount: optionalCount,
    Submitted: optionalDate,
    LastCrawled: optionalDate,
    FileSize: optionalCount,
    Compressed: z
      .boolean()
      .nullish()
      .transform((v) => v ?? null),
  })
  .transform((r) => ({
    url: r.Url,
    type: r.Type,
    status: r.Status,
    urlCount: r.UrlCount,
    submittedAt: r.Submitted,
    lastCrawledAt: r.LastCrawled,
    size: r.FileSize,
    compressed: r.Compressed,
  }));

export function translateSitemaps(value: unknown): Translated<BingSitemap> {
  return rows("GetFeeds", value, feed, textId("Url"));
}

// ---------------------------------------------------------------------------
// Site issues and settings, kept as Bing gives them. Row shapes from
// Microsoft's IWebmasterApi docs: crawl issues and blocked URLs have `Url`,
// query parameters have `Parameter`, deep link blocks have `SearchUrl` and
// `DeepLinkUrl`. Anything else is keyed by its whole JSON.
// ---------------------------------------------------------------------------

export const BING_ISSUE_METHODS = {
  crawl_issue: "GetCrawlIssues",
  blocked_url: "GetBlockedUrls",
  deep_link_block: "GetDeepLinkBlocks",
  query_parameter: "GetQueryParameters",
  connected_page: "GetConnectedPages",
} as const;
export type BingIssueListKind = keyof typeof BING_ISSUE_METHODS;

export interface BingIssue {
  item: string;
  data: Record<string, unknown>;
}

/** The same JSON for the same value, whatever the key order. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value ?? null);
}

function issueItem(row: Record<string, unknown>): string {
  const pick = (name: string) => (typeof row[name] === "string" ? (row[name] as string) : "");
  const key =
    pick("Url") ||
    pick("Parameter") ||
    [pick("SearchUrl"), pick("DeepLinkUrl")].filter(Boolean).join(" ") ||
    stableJson(row);
  return key.slice(0, 2000);
}

/** One of the site issue lists. Rows that are not objects are set aside. */
export function translateIssues(kind: BingIssueListKind, value: unknown): Translated<BingIssue> {
  const method = BING_ISSUE_METHODS[kind];
  const result = rows(method, value, z.record(z.string(), z.unknown()));
  // Two rows with the same key are one item: keep the last.
  const byItem = new Map(result.rows.map((data) => [issueItem(data), data]));
  return {
    rows: [...byItem].map(([item, data]) => ({ item, data })),
    rejected: result.rejected,
  };
}

/** GetCrawlSettings: one object, kept as one item. */
export function translateCrawlSettings(value: unknown): BingIssue {
  const data = answerBody("GetCrawlSettings", value, "object") as Record<string, unknown>;
  return { item: "settings", data };
}

// ---------------------------------------------------------------------------
// Backlinks: GetLinkCounts (pages with links in), then GetUrlLinks (the
// linking pages of one page). Both are paged.
// ---------------------------------------------------------------------------

export interface BingLinkCounts {
  links: { page: string; count: number }[];
  totalPages: number;
}

export interface BingUrlLinks {
  links: { sourceUrl: string; anchorText: string | null }[];
  totalPages: number;
}

/** A paged answer: its list (bad items are skipped) and the number of pages. */
function readPaged<T>(
  method: string,
  value: unknown,
  list: string,
  item: z.ZodType<T>,
): { rows: T[]; totalPages: number } {
  const body = answerBody(method, value, "object") as Record<string, unknown>;
  const items = body[list] ?? [];
  const totalPages = body.TotalPages ?? 0;
  if (!Array.isArray(items) || typeof totalPages !== "number")
    throw new ServiceFormatError(
      `Bing's answer to ${method} is not in the expected format (expected ${list} and TotalPages). ` +
        "Bing may have changed its API: check for a Pragnatics update.",
    );
  const rows: T[] = [];
  for (const raw of items) {
    const row = item.safeParse(raw);
    if (row.success) rows.push(row.data);
  }
  return { rows, totalPages };
}

const linkCount = z
  .object({ Url: z.string().min(1), Count: z.number().int().nonnegative().nullish() })
  .transform((r) => ({ page: r.Url, count: r.Count ?? 0 }));

export function translateLinkCounts(value: unknown): BingLinkCounts {
  const { rows: links, totalPages } = readPaged("GetLinkCounts", value, "Links", linkCount);
  return { links, totalPages };
}

const linkDetail = z
  .object({ Url: z.string().min(1), AnchorText: text })
  .transform((r) => ({ sourceUrl: r.Url, anchorText: r.AnchorText }));

export function translateUrlLinks(value: unknown): BingUrlLinks {
  const { rows: links, totalPages } = readPaged("GetUrlLinks", value, "Details", linkDetail);
  return { links, totalPages };
}
