// The shapes of a card question and its values, and the small builders every card uses (an empty value, percent change, a failure turned into a reason).

import { CountingCopyNotReady } from "@pragnatics/analytics";
import type { Database } from "@pragnatics/db";
import { AdsCurrencyMixed } from "../ads.ts";
import type { Compare, Preset } from "../range.ts";

export type Db = Pick<Database, "execute" | "select">;

/** A group (its ID or exact name), one page (its page key) or the whole website. */
export type CardScope = { group: string } | { page: string } | { site: true };

/** A connector a number comes from. */
export interface CardSource {
  connectorId: string;
  type: string;
  name: string;
}

/** First and last day a number covers (each source's own days, inclusive). */
export interface CardDays {
  from: string;
  to: string;
}

/**
 * One number of a card. `value` and `previous` always come from the same
 * `sources`; null is unknown (never 0 for a number nobody has), with `reason`.
 */
export interface CardValue<V = number> {
  value: V | null;
  /** The compared period's number (same sources); null when not asked or unknown. */
  previous: V | null;
  /** % change, one decimal; null when the two periods can't be compared. */
  change: number | null;
  /** The value is a lower bound: the real number may be higher. */
  atLeast?: true;
  /** Visitors only: the highest the real number can be, with atLeast (null: not known). */
  atMost?: number | null;
  /** The compared value is a lower bound. */
  previousAtLeast?: true;
  /**
   * `compare=connector:ID`: the tool the compared number comes from (the same
   * days, counted by it), and its label ("Umami"). Absent for a compared period.
   */
  previousSource?: CardSource;
  previousLabel?: string;
  /** Where the number comes from: one connector, or the ones added up (search, revenue). */
  sources: CardSource[];
  /** The source label to show: "Umami", "Google + Bing", "Mediavine", "2 networks". Null without sources. */
  label: string | null;
  /** The days the value covers, and the compared days. */
  days: CardDays | null;
  previousDays?: CardDays | null;
  /** Value null: why, in one short plain sentence. */
  reason?: string;
  /** One short plain sentence about the value (not exact, not compared). */
  note?: string;
  /**
   * Visitors only: GA4 counted the value a little earlier (ISO; a page
   * group's long range, a count from the last 2½ hours), and `counted`
   * says when in one short sentence for the number's tooltip (not a line of
   * its own). The value is GA4's exact count then.
   */
  countedAt?: string;
  counted?: string;
}

export interface MoneyValue extends CardValue<string> {
  /** ISO 4217; null when unknown. */
  currency: string | null;
}

export interface SearchClicks extends CardValue {
  /** Each engine's own part of an added number. */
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

export interface Glance {
  scope: { group: { id: string; name: string } } | { page: string } | { site: true };
  /** The primary website analytics connector; null when the project has none. */
  primary: CardSource | null;
  /** The website analytics connector the four analytics numbers come from (`source`, else the primary); null without one. */
  source: CardSource | null;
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
  /** Plain notes from the sources (not in yet, still copying), each once. */
  notes: string[];
}

export interface CardQuery {
  projectId: string;
  scope: CardScope;
  /** A preset (each source ends it at its own newest day), or custom days. Default last_30_days. */
  range?: Preset;
  from?: string;
  to?: string;
  compare?: Compare;
  /**
   * `source=ID` (or `connector:ID`, or its exact name): the website analytics
   * connector the analytics numbers come from. Default: the primary.
   */
  source?: string;
  /**
   * `compare=connector:ID`: another website analytics connector of the
   * project; each analytics number is compared with the same days counted by
   * it (compare is then `none`; search and revenue aren't compared).
   */
  compareWith?: string;
  now?: Date;
}

export const empty = <V>(reason: string): CardValue<V> => ({
  value: null,
  previous: null,
  change: null,
  sources: [],
  label: null,
  days: null,
  reason,
});

export const pct = (a: number | null, b: number | null) =>
  a === null || b === null || !b ? null : Math.round(((a - b) / b) * 1000) / 10;

/** Errors the stats layer gives for people (not a bug): the copy isn't ready, no data. */
export function known(error: unknown): string | null {
  const e = error as Error & { code?: unknown };
  if (error instanceof CountingCopyNotReady) return e.message;
  if (e?.constructor === Error || typeof e?.code === "string") return e.message;
  return null;
}

/** A Search Console, Bing or ad answer that can't be given: why, in its own words. */
export async function settle<T>(
  p: Promise<T>,
): Promise<{ ok: T } | { error: string; currencyMixed?: true }> {
  try {
    return { ok: await p };
  } catch (error) {
    if (error instanceof AdsCurrencyMixed)
      return { error: (error as Error).message, currencyMixed: true };
    const why = known(error);
    if (why === null) throw error;
    return { error: why };
  }
}
