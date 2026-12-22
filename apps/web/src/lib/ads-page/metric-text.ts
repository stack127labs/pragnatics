// How one of a network's other numbers (meta.metrics) is written: its text, its axis text, its title and its hints.

import { fullNumber } from "../analytics.ts";
import { LOCALE } from "../locale.ts";
import { round } from "../search-numbers.ts";
import { compactCount, money, moneyAxis } from "./money.ts";
import type { AdsMetricMeta, AdsMetricUnit } from "./types.ts";

// ---------------------------------------------------------------------------
// Every other number (meta.metrics): More numbers, the page columns
// ---------------------------------------------------------------------------

const numberFormats = new Map<number, Intl.NumberFormat>();
/** "1,234.5" with at most `digits` decimals. */
export function decimals(v: number, digits: number): string {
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
export function metricAxis(unit: AdsMetricUnit, v: number, currency: string | null): string {
  if (unit === "money") return moneyAxis(v, currency);
  if (unit === "percent") return `${decimals(v, 1)}%`;
  if (unit === "ratio" || unit === "score") return decimals(v, 2);
  if (unit === "unknown") return decimals(v, 3);
  if (unit === "seconds") return `${decimals(v, 1)} s`;
  return compactCount(v);
}

/** Metrics where fewer is better. */
export const LESS_IS_BETTER = new Set(["unmatched_ad_requests", "unfilled_impressions"]);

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
