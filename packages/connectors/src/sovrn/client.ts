// Sovrn Ad Exchange Reporting API, read-only.
// Checked on Sovrn's docs (read 2026-12-04):
// https://developer.sovrn.com/reference/custom-reporting,
// https://developer.sovrn.com/reference/getting-started-1,
// https://developer.sovrn.com/reference/get_reporting-advertising-publishers-publisherid-domains-domainname-account-2,
// https://knowledge.sovrn.com/kb/how-do-i-use-the-sovrn-reporting-api,
// https://knowledge.sovrn.com/kb/how-do-i-create-a-sovrn-api-key-for-the-ad-exchange-api,
// https://knowledge.sovrn.com/kb/what-time-zone-does-sovrn-report-in,
// https://knowledge.sovrn.com/kb/can-i-report-currencies-other-than-usd
// - Auth: an API key the account owner makes (Sovrn Platform → Account →
//   API Keys, platform.sovrn.com/account/api-keys; shown once), sent as the
//   `x-api-key` header, with the account's Publisher ID ("you will be
//   provided with your Publisher ID and the API Key value").
// - GET https://api.sovrn.com/reporting/advertising/publishers/{publisherId}/account
//   ?start&end (ISO 8601 UTC, start included, end not)&metrics&dimensions
//   &granularity (hour|day|month)&domain (a list). Metrics publisherRevenue
//   ("Your earnings after fees") and impressions; dimension domain.
//   A day request covers 1 day to 1 month; days go back 2 years.
// - Rows: a JSON array of objects with domain, impressions, publisherRevenue
//   (the documented row schema). 204: "Requested data is not available".
// - USD: "all Sovrn Ad Exchange reporting is in US dollars (USD)". Days are
//   UTC: "a daily record covers a 24-hour window that starts at 00:00 UTC".
// - Limits: "15 requests per minute, per API key" and 2,000 per 5 minutes
//   per IP address. Pragnatics asks one call every 4.5 seconds.
// NOT CONFIRMED: the name and format of a row's day (Sovrn's row schema has
// none), so Pragnatics asks one UTC day per call and never reads a day from
// a row; that the /account path answers in the documented row schema (the
// newer reference documents no 200 body); the status of a "too many
// requests" answer. There is no list of domains: the sites are the domains
// with revenue in the last 28 days.

import { PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdNetworkInfo,
  type AdReject,
  type AdSite,
  addDay,
  count,
  decimal,
  eachDay,
  networkError,
  pageLimitOf,
  redact,
  secretField,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";

export const SOVRN_API = "https://api.sovrn.com";

export const SOVRN_INFO: AdNetworkInfo = {
  title: "Sovrn",
  // "a daily record covers a 24-hour window that starts at 00:00 UTC"
  timeZone: "UTC",
  numbers: { impressions: true, clicks: false, pageviews: false },
  pages: false,
  metrics: false,
  // Day rows go back 2 years.
  historyDays: 730,
  // 15 calls a minute and one call per day: a week per totals step.
  totalsDaysPerCall: 7,
  notes: [
    "Sovrn revenue is publisherRevenue (earnings after fees) from its Ad Exchange reporting, in USD. Sovrn gives no clicks, pageviews or page rows.",
    "Sovrn's days are UTC days.",
  ],
};

export interface SovrnConfig {
  /** The domain, as Sovrn's reports name it. */
  siteId: string;
  domain: string | null;
  pageLimit: number;
}

export function sovrnConfig(config: Record<string, unknown>): SovrnConfig {
  const siteId = String(config.siteId ?? "").trim();
  if (!/^[\w.-]{1,253}$/.test(siteId))
    throw new PragnaticsError("A Sovrn connector needs siteId, the domain as Sovrn reports it");
  return {
    siteId,
    domain: typeof config.domain === "string" ? config.domain : siteId,
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

/** The stored secret: `{"publisherId": "…", "apiKey": "…"}`. */
export function sovrnCredentials(secret: string | null) {
  const publisherId = secretField(secret, "publisherId", "Sovrn");
  if (!/^\d{1,20}$/.test(publisherId))
    throw new PragnaticsError("Sovrn's Publisher ID is a number");
  return { publisherId, apiKey: secretField(secret, "apiKey", "Sovrn") };
}

export interface SovrnClientOptions {
  publisherId: string;
  apiKey: string;
  siteId?: string;
  baseUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

const at = (day: string) => `${day}T00:00:00Z`;

export class SovrnClient implements AdClient {
  readonly type = "sovrn" as const;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  requests = 0;

  constructor(private readonly options: SovrnClientOptions) {
    this.baseUrl = (options.baseUrl ?? SOVRN_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    // 15 requests a minute per key.
    this.gate = new PacedGate(options.spacingMs ?? 4500);
    this.now = options.now ?? Date.now;
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private get site() {
    if (!this.options.siteId) throw new PragnaticsError("Sovrn client has no site");
    return this.options.siteId;
  }

  /** Rows of one report: start included, end not (UTC midnights). */
  private async report(
    start: string,
    end: string,
    metrics: string,
    domain: string | null,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const q = new URLSearchParams({
      start: at(start),
      end: at(end),
      metrics,
      dimensions: "domain",
      granularity: "day",
    });
    if (domain) q.set("domain", domain);
    let answer: unknown;
    try {
      answer = await requestJson<unknown>(
        `${this.baseUrl}/reporting/advertising/publishers/${encodeURIComponent(this.options.publisherId)}/account?${q}`,
        {
          headers: { "x-api-key": this.options.apiKey },
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          signal,
          // Money stays exact text (types.ts decimal).
          exactNumbers: true,
        },
      );
    } catch (error) {
      throw redact(networkError("Sovrn", error), this.options.apiKey);
    }
    // 204: "Requested data is not available".
    if (answer === null) return [];
    if (!Array.isArray(answer))
      throw new ServiceFormatError("Sovrn's report is not a list of rows (format changed)");
    return answer as Record<string, unknown>[];
  }

  /** The domains with Sovrn revenue in the last 28 days (Sovrn has no domain list). */
  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    const rows = await this.report(addDay(today, -28), today, "publisherRevenue", null, signal);
    const out = new Map<string, AdSite>();
    for (const r of rows)
      if (typeof r.domain === "string" && r.domain && !out.has(r.domain))
        out.set(r.domain, { id: r.domain, name: r.domain, domain: r.domain, timeZone: "UTC" });
    return [...out.values()];
  }

  /** One call per UTC day: Sovrn's rows carry no day (see the top of this file). */
  async days(from: string, to: string, signal?: AbortSignal) {
    const rows: AdDay[] = [];
    const rejected: AdReject[] = [];
    const site = this.site.toLowerCase();
    for (const date of eachDay(from, to)) {
      const raw = await this.report(
        date,
        addDay(date, 1),
        "publisherRevenue,impressions",
        this.site,
        signal,
      );
      const mine = raw.filter(
        (r) => typeof r.domain === "string" && r.domain.toLowerCase() === site,
      );
      if (mine.length > 1)
        throw new ServiceFormatError(
          "Sovrn gave more than one row for the domain on one day (format changed)",
        );
      const [r] = mine;
      if (!r) continue;
      const revenue = decimal(r.publisherRevenue);
      const impressions = count(r.impressions);
      if (revenue === undefined || revenue === null || impressions === undefined)
        rejected.push({
          sourceId: `sovrn:day:${date}`,
          reason: "a day row is not readable",
          raw: r,
        });
      else
        rows.push({ date, currency: "USD", revenue, impressions, clicks: null, pageviews: null });
    }
    return { rows, rejected };
  }

  /** Sovrn gives no revenue per page. */
  async pages() {
    return { rows: [], rejected: [], capped: false, unavailable: true };
  }
}
