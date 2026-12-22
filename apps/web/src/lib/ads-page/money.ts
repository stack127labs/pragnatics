// Money as people read it, written from exact decimal text, with the small count, cents and compact-count texts the tiles and tables share.
import { minorDigits } from "../../../../../packages/core/src/currency.ts";
import { fullNumber } from "../analytics.ts";
import { LOCALE } from "../locale.ts";
import { round } from "../search-numbers.ts";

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

export const count = (n: number | null) => (n === null ? null : fullNumber(n));
/** RPM as the tile shows it: to the cent, so a change is worked out from that. */
export const cents = (n: number | null) => (n === null ? null : round(n, 2));

export const compactCount = (v: number) =>
  Math.abs(v) >= 1e6
    ? `${round(v / 1e6, 1)}M`
    : Math.abs(v) >= 1e4
      ? `${Math.round(v / 1000)}K`
      : fullNumber(Math.round(v));
