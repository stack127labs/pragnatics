// The website's Revenue page rules (routes/site/revenue.tsx), kept apart so
// they can be tested:
//
//   - the four tiles (Revenue, RPM, Impressions, Pageviews), each with its
//     source: Revenue and RPM from `cards/glance?site=1`, the charts and the
//     other two from `ads/totals` (every ad network, one currency);
//   - which pageviews RPM is counted from: the site's own (the primary
//     analytics connector, Pragnatics RPM) only when they cover every day
//     with revenue, else the networks' own (their RPM), so a connector that
//     started inside the range never divides a month of revenue by a day of
//     pageviews;
//   - each network's part (the bar), and the chart by network.
//
// Revenue is never added across currencies: the API says when it can't be.

import {
  type AdsConnectorTotals,
  type AdsDayPoint,
  type AdsGlanceInput,
  type AdsNumbers,
  type AdsTotalsAnswer,
  adsMetrics,
  impressionsLabel,
  money,
  moneyAxis,
} from "../../../lib/ads-page.ts";
import { type CompareKey, fullNumber } from "../../../lib/analytics.ts";
import { cardTile, GLANCE_TILES, type GlanceAnswer } from "../../../lib/cards.ts";
import { spanLabel } from "../../../lib/date-range.ts";
import { REVENUE_ID, RPM_ID } from "../../../lib/page-report.ts";
import {
  CAN_STILL_CHANGE,
  type QuickGlanceMetric,
  type SeriesPoint,
  withFreshLabel,
} from "../../../lib/quick-glance.ts";
import { alignSeries } from "../../../lib/search-numbers.ts";

export const IMPRESSIONS_ID = "impressions";
export const VIEWS_ID = "pageviews";

/** The tiles in their fixed order, known before any number (the loading row). */
export const TILE_IDS = [REVENUE_ID, RPM_ID, IMPRESSIONS_ID, VIEWS_ID] as const;

/** Each tile's label, in that order. */
export const TILE_LABELS = [
  [REVENUE_ID, "Revenue"],
  [RPM_ID, "RPM"],
  [IMPRESSIONS_ID, "Impressions"],
  [VIEWS_ID, "Pageviews"],
] as const;

/** One colour per network, in the order of their revenue (the group dashboard's). */
export const NETWORK_COLORS = [
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-2)",
  "var(--chart-1)",
];

const CONNECT_ADS = "Connect an ad network to see the site's revenue.";
const MIXED_CURRENCY_REASON = "Revenue comes in more than one currency, so it isn't added up.";

/** RPM's tooltip with the site's own pageviews. */
export const SITE_RPM_TIP =
  "Revenue per 1,000 pageviews your website analytics counted on the same days. Close, not exact: the ad networks may count days in another time zone.";
/** RPM's tooltip with the networks' own pageviews. */
export const NETWORK_RPM_TIP = "Revenue per 1,000 pageviews the ad networks counted.";
/** Pageviews' tooltip: the views RPM is counted from, on the revenue's days. */
export const SITE_VIEWS_TIP =
  "Pageviews on the same days as the revenue: the ones RPM is counted from.";
/** Pageviews' tooltip when currencies differ so RPM isn't shown. */
export const SITE_VIEWS_MIXED_TIP =
  "Pageviews your website analytics counted on the same days as the revenue.";
export const NETWORK_VIEWS_TIP =
  "Pageviews the ad networks counted on the same days as the revenue: the ones RPM is counted from.";

/** The networks' totals as adsMetrics takes them (the ads page's own input). */
export function glanceInput(t: AdsTotalsAnswer): AdsGlanceInput {
  const currency = t.currency ?? null;
  return {
    currency,
    previousCurrency: t.previousCurrency !== undefined ? t.previousCurrency : currency,
    totals: t.totals,
    previous: t.previous ?? null,
    days: trailingFresh(t.days),
    previousDays: t.previousDays ?? [],
    range: t.meta.range,
    ...(t.meta.previous ? { previousRange: t.meta.previous } : {}),
    types: t.connectors.map((c) => c.type ?? ""),
    networks: t.connectors.map((c) => ({
      name: c.name ?? "A network",
      ...(c.type ? { type: c.type } : {}),
      days: c.days,
      ...(c.previousDays ? { previousDays: c.previousDays } : {}),
    })),
  };
}

/**
 * Only the newest days that can still change are drawn as such: a network
 * may also mark an old day as not final, and a chart dashed from its start
 * would say the whole range is a guess.
 */
export function trailingFresh(days: AdsDayPoint[]): AdsDayPoint[] {
  let from = days.length;
  while (from > 0 && days[from - 1]?.fresh) from--;
  return days.map((d, i) => (d.fresh && i < from ? { ...d, fresh: false } : d));
}

/**
 * Whether the site's own pageviews (the primary analytics connector) cover
 * every day with revenue: a day with revenue and no pageviews means the
 * connector has no data for it (it started later, or its numbers aren't in),
 * since ads are only shown on viewed pages. Days without revenue don't matter.
 */
export function siteViewsCover(days: AdsDayPoint[] | undefined): boolean {
  if (!days?.length) return false;
  const earning = days.filter((d) => d.revenue !== null && Number(d.revenue) > 0);
  return earning.length > 0 && earning.every((d) => (d.pageviews ?? 0) > 0);
}

/** Which pageviews RPM is counted from on this page. */
export type ViewsBasis = "site" | "network" | "none";

export function viewsBasis(t: AdsTotalsAnswer | undefined): ViewsBasis {
  if (!t?.totals) return "none";
  if (
    t.meta.pragnaticsRpm?.available !== false &&
    t.totals.pragnaticsRpm !== null &&
    siteViewsCover(t.days)
  )
    return "site";
  if (t.totals.rpm !== null) return "network";
  return "none";
}

/** "1,234": a count's text, or null. */
const countText = (n: number | null | undefined) =>
  n === null || n === undefined ? null : fullNumber(n);

const pct = (from: number, to: number) =>
  from === 0 ? null : Math.round(((to - from) / from) * 1000) / 10;

/**
 * A tile the page builds itself: the compared number only with a change
 * (never "vs —", never "vs 0"), no quiet line under the label (its words go
 * in the tooltip).
 */
function tidy(m: QuickGlanceMetric, extra: Partial<QuickGlanceMetric>): QuickGlanceMetric {
  const { sub, ...rest } = m;
  const note = [extra.note ?? rest.note, sub && !/^[A-Z]{3}$/.test(sub) ? `${capital(sub)}.` : null]
    .filter(Boolean)
    .join(" ");
  const out: QuickGlanceMetric = {
    ...rest,
    ...extra,
    earlier: rest.change === null ? null : rest.earlier,
    ...(rest.change === null ? { earlierSeries: [] } : {}),
  };
  if (note) out.note = note;
  else delete out.note;
  return out;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A tile with no number: "—" and its one reason in the tooltip. */
const emptyTile = (id: string, label: string, reason: string, source?: string | null) =>
  ({
    id,
    label,
    ...(source ? { source } : {}),
    value: null,
    earlier: null,
    change: null,
    better: "up",
    current: [],
    earlierSeries: [],
    note: reason,
  }) satisfies QuickGlanceMetric;

/**
 * The site's pageviews on the revenue's days (ads/totals `pageviews`): the
 * number Pragnatics RPM is counted from, compared only when both periods
 * have revenue on the same number of days and the site's views cover them.
 */
function siteViewsTile(
  t: AdsTotalsAnswer,
  compare: CompareKey,
  source: string | null,
): QuickGlanceMetric {
  const now = t.totals?.pageviews ?? null;
  const prevDays = t.previousDays ?? [];
  const wasCovered = siteViewsCover(prevDays);
  const was =
    compare !== "none" &&
    wasCovered &&
    t.meta.previous &&
    t.meta.previous.days === t.meta.range.days &&
    t.previous?.pageviews
      ? t.previous.pageviews
      : null;
  const change = now !== null && was !== null ? pct(was, now) : null;
  const days = trailingFresh(t.days);
  const current: SeriesPoint[] = days.map((d) => ({
    time: d.date,
    value: d.pageviews,
    ...(d.fresh ? { fresh: true } : {}),
  }));
  const earlier =
    change !== null && t.meta.previous
      ? alignSeries(
          current,
          t.meta.range.start,
          prevDays.map((d) => ({ time: d.date, value: d.pageviews })),
          t.meta.previous.start,
        )
      : { current, earlier: [] };
  return {
    id: VIEWS_ID,
    label: "Pageviews",
    ...(source ? { source } : {}),
    note: SITE_VIEWS_TIP,
    value: countText(now),
    earlier: change !== null ? countText(was) : null,
    change,
    better: "up",
    current: earlier.current,
    earlierSeries: earlier.earlier,
    formatValue: fullNumber,
  };
}

export interface RevenueTilesInput {
  glance: GlanceAnswer | undefined;
  totals: AdsTotalsAnswer | undefined;
  compare: CompareKey;
  /** The project has an ad network connected. */
  hasAds: boolean;
  /** The ad networks' label ("Mediavine", "2 networks"). */
  networkSource: string | null;
  /** The primary analytics connector's label ("Pragnatics tag", "Umami"). */
  siteSource: string | null;
}

/** Sum of non-null numbers; null when every entry is null/undefined (never 0). */
function sumOrNull(values: (number | null | undefined)[]): number | null {
  let sum = 0;
  let any = false;
  for (const v of values) {
    if (typeof v === "number") {
      sum += v;
      any = true;
    }
  }
  return any ? sum : null;
}

/** First non-null number (for site-wide counts repeated on every connector). */
function firstNumber(values: (number | null | undefined)[]): number | null {
  for (const v of values) if (typeof v === "number") return v;
  return null;
}

/** Whether a connector carries any ad data in the current range. */
function connectorHasData(c: AdsConnectorTotals): boolean {
  if (c.mixedCurrency) return true;
  const n = c.totals;
  if (!n) return false;
  return (
    n.revenue !== null || n.impressions !== null || n.clicks !== null || n.networkPageviews !== null
  );
}

interface CombinedDay {
  date: string;
  fresh: boolean;
  hasRevenue: boolean;
  impressions: number | null;
  pageviews: number | null;
}

/**
 * Combines per-connector daily counts when currencies differ (`t.totals` is null):
 * compatible ad impressions are added across networks, site pageviews are read
 * once per day (never summed across networks), and money/networkPageviews are never added.
 */
function combineDays(
  connectors: AdsConnectorTotals[],
  pick: (c: AdsConnectorTotals) => AdsDayPoint[] | undefined,
): CombinedDay[] {
  const byDate = new Map<string, AdsDayPoint[]>();
  for (const c of connectors) {
    for (const d of pick(c) ?? []) {
      const list = byDate.get(d.date);
      if (list) list.push(d);
      else byDate.set(d.date, [d]);
    }
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, entries]) => ({
      date,
      fresh: entries.some((e) => e.fresh),
      hasRevenue: entries.some((e) => e.revenue !== null && Number(e.revenue) > 0),
      impressions: sumOrNull(entries.map((e) => e.impressions)),
      pageviews: firstNumber(entries.map((e) => e.pageviews)),
    }));
}

function emptyNumbers(overrides: Partial<AdsNumbers> = {}): AdsNumbers {
  return {
    revenue: null,
    impressions: null,
    clicks: null,
    networkPageviews: null,
    rpm: null,
    pageviews: null,
    pragnaticsRpm: null,
    ...overrides,
  };
}

/** Days in a connector's series that have a non-null impression count. */
const impressionDays = (days: AdsDayPoint[] | undefined) =>
  (days ?? []).filter((d) => d.impressions != null).length;

/** Days in a connector's series that have a non-null network pageviews count. */
const networkViewDays = (days: AdsDayPoint[] | undefined) =>
  (days ?? []).filter((d) => d.networkPageviews != null).length;

/**
 * Impressions tile from per-connector counts when currencies differ (so combined
 * `t.totals` is null). Sums compatible impressions, keeps daily series, and
 * compares against the earlier period only when the same networks reported
 * impressions over the same number of days each.
 */
function mixedImpressionsTile(
  t: AdsTotalsAnswer,
  compare: CompareKey,
  networkSource: string | null,
): QuickGlanceMetric {
  const types = t.connectors.map((c) => c.type ?? "");
  const label = impressionsLabel(types);
  const reporting = t.connectors.filter((c) => c.totals?.impressions != null);
  if (!reporting.length) {
    return emptyTile(
      IMPRESSIONS_ID,
      label,
      "The ad networks gave no impressions for these days.",
      networkSource,
    );
  }
  const nowTotal = sumOrNull(reporting.map((c) => c.totals?.impressions));
  const nowAtLeast = reporting.some((c) => c.totals?.atLeast);
  const prevReporting = t.connectors.filter((c) => c.previous?.impressions != null);
  const sameNetworks =
    prevReporting.length === reporting.length &&
    reporting.every((c) => prevReporting.some((p) => p.id === c.id));
  const sameCoverage = reporting.every((c) => {
    const curDays = impressionDays(c.days);
    return curDays > 0 && curDays === impressionDays(c.previousDays);
  });
  const comparable = sameNetworks && sameCoverage && !t.meta.previous?.noData;
  const prevTotal = comparable
    ? sumOrNull(prevReporting.map((c) => c.previous?.impressions))
    : null;
  const prevAtLeast = prevReporting.some((c) => c.previous?.atLeast);

  const nowDays = trailingFresh(
    combineDays(t.connectors, (c) => c.days).map((d) => ({
      date: d.date,
      fresh: d.fresh,
      ...emptyNumbers({ impressions: d.impressions }),
    })),
  );
  const prevDays = comparable
    ? combineDays(t.connectors, (c) => c.previousDays).map((d) => ({
        date: d.date,
        fresh: false,
        ...emptyNumbers({ impressions: d.impressions }),
      }))
    : [];

  const [imp] = adsMetrics(
    {
      currency: null,
      previousCurrency: null,
      totals: emptyNumbers({
        impressions: nowTotal,
        ...(nowAtLeast ? { atLeast: true } : {}),
      }),
      previous:
        prevTotal !== null
          ? emptyNumbers({
              impressions: prevTotal,
              ...(prevAtLeast ? { atLeast: true } : {}),
            })
          : null,
      days: nowDays,
      previousDays: prevDays,
      range: t.meta.range,
      ...(t.meta.previous ? { previousRange: t.meta.previous } : {}),
      types,
    },
    compare,
    ["impressions"],
  );
  const active = t.connectors.filter(connectorHasData);
  const missing = active
    .filter((c) => c.totals?.impressions == null)
    .map((c) => c.name ?? "another ad network");
  const source =
    reporting.length === 1 && active.length > 1
      ? (reporting[0]?.name ?? networkSource)
      : networkSource;
  const note =
    missing.length && active.length > 1
      ? `Impressions from ${reporting.map((c) => c.name ?? "an ad network").join(", ")} (${missing.join(", ")} gave none).`
      : undefined;
  return imp
    ? tidy(imp, {
        ...(source ? { source } : {}),
        ...(note ? { note } : {}),
      })
    : emptyTile(
        IMPRESSIONS_ID,
        label,
        "The ad networks gave no impressions for these days.",
        networkSource,
      );
}

/**
 * Pageviews tile when currencies differ (`t.totals` is null):
 * 1. Site's own primary analytics pageviews if available and covering every earning day;
 * 2. Else, if only one ad network reported network pageviews, that single network's count;
 * 3. Else, if two or more networks reported network pageviews, never sum them (they share
 *    pageviews) — show "—" with each network's own count in the explanation;
 * 4. Else, an honest no-pageviews message.
 */
function mixedViewsTile(
  t: AdsTotalsAnswer,
  compare: CompareKey,
  networkSource: string | null,
  siteSource: string | null,
): QuickGlanceMetric {
  const nowCombined = combineDays(t.connectors, (c) => c.days);
  const siteTotal = firstNumber(t.connectors.map((c) => c.totals?.pageviews));
  const earningNow = nowCombined.filter((d) => d.hasRevenue);
  const siteCoveredNow =
    t.meta.pragnaticsRpm?.available !== false &&
    siteTotal !== null &&
    earningNow.length > 0 &&
    earningNow.every((d) => (d.pageviews ?? 0) > 0);

  if (siteCoveredNow) {
    const prevCombined = combineDays(t.connectors, (c) => c.previousDays);
    const earningPrev = prevCombined.filter((d) => d.hasRevenue);
    const prevSiteTotal = firstNumber(t.connectors.map((c) => c.previous?.pageviews));
    const wasCovered =
      prevSiteTotal !== null &&
      earningPrev.length > 0 &&
      earningPrev.every((d) => (d.pageviews ?? 0) > 0);
    const was =
      compare !== "none" &&
      wasCovered &&
      t.meta.previous &&
      t.meta.previous.days === t.meta.range.days &&
      prevSiteTotal > 0
        ? prevSiteTotal
        : null;
    const change = was !== null ? pct(was, siteTotal) : null;
    const freshDays = trailingFresh(
      nowCombined.map((d) => ({
        date: d.date,
        fresh: d.fresh,
        ...emptyNumbers({ pageviews: d.pageviews }),
      })),
    );
    const current: SeriesPoint[] = freshDays.map((d) => ({
      time: d.date,
      value: d.pageviews,
      ...(d.fresh ? { fresh: true } : {}),
    }));
    const earlier =
      change !== null && t.meta.previous
        ? alignSeries(
            current,
            t.meta.range.start,
            prevCombined.map((d) => ({ time: d.date, value: d.pageviews })),
            t.meta.previous.start,
          )
        : { current, earlier: [] };
    return {
      id: VIEWS_ID,
      label: "Pageviews",
      ...(siteSource ? { source: siteSource } : {}),
      note: SITE_VIEWS_MIXED_TIP,
      value: countText(siteTotal),
      earlier: change !== null ? countText(was) : null,
      change,
      better: "up",
      current: earlier.current,
      earlierSeries: earlier.earlier,
      formatValue: fullNumber,
    };
  }

  const active = t.connectors.filter(connectorHasData);
  const withNetworkViews = t.connectors.filter((c) => c.totals?.networkPageviews != null);
  if (withNetworkViews.length === 1) {
    const only = withNetworkViews[0] as AdsConnectorTotals;
    const curViewDays = networkViewDays(only.days);
    const sameViewCoverage =
      !t.meta.previous?.noData &&
      curViewDays > 0 &&
      curViewDays === networkViewDays(only.previousDays);
    const [nv] = adsMetrics(
      {
        currency: only.currency,
        previousCurrency: only.previousCurrency ?? only.currency,
        totals: only.totals,
        previous: sameViewCoverage ? (only.previous ?? null) : null,
        days: trailingFresh(only.days),
        previousDays: sameViewCoverage ? (only.previousDays ?? []) : [],
        range: t.meta.range,
        ...(t.meta.previous ? { previousRange: t.meta.previous } : {}),
        types: only.type ? [only.type] : [],
        networks: [
          {
            name: only.name ?? "A network",
            ...(only.type ? { type: only.type } : {}),
            days: only.days,
            ...(sameViewCoverage && only.previousDays ? { previousDays: only.previousDays } : {}),
          },
        ],
      },
      compare,
      ["networkPageviews"],
    );
    const source = active.length > 1 ? (only.name ?? networkSource) : networkSource;
    const baseNote =
      active.length > 1
        ? `Pageviews ${only.name ?? "one ad network"} counted on these days (other ad networks gave none).`
        : "Pageviews the ad network counted on these days.";
    if (nv && nv.value !== null) {
      return tidy(nv, {
        id: VIEWS_ID,
        label: "Pageviews",
        ...(source ? { source } : {}),
        note: baseNote,
      });
    }
  }

  if (withNetworkViews.length >= 2) {
    const perNetwork = withNetworkViews
      .map((c) => `${c.name ?? "Ad network"}: ${fullNumber(c.totals?.networkPageviews as number)}`)
      .join("; ");
    return emptyTile(
      VIEWS_ID,
      "Pageviews",
      `Ad networks share pageviews, so they aren't added together (${perNetwork}).`,
      networkSource,
    );
  }

  const rpmWhy = t.meta.pragnaticsRpm?.reason;
  const partialSite =
    rpmWhy === "not_covered" ||
    (siteTotal !== null && earningNow.some((d) => (d.pageviews ?? 0) > 0));
  const reason =
    rpmWhy === "incomplete_hours"
      ? "Some hours of site traffic are missing and the ad networks supplied no usable pageviews."
      : rpmWhy === "copying"
        ? "Still building the site's pageview copy, and the ad networks gave no pageviews."
        : partialSite
          ? "Your website analytics doesn't cover all of these days, and the ad networks gave no pageviews."
          : "Neither your website analytics nor the ad networks counted pageviews for these days.";
  return emptyTile(VIEWS_ID, "Pageviews", reason);
}

/**
 * The four tiles, in their fixed order, whatever the answers: a tile with
 * no number is "—" with its reason, never 0, and never left out.
 */
export function revenueTiles(input: RevenueTilesInput): QuickGlanceMetric[] {
  const { glance, totals, compare, hasAds, networkSource, siteSource } = input;
  const revenueDef = GLANCE_TILES.find((d) => d.id === REVENUE_ID);
  const rpmDef = GLANCE_TILES.find((d) => d.id === RPM_ID);
  if (!revenueDef || !rpmDef) return [];
  if (!hasAds)
    return [
      glance
        ? cardTile(revenueDef, glance.metrics.revenue, undefined, compare)
        : emptyTile(REVENUE_ID, "Revenue", CONNECT_ADS),
      glance
        ? cardTile(rpmDef, glance.metrics.rpm, undefined, compare)
        : emptyTile(RPM_ID, "RPM", CONNECT_ADS),
      emptyTile(IMPRESSIONS_ID, "Impressions", CONNECT_ADS),
      emptyTile(VIEWS_ID, "Pageviews", CONNECT_ADS),
    ];

  const t = totals;
  // When networks use different currencies (or one changed currency mid-range),
  // combined `t.totals` is null, but each connector still carries its own counts.
  const hasMixedCounts = !!t && t.totals === null && t.connectors.some(connectorHasData);
  if (hasMixedCounts) {
    const revenue = glance
      ? cardTile(revenueDef, glance.metrics.revenue, undefined, compare)
      : emptyTile(REVENUE_ID, "Revenue", MIXED_CURRENCY_REASON, networkSource);
    const rpm = glance
      ? cardTile(rpmDef, glance.metrics.rpm, undefined, compare)
      : emptyTile(RPM_ID, "RPM", MIXED_CURRENCY_REASON, networkSource);
    const impressions = mixedImpressionsTile(t, compare, networkSource);
    const views = mixedViewsTile(t, compare, networkSource, siteSource);
    return withFreshLabel([revenue, rpm, impressions, views], CAN_STILL_CHANGE);
  }

  // Money is charted only in one currency; the counts whatever the currency.
  const input2 = t ? glanceInput(t) : null;
  const charts = input2
    ? adsMetrics(input2, compare, [
        "revenue",
        "pragnaticsRpm",
        "rpm",
        "networkPageviews",
        "impressions",
      ])
    : [];
  const chart = (id: string) => {
    const c = charts.find((m) => m.id === id);
    return c && t?.currency ? c : undefined;
  };
  const counts = (id: string) => charts.find((m) => m.id === id);

  const revenue = glance
    ? cardTile(revenueDef, glance.metrics.revenue, chart("revenue"), compare)
    : emptyTile(REVENUE_ID, "Revenue", "No number for this range.", networkSource);

  const basis = viewsBasis(t);
  const mixed = glance?.metrics.revenue.value === null && !!glance?.metrics.revenue.reason;
  let rpm: QuickGlanceMetric;
  let views: QuickGlanceMetric;
  if (mixed && glance) {
    // Revenue in more than one currency: RPM is the API's "—" with its reason.
    rpm = cardTile(rpmDef, glance.metrics.rpm, undefined, compare);
    views = t
      ? basis === "site"
        ? siteViewsTile(t, compare, siteSource)
        : emptyTile(VIEWS_ID, "Pageviews", glance.metrics.rpm.reason ?? "No number for this range.")
      : emptyTile(VIEWS_ID, "Pageviews", "No number for this range.");
  } else if (basis === "site" && glance && t) {
    const tile = cardTile(rpmDef, glance.metrics.rpm, chart("pragnaticsRpm"), compare);
    // The earlier period's views must cover its revenue days too.
    const wasCovered = t.previous?.pragnaticsRpm != null && siteViewsCover(t.previousDays);
    rpm = {
      ...tile,
      ...(wasCovered ? {} : { earlier: null, change: null, earlierSeries: [] }),
      note: [SITE_RPM_TIP, glance.metrics.rpm.note?.replace(/^Revenue per 1,000[^.]*\.\s*/, "")]
        .filter(Boolean)
        .join(" "),
    };
    views = siteViewsTile(t, compare, siteSource);
  } else if (basis === "network" && t) {
    const missingHours = t.meta.pragnaticsRpm?.reason === "incomplete_hours";
    const own = counts("rpm");
    const nv = counts("networkPageviews");
    rpm = own
      ? tidy(own, {
          label: missingHours ? "Network RPM" : "RPM",
          ...(networkSource ? { source: networkSource } : {}),
          note: missingHours
            ? "Some hours of site traffic are missing. This RPM uses the ad networks’ pageviews."
            : NETWORK_RPM_TIP,
        })
      : emptyTile(RPM_ID, "RPM", "No number for this range.", networkSource);
    views = nv
      ? tidy(nv, {
          id: VIEWS_ID,
          label: "Pageviews",
          ...(networkSource ? { source: networkSource } : {}),
          note: NETWORK_VIEWS_TIP,
        })
      : emptyTile(VIEWS_ID, "Pageviews", "No number for this range.", networkSource);
  } else {
    const reason =
      t?.meta.pragnaticsRpm?.reason === "incomplete_hours"
        ? "Some hours of site traffic are missing and the ad networks supplied no usable pageviews."
        : t?.totals
          ? "Neither your website analytics nor the ad networks counted pageviews for these days."
          : (glance?.metrics.rpm.reason ?? "No number for this range.");
    rpm = emptyTile(RPM_ID, "RPM", reason, networkSource);
    views = emptyTile(VIEWS_ID, "Pageviews", reason);
  }

  const imp = counts("impressions");
  const impressions =
    imp && imp.value !== null
      ? tidy(imp, { ...(networkSource ? { source: networkSource } : {}) })
      : emptyTile(
          IMPRESSIONS_ID,
          impressionsLabel(input2?.types),
          t?.totals
            ? "The ad networks gave no impressions for these days."
            : "No number for this range.",
          networkSource,
        );

  return withFreshLabel([revenue, rpm, impressions, views], CAN_STILL_CHANGE);
}

// ---------------------------------------------------------------------------
// By network
// ---------------------------------------------------------------------------

export interface NetworkPart {
  id: string;
  name: string;
  /** The network's revenue in its own currency, written. */
  text: string;
  revenue: number;
  currency: string | null;
  /** 0 to 1 of the networks' total; null when they can't be added (currencies). */
  share: number | null;
  color: string;
}

/**
 * Each network with revenue in the range, biggest first, with its colour.
 * In one currency each has its share of the total (the bar); in several,
 * each its own amount in its own currency and no share (nothing is added).
 */
export function networkParts(
  t: AdsTotalsAnswer | undefined,
  names: ReadonlyMap<string, string>,
): { parts: NetworkPart[]; added: boolean } {
  if (!t) return { parts: [], added: false };
  const rows = t.connectors
    .filter((c) => c.totals?.revenue !== null && c.totals?.revenue !== undefined)
    .map((c) => ({
      id: c.id,
      name: names.get(c.id) ?? c.name ?? "Ad network",
      revenue: Number(c.totals?.revenue),
      raw: c.totals?.revenue ?? null,
      currency: c.currency,
    }))
    .sort((a, b) => b.revenue - a.revenue);
  const added = t.currency !== null && !t.connectors.some((c) => c.mixedCurrency);
  const total = rows.reduce((n, r) => n + r.revenue, 0);
  return {
    added,
    parts: rows.map((r, i) => ({
      id: r.id,
      name: r.name,
      text: money(r.raw, r.currency) ?? "—",
      revenue: r.revenue,
      currency: r.currency,
      share: added && total > 0 ? r.revenue / total : null,
      color: NETWORK_COLORS[i % NETWORK_COLORS.length] as string,
    })),
  };
}

/** "7 Nov – 6 Dec": the days the networks' revenue covers (they report late). */
export function revenueDays(t: AdsTotalsAnswer | undefined): string | null {
  const meta = t?.meta;
  if (!meta || meta.range.noData) return null;
  const end = meta.newestDay && meta.newestDay < meta.to ? meta.newestDay : meta.to;
  return spanLabel(meta.from, end, { year: false });
}

/**
 * The chart by network: one stacked bar per day, a series per network. Only
 * with more than one network in one currency (one network is the line in
 * the tiles' chart already).
 */
export function byNetworkSeries(
  t: AdsTotalsAnswer | undefined,
  parts: NetworkPart[],
): {
  dates: string[];
  series: { id: string; name: string; color: string; values: (number | null)[] }[];
} | null {
  if (!t || parts.length < 2 || t.currency === null) return null;
  const dates = t.days.map((d) => d.date);
  const byId = new Map(t.connectors.map((c) => [c.id, c]));
  return {
    dates,
    series: parts.map((p) => {
      const days = new Map((byId.get(p.id)?.days ?? []).map((d) => [d.date, d.revenue]));
      return {
        id: p.id,
        name: p.name,
        color: p.color,
        values: dates.map((d) => {
          const v = days.get(d);
          return v === null || v === undefined ? null : Number(v);
        }),
      };
    }),
  };
}

/** Money on the by-network chart's axis and tooltip. */
export const moneyFormats = (currency: string | null) => ({
  value: (v: number) => money(v, currency) ?? "—",
  axis: (v: number) => moneyAxis(v, currency),
});
