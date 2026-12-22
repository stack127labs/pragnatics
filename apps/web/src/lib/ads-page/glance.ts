// The Quick glance tiles: each metric's text and series, late days per network, and the tiles themselves.

import { type CompareKey, fullNumber } from "../analytics.ts";
import type { AdType } from "../api.ts";
import { CAN_STILL_CHANGE, type QuickGlanceMetric, type SeriesPoint } from "../quick-glance.ts";
import { alignSeries } from "../search-numbers.ts";
import { cents, compactCount, count, money, moneyAxis, moneyNumber } from "./money.ts";
import { LATE } from "./notes.ts";
import type { AdsDayPoint, AdsMetricId, AdsNumbers, AdsPeriod } from "./types.ts";
import { GIVES } from "./view.ts";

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
