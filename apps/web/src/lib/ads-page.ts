// An ad network connector's page rules (routes/ads/), kept apart so they can
// be tested: money as people read it, the address to the API's query, which
// connectors the page shows (this one, or every ad connector together), the
// Quick glance tiles and their series, the Pages table's cells, the "no
// data" line and the notes.
//
// Revenue comes as exact decimal text in the network's currency ("1234.5678"
// USD) and is never converted: it is written with Intl.NumberFormat from that
// text, so no rounding error of a float can change a cent. RPM is revenue per
// 1,000 of the network's own pageviews; Pragnatics RPM per 1,000 of the
// site's own pageviews (the project's primary analytics connector). Days are
// each network's own days. Connectors in different currencies are never added
// up: the combined view is offered only when they share one.

import { minorDigits } from "../../../../packages/core/src/currency.ts";
import {
  type AnalyticsSearch,
  addFilters,
  type CompareKey,
  compareOf,
  customError,
  fullNumber,
  type PageFilter,
  PRESET,
  rangeOf,
  withoutEmpty,
} from "./analytics.ts";
import { type AdType, ApiError, type ConnectorType } from "./api.ts";
import { type DatePreset, dayLabel, daySetLabel, spanLabel } from "./date-range.ts";
import { LOCALE } from "./locale.ts";
import { CAN_STILL_CHANGE, type QuickGlanceMetric, type SeriesPoint } from "./quick-glance.ts";
import { alignSeries, lastOf, readableDays, round } from "./search-numbers.ts";

export { lastOf, periodLine as adsPeriodLine } from "./search-numbers.ts";

// ---------------------------------------------------------------------------
// The API's answers (packages/stats/src/ads.ts)
// ---------------------------------------------------------------------------

export interface AdsNumbers {
  /** Exact decimal text in the answer's currency; null when the network gave no revenue. */
  revenue: string | null;
  impressions: number | null;
  clicks: number | null;
  /** The network's own pageviews. */
  networkPageviews: number | null;
  /** Revenue per 1,000 network pageviews. */
  rpm: number | null;
  /** The site's own pageviews (the primary analytics connector) for the same pages and days. */
  pageviews: number | null;
  /** Revenue per 1,000 of the site's pageviews. */
  pragnaticsRpm: number | null;
  /**
   * Every other number the networks give (meta.metrics says which): money
   * (sums and rates such as CPM) as exact decimal text, the rest as numbers.
   * A metric no row gives is absent. Missing on answers from before the metrics.
   */
  metrics?: Record<string, number | string>;
  /** Keys of `metrics` whose value is only an approximate average of the networks' own numbers. */
  approximate?: string[];
  /**
   * Page rows (a page group, one page): a network left pages out on a day in
   * the period, so revenue and counts are at least these ("≥").
   */
  atLeast?: boolean;
}

/**
 * How a metric is written: money in the answer's currency, percent 0–100, a
 * network's score, or "unknown": the network's own number, shown as it gives
 * it (its docs don't say whether it is a fraction or a percent).
 */
export type AdsMetricUnit =
  | "count"
  | "money"
  | "percent"
  | "ratio"
  | "seconds"
  | "score"
  | "unknown";

/** One metric an answer has values for (meta.metrics). */
export interface AdsMetricMeta {
  key: string;
  label: string;
  unit: AdsMetricUnit;
  /**
   * sum: added up; single: one connector's one day only (users); derived:
   * worked out from sums; weighted: the networks' own values averaged;
   * latest: a score, the newest day's.
   */
  combine: "sum" | "single" | "derived" | "weighted" | "latest";
  description: string;
  /** The connectors (IDs) in view that give it. */
  connectors: string[];
  /** Connectors (IDs) whose part is the network's own value, averaged. */
  averaged: string[];
  /** Connectors (IDs) whose rows count only approximately (no real denominator). */
  approximate?: string[];
  /** Per connector (ID): rows that count exactly and approximately. */
  rows?: Record<string, { exact: number; approximate: number }>;
}

export interface AdsDayPoint extends AdsNumbers {
  date: string;
  /** The network may still change this day. */
  fresh: boolean;
}

export interface AdsPeriod {
  start: string;
  /** The day after the last day. */
  end: string;
  noData: boolean;
  /** How many of its days the ad networks have data for. */
  days?: number;
  /** The compared period has data for a different number of days than the range. */
  partial?: boolean;
}

export interface AdsConnectorMeta {
  id: string;
  name: string;
  type: string;
  network: string;
  site: string;
  /** Null: none stored in the range, or more than one. */
  currency: string | null;
  timeZone: string | null;
  firstDay: string | null;
  newestDay: string | null;
  firstCopyDone: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface AdsMeta {
  pragnaticsRpm?: { available: boolean; reason: string | null };
  connectorType: "ads";
  connectors: AdsConnectorMeta[];
  /** The one currency of every connector, or null when they differ. */
  currency: string | null;
  from: string;
  to: string;
  preset: string | null;
  range: AdsPeriod;
  previous?: AdsPeriod;
  firstDay: string | null;
  newestDay: string | null;
  freshDays: string[];
  cappedDays: string[];
  pageviewsTimeZone: string;
  primary: { id: string; name: string } | null;
  copy: { firstCopyDone: boolean; copying: string[] };
  /** The metrics this answer has values for, besides the base numbers (AdsNumbers.metrics). */
  metrics?: AdsMetricMeta[];
  /** ads/totals with compare: meta.metrics of the compared period. */
  previousMetrics?: AdsMetricMeta[];
  /** Stored days in view not read again yet for new metrics: metrics leave them out for now. */
  metricsPendingDays?: number;
  /** Stored days in view whose metrics the network didn't send in full after several tries. */
  metricsIncompleteDays?: number;
  /** For scripts and AI apps. */
  notes: string[];
  /** The same facts in plain words for people. */
  pageNotes: string[];
}

export interface AdsConnectorTotals {
  id: string;
  name?: string;
  type?: string;
  currency: string | null;
  totals: AdsNumbers | null;
  previous?: AdsNumbers | null;
  /** The compared period's currency (null: none stored, or more than one). */
  previousCurrency?: string | null;
  /** This connector's own revenue in the range is in more than one currency (its totals and days are then null). */
  mixedCurrency?: boolean;
  days: AdsDayPoint[];
  /** This connector's compared days, with compare. */
  previousDays?: AdsDayPoint[];
}

export interface AdsTotalsAnswer {
  meta: AdsMeta;
  /** The combined currency: null in mixed currencies. */
  currency: string | null;
  totals: AdsNumbers | null;
  /** Null when the compared period has more than one currency (meta.notes says so). */
  previous?: AdsNumbers | null;
  /** The compared period's own currency: it can differ from the range's. */
  previousCurrency?: string | null;
  days: AdsDayPoint[];
  previousDays?: AdsDayPoint[];
  connectors: AdsConnectorTotals[];
}

export interface AdsPageRow extends AdsNumbers {
  /** The network's address with the most revenue. */
  page: string;
  /** Pragnatics' page key: what the page view asks for. */
  pageKey: string;
  /** Up to 5 of the network's addresses that share the key. */
  urls: string[];
  /** Days with a row. */
  days: number;
  /** A day in the range hit the page limit and this page has no row that day. */
  atLeast: boolean;
}

export interface AdsPagesAnswer {
  meta: AdsMeta;
  currency: string | null;
  total: number;
  more: boolean;
  pages: AdsPageRow[];
}

export interface AdsPageAnswer {
  meta: AdsMeta;
  currency: string | null;
  page: string;
  urls: string[];
  totals: AdsNumbers | null;
  days: AdsDayPoint[];
  connectors: { id: string; name: string; totals: AdsNumbers }[];
}

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

const moneyFormats = new Map<string, Intl.NumberFormat>();

/**
 * A cached format for a currency, in the browser's locale, with the
 * currency's own decimals by ISO 4217 (USD 2, JPY 0, KWD 3; null or a code
 * ISO doesn't list: 2).
 */
function moneyFormat(currency: string | null, options: Intl.NumberFormatOptions = {}) {
  const key = `${currency ?? ""}|${JSON.stringify(options)}`;
  let f = moneyFormats.get(key);
  if (!f) {
    const digits = currency ? minorDigits(currency) : 2;
    const places = { minimumFractionDigits: digits, maximumFractionDigits: digits };
    try {
      f = new Intl.NumberFormat(LOCALE, {
        ...(currency ? { style: "currency", currency } : {}),
        ...places,
        ...options,
      });
    } catch {
      // A code Intl doesn't know: the number, then the code.
      f = new Intl.NumberFormat(LOCALE, { ...places, ...options });
    }
    moneyFormats.set(key, f);
  }
  return f;
}

/** Whether Intl knows the currency (else the code is written after the number). */
const knownCurrency = (currency: string | null) =>
  !!currency && moneyFormat(currency).resolvedOptions().currency === currency;

/** A decimal as Intl takes it exactly: text, so no float rounds it on the way. */
const exact = (v: string | number) => v as unknown as number;

/**
 * Money as people read it, from the API's exact decimal text (or a number:
 * RPM): "$1,234.57", "€0.42", "1,234.57 XYZ" for a code Intl doesn't know,
 * "1,234.57" with no currency. Null stays null ("—").
 */
export function money(value: string | number | null, currency: string | null): string | null {
  if (value === null) return null;
  const text = moneyFormat(currency).format(exact(value));
  return currency && !knownCurrency(currency) ? `${text} ${currency}` : text;
}

/** Money on a chart's axis: "$1.2K", "$950". */
export function moneyAxis(value: number, currency: string | null): string {
  const compact = Math.abs(value) >= 1000;
  const f = moneyFormat(
    currency,
    compact
      ? { notation: "compact", minimumFractionDigits: 0, maximumFractionDigits: 1 }
      : Math.abs(value) < 10 && !Number.isInteger(value)
        ? {}
        : { minimumFractionDigits: 0, maximumFractionDigits: 0 },
  );
  return f.format(value);
}

/** The number a change and a chart point are worked out from. */
export const moneyNumber = (v: string | null) => (v === null ? null : Number(v));

// ---------------------------------------------------------------------------
// Which connectors the page shows
// ---------------------------------------------------------------------------

/** "all": every ad connector of the project; else this connector alone. */
export type AdsView = { all: true } | { all: false; connectorId: string };

export const viewOf = (s: AnalyticsSearch, connectorId: string): AdsView =>
  s.ads === "all" ? { all: true } : { all: false, connectorId };

/**
 * Whether the project's ad connectors can be shown together: they must share
 * one currency (the API never converts). `currencies` are each connector's
 * currency in the range (null: none stored yet, which can go with any).
 * Null when they can; else the reason, in plain words.
 */
export function combinedBlocked(currencies: (string | null)[]): string | null {
  const known = [...new Set(currencies.filter((c): c is string => !!c))];
  return known.length > 1
    ? `They use different currencies (${known.join(", ")}), so they can't be added up.`
    : null;
}

/**
 * The page's "Show" menu: this project's ad connectors by name, then all of
 * them together (greyed with the reason when their currencies differ).
 */
export function viewOptions(
  connectors: { id: string; name: string }[],
  blocked: string | null,
): { value: string; label: string; disabled?: boolean; reason?: string }[] {
  return [
    ...connectors.map((c) => ({ value: c.id, label: c.name })),
    {
      value: ALL,
      label: "All ad networks",
      ...(blocked ? { disabled: true, reason: blocked } : {}),
    },
  ];
}

export const ALL = "all";

/** Which numbers each network gives per day (packages/connectors, each client's `numbers`). */
const GIVES: Record<AdType, { impressions: boolean; clicks: boolean; pageviews: boolean }> = {
  adsense: { impressions: true, clicks: true, pageviews: true },
  mediavine: { impressions: true, clicks: false, pageviews: true },
  ezoic: { impressions: true, clicks: false, pageviews: true },
  raptive: { impressions: false, clicks: false, pageviews: true },
  gam: { impressions: true, clicks: true, pageviews: false },
  mgid: { impressions: false, clicks: false, pageviews: true },
  sovrn: { impressions: true, clicks: false, pageviews: false },
  freestar: { impressions: true, clicks: false, pageviews: true },
};

/**
 * The tiles the page shows, the same for every range so a tile never moves:
 * RPM and Network pageviews when a network in view gives pageviews (not Ad
 * Manager or Sovrn), Impressions when one gives them (not Raptive or MGID),
 * Clicks when one gives them (AdSense, Ad Manager). With no type known, all
 * but Clicks.
 */
export function tileIds(types: readonly (ConnectorType | string)[]): AdsMetricId[] {
  const gives = (n: "impressions" | "clicks" | "pageviews") =>
    types.some((t) => GIVES[t as AdType]?.[n] ?? false);
  const all = !types.length;
  const ids: AdsMetricId[] = ["revenue"];
  if (all || gives("pageviews")) ids.push("rpm");
  ids.push("pragnaticsRpm");
  if (all || gives("pageviews")) ids.push("networkPageviews");
  if (all || gives("impressions")) ids.push("impressions");
  if (gives("clicks")) ids.push("clicks");
  return ids;
}

// ---------------------------------------------------------------------------
// The address to the API
// ---------------------------------------------------------------------------

/**
 * The presets the picker offers. No Today or Yesterday: the networks give
 * whole days only after they end, so presets end at their newest day.
 */
export const ADS_PRESETS: DatePreset[] = ["7d", "30d", "90d", "month", "last-month", "year", "all"];

/** Ad answers can be filtered only by page group: the group filters from the address. */
export const adsFilters = (filters: PageFilter[]): PageFilter[] =>
  withoutEmpty(filters).filter((f) => f.field === "group");

/**
 * The query of an ads call: the connector (none: every ad connector), the
 * range (a preset, which the API ends at the newest day, or custom days),
 * the compared period (`compare`: totals only), the page group filters
 * (`filters`; ads/page takes none), then the route's own keys. Null while
 * custom days aren't complete.
 */
export function adsParams(
  s: AnalyticsSearch,
  view: AdsView,
  extra: Record<string, string> = {},
  { compare = false, filters = [] }: { compare?: boolean; filters?: PageFilter[] } = {},
): URLSearchParams | null {
  if (customError(s)) return null;
  const range = rangeOf(s);
  const p = new URLSearchParams();
  if (!view.all) p.set("connector", view.connectorId);
  if (range === "custom") {
    p.set("from", s.from as string);
    p.set("to", s.to as string);
  } else p.set("range", PRESET[range]);
  if (compare) {
    const c = compareOf(s);
    if (c !== "none") p.set("compare", c);
  }
  addFilters(p, adsFilters(filters));
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

/** The page asked for in the address (the page view), or null for the site. */
export const pageOf = (s: AnalyticsSearch): string | null => s.page?.[0] || null;

/** The address showing one page (`?page=KEY`), or the site again (null). */
export function withPage(s: AnalyticsSearch, page: string | null): AnalyticsSearch {
  const next: AnalyticsSearch = { ...s };
  delete next.page;
  delete next.not_page;
  if (page) next.page = [page];
  return next;
}

/** The address showing every ad connector together, or this one alone. */
export function withAll(s: AnalyticsSearch, all: boolean): AnalyticsSearch {
  const next: AnalyticsSearch = { ...s };
  if (all) next.ads = "all";
  else delete next.ads;
  return next;
}

/**
 * The address for another ad connector's page: the time frame stays, the
 * page view and "all" go (that page shows its own connector).
 */
export function forConnector(s: AnalyticsSearch): AnalyticsSearch {
  return withAll(withPage(s, null), false);
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/** "newest day 3 Dec" for the header's line, or null before the answer or the first sync. */
export const newestText = (meta: Pick<AdsMeta, "newestDay"> | undefined) =>
  meta?.newestDay
    ? `newest day ${spanLabel(meta.newestDay, meta.newestDay, { year: false })}`
    : null;

/**
 * The plain line instead of the numbers when no ad connector has a day in
 * the range: "No ad revenue for 1 – 3 Dec 2026 yet. The newest day is 30 Nov
 * 2026." Null when there is data.
 */
export function noDataText(meta: AdsMeta | undefined): string | null {
  if (!meta?.range.noData) return null;
  const days = spanLabel(meta.range.start, lastOf(meta.range));
  if (!meta.newestDay) return "No ad revenue yet. The first sync hasn't copied any days.";
  if (meta.range.start > meta.newestDay)
    return `No ad revenue for ${days} yet. The newest day is ${dayLabel(meta.newestDay)}.`;
  return `No ad revenue for ${days}. The days start on ${dayLabel(meta.firstDay ?? meta.newestDay)}.`;
}

/**
 * The API's own words when page rows can't be added up because they are in
 * two currencies (`400 {code: "currency_mixed"}`: one connector whose
 * network changed the currency in the range); null for any other error.
 */
export const currencyMixedText = (error: unknown): string | null =>
  error instanceof ApiError && error.code === "currency_mixed" ? error.message : null;

/**
 * The plain line instead of the numbers when a connector's own revenue in the
 * range is in more than one currency (a network changed the account's
 * currency in the range): the API then gives no totals and no days to add up.
 * Only the API's `connectors[].mixedCurrency` decides: a range with no revenue
 * rows also has null totals, and shows the normal page. Null otherwise.
 */
export function rangeMixedText(t: Pick<AdsTotalsAnswer, "connectors"> | undefined): string | null {
  return t?.connectors.some((c) => c.mixedCurrency === true)
    ? "Revenue in this range is in more than one currency (the network changed it), so it can't be added up. Pick a range in one currency."
    : null;
}

/**
 * The plain line instead of the numbers when "All ad networks" is asked but
 * the connectors' currencies differ.
 */
export const mixedText = (reason: string) =>
  `The ad networks can't be shown together: ${reason.charAt(0).toLowerCase()}${reason.slice(1)} Pick one in Show.`;

/** The API's plain note about days that can still change. */
const FRESH = /^Revenue for .* can still change\.$/;
/** The page says this itself, instead of the numbers (noDataText). */
const NO_DATA = /^No ad revenue (for this range|yet)/;
/** The More numbers card says this itself, shorter (pendingNote). */
const PENDING = /^Pragnatics is reading older days again/;
/** The More numbers card and the Pages table say this themselves, shorter (incompleteNote). */
const INCOMPLETE = /the network did not give some ad metrics after several tries/;

/**
 * The chart's ⓘ: the days the networks may still change ("Revenue for 1 – 3
 * Dec 2026 can still change."), or the charted number's days still to come;
 * null when every day in the range is final (nothing to say).
 */
export function freshNote(
  meta: Pick<AdsMeta, "freshDays"> | undefined,
  /** The charted number's label (default Revenue), and its days still to come (lateDays). */
  charted: { label: string; late?: number } = { label: "Revenue" },
): string | null {
  const late = charted.late ?? 0;
  if (late > 0)
    return `${charted.label} for ${late} ${late === 1 ? "day" : "days"} ${late === 1 ? "isn't" : "aren't"} in yet: the network gives ${late === 1 ? "it" : "them"} later than revenue.`;
  const days = meta?.freshDays ?? [];
  return days.length ? `${charted.label} for ${daySetLabel(days)} can still change.` : null;
}

/**
 * The period line's ⓘ: which time zone the days are in. Each network gives
 * its own days: "Days follow the network's time zone (America/New_York).",
 * or, when the networks differ or one doesn't say, "Days follow each
 * network's own time zone."
 */
export function adsPeriodTip(meta: Pick<AdsMeta, "connectors"> | undefined): string {
  const list = meta?.connectors ?? [];
  const zones = [...new Set(list.map((c) => c.timeZone))];
  const zone = zones.length === 1 ? zones[0] : null;
  if (zone)
    return `Days follow the ${list.length > 1 ? "networks'" : "network's"} time zone (${zone}).`;
  if (list.length === 1)
    return "Days are the network's own; it doesn't say which time zone they are in.";
  return "Days follow each network's own time zone.";
}

/** Whether a number comes later than revenue on some days (Mediavine's pageviews and sessions). */
export const comesLate = (id: string) => LATE.has(id);

/**
 * Facts only `meta.notes` has (written for scripts), said in plain words
 * when the answer has them.
 */
const FROM_NOTES: [RegExp, string][] = [
  [
    /has no primary analytics connector/,
    "Pragnatics RPM needs your site's own pageviews: add a website analytics connector (Umami or Google Analytics 4) to this project.",
  ],
  [
    /counting copy is not ready/,
    "Pragnatics RPM shows once your site's pageviews have finished copying.",
  ],
  [
    /^The compared period has revenue in more than one currency/,
    "The compared period has revenue in more than one currency, so the numbers have nothing to compare with.",
  ],
  [
    /^On \d+ day\(s\) the network's page rows reached/,
    "On some days the network listed more pages than Pragnatics keeps, so the smallest pages of those days are missing.",
  ],
];

/**
 * Notes the page says elsewhere: the newest day (the header), what RPM and
 * Pragnatics RPM are (the tiles' ⓘ), viewability (its own cell) and the time
 * zone (the period line's ⓘ).
 */
const SAID_ELSEWHERE = [
  /^This range ends at the newest day/i,
  /^RPM is revenue per 1,000/i,
  /^Pragnatics RPM is revenue per 1,000/i,
  /^Viewability: where a network gives/i,
  /^Days are .* time/i,
];

/**
 * The quiet notes at the bottom: the answer's `pageNotes` (written for
 * people) with readable dates, then the plain words for facts only its
 * `notes` have, each once, leaving out the ones the page already says
 * elsewhere (no data, the days that can still change over the chart, the
 * newest day, what RPM is, the time zone).
 */
export function footNotes(meta: AdsMeta | undefined): string[] {
  if (!meta) return [];
  const own = meta.pageNotes
    .filter(
      (n) =>
        !FRESH.test(n) &&
        !NO_DATA.test(n) &&
        !PENDING.test(n) &&
        !INCOMPLETE.test(n) &&
        !SAID_ELSEWHERE.some((r) => r.test(n)),
    )
    .map(readableDays);
  const extra = FROM_NOTES.filter(([re]) => meta.notes.some((n) => re.test(n))).map(
    ([, text]) => text,
  );
  return [...new Set([...own, ...extra])];
}

// ---------------------------------------------------------------------------
// Quick glance
// ---------------------------------------------------------------------------

export type AdsMetricId =
  | "revenue"
  | "rpm"
  | "pragnaticsRpm"
  | "networkPageviews"
  | "impressions"
  | "clicks";

interface MetricDef {
  id: AdsMetricId;
  label: string;
  /** The tile's text. */
  text: (n: AdsNumbers, currency: string | null) => string | null;
  /** The number a change and a chart point are worked out from: the one shown. */
  shown: (n: AdsNumbers) => number | null;
  money: boolean;
  /** A sum over the days (not a rate): over fewer days it is no drop. */
  sum?: boolean;
  /**
   * A sum of rows (or a rate over all the site's pageviews): at least this
   * when the rows miss pages ("≥"). RPM over the network's own pageviews is
   * of the same rows, so it isn't.
   */
  bound?: boolean;
}

const count = (n: number | null) => (n === null ? null : fullNumber(n));
/** RPM as the tile shows it: to the cent, so a change is worked out from that. */
const cents = (n: number | null) => (n === null ? null : round(n, 2));

export const ADS_METRICS: MetricDef[] = [
  {
    id: "revenue",
    sum: true,
    bound: true,
    label: "Revenue",
    text: (n, c) => money(n.revenue, c),
    shown: (n) => moneyNumber(n.revenue),
    money: true,
  },
  {
    id: "rpm",
    label: "RPM",
    text: (n, c) => money(cents(n.rpm), c),
    shown: (n) => cents(n.rpm),
    money: true,
  },
  {
    id: "pragnaticsRpm",
    bound: true,
    label: "Pragnatics RPM",
    text: (n, c) => money(cents(n.pragnaticsRpm), c),
    shown: (n) => cents(n.pragnaticsRpm),
    money: true,
  },
  {
    id: "networkPageviews",
    sum: true,
    bound: true,
    label: "Network pageviews",
    text: (n) => count(n.networkPageviews),
    shown: (n) => n.networkPageviews,
    money: false,
  },
  {
    id: "impressions",
    sum: true,
    bound: true,
    label: "Impressions",
    text: (n) => count(n.impressions),
    shown: (n) => n.impressions,
    money: false,
  },
  {
    id: "clicks",
    sum: true,
    bound: true,
    label: "Clicks",
    text: (n) => count(n.clicks),
    shown: (n) => n.clicks,
    money: false,
  },
];

const pct = (from: number, to: number) => (from === 0 ? null : ((to - from) / from) * 100);

const daySeries = (def: MetricDef, days: AdsDayPoint[] | undefined): SeriesPoint[] =>
  (days ?? []).map((d) => ({
    time: d.date,
    value: def.shown(d),
    ...(d.fresh ? { fresh: true } : {}),
  }));

const compactCount = (v: number) =>
  Math.abs(v) >= 1e6
    ? `${round(v / 1e6, 1)}M`
    : Math.abs(v) >= 1e4
      ? `${Math.round(v / 1000)}K`
      : fullNumber(Math.round(v));

/**
 * Numbers a network gives days later than its revenue (Mediavine's
 * pageviews and sessions come from Google Analytics about two days late):
 * on a day with revenue they can still be missing.
 */
const LATE: ReadonlySet<string> = new Set(["networkPageviews", "sessions", "monetizable_sessions"]);

/** Days with revenue whose network pageviews haven't come yet. */
export const lateDays = (days: AdsDayPoint[] | undefined) =>
  (days ?? []).filter((d) => d.revenue !== null && d.networkPageviews === null).length;

/**
 * The days still missing late numbers, checked per network before they are
 * added up: one network's pageviews (AdSense's 100) must not hide another's
 * that haven't come (Mediavine's), or the sum reads as a drop. `late`: the
 * most days any network misses in the range; `names`: the networks missing
 * some (said on the tile when several are in view); `compare`: whether
 * either period misses some, so late sums get no change.
 */
export function lateOf(a: AdsGlanceInput, compared: boolean) {
  // A network that never gives pageviews (Ad Manager, Sovrn) has none to wait for.
  const nets = a.networks?.length
    ? a.networks.filter((n) => !n.type || GIVES[n.type as AdType]?.pageviews !== false)
    : [{ name: "", days: a.days, previousDays: a.previousDays }];
  let late = 0;
  let lateBefore = 0;
  const names: string[] = [];
  for (const n of nets) {
    const now = lateDays(n.days);
    const before = compared ? lateDays(n.previousDays) : 0;
    late = Math.max(late, now);
    lateBefore = Math.max(lateBefore, before);
    if (n.name && (now || before)) names.push(n.name);
  }
  const several = (a.networks?.length ?? 0) > 1;
  const text = late ? notInYet(late) : lateBefore ? "earlier days not in yet" : null;
  return {
    late,
    compare: late > 0 || lateBefore > 0,
    sub: text && several && names.length ? `${names.join(", ")}: ${text}` : late ? text : null,
  };
}

/** "$11.00 in 21 days": a compared sum over another number of days than the range's. */
const withDays = (text: string | null, days: string | null) =>
  text !== null && days ? `${text} in ${days}` : text;

/** "2 days not in yet": a tile's quiet line when some of its days are still missing. */
const notInYet = (n: number) => `${n} ${n === 1 ? "day" : "days"} not in yet`;

/** The numbers of one period and the one before, with their days, as the tiles take them. */
export interface AdsGlanceInput {
  currency: string | null;
  /** The compared period's currency; money in another currency has no change and no earlier line. */
  previousCurrency?: string | null;
  totals: AdsNumbers | null;
  previous?: AdsNumbers | null;
  days: AdsDayPoint[];
  previousDays?: AdsDayPoint[];
  range: AdsPeriod;
  previousRange?: AdsPeriod;
  /** The ad connector types in view: some name a tile their own way (impressionsLabel). */
  types?: readonly string[];
  /** Each network's own days (All networks): late numbers are checked per network (lateOf). */
  networks?: {
    name: string;
    /** The connector type: a network that gives no pageviews is never late. */
    type?: string;
    days: AdsDayPoint[];
    previousDays?: AdsDayPoint[];
  }[];
}

/**
 * The Impressions tile's label: Mediavine's impressions are its paid ones
 * (filled impressions, house ads too, are their own number in More numbers).
 */
export const impressionsLabel = (types: readonly string[] | undefined) =>
  types?.length && types.every((t) => t === "mediavine") ? "Paid impressions" : "Impressions";

/**
 * The tiles (`ids`, in that order) and their daily series, the days the
 * networks may still change marked fresh. Changes come from the numbers
 * shown; money is written in `currency` from the API's exact text, and the
 * compared period's in its own `previousCurrency`. Money in two different
 * currencies is never compared: its "vs" value shows, with no change and no
 * earlier line. No previous numbers (none, or more than one currency in the
 * compared period) with comparison on: "vs —".
 */
export function adsMetrics(
  a: AdsGlanceInput,
  compare: CompareKey,
  ids: AdsMetricId[],
): QuickGlanceMetric[] {
  const was = compare === "none" ? null : (a.previous ?? null);
  const wasCurrency = a.previousCurrency ?? a.currency;
  const sameMoney = !a.currency || !wasCurrency || wasCurrency === a.currency;
  const lateNow = lateOf(a, !!was);
  // The two periods have data for different numbers of days: sums aren't compared.
  const nowDays = a.range.days;
  const wasDays = a.previousRange?.days;
  const uneven =
    was && nowDays && wasDays && nowDays !== wasDays
      ? `${wasDays} ${wasDays === 1 ? "day" : "days"}`
      : null;
  // A sum missing some days is no drop: no change while either period (or
  // any one network in it) waits for them.
  const lateCompare = lateNow.compare;
  const late = lateNow.late;
  const NOTE: Partial<Record<AdsMetricId, string>> = {
    rpm: "Revenue per 1,000 network pageviews.",
    pragnaticsRpm:
      "Revenue per 1,000 of your site's own pageviews (approximate when network days use another time zone).",
    ...(late > 0
      ? {
          networkPageviews: `Pageviews for ${late} ${late === 1 ? "day" : "days"} ${late === 1 ? "isn't" : "aren't"} in yet: the network reports them later than revenue.`,
        }
      : {}),
  };
  return ids.map((id): QuickGlanceMetric => {
    const m = ADS_METRICS.find((d) => d.id === id) as MetricDef;
    // "≥" on a number that is at least this; a lower bound is never compared.
    const nowBound = !!(m.bound && a.totals?.atLeast);
    const wasBound = !!(m.bound && was?.atLeast);
    const comparable =
      (!m.money || sameMoney) &&
      !(LATE.has(id) && lateCompare) &&
      !nowBound &&
      !wasBound &&
      !(m.sum && uneven);
    const text = (n: AdsNumbers, currency: string | null, bound: boolean) => {
      const t = m.text(n, currency);
      return t !== null && bound ? `≥${t}` : t;
    };
    const v = a.totals ? m.shown(a.totals) : null;
    const e = was && comparable ? m.shown(was) : null;
    const current = daySeries(m, a.days);
    const series =
      was && comparable && a.previousRange
        ? alignSeries(current, a.range.start, daySeries(m, a.previousDays), a.previousRange.start)
        : { current, earlier: [] };
    return {
      id,
      label: id === "impressions" ? impressionsLabel(a.types) : m.label,
      ...(LATE.has(id) && lateNow.sub
        ? { sub: lateNow.sub }
        : m.money && a.currency
          ? // "$" can be several currencies: the code once, under the label.
            { sub: a.currency }
          : {}),
      ...(NOTE[id] ? { note: NOTE[id] } : {}),
      value: a.totals ? text(a.totals, a.currency, nowBound) : null,
      // Comparison on but no compared numbers: "vs —", as on Analytics.
      earlier: was
        ? withDays(text(was, wasCurrency, wasBound), m.sum ? uneven : null)
        : compare === "none"
          ? null
          : "—",
      change: v === null || e === null ? null : pct(e, v),
      better: "up",
      current: series.current,
      earlierSeries: series.earlier,
      formatValue: m.money ? (x) => money(x, a.currency) ?? "—" : fullNumber,
      formatAxis: m.money ? (x) => moneyAxis(x, a.currency) : compactCount,
      freshLabel: CAN_STILL_CHANGE,
    };
  });
}

// ---------------------------------------------------------------------------
// The Pages table
// ---------------------------------------------------------------------------

/** Rows per page of the Pages table. */
export const PAGE_SIZE = 20;

/** "1–20 of 214", "21–34 of 34"; "No pages" with none. */
export function pagerText(offset: number, shown: number, total: number): string {
  if (total === 0 || shown === 0) return "No pages";
  return `${fullNumber(offset + 1)}–${fullNumber(offset + shown)} of ${fullNumber(total)}`;
}

/** Table cells from texts: a null text has no cell ("—"). */
export function cellsOf(texts: Record<string, string | null>): Record<string, { text: string }> {
  const out: Record<string, { text: string }> = {};
  for (const [k, v] of Object.entries(texts)) if (v !== null) out[k] = { text: v };
  return out;
}

/** A Pages table row's cells, with "≥" on the counts of a page some days left out. */
export function pageCells(r: AdsPageRow, currency: string | null) {
  const at = (text: string | null) => (text === null ? null : `${r.atLeast ? "≥" : ""}${text}`);
  return cellsOf({
    revenue: at(money(r.revenue, currency)),
    rpm: money(cents(r.rpm), currency),
    pragnaticsRpm: money(cents(r.pragnaticsRpm), currency),
    pageviews: count(r.pageviews),
    impressions: at(count(r.impressions)),
  });
}

/** A connector's part of a page (the page view's By network), as table cells. */
export function partCells(n: AdsNumbers, currency: string | null) {
  const revenue = money(n.revenue, currency);
  return cellsOf({
    revenue: revenue !== null && n.atLeast ? `≥${revenue}` : revenue,
    rpm: money(cents(n.rpm), currency),
    networkPageviews: count(n.networkPageviews),
  });
}

/** What "≥" on page revenue means, for any of the reasons a network's page list can miss a page. */
export const AT_LEAST_PAGES =
  "≥ means the network left some pages out of its page list on a day in this range, so the real amount may be higher.";

/** The Pages card's note, only when a row has "≥". */
export const pagesNote = (rows: AdsPageRow[]) =>
  rows.some((r) => r.atLeast) ? AT_LEAST_PAGES : null;

/** Networks that give revenue per day only: their connectors have no page rows. */
const NO_PAGES: readonly string[] = ["gam", "mgid", "sovrn"];

const NETWORK_NAMES: Partial<Record<string, string>> = {
  gam: "Google Ad Manager",
  mgid: "MGID",
  sovrn: "Sovrn",
};

/** "A", "A and B", "A, B and C". */
const andList = (names: string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/**
 * The Pages card's sentence in place of rows when no network in view gives
 * pages ("Google Ad Manager gives revenue per day only, not per page."), else null.
 */
export function perDayOnlyText(types: readonly string[]): string | null {
  if (!types.length || types.some((t) => !NO_PAGES.includes(t))) return null;
  const names = [...new Set(types.map((t) => NETWORK_NAMES[t] ?? t))];
  return `${andList(names)} ${names.length === 1 ? "gives" : "give"} revenue per day only, not per page.`;
}

/**
 * The Pages card's note when some networks in view give pages and some don't:
 * the others' revenue is not in the rows.
 */
export function perDayOnlyNote(types: readonly string[]): string | null {
  const without = [
    ...new Set(types.filter((t) => NO_PAGES.includes(t)).map((t) => NETWORK_NAMES[t] ?? t)),
  ];
  if (!without.length || perDayOnlyText(types)) return null;
  return `${andList(without)} ${without.length === 1 ? "gives" : "give"} revenue per day only, so ${without.length === 1 ? "its" : "their"} revenue isn't in these pages.`;
}

/** The connector types in view, for `tileIds`. */
export const typesOf = (connectors: { type: string }[]): AdType[] =>
  connectors.map((c) => c.type as AdType);

// ---------------------------------------------------------------------------
// Every other number (meta.metrics): More numbers, the page columns
// ---------------------------------------------------------------------------

const numberFormats = new Map<number, Intl.NumberFormat>();
/** "1,234.5" with at most `digits` decimals. */
function decimals(v: number, digits: number): string {
  let f = numberFormats.get(digits);
  if (!f) {
    f = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: digits });
    numberFormats.set(digits, f);
  }
  return f.format(v);
}

/** A metric's value as a number (money sums come as exact text). */
export const metricNumber = (v: number | string | null | undefined): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * A metric's value as people read it: money in the currency from the API's
 * exact text ("$12.34"), a percent 0–100 with "%" ("72.41%"), a ratio or a
 * score with up to 2 decimals ("3.47"), seconds as "12.3 s", a count with
 * separators ("12,345"), and a network's own number of unknown scale as it
 * gives it, up to 4 decimals, no "%" ("0.7234"). Null with no value.
 */
export function metricText(
  unit: AdsMetricUnit,
  v: number | string | null | undefined,
  currency: string | null,
): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (unit === "money") return money(typeof v === "string" ? v : round(v, 2), currency);
  const n = metricNumber(v);
  if (n === null) return null;
  if (unit === "percent") return `${decimals(n, 2)}%`;
  if (unit === "ratio" || unit === "score") return decimals(n, 2);
  if (unit === "unknown") return decimals(n, 4);
  if (unit === "seconds") return `${decimals(n, 1)} s`;
  return fullNumber(Math.round(n));
}

/** A metric on the chart's axis: "$1.2K", "72%", "3.5", "12 s", "12K". */
function metricAxis(unit: AdsMetricUnit, v: number, currency: string | null): string {
  if (unit === "money") return moneyAxis(v, currency);
  if (unit === "percent") return `${decimals(v, 1)}%`;
  if (unit === "ratio" || unit === "score") return decimals(v, 2);
  if (unit === "unknown") return decimals(v, 3);
  if (unit === "seconds") return `${decimals(v, 1)} s`;
  return compactCount(v);
}

/** Metrics where fewer is better. */
const LESS_IS_BETTER = new Set(["unmatched_ad_requests", "unfilled_impressions"]);

/**
 * The quiet hint on a metric that is (in part) a network's own number
 * averaged, for its title: null when it is added up or worked out from counts.
 */
export function averagedHint(m: Pick<AdsMetricMeta, "combine" | "connectors" | "averaged">) {
  if (m.combine === "weighted" || (m.averaged.length && m.averaged.length >= m.connectors.length))
    return "This is the network's own number, averaged.";
  if (m.averaged.length) return "Part of it is a network's own number, averaged.";
  return null;
}

/** Whether a metric is (in part) a network's average: its label gets a quiet "avg". */
export const isAveraged = (m: Pick<AdsMetricMeta, "combine" | "connectors" | "averaged">) =>
  averagedHint(m) !== null;

/** The quiet hint on a number shown as the network gives it (no "%", no scaling). */
export const UNKNOWN_HINT = "Shown as the network gives it: its scale isn't documented.";
/** The quiet hint on a value marked "≈". */
export const APPROXIMATE_HINT =
  "≈ An average of the network's own numbers without the counts behind them: close, not exact.";

/** A metric's whole description, for its title: what it means, then the quiet hints. */
export const metricTitle = (m: AdsMetricMeta, approximate = false) =>
  [
    m.label,
    m.description,
    averagedHint(m),
    m.unit === "unknown" ? UNKNOWN_HINT : null,
    approximate ? APPROXIMATE_HINT : null,
  ]
    .filter(Boolean)
    .join(" ");

/** A value with a quiet "≈" before it when it is approximate. */
const approx = (text: string | null, on: boolean) => (text !== null && on ? `≈${text}` : text);

/** Whether a metric's value in these numbers is approximate. */
const isApprox = (n: AdsNumbers | null | undefined, key: string) => !!n?.approximate?.includes(key);

/** The two groups of More numbers: worked out or averaged, and added up. */
export type MoreGroup = "rates" | "totals";
export const MORE_GROUPS: { id: MoreGroup; label: string }[] = [
  { id: "rates", label: "Rates" },
  { id: "totals", label: "Totals" },
];

/** One More numbers cell: a Quick glance metric (so it can be charted) and its place. */
export interface MoreMetric extends QuickGlanceMetric {
  unit: AdsMetricUnit;
  group: MoreGroup;
  /** The label, the description and the quiet hints. */
  title: string;
  averaged: boolean;
  /** The value is an approximate average: "≈" before it. */
  approximate: boolean;
}

/**
 * Metrics seen before and now: the ones in `now` in their order, then the
 * ones only `before` had (they keep their place after a range without them,
 * so the More numbers cells and page columns don't come and go). Never a
 * metric no answer of this view had.
 */
export function mergeMetrics(before: AdsMetricMeta[], now: AdsMetricMeta[]): AdsMetricMeta[] {
  const order = [...before.map((m) => m.key)];
  for (const m of now) if (!order.includes(m.key)) order.push(m.key);
  const byKey = new Map([...before, ...now].map((m) => [m.key, m]));
  for (const m of now) byKey.set(m.key, m);
  return order.map((k) => byKey.get(k) as AdsMetricMeta);
}

/**
 * The More numbers cells: every metric of `list` (meta.metrics, merged with
 * the view's earlier ones), rates first (worked out or averaged), then
 * totals (added up), each in the API's order. Values, changes and daily
 * series as the tiles have them (adsMetrics): a percent's change in points
 * ("1.2 pt"), money in another currency never compared. A metric this period
 * lacks shows "—".
 */
export function moreMetrics(
  a: AdsGlanceInput,
  list: AdsMetricMeta[],
  compare: CompareKey,
): MoreMetric[] {
  const was = compare === "none" ? null : (a.previous ?? null);
  const wasCurrency = a.previousCurrency ?? a.currency;
  const sameMoney = !a.currency || !wasCurrency || wasCurrency === a.currency;
  const groupOf = (m: AdsMetricMeta): MoreGroup =>
    m.combine === "sum" || m.combine === "single" ? "totals" : "rates";
  const sorted = MORE_GROUPS.flatMap((g) => list.filter((m) => groupOf(m) === g.id));
  // Sums of numbers that come late (sessions) aren't compared while days miss them.
  const lateCompare = lateOf(a, !!was).compare;
  return sorted.map((m): MoreMetric => {
    const comparable =
      (m.unit !== "money" || sameMoney) && !(LATE.has(m.key) && m.combine === "sum" && lateCompare);
    const raw = a.totals?.metrics?.[m.key];
    const before = was?.metrics?.[m.key];
    // Changes from the numbers as shown (money and rates to 2 decimals, unknown units to 4).
    const shown = (v: number | string | null | undefined) => {
      const n = metricNumber(v);
      return n === null
        ? null
        : m.unit === "count"
          ? n
          : round(n, m.unit === "seconds" ? 1 : m.unit === "unknown" ? 4 : 2);
    };
    const v = shown(raw);
    const e = was && comparable ? shown(before) : null;
    const series = (days: AdsDayPoint[] | undefined): SeriesPoint[] =>
      (days ?? []).map((d) => ({
        time: d.date,
        value: metricNumber(d.metrics?.[m.key]),
        ...(d.fresh ? { fresh: true } : {}),
      }));
    const current = series(a.days);
    const aligned =
      was && comparable && a.previousRange
        ? alignSeries(current, a.range.start, series(a.previousDays), a.previousRange.start)
        : { current, earlier: [] };
    // From a negative number (adjustments) the change keeps its way: -19 to -32 is down.
    const diff =
      v === null || e === null
        ? null
        : m.unit === "percent"
          ? v - e
          : e === 0
            ? null
            : ((v - e) / Math.abs(e)) * 100;
    const approximate = isApprox(a.totals, m.key) && raw !== undefined;
    return {
      id: m.key,
      label: m.label,
      unit: m.unit,
      group: groupOf(m),
      title: metricTitle(m, approximate),
      averaged: isAveraged(m),
      approximate,
      value: metricText(m.unit, raw, a.currency),
      earlier: was ? approx(metricText(m.unit, before, wasCurrency), isApprox(was, m.key)) : null,
      change: diff,
      ...(m.unit === "percent" && diff !== null
        ? { changeLabel: `${decimals(Math.abs(round(diff, 2)), 2)} pt` }
        : {}),
      better: LESS_IS_BETTER.has(m.key) ? "down" : "up",
      current: aligned.current,
      earlierSeries: aligned.earlier,
      formatValue: (x) => metricText(m.unit, x, a.currency) ?? "—",
      formatAxis: (x) => metricAxis(m.unit, x, a.currency),
      freshLabel: CAN_STILL_CHANGE,
    };
  });
}

/**
 * The quiet line while the sync reads older days again for the new numbers,
 * else null.
 */
export function pendingNote(meta: Pick<AdsMeta, "metricsPendingDays"> | undefined): string | null {
  const n = meta?.metricsPendingDays ?? 0;
  return n > 0
    ? `Pragnatics is reading older days again to add the new numbers (${fullNumber(n)} ${n === 1 ? "day" : "days"} left).`
    : null;
}

/**
 * The quiet line when some days' numbers never came (the network didn't send
 * them after several tries), else null.
 */
export function incompleteNote(
  meta: Pick<AdsMeta, "metricsIncompleteDays"> | undefined,
): string | null {
  const n = meta?.metricsIncompleteDays ?? 0;
  return n > 0
    ? `Some numbers are missing for ${fullNumber(n)} ${n === 1 ? "day" : "days"}: the network didn't send them.`
    : null;
}

// The Pages table's columns --------------------------------------------------

/** A Pages column: a base number or a metric key. */
export interface PageColumn {
  id: string;
  label: string;
  /** The whole name (and what it means), for the heading's title and screen readers. */
  title: string;
  /** Its name in the Columns menu. */
  menuLabel: string;
  /** One of the networks' other numbers (meta.metrics), not a main one. */
  metric?: boolean;
  unit: AdsMetricUnit;
  /** The API's sort key (ads/pages `sort`), or null when it can't sort by it. */
  sort: string | null;
  /** Fixed width in px, so headings (sort buttons) never move with the rows. */
  width: number;
  /** A metric that adds up (counts and money): "≥" on a page some days left out. */
  sum?: boolean;
}

/**
 * A page number's column width: room for "$12,345.67", "1,234,567",
 * "100.00%", and for a one-word heading like "VIEWABILITY" with its sort arrow.
 */
const METRIC_WIDTH = 112;

/** The base columns (not in meta.metrics), in the chooser's order. Revenue is always there. */
const BASE_COLUMNS: (PageColumn & { needs?: "clicks" })[] = [
  {
    id: "revenue",
    label: "Revenue",
    title: "Revenue",
    menuLabel: "Revenue",
    unit: "money",
    sort: "revenue",
    width: 104,
  },
  {
    id: "rpm",
    label: "RPM",
    title: "RPM: revenue per 1,000 of the network's pageviews",
    menuLabel: "RPM",
    unit: "money",
    sort: "rpm",
    width: 92,
  },
  {
    id: "pragnaticsRpm",
    label: "Prag. RPM",
    title: "Pragnatics RPM: revenue per 1,000 of your site's own pageviews",
    menuLabel: "Pragnatics RPM",
    unit: "money",
    sort: null,
    width: 92,
  },
  {
    id: "pageviews",
    label: "Pageviews",
    title: "Your site's pageviews",
    menuLabel: "Your site's pageviews",
    unit: "count",
    sort: null,
    width: 104,
  },
  {
    id: "networkPageviews",
    label: "Network views",
    title: "Network pageviews: the pageviews the ad network counted",
    menuLabel: "Network pageviews",
    unit: "count",
    sort: "networkPageviews",
    width: 104,
  },
  {
    id: "impressions",
    label: "Impr.",
    title: "Impressions",
    menuLabel: "Impressions",
    unit: "count",
    sort: "impressions",
    width: 104,
  },
  {
    id: "clicks",
    label: "Clicks",
    title: "Clicks",
    menuLabel: "Clicks",
    unit: "count",
    sort: null,
    width: 104,
    needs: "clicks",
  },
];

/** The column that is always there. */
export const FIXED_COLUMN = "revenue";

/**
 * Every column the Pages table can show for these networks and metrics: the
 * base ones (Clicks only when a network in view gives them), then each page
 * metric (meta.metrics of ads/pages), sortable by its key.
 */
export function pageColumnOptions(
  metrics: AdsMetricMeta[],
  types: readonly string[],
): PageColumn[] {
  const clicks = types.some((t) => GIVES[t as AdType]?.clicks ?? false);
  return [
    ...BASE_COLUMNS.filter((c) => c.needs !== "clicks" || clicks).map(({ needs: _, ...c }) => c),
    ...metrics.map(
      (m): PageColumn => ({
        id: m.key,
        label: m.label,
        title: metricTitle(m),
        menuLabel: isAveraged(m) ? `${m.label} · avg` : m.label,
        metric: true,
        unit: m.unit,
        sort: m.key,
        width: METRIC_WIDTH,
        sum: m.combine === "sum",
      }),
    ),
  ];
}

/**
 * The columns a network starts with: the base ones it gives on pages, and
 * its most useful page metrics, each the first of its choices the answer has
 * (Mediavine: CPM, or its own Auction CPM when pages have no CPM).
 */
const DEFAULT_COLUMNS: Record<string, (string | string[])[]> = {
  adsense: ["rpm", "pragnaticsRpm", "pageviews", "impressions", "cpm", "viewability", "fill_rate"],
  mediavine: [
    "rpm",
    "pragnaticsRpm",
    "pageviews",
    ["cpm", "auction_cpm"],
    "viewability",
    "paid_fill_rate",
  ],
  ezoic: ["rpm", "pragnaticsRpm", "pageviews", "session_rpm", "impressions_per_pageview"],
  raptive: ["rpm", "pragnaticsRpm", "pageviews", "cpm", "viewability"],
  freestar: ["pragnaticsRpm", "pageviews", "impressions", "cpm"],
};
const DEFAULT_BASE = ["rpm", "pragnaticsRpm", "pageviews", "impressions"];
/** A network without its own set: the base ones and its first few page rates. */
const DEFAULT_RATES = 2;

/**
 * The columns these networks start with. With `options` (the columns the
 * answer offers), each choice is the first one the answer has, a network
 * without its own set gets its first page rates (meta.metrics), and a column
 * the answer lacks is left out; without them (no answer yet), each choice's
 * first.
 */
export function defaultPageColumns(types: readonly string[], options?: PageColumn[]): string[] {
  const has = (id: string) => !options || options.some((c) => c.id === id);
  const lists = types.map((t): string[] => {
    const set = DEFAULT_COLUMNS[t];
    if (!set) {
      const rates = (options ?? [])
        .filter((c) => c.metric && !c.sum)
        .slice(0, DEFAULT_RATES)
        .map((c) => c.id);
      return [...DEFAULT_BASE, ...rates];
    }
    return set.flatMap((choice) => {
      const ids = typeof choice === "string" ? [choice] : choice;
      const first = ids.find(has) ?? (options ? undefined : ids[0]);
      return first ? [first] : [];
    });
  });
  const all = lists.length ? lists.flat() : DEFAULT_BASE;
  return [FIXED_COLUMN, ...new Set(all.filter((id) => id === FIXED_COLUMN || has(id)))];
}

/**
 * The columns shown, in the chooser's order (so a column never jumps when
 * another is added): Revenue, then the picked ones that `options` has.
 */
export function shownPageColumns(picked: readonly string[], options: PageColumn[]): PageColumn[] {
  const want = new Set([FIXED_COLUMN, ...picked]);
  return options.filter((c) => want.has(c.id));
}

/** A column picked or put back in the chooser. */
export function togglePageColumn(picked: readonly string[], id: string, on: boolean): string[] {
  if (id === FIXED_COLUMN) return [...picked];
  const rest = picked.filter((x) => x !== id);
  return on ? [...rest, id] : rest;
}

/** The viewer's picked columns per set of networks, in this browser. */
export const COLUMNS_KEY = "pragnatics-ads-page-columns";

type Store = Pick<Storage, "getItem" | "setItem">;

function localStore(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** The networks in view as the saved choice's key: "adsense", "adsense+mediavine". */
export const columnsKeyOf = (types: readonly string[]) => [...new Set(types)].sort().join("+");

function readAll(store: Store | null): Record<string, string[]> {
  try {
    const text = store?.getItem(COLUMNS_KEY);
    const all = text ? JSON.parse(text) : {};
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

/** The viewer's columns for these networks, or null when they never picked any. */
export function savedPageColumns(types: readonly string[], store = localStore()): string[] | null {
  const saved = readAll(store)[columnsKeyOf(types)];
  return Array.isArray(saved) && saved.every((x) => typeof x === "string")
    ? [FIXED_COLUMN, ...saved.filter((x) => x !== FIXED_COLUMN)]
    : null;
}

/** The viewer's columns for these networks, or their defaults (from `options` when given). */
export function readPageColumns(
  types: readonly string[],
  store = localStore(),
  options?: PageColumn[],
): string[] {
  return savedPageColumns(types, store) ?? defaultPageColumns(types, options);
}

/** Keeps the viewer's columns for these networks (nothing happens when storage refuses). */
export function savePageColumns(
  types: readonly string[],
  picked: readonly string[],
  store = localStore(),
): void {
  try {
    const all = readAll(store);
    all[columnsKeyOf(types)] = picked.filter((x) => x !== FIXED_COLUMN);
    store?.setItem(COLUMNS_KEY, JSON.stringify(all));
  } catch {
    // Not kept: the table still shows the columns until the page is left.
  }
}

/**
 * A Pages row's cells for the columns shown: the base numbers as before,
 * each metric in its unit, "≥" on counts and money that add up (a page some
 * days left out).
 */
export function pageRowCells(
  r: AdsPageRow,
  currency: string | null,
  columns: PageColumn[],
): Record<string, { text: string; title?: string }> {
  const base = pageCells(r, currency);
  const at = (text: string | null) => (text === null ? null : `${r.atLeast ? "≥" : ""}${text}`);
  const texts: Record<string, string | null> = {
    networkPageviews: at(count(r.networkPageviews)),
    clicks: at(count(r.clicks)),
  };
  const titles: Record<string, string> = {};
  for (const c of columns) {
    if (c.id in base || c.id in texts || BASE_COLUMNS.some((b) => b.id === c.id)) continue;
    const text = metricText(c.unit, r.metrics?.[c.id], currency);
    // Only what adds up can be "at least": a rate is not.
    const near = text !== null && isApprox(r, c.id);
    texts[c.id] = approx(c.sum ? at(text) : text, near);
    const hints = [near ? APPROXIMATE_HINT : null, c.unit === "unknown" ? UNKNOWN_HINT : null];
    if (text !== null && hints.some(Boolean)) titles[c.id] = hints.filter(Boolean).join(" ");
  }
  const cells: Record<string, { text: string; title?: string }> = cellsOf(texts);
  for (const [id, title] of Object.entries(titles)) {
    const cell = cells[id];
    if (cell) cells[id] = { ...cell, title };
  }
  return { ...base, ...cells };
}
