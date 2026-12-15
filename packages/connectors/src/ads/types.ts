// What every ad network client gives Pragnatics, whatever the network.
// One small client per network (adsense/, mediavine/,
// ezoic/, raptive/, gam/, mgid/, sovrn/, freestar/) turns the network's answers into these rows; the shared
// sync (packages/sync/src/ads.ts) and answers (packages/stats/src/ads.ts)
// never know which network answered.
//
// Rules for every client:
// - Revenue is an exact decimal string ("12.3456"), in the currency the
//   network gives, never converted and never a float in storage.
// - A number the network does not give is null, never 0.
// - Days are the network's own days (YYYY-MM-DD), in its own time zone.
// - A row the client cannot read is set aside (`rejected`) with a reason;
//   it never fails the whole answer.
// - Keys and tokens never appear in an error message.

import { type AdMetricValues, type AdStoredKey, PragnaticsError } from "@pragnatics/core";
import { HttpError } from "../http.ts";
import { ServiceFormatError } from "../types.ts";

export const AD_TYPES = [
  "adsense",
  "mediavine",
  "ezoic",
  "raptive",
  "gam",
  "mgid",
  "sovrn",
  "freestar",
] as const;
export type AdType = (typeof AD_TYPES)[number];

/** One day's totals, as the network gives them. */
export interface AdDay {
  date: string;
  currency: string;
  /** Exact decimal string, or null when the network gives no revenue for the day. */
  revenue: string | null;
  impressions: number | null;
  clicks: number | null;
  /** The network's own pageview count. */
  pageviews: number | null;
  /**
   * The network says the day's numbers are final and won't change (Mediavine's
   * `finalized`). Absent: the network doesn't say (see AD_FINAL).
   */
  final?: boolean;
  /**
   * Every other number the network gives (the metric catalog,
   * packages/core/src/ad-metrics.ts): counts as numbers, money and decimals
   * as exact decimal text. A number the network does not give is absent.
   */
  metrics?: AdMetricValues;
}

/** One page on one day. `page` is the URL or path as the network gives it. */
export interface AdPage extends AdDay {
  page: string;
}

export interface AdReject {
  sourceId: string;
  reason: string;
  raw: unknown;
}

/**
 * Changes a hidden saved report and runs it while no one else does: the
 * sync and setup share one per connector (Ad Manager). `name` is the
 * report's display name.
 */
export type ReportLock = <T>(name: string, run: () => Promise<T>) => Promise<T>;

/** A site or account the key can read, for the owner to pick from. */
export interface AdSite {
  /** The network's ID of the site (Mediavine and Raptive site ID, Ezoic domain ID, AdSense `pub-…` or `pub-…/siteId`, Ad Manager network code, MGID, Sovrn and Freestar the domain). */
  id: string;
  name: string | null;
  /** The site's domain or URL when the network gives one. */
  domain: string | null;
  /** The zone of the network's days for this site, when the network says (AdSense: the account's). */
  timeZone?: string | null;
}

/** What a client knows about its network, for the sync and the answers. */
export interface AdNetworkInfo {
  title: string;
  /** IANA time zone of the network's days, or null when the network does not say. */
  timeZone: string | null;
  /** Which numbers the network gives (others are null). */
  numbers: { impressions: boolean; clicks: boolean; pageviews: boolean };
  /** The network gives revenue per page and day. */
  pages: boolean;
  /**
   * A day kept whole is read in page order (Ezoic: by page; Freestar: by
   * URL), so a page's numbers changing can't move rows between parts: two
   * whole reads of such a day need the same pages, not the same numbers
   * (the sync keeps the later read's). A day cut at the page limit is read
   * most revenue first and compared in full.
   */
  pagesInPageOrder?: boolean;
  /**
   * The client reads catalog metrics (packages/core/src/ad-metrics.ts)
   * beyond the base numbers: stored days are read again once when the
   * catalog changes. False (Sovrn): nothing more to read.
   */
  metrics: boolean;
  /** The first copy goes back at most this many days (the network may allow less). */
  historyDays: number;
  /** Days per totals call (default 90): fewer for a network asked one day per call (Sovrn). */
  totalsDaysPerCall?: number;
  /** Plain facts for answers and docs (what the network's numbers mean). */
  notes: string[];
}

/** What the sync and setup need from a network client. */
export interface AdClient {
  readonly type: AdType;
  /** HTTP calls made, for run stats. */
  readonly requests: number;
  /**
   * Optional metric groups this client has (`days:<group>`, `pages:<group>`),
   * each asked in its own request when the network refuses them together.
   * Absent: no optional groups (every metric comes with the base numbers).
   */
  readonly metricGroups?: readonly string[];
  /** The network asked to slow down: no calls for this long. */
  readonly cooldownRemainingMs: number;
  /** Sites (or accounts) the key can read. */
  sites(signal?: AbortSignal): Promise<AdSite[]>;
  /** The earliest day the network has for the site, when it says (else null). */
  firstDay?(signal?: AbortSignal): Promise<string | null>;
  /** Totals per day, from and to included (the network's days). */
  days(
    from: string,
    to: string,
    signal?: AbortSignal,
  ): Promise<{ rows: AdDay[]; rejected: AdReject[]; metrics?: AdMetricsOutcome }>;
  /**
   * Pages of one day, at most `maxRows`, one part (one network page) at a
   * time, so a big day can be read over several runs. A day with more pages
   * than `maxRows` keeps the most revenue first; a client may read a day it
   * keeps whole in another order that can't change between parts (Ezoic: by
   * page; Freestar: by URL).
   * `cursor`: the `next` of the part before (absent: the first part);
   * `maxRows` is then the rows still wanted. `next`: the network has more
   * rows and fewer than `maxRows` were given: ask again with it. `capped`:
   * the network had more rows than `maxRows` (the smallest pages are
   * missing). A network that answers a day in one call never gives `next`.
   */
  pages(
    date: string,
    maxRows: number,
    signal?: AbortSignal,
    cursor?: string | null,
  ): Promise<{
    rows: AdPage[];
    rejected: AdReject[];
    capped: boolean;
    /** The network gives no page rows for this account (none were asked). */
    unavailable?: boolean;
    /** More rows: the cursor of the next part. */
    next?: string | null;
    /**
     * The network's own count of the day's rows, when it gives one it can
     * be trusted with (Ezoic's `total_rows`, Freestar's `total`; totalOf):
     * the sync's end-of-day check compares the rows read with it.
     */
    total?: number;
    /**
     * The network's list changed between parts (rows moved past the place
     * the read had reached), so rows could be read twice or missed: the
     * parts read so far are dropped and the day is read again from the
     * start. No rows come with it. A client that can't see such a change
     * (Raptive, Mediavine) leaves it to the sync's end-of-day check, which
     * also catches a page read twice (packages/sync/src/ads.ts).
     */
    restart?: boolean;
    /** What became of the optional metric groups of this part. */
    metrics?: AdMetricsOutcome;
  }>;
}

/**
 * What became of a read's optional metric groups (`days:<group>` or
 * `pages:<group>`). The base numbers are never in a group: they come or the
 * read fails.
 */
export interface AdMetricsOutcome {
  /**
   * Groups the network refused for this account or report (HTTP 400, 403,
   * 404 or 422 while the base numbers of the same read came): recorded for
   * the connector and not asked again until the catalog version changes.
   */
  unsupported?: string[];
  /**
   * Groups that failed for another reason (a server error, a timeout, an
   * answer Pragnatics can't read): the rows' metrics are incomplete, so the
   * sync reads those days again later (a few times, not forever).
   */
  failed?: string[];
}

/**
 * Rows a day's page list may keep (a setting per connector): a safety limit
 * on storage, which the owner can raise or lower. The sync pages through the
 * network's whole list of a day, part by part (over several runs when it is
 * long), up to this limit. A day with more pages keeps the limit's worth
 * (most revenue first, where the network can sort so) and is marked capped
 * (`ad_day_state.pages_capped`, with the limit it was read with in
 * `pages_limit`), with a note; raising the limit reads such days again.
 */
export const AD_PAGE_LIMIT = { default: 1_000_000, max: 10_000_000 } as const;

// ---------------------------------------------------------------------------
// Reading values
// ---------------------------------------------------------------------------

const NUMBER = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * Decimal text with an optional exponent ("1.2e-7") as plain decimal text
 * ("0.00000012"), digit for digit: no float on the way. Undefined when it is
 * not a number, or its exponent is past ±1000 (no real money amount).
 */
export function plainDecimal(text: string): string | undefined {
  const m = NUMBER.exec(text);
  if (!m) return undefined;
  const [, sign = "", whole = "", fraction = "", exp] = m;
  if (exp === undefined) return text;
  const shift = Number(exp);
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > 1000) return undefined;
  const digits = whole + fraction;
  // Where the point goes in `digits`, padded with zeros on either side.
  const point = whole.length + shift;
  const padded =
    point <= 0
      ? `${"0".repeat(1 - point)}${digits}`
      : digits.length < point
        ? digits + "0".repeat(point - digits.length)
        : digits;
  const at = Math.max(point, 1);
  const int = padded.slice(0, at).replace(/^0+(?=\d)/, "");
  const frac = padded.slice(at);
  const out = frac ? `${int}.${frac}` : int;
  return sign && /[1-9]/.test(out) ? `-${out}` : out;
}

/**
 * A money value as an exact decimal string. Clients read answers with
 * `exactNumbers` (http.ts), so a JSON number arrives as its exact text;
 * exponent form ("1.2e-7") becomes plain decimal text, digit for digit. A
 * float that still arrives is written from its shortest exact text. Anything
 * else (text, NaN) is undefined: the caller sets the row aside.
 */
export function decimal(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return plainDecimal(value.trim());
  if (typeof value === "number" && Number.isFinite(value)) return plainDecimal(String(value));
  return undefined;
}

/** A count: a whole number (or a numeric string of one). Undefined when unreadable. */
export function count(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return undefined;
  return Math.round(n);
}

/**
 * A network's total of a list (Ezoic's `total_rows`, Freestar's `total`) for a query from `offset` that asked `limit` rows and
 * got `given`, when it can be trusted: a whole number (or its text) of at
 * least offset + given, and exactly that when the answer is short (a short
 * answer is the end of the list). Else undefined (missing, null, negative, a
 * fraction, or at odds with the rows): only the rows tell where the list ends.
 */
export function totalOf(
  value: unknown,
  offset: number,
  given: number,
  limit: number,
): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number(value)
        : Number.NaN;
  if (!Number.isSafeInteger(n) || n < offset + given) return undefined;
  return given < limit && n !== offset + given ? undefined : n;
}

/** Where one catalog metric is in a network's row, and how to read it. */
export interface AdMetricField {
  key: AdStoredKey;
  /** The row's field (or column, or header) name. */
  field: string;
  /** count: a whole number; decimal: exact decimal text (money, percent, ratio, seconds). */
  kind: "count" | "decimal";
  /** Shifts a decimal's point: 2 turns a documented 0–1 ratio into a percent, -3 milliseconds into seconds. */
  shift?: number;
}

/**
 * The catalog metrics of one row. A field that is absent or null is left
 * out (never 0). A value that is there but not a number is left out too,
 * never the row: its field is added to `invalid` (the client sets aside a
 * reject for it with `metricReject`, and keeps the row's other numbers).
 */
export function readMetrics(
  row: Record<string, unknown>,
  fields: readonly AdMetricField[],
  invalid: string[] = [],
): AdMetricValues {
  const out: AdMetricValues = {};
  for (const f of fields) {
    const raw = row[f.field];
    if (raw === null || raw === undefined) continue;
    if (f.kind === "count") {
      const v = count(raw);
      if (v === undefined) invalid.push(f.field);
      else if (v !== null) out[f.key] = v;
      continue;
    }
    const v = decimal(raw);
    if (v === undefined) {
      invalid.push(f.field);
      continue;
    }
    if (v === null) continue;
    const shifted = f.shift ? plainDecimal(`${v}e${f.shift}`) : v;
    if (shifted === undefined) invalid.push(f.field);
    else out[f.key] = shifted;
  }
  return out;
}

/**
 * A row whose base numbers were read but some metrics were not: the row is
 * kept without them, and this reject says which (its own source ID, so the
 * row itself is never counted as set aside).
 */
export function metricReject(sourceId: string, invalid: string[], raw: unknown): AdReject {
  return {
    sourceId: `${sourceId}:metrics`,
    reason: `metrics not readable, left out (the row is kept): ${[...new Set(invalid)].join(", ")}`,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Optional metric groups
// ---------------------------------------------------------------------------

/** The network refused what was asked (a metric or report this account can't have). */
export const isRefusal = (error: unknown) =>
  error instanceof HttpError && [400, 403, 404, 422].includes(error.status);

/**
 * One optional group's own request. A refusal records the group as
 * unsupported, any other failure as failed (read again later); null then.
 * A "slow down" (429, 503), a refused key (401) and a stop still stop the read.
 */
export async function optionalGroup<T>(
  name: string,
  run: () => Promise<T>,
  outcome: Required<AdMetricsOutcome>,
  signal?: AbortSignal,
): Promise<T | null> {
  try {
    return await run();
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof HttpError && [401, 429, 503].includes(error.status)) throw error;
    (isRefusal(error) ? outcome.unsupported : outcome.failed).push(name);
    return null;
  }
}

/**
 * A report asked with the base numbers and every optional group at once
 * (one request, the usual case). When the network refuses that, the base
 * numbers are asked alone (a refusal then is a real failure) and each group
 * in its own request, merged into the base answer, so one group the network
 * refuses never drops the others.
 */
export async function withMetricGroups<R>(
  groups: readonly string[],
  ask: (groups: readonly string[]) => Promise<R>,
  merge: (into: R, from: R, group: string) => void,
  outcome: Required<AdMetricsOutcome>,
  signal?: AbortSignal,
): Promise<R> {
  if (!groups.length) return ask([]);
  try {
    return await ask(groups);
  } catch (error) {
    if (signal?.aborted || !isRefusal(error)) throw error;
  }
  const base = await ask([]);
  if (groups.length === 1) {
    outcome.unsupported.push(groups[0] as string);
    return base;
  }
  for (const g of groups) {
    const got = await optionalGroup(g, () => ask([g]), outcome, signal);
    if (got !== null) merge(base, got, g);
  }
  return base;
}

/** An empty outcome to fill, and the part of it worth returning. */
export const newOutcome = (): Required<AdMetricsOutcome> => ({ unsupported: [], failed: [] });
export const outcomeOf = (o: Required<AdMetricsOutcome>): AdMetricsOutcome | undefined =>
  o.unsupported.length || o.failed.length
    ? {
        ...(o.unsupported.length ? { unsupported: [...new Set(o.unsupported)] } : {}),
        ...(o.failed.length ? { failed: [...new Set(o.failed)] } : {}),
      }
    : undefined;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A YYYY-MM-DD day (the first 10 characters of an ISO date or time), or undefined. */
export function dayOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const day = value.slice(0, 10);
  return DAY.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) ? day : undefined;
}

/** A 3-letter currency code, upper case, or undefined. */
export function currencyOf(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z]{3}$/.test(value.trim())
    ? value.trim().toUpperCase()
    : undefined;
}

/** Every ISO 4217 code this runtime knows (Intl), upper case. */
const ISO_CURRENCIES = new Set(
  (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("currency") ?? [],
);

/**
 * A currency the owner gives at setup for a network whose API does not name
 * its currency (MGID, Freestar): a 3-letter ISO 4217 code, upper-cased.
 * Never guessed: without one the connector can't be set up or read.
 */
export function isoCurrency(value: unknown): string | undefined {
  const code = currencyOf(value);
  return code && (ISO_CURRENCIES.size === 0 || ISO_CURRENCIES.has(code)) ? code : undefined;
}

/** The owner-given currency of a stored config, with a clear error. */
export function ownerCurrency(value: unknown, title: string): string {
  const code = isoCurrency(value);
  if (!code)
    throw new PragnaticsError(
      `${title}'s API does not say which currency its revenue is in: send "currency", the 3-letter ISO 4217 code of the account's revenue (for example USD or EUR)`,
    );
  return code;
}

/** The answer is not an object with this list: the network changed its format. */
export function listOf(answer: unknown, field: string, what: string): unknown[] {
  const list = (answer as Record<string, unknown> | null)?.[field];
  if (!Array.isArray(list))
    throw new ServiceFormatError(`${what} answered without a "${field}" list`);
  return list;
}

/** Days from `from` to `to`, both included. */
export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDay(d, 1)) out.push(d);
  return out;
}

export const addDay = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Ranges of at most `size` days covering from..to, oldest first. */
export function chunks(from: string, to: string, size: number): [string, string][] {
  const out: [string, string][] = [];
  for (let start = from; start <= to; start = addDay(start, size)) {
    const end = addDay(start, size - 1);
    out.push([start, end < to ? end : to]);
  }
  return out;
}

/** The stored secret's text field, with a clear error. Never repeats the secret. */
export function secretField(secret: string | null, field: string, title: string): string {
  if (!secret) throw new PragnaticsError(`${title} connector has no saved credentials`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(secret);
  } catch {
    throw new PragnaticsError(`${title} connector credentials are not readable`);
  }
  const value = (parsed as Record<string, unknown>)[field];
  if (typeof value !== "string" || !value)
    throw new PragnaticsError(`${title} connector credentials have no ${field}`);
  return value;
}

/** Removes a secret (and a cut-off start of it) from an error message. */
export function redact(error: unknown, ...secrets: string[]): unknown {
  if (!(error instanceof Error)) return error;
  let message = error.message;
  for (const secret of secrets) {
    if (!secret || secret.length < 4) continue;
    message = message.replaceAll(secret, "…");
    for (let n = Math.min(secret.length - 1, message.length); n >= 4; n--)
      if (message.endsWith(secret.slice(0, n))) {
        message = `${message.slice(0, -n)}…`;
        break;
      }
  }
  error.message = message;
  return error;
}

/** The page rows a day keeps (a connector setting): 0 turns pages off. */
export function pageLimitOf(value: unknown): number {
  const v = value ?? AD_PAGE_LIMIT.default;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > AD_PAGE_LIMIT.max)
    throw new PragnaticsError(`pageLimit must be a whole number from 0 to ${AD_PAGE_LIMIT.max}`);
  return v;
}

/**
 * A network's error answer as one line with its status, never the answer's
 * text (it may repeat the key). A network's "slow down" is HTTP 429 already.
 */
export function networkError(title: string, error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  const path = error.message.match(/^(GET|POST) (\S+)/)?.[2];
  return new HttpError(
    `${title}${path ? ` ${path}` : ""} failed: HTTP ${error.status}`,
    error.status,
    error.retryAfter,
  );
}
