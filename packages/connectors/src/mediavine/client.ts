// Mediavine Publisher API, read-only.
// Checked on Mediavine's OpenAPI document (2026-12-04),
// https://publisher-api.mediavine.com/openapi.json, and
// https://help.mediavine.com/what-is-the-mediavine-reporting-api:
// - Auth: `Authorization: Bearer mv_pat_…`, a personal access token made in
//   the dashboard (User Profile → Personal Access Tokens). A token sees the
//   sites its creator sees. Bad token: 401; no access to the site: 403.
// - GET /v1/me: { user: {id}, sites: [{id, domain}] }.
// - GET /v1/site-reports/{site_id}/earnings?start_date&end_date (YYYY-MM-DD,
//   inclusive): data[] per day with date_et, cpm, pageviews, sessions,
//   monetizable_sessions, paid_impressions, filled_impressions, net_revenue
//   (USD), non_auction_net_revenue, adjustments, sessions_rpm,
//   monetizable_sessions_rpm, viewability (0-100), finalized (seen live
//   2026-12-04). Daily net_revenue leaves out adjustments
//   (sum(data.net_revenue) + totals.adjustments = totals.net_revenue): they
//   are kept as their own metric.
// - GET /v1/site-reports/{site_id}/pages?start_date&end_date&sort&direction&limit
//   (1 to 1000)&cursor: data[] with site_id, path, cpm, fillrate (paid ÷ all
//   opportunities, 0-100), pageviews, monetizable_pageviews,
//   paid_impressions (null on a live account), filled_impressions,
//   net_revenue, pageviews_rpm, monetizable_pageviews_rpm, viewability,
//   finalized; pagination {next_cursor, has_more}. Totals over the
//   range: Pragnatics asks one day at a time for pages per day.
//   Seen live (2026-12-04): for one day it lists only its top pages
//   (has_more false, even with limit 1000), so they can add up to less than
//   the day's revenue: the sync marks such days `pages_partial`.
// - Seen live: /earnings sends all-zero rows for every day before the site
//   joined Mediavine; they are stored as sent, and answers start the
//   connector's history at its first real day.
// - All reporting is US Eastern time (ET). Revenue settles by about 1 PM ET
//   the next day; pageviews come from Google Analytics about two days late.
// - Mediavine's cpm (days and pages) leaves out non-auction revenue ("Non-
//   auction revenue does not affect CPM", its OpenAPI): it is kept as its own
//   metric, auction_cpm, never as the all-revenue CPM (which is worked out
//   from revenue and paid impressions). The RPMs are worked out from the
//   counts (packages/core ad-metrics.ts).
// Not stated: rate limit numbers (429 is documented) and how far back data goes.

import { type AdMetricValues, PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdMetricField,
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
  pageLimitOf,
  readMetrics,
  redact,
  secretField,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { requestJson } from "../http.ts";

export const MEDIAVINE_API = "https://publisher-api.mediavine.com";
export const MEDIAVINE_PAGE_ROWS = 1000;

export const MEDIAVINE_INFO: AdNetworkInfo = {
  title: "Mediavine",
  timeZone: "America/New_York",
  numbers: { impressions: true, clicks: false, pageviews: true },
  pages: true,
  metrics: true,
  historyDays: 3 * 365,
  notes: [
    "Mediavine revenue is net revenue in USD. Mediavine's adjustments (credits and deductions) are not in its per-day revenue: they are kept as their own metric (adjustments).",
    "Mediavine's pageviews come from Google Analytics and arrive about two days late: until then a day's pageviews are missing (not 0).",
    "Mediavine days are US Eastern time.",
  ],
};

/** The catalog metrics of an /earnings day row. */
export const MEDIAVINE_DAY_METRICS: readonly AdMetricField[] = [
  { key: "sessions", field: "sessions", kind: "count" },
  { key: "monetizable_sessions", field: "monetizable_sessions", kind: "count" },
  { key: "filled_impressions", field: "filled_impressions", kind: "count" },
  { key: "non_auction_revenue", field: "non_auction_net_revenue", kind: "decimal" },
  { key: "adjustments", field: "adjustments", kind: "decimal" },
  // A percentage 0-100 in Mediavine's docs; no counts behind it.
  { key: "viewability", field: "viewability", kind: "decimal" },
  { key: "auction_cpm", field: "cpm", kind: "decimal" },
];

/**
 * Mediavine's pageviews and sessions come from Google Analytics about two
 * days late, and until then Mediavine gives 0 for them. A row with paid
 * impressions but 0 pageviews hasn't got them yet: its pageviews are null
 * (not given) and 0 sessions are left out, never stored as a real 0 (a 100%
 * drop, and rates per session or pageview counting revenue with none). The
 * sync reads recent days again until they are final, so they come in later.
 */
export function withoutLateViews<T extends { pageviews: number | null; metrics: AdMetricValues }>(
  row: T,
  impressions: number | null,
): T {
  if (row.pageviews !== 0 || !impressions) return row;
  const metrics = { ...row.metrics };
  if (metrics.sessions === 0) delete metrics.sessions;
  if (metrics.monetizable_sessions === 0) delete metrics.monetizable_sessions;
  return { ...row, pageviews: null, metrics };
}

/** The catalog metrics of a /pages row. */
export const MEDIAVINE_PAGE_METRICS: readonly AdMetricField[] = [
  { key: "monetizable_pageviews", field: "monetizable_pageviews", kind: "count" },
  { key: "filled_impressions", field: "filled_impressions", kind: "count" },
  { key: "viewability", field: "viewability", kind: "decimal" },
  { key: "paid_fill_rate", field: "fillrate", kind: "decimal" },
  { key: "auction_cpm", field: "cpm", kind: "decimal" },
];

export interface MediavineConfig {
  siteId: string;
  domain: string | null;
  pageLimit: number;
}

export function mediavineConfig(config: Record<string, unknown>): MediavineConfig {
  const siteId = String(config.siteId ?? "").trim();
  if (!/^\d{1,20}$/.test(siteId))
    throw new PragnaticsError(
      "A Mediavine connector needs siteId, the site's number (from /v1/me)",
    );
  return {
    siteId,
    domain: typeof config.domain === "string" ? config.domain : null,
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

export const mediavineToken = (secret: string | null) => secretField(secret, "token", "Mediavine");

export interface MediavineClientOptions {
  token: string;
  siteId?: string;
  baseUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
}

export class MediavineClient implements AdClient {
  readonly type = "mediavine" as const;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  requests = 0;

  constructor(private readonly options: MediavineClientOptions) {
    this.baseUrl = (options.baseUrl ?? MEDIAVINE_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 500);
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private get site() {
    if (!this.options.siteId) throw new PragnaticsError("Mediavine client has no site");
    return encodeURIComponent(this.options.siteId);
  }

  private async get(path: string, query: URLSearchParams, signal?: AbortSignal): Promise<unknown> {
    const q = query.toString();
    try {
      return await requestJson<unknown>(`${this.baseUrl}${path}${q ? `?${q}` : ""}`, {
        headers: { authorization: `Bearer ${this.options.token}` },
        cooldown: this.gate,
        timeoutMs: this.timeoutMs,
        onRequest: () => this.requests++,
        signal,
        // Money stays exact text (types.ts decimal).
        exactNumbers: true,
      });
    } catch (error) {
      throw redact(networkError("Mediavine", error), this.options.token);
    }
  }

  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    const answer = await this.get("/v1/me", new URLSearchParams(), signal);
    return listOf(answer, "sites", "Mediavine /v1/me").flatMap((s) => {
      const row = s as { id?: unknown; domain?: unknown };
      if (typeof row.id !== "number" && typeof row.id !== "string") return [];
      const domain = typeof row.domain === "string" ? row.domain : null;
      return [{ id: String(row.id), name: domain, domain }];
    });
  }

  async days(from: string, to: string, signal?: AbortSignal) {
    const answer = await this.get(
      `/v1/site-reports/${this.site}/earnings`,
      new URLSearchParams({ start_date: from, end_date: to }),
      signal,
    );
    const rows: AdDay[] = [];
    const rejected: AdReject[] = [];
    for (const raw of listOf(answer, "data", "Mediavine earnings")) {
      const r = raw as Record<string, unknown>;
      const date = dayOf(r.date_et);
      const revenue = decimal(r.net_revenue);
      const impressions = count(r.paid_impressions);
      const pageviews = count(r.pageviews);
      const invalid: string[] = [];
      const metrics = readMetrics(r, MEDIAVINE_DAY_METRICS, invalid);
      if (!date || revenue === undefined || impressions === undefined || pageviews === undefined)
        rejected.push({
          sourceId: `mediavine:earnings:${date ?? "?"}`,
          reason: "a day row is not readable",
          raw: r,
        });
      else {
        if (invalid.length) rejected.push(metricReject(`mediavine:earnings:${date}`, invalid, r));
        rows.push(
          withoutLateViews(
            {
              date,
              currency: "USD",
              revenue,
              impressions,
              clicks: null,
              pageviews,
              metrics,
              // Mediavine marks each day final once its revenue is settled.
              ...(typeof r.finalized === "boolean" ? { final: r.finalized } : {}),
            },
            impressions,
          ),
        );
      }
    }
    return { rows, rejected };
  }

  /** One page of Mediavine's cursor (1,000 rows): `next` is Mediavine's next cursor. */
  async pages(date: string, maxRows: number, signal?: AbortSignal, cursor?: string | null) {
    const rows: AdPage[] = [];
    const rejected: AdReject[] = [];
    // The cursor does not carry sort and direction: they are sent every time.
    const q = new URLSearchParams({
      start_date: date,
      end_date: date,
      sort: "net_revenue",
      direction: "desc",
      limit: String(Math.min(MEDIAVINE_PAGE_ROWS, Math.max(1, maxRows))),
    });
    if (cursor) q.set("cursor", cursor);
    const answer = (await this.get(`/v1/site-reports/${this.site}/pages`, q, signal)) as {
      pagination?: { next_cursor?: unknown; has_more?: unknown };
    };
    for (const raw of listOf(answer, "data", "Mediavine pages")) {
      const r = raw as Record<string, unknown>;
      const revenue = decimal(r.net_revenue);
      const impressions = count(r.paid_impressions);
      const pageviews = count(r.pageviews);
      const invalid: string[] = [];
      const metrics = readMetrics(r, MEDIAVINE_PAGE_METRICS, invalid);
      if (
        typeof r.path !== "string" ||
        !r.path ||
        revenue === undefined ||
        impressions === undefined ||
        pageviews === undefined
      )
        rejected.push({
          sourceId: `mediavine:page:${date}:${String(r.path ?? "?")}`,
          reason: "a page row is not readable",
          raw: r,
        });
      else {
        if (invalid.length)
          rejected.push(metricReject(`mediavine:page:${date}:${r.path}`, invalid, r));
        rows.push(
          withoutLateViews(
            {
              date,
              page: r.path,
              currency: "USD",
              revenue,
              impressions,
              clicks: null,
              pageviews,
              metrics,
            },
            impressions,
          ),
        );
      }
    }
    const more = answer.pagination?.has_more === true;
    const next =
      typeof answer.pagination?.next_cursor === "string" ? answer.pagination.next_cursor : null;
    const full = rows.length >= maxRows;
    return {
      rows: rows.slice(0, maxRows),
      rejected,
      capped: (more && full) || rows.length > maxRows,
      next: more && next && !full ? next : null,
    };
  }
}
