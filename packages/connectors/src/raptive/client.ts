// Raptive Creator API, read-only.
// Checked on Raptive's docs and OpenAPI document (2026-12-04):
// https://api-docs.raptive.com/ (guides: authentication, date-ranges,
// pagination-and-filtering, errors, rate-limits) and
// https://publisher-api.raptive.com/creator-api/v1/openapi.json
// - Auth: OAuth 2.0 client credentials. The owner makes a Client ID and
//   Client Secret in the dashboard (Account Settings → Raptive Creator API;
//   a credential expires after 365 days). POST /oauth/token with
//   grant_type=client_credentials and HTTP Basic auth gives an access token
//   for 300 seconds. Bad credentials: 401.
// - GET /creator-api/v1/sites (page[number], page[size]): data[] {id, name, url, status}.
// - GET /sites/{id}/earnings?startDate&endDate&aggregationPeriod=daily&disableOverride:
//   data[] {date, earnings (USD), pageviews, sessions, rpm, rps}.
//   `disableOverride` is required by the OpenAPI document but not explained;
//   Pragnatics sends false.
// - GET /sites/{id}/pages/performance?startDate&endDate&page[number]&page[size]
//   (at most 500)&sort=-earnings: data[] {pageUrl, earnings, pageviews,
//   impressions, pageviewsPercent, rpm, viewability {value}, cpm {value,
//   score}, impressionsPerPageview {value}, modifiedDate, author},
//   meta.page.next. Kept: sessions (days), viewability (pages, a 0-1 ratio:
//   "viewable impressions divided by measurable impressions"), and the page
//   scores cpm.score and impressionsPerPageview.score ("Relative score used
//   by Raptive Dashboard performance indicators": Raptive-only, never added
//   up; answers give the newest day's). rpm, rps, cpm.value and
//   impressionsPerPageview.value are worked out from the counts; a page row
//   without the counts keeps Raptive's own value instead (cpm, impressions
//   per pageview, network_rpm). Not kept: pageviewsPercent, the page's share
//   of the site's pageviews that day: both counts are stored (page rows and
//   day totals), and a share can't be added up over pages and days from page
//   rows alone. Totals over the range: Pragnatics asks one day at a time
//   (startDate = endDate; the range is inclusive).
// - GET /sites/{id}/video/earnings?startDate&endDate&aggregationPeriod=daily:
//   data[] {date, startDate, endDate, earnings ("Video earnings in USD"),
//   ippv ("Video impressions per site pageview")} (and videoPlayerBreakdown,
//   a breakdown, not read). Kept per day as video_revenue and
//   video_impressions_per_pageview, its own request: Raptive's docs do not
//   say whether video earnings are inside /earnings' earnings, so they are
//   never added to revenue. Refused (HTTP 400, 403, 404): left out and
//   recorded for the connector.
// - GET /sites/{id}/date-bounds: data.earningsDateBounds.range.startDate,
//   the first day with earnings.
// Not stated: the time zone of Raptive's days, and rate limit numbers (429
// with Retry-After is documented).

import { type AdMetricValues, PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdNetworkInfo,
  type AdPage,
  type AdReject,
  type AdSite,
  count,
  dayOf,
  decimal,
  listOf,
  metricReject,
  networkError,
  newOutcome,
  optionalGroup,
  outcomeOf,
  pageLimitOf,
  readMetrics,
  redact,
  secretField,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { HttpError, requestJson } from "../http.ts";

export const RAPTIVE_API = "https://publisher-api.raptive.com";
export const RAPTIVE_PAGE_ROWS = 500;

export const RAPTIVE_INFO: AdNetworkInfo = {
  title: "Raptive",
  // Raptive's docs do not say which time zone its days are in.
  timeZone: null,
  numbers: { impressions: false, clicks: false, pageviews: true },
  pages: true,
  metrics: true,
  historyDays: 3 * 365,
  notes: [
    "Raptive earnings are in USD. Raptive says page rows can add up to about 1% less or more than the site total while recent impressions and revenue are not final.",
    "Raptive's docs do not say which time zone its days are in.",
    "Raptive gives impressions per page but not per day, so day totals have no impressions.",
  ],
};

export interface RaptiveConfig {
  siteId: string;
  domain: string | null;
  pageLimit: number;
}

export function raptiveConfig(config: Record<string, unknown>): RaptiveConfig {
  const siteId = String(config.siteId ?? "").trim();
  if (!/^[\w.-]{1,100}$/.test(siteId))
    throw new PragnaticsError("A Raptive connector needs siteId, the site's ID (from /sites)");
  return {
    siteId,
    domain: typeof config.domain === "string" ? config.domain : null,
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

/** The stored secret: `{"clientId": "…", "clientSecret": "…"}`. */
export function raptiveCredentials(secret: string | null) {
  return {
    clientId: secretField(secret, "clientId", "Raptive"),
    clientSecret: secretField(secret, "clientSecret", "Raptive"),
  };
}

export interface RaptiveClientOptions {
  clientId: string;
  clientSecret: string;
  siteId?: string;
  baseUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
  now?: () => number;
  /** Groups Raptive refused for this connector (`days:video`): not asked. */
  skipMetricGroups?: readonly string[];
}

export class RaptiveClient implements AdClient {
  readonly type = "raptive" as const;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private token: { value: string; until: number } | null = null;
  /** Groups not asked: refused before (the sync's list) or in this client's life. */
  private readonly skip: Set<string>;
  readonly metricGroups = ["days:video"] as const;
  requests = 0;

  constructor(private readonly options: RaptiveClientOptions) {
    this.baseUrl = (options.baseUrl ?? RAPTIVE_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 500);
    this.now = options.now ?? Date.now;
    this.skip = new Set(options.skipMetricGroups ?? []);
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private get site() {
    if (!this.options.siteId) throw new PragnaticsError("Raptive client has no site");
    return encodeURIComponent(this.options.siteId);
  }

  private secrets(extra: string[] = []) {
    return [this.options.clientSecret, this.options.clientId, ...extra];
  }

  /** An access token, renewed 30 seconds before its 300 seconds run out. */
  private async accessToken(signal?: AbortSignal): Promise<string> {
    if (this.token && this.token.until - 30_000 > this.now()) return this.token.value;
    const started = this.now();
    const basic = Buffer.from(`${this.options.clientId}:${this.options.clientSecret}`).toString(
      "base64",
    );
    let answer: { access_token?: unknown; expires_in?: unknown };
    try {
      answer = await requestJson(`${this.baseUrl}/oauth/token`, {
        method: "POST",
        headers: { authorization: `Basic ${basic}` },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
        cooldown: this.gate,
        timeoutMs: this.timeoutMs,
        onRequest: () => this.requests++,
        signal,
      });
    } catch (error) {
      const e = networkError("Raptive /oauth/token", error);
      // A refused credential: 400 (bad grant) or 401 becomes a refused key.
      throw redact(
        e instanceof HttpError && e.status === 400 ? new HttpError(e.message, 401) : e,
        ...this.secrets([basic]),
      );
    }
    if (typeof answer.access_token !== "string" || !answer.access_token)
      throw new PragnaticsError("Raptive's token answer had no access token");
    const seconds = typeof answer.expires_in === "number" ? answer.expires_in : 300;
    this.token = { value: answer.access_token, until: started + seconds * 1000 };
    return answer.access_token;
  }

  private async get(path: string, query: URLSearchParams, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken(signal);
      try {
        return await requestJson<unknown>(`${this.baseUrl}/creator-api/v1${path}?${query}`, {
          headers: { authorization: `Bearer ${token}` },
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          signal,
          // Money stays exact text (types.ts decimal).
          exactNumbers: true,
        });
      } catch (error) {
        // An expired token: a new one, once.
        if (error instanceof HttpError && error.status === 401 && attempt === 0) {
          this.token = null;
          continue;
        }
        throw redact(networkError("Raptive", error), ...this.secrets([token]));
      }
    }
  }

  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    const out: AdSite[] = [];
    for (let page = 1; page <= 100; page++) {
      const answer = (await this.get(
        "/sites",
        new URLSearchParams({ "page[number]": String(page), "page[size]": "50" }),
        signal,
      )) as { meta?: { page?: { next?: unknown } } };
      for (const raw of listOf(answer, "data", "Raptive /sites")) {
        const r = raw as Record<string, unknown>;
        if (typeof r.id !== "string" && typeof r.id !== "number") continue;
        const url = typeof r.url === "string" ? r.url : null;
        out.push({
          id: String(r.id),
          name: typeof r.name === "string" ? r.name : null,
          domain: url ? url.replace(/^https?:\/\//, "").replace(/\/.*$/, "") : null,
        });
      }
      if (!answer.meta?.page?.next) break;
    }
    return out;
  }

  async firstDay(signal?: AbortSignal): Promise<string | null> {
    const answer = (await this.get(
      `/sites/${this.site}/date-bounds`,
      new URLSearchParams(),
      signal,
    )) as { data?: { earningsDateBounds?: { range?: { startDate?: unknown } } } };
    return dayOf(answer.data?.earningsDateBounds?.range?.startDate) ?? null;
  }

  async days(from: string, to: string, signal?: AbortSignal) {
    const answer = await this.get(
      `/sites/${this.site}/earnings`,
      new URLSearchParams({
        startDate: from,
        endDate: to,
        aggregationPeriod: "daily",
        disableOverride: "false",
      }),
      signal,
    );
    const rows: AdDay[] = [];
    const rejected: AdReject[] = [];
    for (const raw of listOf(answer, "data", "Raptive earnings")) {
      const r = raw as Record<string, unknown>;
      const date = dayOf(r.date);
      const revenue = decimal(r.earnings);
      const pageviews = count(r.pageviews);
      const invalid: string[] = [];
      const metrics = readMetrics(
        r,
        [{ key: "sessions", field: "sessions", kind: "count" }],
        invalid,
      );
      // Raptive clamps the range to its newest day: rows outside it are not kept.
      if (date && (date < from || date > to)) continue;
      if (!date || revenue === undefined || pageviews === undefined)
        rejected.push({
          sourceId: `raptive:earnings:${date ?? "?"}`,
          reason: "a day row is not readable",
          raw: r,
        });
      else {
        if (invalid.length) rejected.push(metricReject(`raptive:earnings:${date}`, invalid, r));
        rows.push({
          date,
          currency: "USD",
          revenue,
          impressions: null,
          clicks: null,
          pageviews,
          metrics,
        });
      }
    }
    const outcome = newOutcome();
    if (rows.length && !this.skip.has("days:video")) {
      const video = await optionalGroup(
        "days:video",
        () => this.videoDays(from, to, signal),
        outcome,
        signal,
      );
      for (const r of rows) r.metrics = { ...r.metrics, ...video?.days.get(r.date) };
      rejected.push(...(video?.invalid ?? []));
    }
    for (const g of outcome.unsupported) this.skip.add(g);
    return { rows, rejected, metrics: outcomeOf(outcome) };
  }

  /** Video earnings and video impressions per pageview per day (/video/earnings). */
  private async videoDays(from: string, to: string, signal?: AbortSignal) {
    const answer = await this.get(
      `/sites/${this.site}/video/earnings`,
      new URLSearchParams({ startDate: from, endDate: to, aggregationPeriod: "daily" }),
      signal,
    );
    const days = new Map<string, AdMetricValues>();
    const rejected: AdReject[] = [];
    for (const raw of listOf(answer, "data", "Raptive video earnings")) {
      const r = raw as Record<string, unknown>;
      const date = dayOf(r.date);
      if (!date || date < from || date > to) continue;
      const invalid: string[] = [];
      const metrics = readMetrics(
        r,
        [
          { key: "video_revenue", field: "earnings", kind: "decimal" },
          { key: "video_impressions_per_pageview", field: "ippv", kind: "decimal" },
        ],
        invalid,
      );
      if (invalid.length) rejected.push(metricReject(`raptive:video:${date}`, invalid, r));
      days.set(date, metrics);
    }
    return { days, invalid: rejected };
  }

  /**
   * One page of Raptive's page list (up to 500 rows), most revenue first
   * (`sort=-earnings`, the one order Raptive's docs show for pages). Raptive
   * pages by page number, so a part is an offset into a list its revenue
   * can still reorder, and Raptive gives no total. `cursor` (RaptivePlace)
   * is the next page number and the page size (it stays the same over a
   * day's parts, so page numbers keep pointing at the same rows). The client
   * asks nothing more: the sync's end-of-day check (packages/sync/src/ads.ts)
   * sees a change between parts, as a page read twice (a page moved back
   * across a part's end, or one was added before it) or as rows that no
   * longer add up to the day's revenue (one was removed), and reads the day
   * again. (The check of the row before each part that came before cost
   * one more call a part, twice the calls, and still missed two pages
   * trading places across a part's end; the end-of-day check sees that.)
   */
  async pages(date: string, maxRows: number, signal?: AbortSignal, cursor?: string | null) {
    const rows: AdPage[] = [];
    const rejected: AdReject[] = [];
    const place = cursor ? readPlace(cursor) : null;
    // A place this client can't read (written by another version): start again.
    if (cursor && !place) return { rows: [], rejected: [], capped: false, restart: true };
    const page = place?.page ?? 1;
    const size = place?.size ?? Math.min(RAPTIVE_PAGE_ROWS, Math.max(1, maxRows));
    const answer = (await this.get(
      `/sites/${this.site}/pages/performance`,
      new URLSearchParams({
        startDate: date,
        endDate: date,
        sort: "-earnings",
        "page[number]": String(page),
        "page[size]": String(size),
      }),
      signal,
    )) as { meta?: { page?: { next?: unknown } } };
    const data = listOf(answer, "data", "Raptive pages");
    for (const raw of data) {
      const r = raw as Record<string, unknown>;
      const revenue = decimal(r.earnings);
      const impressions = count(r.impressions);
      const pageviews = count(r.pageviews);
      // viewability is {value}: "viewable impressions divided by measurable
      // impressions" (a 0-1 ratio), stored as a percent. cpm,
      // impressionsPerPageview and rpm are worked out from the counts; a row
      // without them keeps Raptive's own value. The scores are kept as given.
      const value = (v: unknown) => (v as { value?: unknown } | null | undefined)?.value;
      const score = (v: unknown) => (v as { score?: unknown } | null | undefined)?.score;
      const invalid: string[] = [];
      const metrics = readMetrics(
        {
          viewability: value(r.viewability),
          cpm: impressions === null ? value(r.cpm) : null,
          ipp: impressions === null || pageviews === null ? value(r.impressionsPerPageview) : null,
          rpm: pageviews === null ? r.rpm : null,
          cpmScore: score(r.cpm),
          ippScore: score(r.impressionsPerPageview),
        },
        [
          { key: "viewability", field: "viewability", kind: "decimal", shift: 2 },
          { key: "cpm", field: "cpm", kind: "decimal" },
          { key: "impressions_per_pageview", field: "ipp", kind: "decimal" },
          { key: "network_rpm", field: "rpm", kind: "decimal" },
          { key: "raptive_cpm_score", field: "cpmScore", kind: "decimal" },
          { key: "raptive_ipp_score", field: "ippScore", kind: "decimal" },
        ],
        invalid,
      );
      if (
        typeof r.pageUrl !== "string" ||
        !r.pageUrl ||
        revenue === undefined ||
        impressions === undefined ||
        pageviews === undefined
      )
        rejected.push({
          sourceId: `raptive:page:${date}:${String(r.pageUrl ?? "?")}`,
          reason: "a page row is not readable",
          raw: r,
        });
      else {
        if (invalid.length)
          rejected.push(metricReject(`raptive:page:${date}:${r.pageUrl}`, invalid, r));
        rows.push({
          date,
          page: r.pageUrl,
          currency: "USD",
          revenue,
          impressions,
          clicks: null,
          pageviews,
          metrics,
        });
      }
    }
    const more = Boolean(answer.meta?.page?.next);
    const full = rows.length >= maxRows;
    return {
      rows: rows.slice(0, maxRows),
      rejected,
      capped: (more && full) || rows.length > maxRows,
      next:
        more && !full && data.length > 0
          ? JSON.stringify({ page: page + 1, size } satisfies RaptivePlace)
          : null,
    };
  }
}

/**
 * Where a read of a day's pages stopped: the next page number and the page
 * size. (A place of the version before also has `last`, the last page read:
 * it is still read, and `last` is not used.)
 */
interface RaptivePlace {
  page: number;
  size: number;
}

function readPlace(cursor: string): RaptivePlace | null {
  try {
    const p = JSON.parse(cursor) as Partial<RaptivePlace>;
    return Number.isSafeInteger(p.page) &&
      (p.page as number) > 1 &&
      Number.isSafeInteger(p.size) &&
      (p.size as number) >= 1 &&
      (p.size as number) <= RAPTIVE_PAGE_ROWS
      ? { page: p.page as number, size: p.size as number }
      : null;
  } catch {
    return null;
  }
}
