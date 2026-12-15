// MGID publisher API, read-only.
// Checked on MGID's publisher API page (read 2026-12-04),
// https://help.mgid.com/api-publishers:
// - Auth: "a unique token consisting of 32 characters which is passed in
//   client's request Authorization header": `Authorization: Bearer {token}`.
// - Website Custom Report: GET https://api.mgid.com/v2/pub/account/{clientId}/website-custom-report
//   ?dateInterval=interval&startDate&endDate (yyyy-mm-dd)&dimensions=date,website
//   &metrics=pageViews,revenue&website (domains)&limit (1 to 100,000)&offset
//   &orders[{field}]=asc|desc&timeZone (TZ database name, default
//   America/Los_Angeles). Answer: a JSON array of rows, e.g. {"date":
//   "2025-04-01", "website": "example.com", "pageViews": 124500, "revenue":
//   42.15}. revenue: "Total publisher revenue".
// - Errors: {"errors": ["…"]}; 401 "Missing or invalid authorization token",
//   422 missing or invalid parameters.
// NOT CONFIRMED (not on MGID's pages):
// - How a publisher gets the token ("a special API function", not named) and
//   what {clientId} is or where the dashboard shows it: the owner pastes
//   both, as MGID or its support gives them.
// - The currency of revenue. Pragnatics never guesses it (MGID's publisher
//   payouts are in USD, help.mgid.com/payouts, but the report's revenue is
//   not said to be): the owner gives it at setup (`currency` in the
//   connector's config), and its notes say so.
// - Rate limits (none documented; Pragnatics paces one call a second), how
//   far back data goes, a list of sites (the sites are the domains with
//   revenue in the last 90 days, from this report).
// - Metrics (the page's list): pageViews, viewWithVisibility ("Impressions
//   with viewability measured", kept as measurable impressions),
//   visibilityRate ("Percentage of visible impressions": kept as MGID's own
//   mgid_visibility_rate, as given, since its scale is not documented, never
//   as other networks' viewability), revenue, adCTR, advCTR, adCPC, adCPM,
//   advCPM, orgClicks, orgCTR, orgvCTR. adCPM and adCPC are MGID's own CPM
//   and CPC (no impression or click counts to work them out from: answers
//   mark their averages approximate); the CTRs are kept as MGID gives them,
//   since MGID does not say whether they are fractions or percents.
// The website report has no impression or click counts, and no page rows.
// - Widget Custom Report (v1): GET https://api.mgid.com/v1/publishers/{authId}/widget-custom-report
//   ?dateInterval=interval&startDate&endDate&dimensions=date,domain&metrics
//   &perPage (at most 100,000)&timeZone, `Authorization: Bearer {token}`.
//   Metrics read: adRequests, impressions, clicks, videoImpressions (summed
//   per domain and day: ad_requests, widget_impressions, widget_clicks,
//   video_impressions) and cpm, eCpm, cpc, ctr, visibilityRate (MGID's own
//   widget numbers, kept only when MGID gives one row per day). Not read:
//   wages (not defined in MGID's docs), the deprecated shows, realShows,
//   pageViews and vCpm, and orgClicks, orgCTR, orgvCTR (the website report
//   gives them for the site). NOT CONFIRMED: that {authId} is the client ID
//   the owner gave (Pragnatics sends it), and the answer's shape (MGID's
//   page shows none): a list of rows, or an object holding one, each row
//   with date and domain. Its own request: a refusal (HTTP 400, 403, 404,
//   422) leaves these metrics out and is recorded for the connector; an
//   answer Pragnatics can't read leaves them to be read again later.

import { type AdMetricValues, type AdStoredKey, PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdMetricField,
  type AdNetworkInfo,
  type AdReject,
  type AdSite,
  addDay,
  count,
  dayOf,
  decimal,
  metricReject,
  networkError,
  newOutcome,
  optionalGroup,
  outcomeOf,
  ownerCurrency,
  pageLimitOf,
  readMetrics,
  redact,
  secretField,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";

export const MGID_API = "https://api.mgid.com";
/** The zone Pragnatics asks MGID's days in: MGID's own default. */
export const MGID_TIME_ZONE = "America/Los_Angeles";
const MAX_ROWS = 100_000;

/** The catalog metrics of a website report row, by MGID's metric name. */
export const MGID_METRICS: readonly AdMetricField[] = [
  { key: "measurable_impressions", field: "viewWithVisibility", kind: "count" },
  { key: "mgid_visibility_rate", field: "visibilityRate", kind: "decimal" },
  { key: "cpm", field: "adCPM", kind: "decimal" },
  { key: "cpc", field: "adCPC", kind: "decimal" },
  { key: "advertiser_cpm", field: "advCPM", kind: "decimal" },
  { key: "ad_ctr", field: "adCTR", kind: "decimal" },
  { key: "advertiser_ctr", field: "advCTR", kind: "decimal" },
  { key: "organic_clicks", field: "orgClicks", kind: "count" },
  { key: "organic_ctr", field: "orgCTR", kind: "decimal" },
  { key: "organic_viewable_ctr", field: "orgvCTR", kind: "decimal" },
];

/** The widget report's (v1) metrics, by MGID's name: counts summed per day, rates kept as given. */
export const MGID_WIDGET_COUNTS: readonly AdMetricField[] = [
  { key: "ad_requests", field: "adRequests", kind: "count" },
  { key: "widget_impressions", field: "impressions", kind: "count" },
  { key: "widget_clicks", field: "clicks", kind: "count" },
  { key: "video_impressions", field: "videoImpressions", kind: "count" },
];
export const MGID_WIDGET_RATES: readonly AdMetricField[] = [
  { key: "widget_cpm", field: "cpm", kind: "decimal" },
  { key: "widget_ecpm", field: "eCpm", kind: "decimal" },
  { key: "widget_cpc", field: "cpc", kind: "decimal" },
  { key: "widget_ctr", field: "ctr", kind: "decimal" },
  { key: "widget_visibility_rate", field: "visibilityRate", kind: "decimal" },
];

export const MGID_INFO: AdNetworkInfo = {
  title: "MGID",
  timeZone: MGID_TIME_ZONE,
  numbers: { impressions: false, clicks: false, pageviews: true },
  pages: false,
  metrics: true,
  historyDays: 3 * 365,
  notes: [
    "MGID revenue is its total publisher revenue. MGID's API docs do not name its currency: the currency was set by the owner at setup.",
    "MGID days are US Pacific time (America/Los_Angeles, MGID's default, which Pragnatics asks for).",
    "MGID's site report gives revenue, pageviews and its own rates per day, but no impression or click counts and no page rows. MGID's CPM, CPC and visibility rate are its own numbers: averaged over days by measured impressions or pageviews, they are approximate.",
    "MGID's widget report (when the key may read it) adds ad requests, widget impressions and clicks, and video impressions per day.",
  ],
};

export interface MgidConfig {
  /** The domain, as MGID's reports name it (website). */
  siteId: string;
  domain: string | null;
  /** The currency of revenue, as the owner gave it (MGID does not say). */
  currency: string;
  pageLimit: number;
}

export function mgidConfig(config: Record<string, unknown>): MgidConfig {
  const siteId = String(config.siteId ?? "").trim();
  if (!/^[\w.-]{1,253}$/.test(siteId))
    throw new PragnaticsError("An MGID connector needs siteId, the domain as MGID reports it");
  return {
    siteId,
    domain: typeof config.domain === "string" ? config.domain : siteId,
    currency: ownerCurrency(config.currency, "MGID"),
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

/** The stored secret: `{"clientId": "…", "token": "…"}`. */
export function mgidCredentials(secret: string | null) {
  const clientId = secretField(secret, "clientId", "MGID");
  if (!/^\d{1,20}$/.test(clientId)) throw new PragnaticsError("MGID's client ID is a number");
  return { clientId, token: secretField(secret, "token", "MGID") };
}

export interface MgidClientOptions {
  clientId: string;
  token: string;
  siteId?: string;
  /** The currency of the site's revenue, as the owner gave it. Needed for days. */
  currency?: string;
  baseUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
  now?: () => number;
  /** Groups MGID refused for this connector (`days:widgets`): not asked. */
  skipMetricGroups?: readonly string[];
}

export class MgidClient implements AdClient {
  readonly type = "mgid" as const;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  /** Groups not asked: refused before (the sync's list) or in this client's life. */
  private readonly skip: Set<string>;
  readonly metricGroups = ["days:widgets"] as const;
  requests = 0;

  constructor(private readonly options: MgidClientOptions) {
    this.baseUrl = (options.baseUrl ?? MGID_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 1000);
    this.now = options.now ?? Date.now;
    this.skip = new Set(options.skipMetricGroups ?? []);
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private get site() {
    if (!this.options.siteId) throw new PragnaticsError("MGID client has no site");
    return this.options.siteId;
  }

  /** The website report from..to (both included), in MGID_TIME_ZONE. */
  private async report(
    from: string,
    to: string,
    dimensions: string,
    website: string | null,
    signal?: AbortSignal,
    metrics = "pageViews,revenue",
  ): Promise<Record<string, unknown>[]> {
    const q = new URLSearchParams({
      dateInterval: "interval",
      startDate: from,
      endDate: to,
      dimensions,
      metrics,
      limit: String(MAX_ROWS),
      timeZone: MGID_TIME_ZONE,
    });
    if (website) q.set("website", website);
    let answer: unknown;
    try {
      answer = await requestJson<unknown>(
        `${this.baseUrl}/v2/pub/account/${encodeURIComponent(this.options.clientId)}/website-custom-report?${q}`,
        {
          headers: { authorization: `Bearer ${this.options.token}`, "accept-language": "en" },
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          signal,
          // Money stays exact text (types.ts decimal).
          exactNumbers: true,
        },
      );
    } catch (error) {
      throw redact(networkError("MGID", error), this.options.token);
    }
    if (!Array.isArray(answer))
      throw new ServiceFormatError("MGID's website report is not a list of rows (format changed)");
    if (answer.length >= MAX_ROWS)
      throw new ServiceFormatError("MGID's website report hit its row limit");
    return answer as Record<string, unknown>[];
  }

  /** The domains with MGID rows in the last 90 days (MGID documents no site list). */
  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    const rows = await this.report(addDay(today, -90), today, "website", null, signal);
    const out = new Map<string, AdSite>();
    for (const r of rows)
      if (typeof r.website === "string" && r.website && !out.has(r.website))
        out.set(r.website, {
          id: r.website,
          name: r.website,
          domain: r.website,
          timeZone: MGID_TIME_ZONE,
        });
    return [...out.values()];
  }

  async days(from: string, to: string, signal?: AbortSignal) {
    const currency = this.options.currency;
    if (!currency) throw new PragnaticsError("MGID client has no currency");
    const raw = await this.report(
      from,
      to,
      "date,website",
      this.site,
      signal,
      ["pageViews", "revenue", ...MGID_METRICS.map((m) => m.field)].join(","),
    );
    const rows: AdDay[] = [];
    const rejected: AdReject[] = [];
    const seen = new Set<string>();
    const site = this.site.toLowerCase();
    for (const r of raw) {
      if (typeof r.website === "string" && r.website.toLowerCase() !== site) continue;
      const date = dayOf(r.date);
      const revenue = decimal(r.revenue);
      const pageviews = count(r.pageViews);
      const invalid: string[] = [];
      const metrics = readMetrics(r, MGID_METRICS, invalid);
      if (date && (date < from || date > to)) continue;
      if (
        !date ||
        seen.has(date) ||
        revenue === undefined ||
        revenue === null ||
        pageviews === undefined
      )
        rejected.push({
          sourceId: `mgid:day:${date ?? "?"}`,
          reason: "a day row is not readable",
          raw: r,
        });
      else {
        seen.add(date);
        if (invalid.length) rejected.push(metricReject(`mgid:day:${date}`, invalid, r));
        rows.push({
          date,
          currency,
          revenue,
          impressions: null,
          clicks: null,
          pageviews,
          metrics,
        });
      }
    }
    const outcome = newOutcome();
    if (rows.length && !this.skip.has("days:widgets")) {
      const widgets = await optionalGroup(
        "days:widgets",
        () => this.widgetDays(from, to, rejected, signal),
        outcome,
        signal,
      );
      for (const r of rows) r.metrics = { ...r.metrics, ...widgets?.get(r.date) };
    }
    for (const g of outcome.unsupported) this.skip.add(g);
    return { rows, rejected, metrics: outcomeOf(outcome) };
  }

  /**
   * The widget report (v1) per day for the site's domain: counts summed over
   * its rows, MGID's own rates only when it gives one row for the day.
   */
  private async widgetDays(from: string, to: string, rejected: AdReject[], signal?: AbortSignal) {
    const q = new URLSearchParams({
      dateInterval: "interval",
      startDate: from,
      endDate: to,
      dimensions: "date,domain",
      metrics: [...MGID_WIDGET_COUNTS, ...MGID_WIDGET_RATES].map((m) => m.field).join(","),
      perPage: String(MAX_ROWS),
      timeZone: MGID_TIME_ZONE,
    });
    let answer: unknown;
    try {
      answer = await requestJson<unknown>(
        `${this.baseUrl}/v1/publishers/${encodeURIComponent(this.options.clientId)}/widget-custom-report?${q}`,
        {
          headers: { authorization: `Bearer ${this.options.token}`, accept: "application/json" },
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          signal,
          exactNumbers: true,
        },
      );
    } catch (error) {
      throw redact(networkError("MGID", error), this.options.token);
    }
    const list = widgetRows(answer);
    if (list.length >= MAX_ROWS)
      throw new ServiceFormatError("MGID's widget report hit its row limit");
    const site = this.site.toLowerCase().replace(/^www\./, "");
    const byDay = new Map<string, Record<string, unknown>[]>();
    for (const r of list) {
      const domain =
        typeof r.domain === "string" ? r.domain.toLowerCase().replace(/^www\./, "") : "";
      const date = dayOf(r.date);
      if (domain !== site || !date || date < from || date > to) continue;
      byDay.set(date, [...(byDay.get(date) ?? []), r]);
    }
    const out = new Map<string, AdMetricValues>();
    for (const [date, parts] of byDay) {
      const invalid: string[] = [];
      const values: AdMetricValues = {};
      for (const part of parts)
        for (const [k, v] of Object.entries(readMetrics(part, MGID_WIDGET_COUNTS, invalid)))
          values[k as AdStoredKey] = Number(values[k as AdStoredKey] ?? 0) + Number(v);
      // Rates can't be added up: kept only when MGID gives the day as one row.
      if (parts.length === 1)
        Object.assign(
          values,
          readMetrics(parts[0] as Record<string, unknown>, MGID_WIDGET_RATES, invalid),
        );
      if (invalid.length) rejected.push(metricReject(`mgid:widgets:${date}`, invalid, parts));
      out.set(date, values);
    }
    return out;
  }

  /** MGID's website report has no page rows. */
  async pages() {
    return { rows: [], rejected: [], capped: false, unavailable: true };
  }
}

/**
 * The widget report's rows: MGID's page shows no answer, so a list of rows
 * or an object holding one (data, rows, items, statistics) is read; anything
 * else is a format Pragnatics can't read (read again later, never guessed).
 */
export function widgetRows(answer: unknown): Record<string, unknown>[] {
  const isRows = (v: unknown): v is Record<string, unknown>[] =>
    Array.isArray(v) && v.every((r) => r !== null && typeof r === "object");
  if (isRows(answer)) return answer;
  const a = answer as Record<string, unknown> | null;
  for (const key of ["data", "rows", "items", "statistics"])
    if (isRows(a?.[key])) return a[key] as Record<string, unknown>[];
  throw new ServiceFormatError("MGID's widget report is not a list of rows (format not known)");
}
