// Currency facts shared by the sync (packages/sync/src/ads.ts) and the web
// app (apps/web/src/lib/ads-page.ts). No imports: the web app uses this file too.

/**
 * ISO 4217 minor units of the currencies whose smallest unit is not a
 * hundredth. Intl's display precision is not used: it shows some currencies
 * with fewer digits than ISO gives them (IQD 0 for ISO's 3, MGA 0 for 2).
 */
const MINOR_DIGITS: Record<string, number> = {
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  CLF: 4,
  UYW: 4,
};

/** The digits after the point of a currency's smallest unit, by ISO 4217 (USD 2, JPY 0, KWD 3; 2 when unknown). */
export function minorDigits(currency: string): number {
  return MINOR_DIGITS[currency.trim().toUpperCase()] ?? 2;
}
