// The shared cards' answers (`GET …/cards/glance`, `cards/links`,
// `cards/backlinks`, `cards/groups`; docs/api.md, "Cards") and their
// plain rules: one number, one named source, decided by the API.
//
//   - Quick glance's fixed tiles from `cards/glance`: the value, the compared
//     value and change, the source label, "—" with its reason, "at least"
//     with its note. The chart under the tiles keeps its own series; this
//     file only puts the API's numbers on the tiles.
//   - Internal links' coverage in one plain line.
//   - The groups list's cards.
//
// No React here, so it is easy to test.

import { money } from "./ads-page.ts";
import {
  type AnalyticsSearch,
  type Compare,
  type CompareKey,
  compareOf,
  customError,
  duration,
  fullNumber,
  PRESET,
  rangeOf,
} from "./analytics.ts";
import { comparedDays, type Resolved } from "./date-range.ts";
import {
  REVENUE_ID,
  RPM_ID,
  SEARCH_BING_POSITION_ID,
  SEARCH_CLICKS_ID,
  SEARCH_POSITION_ID,
} from "./page-report.ts";
import { type QuickGlanceMetric, type SeriesPoint, trailingFreshIndex } from "./quick-glance.ts";
import { positionText } from "./search-numbers.ts";
import { valueText } from "./top-list.ts";

// ---------------------------------------------------------------------------
// The API's answers (packages/stats/src/cards.ts)
// ---------------------------------------------------------------------------

export interface CardSource {
  connectorId: string;
  type: string;
  name: string;
}

export interface CardDays {
  from: string;
  to: string;
}

export interface CardValue<V = number> {
  value: V | null;
  previous: V | null;
  change: number | null;
  atLeast?: true;
  atMost?: number | null;
  previousAtLeast?: true;
  sources: CardSource[];
  label: string | null;
  days: CardDays | null;
  previousDays?: CardDays | null;
  reason?: string;
  note?: string;
  /** Visitors only: GA4 counted the value a little earlier (ISO), said in `counted` (the tooltip's last sentence). */
  countedAt?: string;
  counted?: string;
}

export interface MoneyValue extends CardValue<string> {
  currency: string | null;
}

export interface SearchClicks extends CardValue {
  parts: {
    source: "google" | "bing";
    value: number | null;
    previous: number | null;
    atLeast?: true;
    days: CardDays | null;
    /** Value null: why this engine's part isn't known (left out of the sum, never 0). */
    reason?: string;
  }[];
}

export interface GlanceAnswer {
  scope: { group: { id: string; name: string } } | { page: string } | { site: true };
  primary: CardSource | null;
  /** The analytics tool the four traffic numbers come from (`source`, else the primary). */
  source?: CardSource | null;
  metrics: {
    visitors: CardValue;
    pageviews: CardValue;
    bounceRate: CardValue;
    avgVisitDuration: CardValue;
    searchClicks: SearchClicks;
    position: CardValue;
    revenue: MoneyValue;
    rpm: MoneyValue;
  };
  notes: string[];
}

export interface LinksCoverage {
  /** partial: every page read, but some links were left out (`leftOut`), so counts are lower bounds. */
  state: "off" | "reading" | "partial" | "done";
  pages: number;
  read: number;
  leftOut?: number;
  note: string | null;
}

export interface LinkedPage {
  pageKey: string;
  url: string | null;
}

export interface PageLinksAnswer {
  scope: { page: string };
  coverage: LinksCoverage;
  linkingPages: number | null;
  top: LinkedPage[];
  linksOut: number | null;
}

export interface GroupLinksAnswer {
  scope: { group: { id: string; name: string } };
  coverage: LinksCoverage;
  pages: number;
  withLinksIn: number | null;
  orphans: { count: number; pages: LinkedPage[] } | null;
  linksWithin: number | null;
  linksToSite: number | null;
}

/**
 * The whole website's internal links (`cards/links?site=1`): every sitemap
 * page. linksWithin: links between them; linksToSite: links from them to the
 * site's other addresses (not in a sitemap, or not opening fine).
 */
export interface SiteLinksAnswer extends Omit<GroupLinksAnswer, "scope"> {
  scope: { site: true };
}

export interface GroupBacklinksAnswer {
  scope: { group: { id: string; name: string } };
  source: CardSource | null;
  label: string | null;
  links: number | null;
  sites: number | null;
  topSites: { domain: string; links: number }[];
  topPages: { pageKey: string; links: number; sites: number }[];
  reason?: string;
}

/** The whole website's backlinks (`cards/backlinks?site=1`, Bing's today). */
export interface SiteBacklinksAnswer extends Omit<GroupBacklinksAnswer, "scope"> {
  scope: { site: true };
}

/** A card's scope: a group, one page, or the whole website (`site=1`). */
export type CardScopeParam = { group: string } | { page: string } | { site: true };

/** A card scope as query params (`group=`, `page=` or `site=1`). */
export function scopeParams(scope: CardScopeParam): Record<string, string> {
  return "group" in scope
    ? { group: scope.group }
    : "page" in scope
      ? { page: scope.page }
      : { site: "1" };
}

export interface GroupCard {
  id: string;
  name: string;
  pages: number | null;
  visitors: CardValue;
  /** `incomplete`: the step is still going on (or GA4 sent only part of it). */
  series: { time: string; visitors: number | null; pageviews: number | null; incomplete?: true }[];
  /** Null when no search engine is connected. */
  searchClicks: SearchClicks | null;
  /** Null when no ad network is connected. */
  revenue: MoneyValue | null;
}

export interface GroupCardsAnswer {
  groups: GroupCard[];
  more: boolean;
  total: number;
  source: CardSource | null;
  step: string | null;
  notes: string[];
}

/** The label the cards show for the site reader's own numbers. */
export const OWN_SOURCE = "Pragnatics";

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * A card's query: the page's range (a preset, or custom days) and compare,
 * as the stats routes take them, and the scope (`group=ID`, `page=KEY` or
 * `site=1` for the whole website; none for the groups list).
 * Null for custom days not yet picked. Filters are not sent: the cards answer
 * for the whole group, page or website.
 */
export function cardParams(
  s: AnalyticsSearch,
  scope: CardScopeParam | null,
  extra: Record<string, string> = {},
): URLSearchParams | null {
  if (customError(s)) return null;
  const p = new URLSearchParams(scope ? scopeParams(scope) : {});
  const range = rangeOf(s);
  if (range === "custom") {
    p.set("from", s.from as string);
    p.set("to", s.to as string);
  } else p.set("range", PRESET[range]);
  const compare = compareOf(s);
  if (compare !== "none") p.set("compare", compare);
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

// ---------------------------------------------------------------------------
// Quick glance: the fixed tiles from `cards/glance`
// ---------------------------------------------------------------------------

/** The chart part of a tile (its series and how it draws), kept from the page's own answers. */
export type TileChart = Pick<
  QuickGlanceMetric,
  | "current"
  | "earlierSeries"
  | "formatValue"
  | "formatAxis"
  | "reverseAxis"
  | "step"
  | "note"
  | "countedAt"
  | "freshLabel"
>;

type Kind = "count" | "rate" | "duration" | "position" | "money";

interface TileDef {
  id: string;
  key: keyof GlanceAnswer["metrics"];
  label: string;
  better: "up" | "down";
  kind: Kind;
}

/** The tiles in the shared order: four traffic, two search, then Revenue and RPM with ads. */
export const GLANCE_TILES: readonly TileDef[] = [
  { id: "visitors", key: "visitors", label: "Visitors", better: "up", kind: "count" },
  { id: "pageviews", key: "pageviews", label: "Pageviews", better: "up", kind: "count" },
  { id: "bounceRate", key: "bounceRate", label: "Bounce rate", better: "down", kind: "rate" },
  {
    id: "avgVisitDuration",
    key: "avgVisitDuration",
    label: "Visit duration",
    better: "up",
    kind: "duration",
  },
  {
    id: SEARCH_CLICKS_ID,
    key: "searchClicks",
    label: "Search clicks",
    better: "up",
    kind: "count",
  },
  {
    id: SEARCH_POSITION_ID,
    key: "position",
    label: "Avg position",
    better: "down",
    kind: "position",
  },
  { id: REVENUE_ID, key: "revenue", label: "Revenue", better: "up", kind: "money" },
  { id: RPM_ID, key: "rpm", label: "RPM", better: "up", kind: "money" },
];

export const TRAFFIC_IDS = ["visitors", "pageviews", "bounceRate", "avgVisitDuration"] as const;

/** A number as a tile writes it: "4,710", "41.2%", "1m 4s", "8.4", "$412.30". */
export function cardText(
  kind: Kind,
  value: number | string | null,
  currency: string | null = null,
): string | null {
  if (value === null) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  switch (kind) {
    case "count":
      return valueText(n);
    case "rate":
      return `${Number(n.toFixed(1))}%`;
    case "duration":
      return duration(n);
    case "position":
      return positionText(n);
    case "money":
      return money(n, currency);
  }
}

const currencyOf = (v: CardValue<number | string>) =>
  "currency" in v ? ((v as MoneyValue).currency ?? null) : null;

/**
 * One tile from its card value. "≥4,710" for a lower bound (its note in the
 * tile's tooltip); "—" with the reason when there's no number. The
 * compared number shows only with a change: never "vs —", never "vs 0", never
 * a guess beside an exact number.
 */
export function cardTile(
  def: TileDef,
  v: CardValue<number | string>,
  chart: TileChart | undefined,
  compare: Compare,
  /** The days the page shows, when known: search clicks counted over other days say which. */
  shown?: ShownDays,
): QuickGlanceMetric {
  const currency = currencyOf(v);
  const text = cardText(def.kind, v.value, currency);
  const value = text === null ? null : v.atLeast ? `≥${text}` : text;
  const compared = compare !== "none" && value !== null && !v.atLeast && v.change !== null;
  const earlier = compared && !v.previousAtLeast ? cardText(def.kind, v.previous, currency) : null;
  const counted =
    value !== null && def.key === "searchClicks" && shown
      ? countedDays(v as SearchClicks, shown, earlier !== null)
      : null;
  // When GA4 counted the number or its chart's steps a little earlier: the
  // older of the two, once (the chart's note says only that).
  const chartCounted =
    chart?.countedAt && (!v.countedAt || chart.countedAt < v.countedAt) ? chart.note : null;
  const note =
    value === null
      ? (v.reason ?? "No number for this range.")
      : [counted, v.note, chartCounted ?? v.counted].filter(Boolean).join(" ") || undefined;
  return {
    id: def.id,
    label: def.label,
    ...(v.label ? { source: v.label } : {}),
    ...(note ? { note } : {}),
    value,
    earlier,
    change: earlier !== null ? v.change : null,
    // Position: places, lower is better ("0.4").
    ...(def.kind === "position" && earlier !== null && v.change !== null
      ? { changeLabel: Math.abs(v.change).toFixed(1) }
      : {}),
    better: def.better,
    current: chart?.current ?? [],
    earlierSeries: chart?.earlierSeries ?? [],
    ...(chart?.formatValue ? { formatValue: chart.formatValue } : {}),
    ...(chart?.formatAxis ? { formatAxis: chart.formatAxis } : {}),
    ...(chart?.reverseAxis || def.kind === "position" ? { reverseAxis: true } : {}),
    ...(chart?.step ? { step: chart.step } : {}),
    ...(chart?.freshLabel ? { freshLabel: chart.freshLabel } : {}),
  };
}

/** The days the page shows (its source's range and compared days), to say when a number counts others. */
export interface ShownDays {
  days: CardDays | null;
  previousDays?: CardDays | null;
  /**
   * The whole website (`cards/glance?site=1`): Bing's numbers are its daily
   * site totals there, not whole weeks of pages.
   */
  site?: boolean;
}

const ENGINE = { google: "Google", bing: "Bing" } as const;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Days in short: "6 Nov", "6–12 Nov", "30 Oct–5 Nov", "28 Dec 2025–3 Jan 2026". */
export function shortDays(d: CardDays): string {
  const [fy, fm, fd] = d.from.split("-").map(Number) as [number, number, number];
  const [ty, tm, td] = d.to.split("-").map(Number) as [number, number, number];
  const day = (n: number, m: number) => `${n} ${MONTHS[m - 1]}`;
  if (d.from === d.to) return day(fd, fm);
  if (fy !== ty) return `${day(fd, fm)} ${fy}–${day(td, tm)} ${ty}`;
  if (fm === tm) return `${fd}–${day(td, tm)}`;
  return `${day(fd, fm)}–${day(td, tm)}`;
}

const sameDays = (a: CardDays | null | undefined, b: CardDays | null | undefined) =>
  !!a && !!b && a.from === b.from && a.to === b.to;

/** The days a page shows and compares with, from its resolved range (both included). */
export function shownDaysOf(
  r: Resolved,
  compare: CompareKey,
  options: { site?: boolean } = {},
): ShownDays {
  return {
    days: r.from ? { from: r.from, to: r.to } : null,
    previousDays: comparedDays(r, compare),
    ...(options.site ? { site: true } : {}),
  };
}

/**
 * The days search clicks were counted over, when they aren't the days the
 * page shows. Data that only ends early is said quietly ("Through 6 Dec.");
 * days that start elsewhere too (Bing's whole weeks) in full ("6–12 Nov
 * (Bing's whole weeks)."), each engine's when added ("Google through 18 Nov,
 * Bing 6–12 Nov (whole weeks)."), with the compared days when a change is
 * shown ("6–12 Nov vs 23–29 Oct (Bing's whole weeks)."). For the whole site
 * (`shown.site`) Bing's numbers are daily, so they are "Bing's days" and
 * never "whole weeks". Null when they are the page's days.
 */
export function countedDays(c: SearchClicks, shown: ShownDays, compared: boolean): string | null {
  const page = shown.days;
  if (!page) return null;
  const parts = c.parts.filter((p) => p.value !== null && p.days);
  const counted = parts.length
    ? parts.map((p) => ({ source: p.source, days: p.days as CardDays }))
    : c.days && c.sources[0]
      ? [
          {
            source: c.sources[0].type === "bing" ? ("bing" as const) : ("google" as const),
            days: c.days,
          },
        ]
      : [];
  const earlier =
    compared &&
    c.previousDays &&
    shown.previousDays &&
    !sameDays(c.previousDays, shown.previousDays)
      ? ` vs ${shortDays(c.previousDays)}`
      : "";
  if (counted.every((p) => sameDays(p.days, page)) && !earlier) return null;
  if (!counted.length) return null;
  /** Same first day as the page, ending earlier: only the last day matters. */
  const endsEarly = (d: CardDays) => d.from === page.from && d.to < page.to;
  const lastDay = (d: CardDays) => shortDays({ from: d.to, to: d.to });
  if (counted.length === 1) {
    const [p] = counted as [(typeof counted)[number]];
    if (!earlier && endsEarly(p.days)) return `Through ${lastDay(p.days)}.`;
    const whose =
      p.source === "google" ? "Google's days" : shown.site ? "Bing's days" : "Bing's whole weeks";
    return `${shortDays(p.days)}${earlier} (${whose}).`;
  }
  return `${counted
    .map((p) =>
      endsEarly(p.days)
        ? `${ENGINE[p.source]} through ${lastDay(p.days)}`
        : `${ENGINE[p.source]} ${shortDays(p.days)}${p.source === "bing" && !shown.site ? " (whole weeks)" : ""}`,
    )
    .join(", ")}.`;
}

export interface GlanceTilesInput {
  answer: GlanceAnswer;
  /** The days the page shows: search clicks counted over other days say which. */
  shown?: ShownDays;
  /** The project has an ad network: Revenue and RPM tiles after the six. */
  hasAds: boolean;
  compare: Compare;
  /**
   * The charts the page already draws, by tile id: the page's source's
   * traffic (glanceMetrics; the same source the cards' traffic numbers come
   * from), the search tiles (searchTiles, with Google's and Bing's position
   * apart), revenue and RPM.
   */
  charts: readonly QuickGlanceMetric[];
  /**
   * The traffic tiles to show instead of the answer's: the page's filters
   * (a country, a source) narrow the source's numbers, which the cards
   * don't take, so a filtered page keeps the source's own tiles.
   */
  traffic?: readonly QuickGlanceMetric[];
  /** The traffic tiles' label when `traffic` is used: "Umami". */
  trafficSource?: string | null;
  /** Why a traffic tile `traffic` lacks has no number (default: the filters). */
  trafficReason?: string;
}

/**
 * The fixed tiles, in order: Visitors, Pageviews, Bounce rate, Visit
 * duration, Search clicks, Avg position, then Revenue and RPM with ads. Every
 * number, source and reason comes from `cards/glance`; the charts are the
 * page's own, matched to the number's source.
 */
export function glanceTiles(input: GlanceTilesInput): QuickGlanceMetric[] {
  const { answer, hasAds, compare, charts, traffic } = input;
  const byId = new Map(charts.map((c) => [c.id, c]));
  const m = answer.metrics;
  const out: QuickGlanceMetric[] = [];
  for (const def of GLANCE_TILES) {
    if (!hasAds && (def.id === REVENUE_ID || def.id === RPM_ID)) continue;
    if (traffic && (TRAFFIC_IDS as readonly string[]).includes(def.id)) {
      const own = traffic.find((t) => t.id === def.id);
      const source = input.trafficSource ?? undefined;
      out.push(
        own
          ? { ...own, ...(source ? { source } : {}) }
          : cardTile(
              def,
              { ...EMPTY, reason: input.trafficReason ?? "Not given with these filters." },
              undefined,
              compare,
            ),
      );
      continue;
    }
    const v = m[def.key] as CardValue<number | string>;
    let chart: QuickGlanceMetric | undefined = byId.get(def.id);
    if (def.key === "position") {
      // Google's position, else Bing's: the chart of the engine the number is
      // (searchTiles names each engine's position tile by its source).
      chart = [byId.get(SEARCH_POSITION_ID), byId.get(SEARCH_BING_POSITION_ID)].find(
        (c) => c?.source === v.label,
      );
    }
    out.push(cardTile(def, v, chart, compare, input.shown));
  }
  return out;
}

const EMPTY: CardValue = {
  value: null,
  previous: null,
  change: null,
  sources: [],
  label: null,
  days: null,
};

/**
 * Whether a tile's chart is the page's own traffic chart (its source's
 * `overview` and `over-time`, the source the cards' traffic numbers come
 * from): a traffic tile. When those answers fail, only these charts say so;
 * every other tile keeps its number and chart.
 */
export const usesOwnChart = (id: string | undefined): boolean =>
  !!id && (TRAFFIC_IDS as readonly string[]).includes(id);

/** One chart's answer: still coming, or failed with nothing to show. */
export interface ChartAnswerState {
  pending: boolean;
  failed: boolean;
}

/**
 * What the report's Quick glance shows while its answers come in. The tiles
 * wait only for `cards/glance` (`loading`): a source whose answers failed, or
 * a chart query that can't start yet, never keeps them as placeholders. The
 * chart area alone waits for, or says it couldn't load, the picked traffic
 * tile's chart (the source's overview and over-time). Search and revenue
 * charts are the page's own: ready here.
 */
export function reportGlanceState(s: {
  glance: GlanceAnswer | undefined;
  picked: string | undefined;
  own: ChartAnswerState;
}): { loading: boolean; chart: "ready" | "waiting" | "failed" } {
  const loading = !s.glance;
  if (!usesOwnChart(s.picked)) return { loading, chart: "ready" };
  return { loading, chart: s.own.failed ? "failed" : s.own.pending ? "waiting" : "ready" };
}

// ---------------------------------------------------------------------------
// Internal links
// ---------------------------------------------------------------------------

/**
 * The coverage line of an internal links card: `off`'s note; while reading,
 * "Still reading your site: 480 of 1,200 pages"; nothing when done.
 */
export function coverageLine(c: LinksCoverage | undefined): string | null {
  if (!c) return null;
  if (c.state === "off")
    return c.note ?? "Internal links aren't known: Pragnatics doesn't read this site's pages.";
  if (c.state === "reading")
    return `Still reading your site: ${fullNumber(c.read)} of ${fullNumber(c.pages)} pages.`;
  if (c.state === "partial") return c.note;
  return null;
}

/**
 * The words after a group's "pages with links in" number: "of 12 pages have
 * links from the site". While the site is still being read the number is a
 * lowest count over all the group's known pages (not only those read so far;
 * the coverage line says how far reading is): "of this group's 12 pages".
 */
export function groupLinksWords(pages: number, done: boolean): string {
  const n = `${fullNumber(pages)} ${pages === 1 ? "page" : "pages"}`;
  return done
    ? `of ${n} ${pages === 1 ? "has" : "have"} links from the site`
    : `of this group's ${n} ${pages === 1 ? "has" : "have"} links from the site`;
}

/** Whether a links answer has any numbers to show (some pages read). */
export const linksKnown = (c: LinksCoverage | undefined) => !!c && c.state !== "off" && c.read > 0;

// ---------------------------------------------------------------------------
// The groups list's cards
// ---------------------------------------------------------------------------

export interface GroupCardView {
  id: string;
  name: string;
  /** "431 pages", or null when they can't be counted. */
  pages: string | null;
  visitors: {
    /** "1,840", "≥4,710", or null ("—"). */
    value: string | null;
    /** The change chip's percent, or null: no comparison line. */
    change: number | null;
    /** Why there's no number, or why it is "≥": the number's tooltip. Null: nothing to say. */
    tip: string | null;
    /** When GA4 counted the number, if a little earlier: in `tip` only, never in the list's notes. */
    counted: string | null;
    source: string | null;
  };
  /** The sparkline's points (null where a step isn't in; `fresh` while a step is still going on). */
  spark: SparkPoint[];
  /** Null when no search engine is connected. */
  searchClicks: GroupCardFact | null;
  /** Null when no ad network is connected. */
  revenue: GroupCardFact | null;
}

/** Search clicks or revenue on a group's card. */
export interface GroupCardFact {
  /** "932", "≥120", "$412.30", or null ("—"). */
  value: string | null;
  source: string | null;
  /** Why "—", or what to know about the number: the number's tooltip. Null: nothing to say. */
  tip: string | null;
}

/**
 * A card value's change, only between two exact numbers: none when either
 * period is "at least" (a bound), with Compare off, or with no number.
 */
export const exactChange = (
  v: Pick<CardValue<number | string>, "change" | "atLeast" | "previousAtLeast">,
  compare: Compare,
  shown = true,
): number | null =>
  compare !== "none" && shown && !v.atLeast && !v.previousAtLeast ? v.change : null;

/** A lowest count, written short everywhere on cards: "≥4,710" (read "at least" aloud). */
export const lower = (text: string, atLeast: boolean | undefined) => (atLeast ? `≥${text}` : text);

/**
 * A group's search clicks: "—" with the reason when not known (Bing's clicks
 * for pages outside its top 100), the engine named; an engine left out of the
 * sum said so ("Google only: Bing's clicks aren't known."), and the days
 * they were counted over when they aren't the list's.
 */
function clicksFact(c: SearchClicks, shown?: ShownDays): GroupCardFact {
  const source = c.label ?? (c.parts.map((p) => ENGINE[p.source]).join(" + ") || null);
  if (c.value === null)
    return { value: null, source, tip: c.reason ?? "No search clicks for this range." };
  const unknown = c.parts.find((p) => p.value === null);
  // Clicks counted over other days than the page's say which, first (the
  // card shows no change, so no compared days).
  const counted = shown ? countedDays(c, shown, false) : null;
  const only = unknown ? `${source} only: ${ENGINE[unknown.source]}'s clicks aren't known.` : null;
  return {
    value: lower(valueText(c.value), c.atLeast),
    source,
    tip: [counted, only, c.note, unknown?.reason].filter(Boolean).join(" ") || null,
  };
}

/** A group's revenue: "—" with the reason (more than one currency, none in the range). */
function revenueFact(r: MoneyValue): GroupCardFact {
  const text = r.value === null ? null : money(r.value, r.currency);
  return {
    value: text === null ? null : lower(text, r.atLeast),
    source: r.label ?? "Ad networks",
    tip: text === null ? (r.reason ?? "No revenue for this range.") : (r.note ?? null),
  };
}

/**
 * One group's card as the list shows it. Search clicks show when an engine
 * is connected, revenue when an ad network is: a number they can't give is
 * "—" with its reason, never left out. The change shows only when the API
 * gives one (no "vs 0", no guess beside a number).
 */
export function groupCardView(
  g: GroupCard,
  compare: Compare,
  /** The days the list shows: search clicks counted over other days say which. */
  shown?: ShownDays,
): GroupCardView {
  const v = g.visitors;
  const text = v.value === null ? null : lower(valueText(v.value), v.atLeast);
  return {
    id: g.id,
    name: g.name,
    pages: g.pages === null ? null : `${fullNumber(g.pages)} ${g.pages === 1 ? "page" : "pages"}`,
    visitors: {
      value: text,
      change: exactChange(v, compare, text !== null),
      tip:
        text === null ? (v.reason ?? null) : [v.note, v.counted].filter(Boolean).join(" ") || null,
      counted: text === null ? null : (v.counted ?? null),
      source: v.label,
    },
    spark: g.series.map((p) => ({ value: p.visitors, ...(p.incomplete ? { fresh: true } : {}) })),
    searchClicks: g.searchClicks && withoutChange(clicksFact(g.searchClicks, shown)),
    revenue: g.revenue && withoutChange(revenueFact(g.revenue)),
  };
}

/** A fact's tooltip without sentences about a change: the list shows none for it. */
function withoutChange(f: GroupCardFact): GroupCardFact {
  if (!f.tip) return f;
  const kept = sentences(f.tip).filter((t) => !ABOUT_CHANGE.test(t));
  return { ...f, tip: kept.join(" ") || null };
}

/** A note's sentences: "A. B." is ["A.", "B."]. */
const sentences = (text: string) =>
  text
    .split(/(?<=[.!?])\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

/** A sentence about a change the list doesn't show (it shows none for search clicks or revenue). */
const ABOUT_CHANGE = /no change is shown|isn't compared|not compared/i;

/**
 * The cards' reasons for the quiet lines at the bottom of the list, one line
 * per number (visitors, then search clicks, then revenue), each sentence
 * once: what most cards share ("Visitors can't be counted exactly…") is said
 * there once instead of on every card. The search clicks line is named
 * ("Search clicks: Google 7 Nov–6 Dec, …"), as its days alone say nothing.
 * (Their sentences about a change are already out: withoutChange.)
 */
export function groupCardNotes(views: readonly GroupCardView[]): string[] {
  const line = (tips: (string | null | undefined)[]) =>
    [...new Set(tips.flatMap((t) => (t ? sentences(t) : [])))].join(" ");
  const clicks = line(views.map((v) => v.searchClicks?.tip));
  // When GA4 counted a card's number stays in its tooltip: no line of its own.
  const visitorTip = (v: GroupCardView) => {
    const { tip, counted } = v.visitors;
    return tip && counted ? tip.replace(counted, "").trim() : tip;
  };
  return [
    line(views.map(visitorTip)),
    clicks && `Search clicks: ${clicks}`,
    line(views.map((v) => v.revenue?.tip)),
  ].filter(Boolean);
}

/** What the groups list shows in the cards' place. */
export type GroupsListState =
  | "groups-failed"
  | "empty"
  | "bad-dates"
  | "cards-failed"
  | "loading"
  | "cards";

/**
 * The groups list's state, in order: the names failed, no groups, custom
 * days to fix (nothing is asked, so never loading), the numbers failed,
 * loading, the cards.
 */
export function groupsListState(s: {
  groupsPending: boolean;
  groupsFailed: boolean;
  count: number;
  badDates: string | null;
  hasAnswer: boolean;
  cardsFailed: boolean;
}): GroupsListState {
  if (s.groupsFailed) return "groups-failed";
  if (s.groupsPending) return "loading";
  if (s.count === 0) return "empty";
  if (s.badDates) return "bad-dates";
  if (s.cardsFailed && !s.hasAnswer) return "cards-failed";
  if (!s.hasAnswer) return "loading";
  return "cards";
}

/**
 * The groups list's one height (176px): every card, loading or loaded, and
 * the panel in the cards' place (no groups, an error), so nothing under them
 * moves. The name row, visitors (label, then the number and its change) and
 * one row of search clicks and revenue; nothing else, so every card is the
 * same with or without notes (they are tooltips and the page's last lines).
 */
export const GROUP_CARD = "flex h-[176px] min-w-0 flex-col gap-3 px-4 pb-3.5 pt-3.5";

/**
 * The box the list shows in the cards' place for a state: no groups or an
 * error get a panel one card high (its content centred); the bad-dates
 * warning is a note; loading and the cards are the grid (null).
 */
export function groupsListPanel(state: GroupsListState): string | null {
  return state === "empty" || state === "groups-failed" || state === "cards-failed"
    ? `${GROUP_CARD} justify-center`
    : null;
}

/** The sparkline's points: an SVG path through the values, gaps where a step isn't in. */
export function sparkPath(values: readonly (number | null)[], width: number, height: number) {
  const known = values.filter((v): v is number => v !== null);
  if (known.length < 2) return null;
  const max = Math.max(...known);
  const min = Math.min(0, ...known);
  const span = max - min || 1;
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  let d = "";
  let pen = false;
  values.forEach((v, i) => {
    if (v === null) {
      pen = false;
      return;
    }
    const x = Math.round(i * step * 10) / 10;
    const y = Math.round((height - 1 - ((v - min) / span) * (height - 2)) * 10) / 10;
    d += `${pen ? "L" : "M"}${x} ${y}`;
    pen = true;
  });
  return d || null;
}

/** One step of a sparkline: its value (null: not in), and `fresh` while it can still change. */
export interface SparkPoint {
  value: number | null;
  fresh?: boolean;
}

/**
 * A sparkline in two parts on one scale (as sparkPath): `settled` up to the
 * last finished step, `fresh` from that step (so the two join) to the end,
 * from the first step marked fresh, drawn lighter and dotted. A known step
 * with no known step on either side draws no line: it is one of `dots`
 * (one step in the range, or one between steps not in). No known step at
 * all: nothing (the caller draws its flat line).
 */
export function sparkPaths(
  points: readonly SparkPoint[],
  width: number,
  height: number,
): {
  settled: string | null;
  fresh: string | null;
  dots: { x: number; y: number; fresh: boolean }[];
} {
  const values = points.map((p) => p.value);
  const known = values.filter((v): v is number => v !== null);
  if (!known.length) return { settled: null, fresh: null, dots: [] };
  const max = Math.max(...known);
  const min = Math.min(0, ...known);
  const span = max - min || 1;
  const step = values.length > 1 ? width / (values.length - 1) : 0;
  const at = (i: number, v: number) => ({
    x: Math.round(i * step * 10) / 10,
    y: Math.round((height - 1 - ((v - min) / span) * (height - 2)) * 10) / 10,
  });
  // The lines through steps from..to (inclusive): only runs of two or more known steps.
  const path = (from: number, to: number) => {
    let d = "";
    let run: string[] = [];
    const end = () => {
      if (run.length > 1) d += run.join("");
      run = [];
    };
    for (let i = from; i <= to; i++) {
      const v = values[i];
      if (v === null || v === undefined) {
        end();
        continue;
      }
      const { x, y } = at(i, v);
      run.push(`${run.length ? "L" : "M"}${x} ${y}`);
    }
    end();
    return d || null;
  };
  const first = trailingFreshIndex(points);
  const last = values.length - 1;
  const has = (i: number) => values[i] !== null && values[i] !== undefined;
  const dots = values.flatMap((v, i) =>
    v !== null && !has(i - 1) && !has(i + 1)
      ? [{ ...at(i, v), fresh: first >= 0 && i >= first }]
      : [],
  );
  if (first < 0) return { settled: path(0, last), fresh: null, dots };
  return {
    settled: first > 0 ? path(0, first - 1) : null,
    fresh: path(Math.max(0, first - 1), last),
    dots,
  };
}

export type { SeriesPoint };
