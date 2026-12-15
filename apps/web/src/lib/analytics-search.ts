// A website analytics connector page's choices as they live in the address
// (/p/SLUG/connectors/ID?range=7d&step=hour&compare=year&country=US). Its own
// small file: the router reads it for validateSearch, so it stays in the
// first file the app loads.
//
// Filters: one key per field, repeated for several values (any of them):
// `?country=US&country=IN`; "is not" puts `not_` before the field:
// `?not_device=tablet` (none of them). The router writes and reads repeated
// keys (lib/search-params.ts). Old links with one value (`?page=/blog`) read
// the same as before. An empty value (`?referrer=`) is the rows with no
// value, the lists' "(none)" and "Unknown" rows (the API's empty filter
// value, docs/api.md).

export const RANGE_KEYS = [
  "today",
  "yesterday",
  "7d",
  "30d",
  "90d",
  "month",
  "last-month",
  "year",
  "all",
  "custom",
] as const;
export type RangeKey = (typeof RANGE_KEYS)[number];

export const STEP_KEYS = ["hour", "day", "week", "month"] as const;
export type StepKey = (typeof STEP_KEYS)[number];

/** `?per=`: the calendar unit custom days move by with the period arrows. */
export const PER_KEYS = ["month", "year"] as const;
export type StepPer = (typeof PER_KEYS)[number];

/** What the totals are compared with. `previous` is the default and stays out of the address. */
export const COMPARE_KEYS = ["previous", "year", "none"] as const;
export type CompareKey = (typeof COMPARE_KEYS)[number];

/**
 * `?compare=connector:ID`: the same days counted by another website analytics
 * connector of the project (the Traffic page and an analytics connector's
 * page). Other pages read it as the default (previous period).
 */
export type ToolCompare = `connector:${string}`;
export const TOOL_COMPARE = "connector:";
/** A connector ID as the address carries it: letters, digits and dashes (a UUID). */
const TOOL_ID = /^connector:[A-Za-z0-9-]{1,64}$/;
export const isToolCompare = (v: unknown): v is ToolCompare =>
  typeof v === "string" && TOOL_ID.test(v);

/**
 * `?source=connector:ID`: the website analytics connector the numbers come
 * from on the website's Traffic page, the page groups and the Page report
 * (the Source menu); left out for the project's primary. An ID that isn't
 * one of the project's analytics connectors reads as the primary
 * (lib/analytics.ts sourceOf). Other pages ignore it.
 */
export type SourceChoice = ToolCompare;

/**
 * `?type=`: Google's search type on a Search Console connector page. Web is
 * the default and stays out of the address; other pages ignore it.
 */
export const SEARCH_TYPE_KEYS = [
  "web",
  "image",
  "video",
  "news",
  "discover",
  "googleNews",
  "webMultimodal",
] as const;
export type SearchTypeKey = (typeof SEARCH_TYPE_KEYS)[number];

/**
 * The fields a page can be filtered by, each its own address key
 * (`?page=/blog&country=US`, `?not_device=tablet`), in the order the chips
 * show them. The same names as the API's filter fields and `top?by=`
 * breakdowns.
 */
export const FILTER_KEYS = [
  "group",
  "page",
  "title",
  "entry_page",
  "exit_page",
  "channel",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "country",
  "region",
  "city",
  "language",
  "device",
  "browser",
  "os",
  "screen",
  "event",
] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

/** The address key for "is not": `not_country`. */
export type NotFilterKey = `not_${FilterKey}`;
export const notKey = (field: FilterKey): NotFilterKey => `not_${field}`;

/**
 * The Indexing page's bar rows (`?pages=`): which pages the list under the
 * bars shows, one engine's or the site check's part. The same names as the
 * API's `cards/indexing?part=`.
 */
export const SITE_HEALTH_PARTS = [
  "site.ok",
  "site.redirects",
  "site.not_found",
  "site.errors",
  "site.blocked",
  "site.not_read",
  "google.indexed",
  "google.redirect",
  "google.not_indexed",
  "google.unknown",
  "google.other",
  "google.not_inspected",
  "bing.in_results",
  "bing.crawled",
  "bing.neither",
] as const;
export type SiteHealthPart = (typeof SITE_HEALTH_PARTS)[number];

/** The page's choices. A missing key is its default (30 days, the range's own step, previous period, no filter). */
export type AnalyticsSearch = {
  range?: RangeKey;
  /** Custom only: days (YYYY-MM-DD) in the project's time zone, both included. */
  from?: string;
  to?: string;
  /**
   * Custom only: the days are a whole calendar month or year that the period
   * arrows move by that unit. Without it custom days move by their length.
   */
  per?: StepPer;
  /** The chart's step, when the person picked one. */
  step?: StepKey;
  compare?: Exclude<CompareKey, "previous"> | ToolCompare;
  /** The analytics tool the numbers come from, when not the primary (`connector:ID`). */
  source?: SourceChoice;
  /** Search Console only: the search type, when not web. */
  type?: Exclude<SearchTypeKey, "web">;
  /** Bing and Search Console: the Crawl tab (Overview, the default, stays out). */
  view?: "crawl";
  /** An ad connector's page: every ad connector of the project together (else this one alone). */
  ads?: "all";
  /** The Indexing page: the bar row whose pages the list shows. */
  pages?: SiteHealthPart;
  /** Performance filters on page metrics: e.g. `pageviews>=100`, `bounceRate>70`. */
  pf?: string[];
} & Partial<Record<FilterKey | NotFilterKey, string[]>>;

export const DEFAULT_RANGE: RangeKey = "30d";

export const isDay = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

const oneOf = <T extends string>(v: unknown, values: readonly T[]): T | undefined =>
  typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : undefined;

/**
 * One filter value from the address. The router reads values that look like
 * JSON as JSON, so a value such as `2026` (a campaign) comes back a number.
 * An empty value is the rows with no value (Unknown, "(none)").
 */
function filterValue(v: unknown): string | undefined {
  return typeof v === "string"
    ? v
    : typeof v === "number" && Number.isFinite(v)
      ? String(v)
      : undefined;
}

/** A field's values from the address: one value or a repeated key, each once. */
function filterValues(v: unknown): string[] {
  const all = (Array.isArray(v) ? v : [v]).map(filterValue);
  return [...new Set(all.filter((x): x is string => x !== undefined))];
}

/** Most performance filters one address keeps (matches @pragnatics/stats). */
export const MAX_METRIC_FILTERS = 20;

const METRIC_FILTER_RE =
  /^(pageviews|visitors|visits|bounceRate|avgVisitDuration)(>=|<=|>|<)(\d+(?:\.\d+)?)$/;

function validMetricFilters(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : [v];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    const match = METRIC_FILTER_RE.exec(trimmed);
    if (!match) continue;
    const [, metric, op, num] = match;
    const n = Number(num);
    if (!Number.isFinite(n) || n < 0) continue;
    if (metric === "bounceRate" && n > 100) continue;
    const canonical = `${metric}${op}${n}`;
    if (!out.includes(canonical)) out.push(canonical);
    if (out.length >= MAX_METRIC_FILTERS) break;
  }
  return out;
}

/** Every address key the page reads. */
const OWN_KEYS = [
  "range",
  "from",
  "to",
  "per",
  "step",
  "compare",
  "source",
  "type",
  "view",
  "ads",
  "pages",
  "pf",
  ...FILTER_KEYS,
  ...FILTER_KEYS.map(notKey),
] as const;

/**
 * The router's validateSearch: keeps only known, valid choices; the defaults
 * stay out. Every key the page reads is in the answer, undefined when it is
 * missing, a default or not valid: the router lays a route's answer over the
 * address as it was typed, so a key left out would keep the typed value
 * (`?range=last_90_days` would reach the page as it is).
 */
export function parseAnalyticsSearch(raw: Record<string, unknown>): AnalyticsSearch {
  const out: AnalyticsSearch = Object.fromEntries(OWN_KEYS.map((key) => [key, undefined]));
  const range = oneOf(raw.range, RANGE_KEYS);
  if (range && range !== DEFAULT_RANGE) out.range = range;
  if (range === "custom") {
    if (isDay(raw.from)) out.from = raw.from;
    if (isDay(raw.to)) out.to = raw.to;
    const per = oneOf(raw.per, PER_KEYS);
    if (per) out.per = per;
  }
  const step = oneOf(raw.step, STEP_KEYS);
  if (step) out.step = step;
  const compare = oneOf(raw.compare, COMPARE_KEYS);
  if (compare && compare !== "previous") out.compare = compare;
  else if (isToolCompare(raw.compare)) out.compare = raw.compare;
  if (isToolCompare(raw.source)) out.source = raw.source;
  const type = oneOf(raw.type, SEARCH_TYPE_KEYS);
  if (type && type !== "web") out.type = type;
  if (raw.view === "crawl") out.view = "crawl";
  if (raw.ads === "all") out.ads = "all";
  const pages = oneOf(raw.pages, SITE_HEALTH_PARTS);
  if (pages) out.pages = pages;
  const pf = validMetricFilters(raw.pf);
  if (pf.length) out.pf = pf;
  for (const key of FILTER_KEYS) {
    const is = filterValues(raw[key]);
    // Both "is" and "is not" for one field (typed by hand): "is" wins.
    const not = is.length ? [] : filterValues(raw[notKey(key)]);
    if (is.length) out[key] = is;
    else if (not.length) out[notKey(key)] = not;
  }
  return out;
}
