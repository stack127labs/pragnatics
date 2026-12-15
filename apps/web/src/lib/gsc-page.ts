// The Google Search Console connector page's rules (routes/gsc/), kept apart
// so they can be tested: the address to the API's query, the search type,
// which filter fields can be picked, the Quick glance tiles and their series,
// the "no data" line and the notes. The numbers' look is shared with the
// Bing page (lib/search-numbers.ts).
//
// Search Console gives the site's clicks, impressions, CTR and position per
// Pacific day, for each search type apart (web, image, …, never added up).
// Its stored rows have pages, countries and devices, but never two of them
// together, so a page filters by one field at a time. Google is still
// processing the newest days (`fresh`): they show, marked as not final.
//
// Contract: docs/api.md, "Google Search Console".

import {
  type AnalyticsSearch,
  addFilters,
  addValue,
  type CompareKey,
  compareOf,
  countryName,
  customError,
  type FilterKey,
  flag,
  type PageFilter,
  PRESET,
  rangeOf,
  withoutEmpty,
} from "./analytics.ts";
import type { SearchTypeKey } from "./analytics-search.ts";
import { type DatePreset, dayLabel, daySetLabel, spanLabel } from "./date-range.ts";
import type { FieldState } from "./filters.ts";
import {
  type QuickGlanceMetric,
  type SeriesPoint,
  STILL_PROCESSING,
  withFreshLabel,
} from "./quick-glance.ts";
import {
  alignSeries,
  countOf,
  lastOf,
  pointValue,
  readableDays,
  type SearchMetricId,
  type SearchNumbers,
  type SearchPeriod,
  searchMetrics,
} from "./search-numbers.ts";

export { lastOf, periodLine as gscPeriodLine } from "./search-numbers.ts";

// ---------------------------------------------------------------------------
// The API's answers (packages/stats/src/gsc.ts)
// ---------------------------------------------------------------------------

/** Search Console filter fields; a page group is a set of pages (the page dimension). */
export type GscField = "page" | "group" | "country" | "device";

export interface GscFilterFieldInfo {
  label: string;
  ops: string[];
  /** Why the field can't be used for this search type at all, else null. */
  off: string | null;
  /** The reason to show when that field is already filtered. */
  notWith: Partial<Record<GscField, string>>;
}

export interface GscMeta {
  connector: { id: string; name: string; site: string };
  searchType: SearchTypeKey;
  /** Search types with data, in Google's order. */
  types: SearchTypeKey[];
  from: string;
  to: string;
  preset: string | null;
  range: SearchPeriod;
  previous?: SearchPeriod;
  firstDay: string | null;
  newestDay: string | null;
  newestFinalDay: string | null;
  /** Days in the range Google is still processing. */
  freshDays: string[];
  rowCapDays: string[];
  /** totals only. */
  filterFields?: Record<GscField, GscFilterFieldInfo>;
  copy: { firstCopyDone: boolean; daysLeft: number | null };
  lastSyncAt: string | null;
  lastError: string | null;
  /** For scripts and AI apps: never shown. */
  notes: string[];
  /** The same facts in plain words for people: shown as quiet notes. */
  pageNotes: string[];
}

export type GscNumbers = SearchNumbers;

export interface GscDayPoint {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
  /** Google is still processing this day. */
  fresh: boolean;
}

export interface GscTotalsAnswer {
  meta: GscMeta;
  totals: GscNumbers | null;
  previous?: GscNumbers | null;
  days: GscDayPoint[];
  previousDays?: GscDayPoint[];
}

export interface GscPageRow {
  /** The page's URL with the most impressions. */
  page: string;
  /** Pragnatics' page key (a path): the filter's value. */
  pageKey: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
  /** Google's row limit cut this page's rows on a day: the real numbers are at least these. */
  atLeast: boolean;
}

export interface GscPagesAnswer {
  meta: GscMeta;
  total: number;
  atLeastTotal: number;
  more: boolean;
  pages: GscPageRow[];
}

export interface GscBreakdownRow {
  /** What a filter takes: a country's two-letter code (ZZ unknown), a device as Google names it. */
  value: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
}

/**
 * What a Countries or Devices card's shares are of: the clicks of the whole
 * range under the same filters (gsc/totals), never under the rows' own sum,
 * so no share passes 100%. Undefined while the totals haven't come: then the
 * card's own rows.
 */
export function breakdownTotal(
  clicks: number | null | undefined,
  rows: GscBreakdownRow[] | undefined,
): number | undefined {
  if (clicks === null || clicks === undefined) return undefined;
  return Math.max(
    clicks,
    (rows ?? []).reduce((n, r) => n + r.clicks, 0),
  );
}

export type GscCountriesAnswer = {
  meta: GscMeta;
  country: GscBreakdownRow[];
  total: number;
  more: boolean;
};
export type GscDevicesAnswer = {
  meta: GscMeta;
  device: GscBreakdownRow[];
  total: number;
  more: boolean;
};

// ---------------------------------------------------------------------------
// Range and search type
// ---------------------------------------------------------------------------

/** Google's days are Pacific days. */
export const GSC_TIME_ZONE = "America/Los_Angeles";

/**
 * The presets the picker offers: they end at Search Console's newest day, so
 * Today and Yesterday only when that day is today (otherwise they'd have no
 * data or be the newest day alone).
 */
export function gscPresets(newestDay: string | null | undefined, today: string): DatePreset[] {
  const base: DatePreset[] = ["7d", "30d", "90d", "month", "last-month", "year", "all"];
  return newestDay === today ? ["today", "yesterday", ...base] : base;
}

export const SEARCH_TYPE_NAMES: Record<SearchTypeKey, string> = {
  web: "Web",
  image: "Image",
  video: "Video",
  news: "News",
  discover: "Discover",
  googleNews: "Google News",
  webMultimodal: "Web multimodal",
};

/** The type in the address: web unless another is asked. */
export const typeOf = (s: AnalyticsSearch): SearchTypeKey => s.type ?? "web";

/**
 * The search type menu: the types with data (`meta.types`, Google's order),
 * and the one asked even when it has none, so the button always names it.
 * Web alone before the first answer.
 */
export function typeOptions(
  types: SearchTypeKey[] | undefined,
  current: SearchTypeKey,
): { value: SearchTypeKey; label: string }[] {
  const keys = Object.keys(SEARCH_TYPE_NAMES) as SearchTypeKey[];
  const have = new Set<SearchTypeKey>([...(types ?? []), current]);
  return keys.filter((k) => have.has(k)).map((k) => ({ value: k, label: SEARCH_TYPE_NAMES[k] }));
}

/** Search types Google gives no device for. */
const NO_DEVICE: readonly SearchTypeKey[] = ["discover", "googleNews"];

// ---------------------------------------------------------------------------
// Filters: pages (page and page group together), country or device
// ---------------------------------------------------------------------------

export const GSC_FIELDS: readonly GscField[] = ["page", "group", "country", "device"];
const LABEL: Record<GscField, string> = {
  page: "Page",
  group: "Page group",
  country: "Country",
  device: "Device",
};
/** The stored rows a field filters: a page group is a set of pages, so both are pages. */
const DIMENSION: Record<GscField, "page" | "country" | "device"> = {
  page: "page",
  group: "page",
  country: "country",
  device: "device",
};
const isGscField = (f: string): f is GscField => (GSC_FIELDS as readonly string[]).includes(f);

/**
 * The page's filters from the address: only Search Console's fields, and
 * only those of the first one's rows (the chips' order): page and page group
 * go together (both are pages), country and device each on their own.
 * Search Console can't answer pages by country, so a link with both (typed
 * by hand, or from another page) keeps the first.
 */
export function gscFilters(all: PageFilter[]): PageFilter[] {
  const filters = withoutEmpty(all);
  const first = filters.find((f) => isGscField(f.field));
  if (!first) return [];
  const rows = DIMENSION[first.field as GscField];
  return filters.filter((f) => isGscField(f.field) && DIMENSION[f.field] === rows);
}

/**
 * A row click: one more value on that field's chip. Filters on the same
 * stored rows stay (a Page row keeps a Page group filter: both are pages);
 * the others go, since Search Console has no pages by country or device.
 */
export function withRowValue(now: PageFilter[], field: GscField, value: string): PageFilter[] {
  const rows = DIMENSION[field];
  return addValue(
    now.filter((f) => isGscField(f.field) && DIMENSION[f.field] === rows),
    field,
    value,
  );
}

/**
 * Whether `field` can be picked while `active` fields are filtered, for this
 * search type: the API's own reasons (`meta.filterFields`) when it has
 * answered, the same rule otherwise ("Not with Page: Search Console's stored
 * data has no page by country.", "Google gives no device for Discover.").
 */
export function gscFieldState(
  field: GscField,
  active: readonly string[],
  type: SearchTypeKey,
  info?: Record<GscField, GscFilterFieldInfo>,
): FieldState {
  const own = info?.[field];
  const off =
    own?.off ??
    (field === "device" && NO_DEVICE.includes(type)
      ? `Google gives no device for ${SEARCH_TYPE_NAMES[type]}.`
      : null);
  if (off) return { off, note: null };
  const other = active.find(
    (f): f is GscField => f !== field && isGscField(f) && DIMENSION[f] !== DIMENSION[field],
  );
  if (!other) return { off: null, note: null };
  return {
    off:
      own?.notWith[other] ??
      `Not with ${LABEL[other]}: Search Console's stored data has no ${DIMENSION[other]} by ${DIMENSION[field]}.`,
    note: null,
  };
}

/**
 * Why a list (Pages, Countries, Devices) can't follow the filter now, or null
 * when it can: "Not available with a Country filter." (Search Console keeps
 * no pages by country.)
 */
export function listBlocked(
  list: "page" | "country" | "device",
  filters: PageFilter[],
): string | null {
  const other = filters.find((f) => isGscField(f.field) && DIMENSION[f.field] !== list)?.field as
    | GscField
    | undefined;
  if (!other) return null;
  return `Not available with a ${LABEL[other]} filter.`;
}

/**
 * The address with another search type (web leaves the address). A device
 * filter goes when the new type has none (Discover, Google News).
 */
export function withType(s: AnalyticsSearch, type: SearchTypeKey): AnalyticsSearch {
  const next: AnalyticsSearch = { ...s };
  if (type === "web") delete next.type;
  else next.type = type;
  if (NO_DEVICE.includes(type)) {
    delete next.device;
    delete next.not_device;
  }
  return next;
}

/**
 * The query of a Search Console call: the search type (not for web), the
 * range (a preset, which the API ends at the newest day, or custom days), the
 * compared period (`compare`: totals only), the filter (not under `skip`:
 * a filter pop-up's own field), then the route's own keys. Null while custom
 * days aren't complete.
 */
export function gscParams(
  s: AnalyticsSearch,
  filters: PageFilter[],
  extra: Record<string, string> = {},
  { compare = false, skip }: { compare?: boolean; skip?: FilterKey } = {},
): URLSearchParams | null {
  if (customError(s)) return null;
  const range = rangeOf(s);
  const p = new URLSearchParams();
  const type = typeOf(s);
  if (type !== "web") p.set("type", type);
  if (range === "custom") {
    p.set("from", s.from as string);
    p.set("to", s.to as string);
  } else p.set("range", PRESET[range]);
  if (compare) {
    const c = compareOf(s);
    if (c !== "none") p.set("compare", c);
  }
  addFilters(p, gscFilters(filters), skip);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

// ---------------------------------------------------------------------------
// Values as people read them
// ---------------------------------------------------------------------------

/** "MOBILE" as "Mobile". */
export const deviceName = (v: string) => (v ? v[0]?.toUpperCase() + v.slice(1).toLowerCase() : v);

/** A filter value's name and mark: countries by name with a flag, devices in plain case. */
export function gscValue(field: string, value: string): { name: string; icon?: string } {
  if (field === "country") {
    if (value.toUpperCase() === "ZZ") return { name: "Unknown region" };
    const code = value.toUpperCase();
    return /^[A-Z]{2}$/.test(code)
      ? { name: countryName(code), icon: flag(code) || undefined }
      : { name: value };
  }
  if (field === "device") return { name: deviceName(value) };
  return { name: value };
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/** "newest day 30 Nov" for the header's line, or null before the answer or the first sync. */
export const newestText = (meta: GscMeta | undefined) =>
  meta?.newestDay
    ? `newest day ${spanLabel(meta.newestDay, meta.newestDay, { year: false })}`
    : null;

/**
 * The plain line instead of the numbers when Search Console has no day in
 * the range: "No Search Console data for 1 Dec 2026 yet. Its newest day is
 * 30 Nov 2026." Null when there is data.
 */
export function noDataText(meta: GscMeta | undefined): string | null {
  if (!meta?.range.noData) return null;
  const days = spanLabel(meta.range.start, lastOf(meta.range));
  const type = meta.searchType === "web" ? "" : ` ${SEARCH_TYPE_NAMES[meta.searchType]}`;
  if (!meta.newestDay)
    return meta.copy.firstCopyDone
      ? // The first copy is done: Google has nothing for this search type.
        `Google has no Search Console${type} data for this site.`
      : `No Search Console${type} data yet. The first sync hasn't copied any days.`;
  if (meta.range.start > meta.newestDay)
    return `No Search Console${type} data for ${days} yet. Its newest day is ${dayLabel(meta.newestDay)}.`;
  return `No Search Console${type} data for ${days}. Its days start on ${dayLabel(meta.firstDay ?? meta.newestDay)}.`;
}

/** The API's plain note about days still being processed. */
const FRESH = /^Google is still processing /;
/** The page says this itself, instead of the numbers (noDataText). */
const NO_DATA = /^Search Console has no data (for this range|yet)/;

/**
 * The chart's ⓘ: the days Google is still processing, days in a row as one
 * span ("Google is still processing 1 – 3 Dec 2026: its numbers may still
 * change."), or null when every day in the range is final (nothing to say).
 */
export function freshNote(meta: GscMeta | undefined): string | null {
  const n = meta?.pageNotes.find((t) => FRESH.test(t));
  if (!n) return null;
  const days = meta?.freshDays ?? [];
  return days.length
    ? `Google is still processing ${daySetLabel(days)}: its numbers may still change.`
    : readableDays(n);
}

/**
 * Notes the page already says elsewhere: the time zone (the period line's ⓘ),
 * what position is (the Avg position tile's ⓘ) and the newest day (the
 * header's "newest day …").
 */
const SAID_ELSEWHERE = [
  /^Dates are Pacific Time/i,
  /^Position is the average position/i,
  /^This range ends at Search Console's newest day/i,
];

/**
 * The quiet notes at the bottom: the answer's `pageNotes` (written for
 * people), with readable dates, each once, leaving out the ones the page
 * already says elsewhere (no data, the fresh days over the chart, the time
 * zone, position, the newest day). Only this range's own caveats stay.
 */
export function footNotes(meta: GscMeta | undefined): string[] {
  const notes = (meta?.pageNotes ?? []).filter(
    (n) => !FRESH.test(n) && !NO_DATA.test(n) && !SAID_ELSEWHERE.some((r) => r.test(n)),
  );
  return [...new Set(notes.map(readableDays))];
}

/** Why the pages' impressions can add up to more than the site's (Google counts them apart). */
export const PAGES_COUNT_NOTE =
  "One search can show several pages from this site, so the pages' impressions can add up to more than the site's.";

/**
 * The Pages card's note: Google counts site and page impressions apart, and
 * when a row has "≥", that Google's row limit cut some days' page rows.
 */
export const pagesNote = (atLeast: number) =>
  atLeast > 0
    ? `${PAGES_COUNT_NOTE} ≥ means Google's row limit was reached on a day in this range and the page has no row that day, so its real number may be higher.`
    : PAGES_COUNT_NOTE;

// ---------------------------------------------------------------------------
// Quick glance
// ---------------------------------------------------------------------------

const daySeries = (id: SearchMetricId, days: GscDayPoint[] | undefined): SeriesPoint[] =>
  (days ?? []).map((d) => ({
    time: d.date,
    value: pointValue(id, d),
    ...(d.fresh ? { fresh: true } : {}),
  }));

/** The Avg position tile's ⓘ. */
export const POSITION_NOTE =
  "Average position in Google results (1 is the top), weighted by impressions.";

/**
 * The four tiles (Clicks, Impressions, CTR, Avg position; position is the
 * site's own, so no "top 100" label) and their daily series, the days Google
 * is still processing marked fresh. Changes come from the numbers shown.
 */
export function gscMetrics(a: GscTotalsAnswer, compare: CompareKey): QuickGlanceMetric[] {
  const was = compare === "none" ? null : (a.previous ?? null);
  const prev = a.meta.previous;
  const metrics = searchMetrics(
    a.totals,
    was,
    (id) => {
      const current = daySeries(id, a.days);
      if (!was || !prev) return { current, earlier: [] };
      return alignSeries(current, a.meta.range.start, daySeries(id, a.previousDays), prev.start);
    },
    undefined,
    compare !== "none",
    was && prev?.partial && prev.days !== undefined ? countOf(prev.days, "day") : undefined,
  );
  return withFreshLabel(
    metrics.map((m) => (m.id === "position" ? { ...m, note: POSITION_NOTE } : m)),
    STILL_PROCESSING,
  );
}
