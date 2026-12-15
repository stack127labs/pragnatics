// Google AdSense Management API v2, read-only.
// Checked on Google's docs (2026-12-04):
// - reports:generate: GET https://adsense.googleapis.com/v2/accounts/{pub}/reports:generate
//   with dimensions, metrics, filters, startDate.year/month/day,
//   endDate.year/month/day, limit (at most 100,000 rows; truncation shows as
//   totalMatchedRows above the rows returned), reportingTimeZone (default the
//   account's time zone).
//   https://developers.google.com/adsense/management/reference/rest/v2/accounts.reports/generate
//   https://developers.google.com/adsense/management/reporting/date_ranges
// - Filters: `NAME==value`, one `filters` parameter per condition; a comma or
//   backslash in a value is escaped with a backslash.
//   https://developers.google.com/adsense/management/reporting/filtering
// - ReportResult: headers [{name, type, currencyCode}], rows [{cells: [{value}]}],
//   cell values are strings ("63.12"), DATE is YYYY-MM-DD, money is in the
//   header's currencyCode. .../reference/rest/v2/ReportResult, .../metrics-dimensions
// - accounts.list (accounts[].name "accounts/pub-…", displayName, timeZone.id, state)
//   and accounts.sites.list (sites[].reportingDimensionId, domain, state).
// - OAuth only, no service accounts; scope adsense.readonly. .../direct_requests
// - Metrics (developers.google.com/adsense/management/metrics-dimensions and
//   the discovery document's enum): every report asks the base four
//   (ESTIMATED_EARNINGS, IMPRESSIONS, CLICKS, PAGE_VIEWS) and the catalog's
//   (ADSENSE_METRICS), in groups: requests (AD_REQUESTS, MATCHED_AD_REQUESTS,
//   INDIVIDUAL_AD_IMPRESSIONS, TOTAL_EARNINGS), funnel (FUNNEL_*), activeview
//   (ACTIVE_VIEW_*) and spam (the six *_SPAM_RATIO metrics, "Only available
//   to premium accounts"). Ratios come as "Decimal 0-1" (stored as
//   percents), ACTIVE_VIEW_TIME in milliseconds (stored in seconds). Rates
//   Google works out from these counts (RPMs, CTRs, COST_PER_CLICK,
//   AD_REQUESTS_COVERAGE, ADS_PER_IMPRESSION) are worked out by Pragnatics
//   the same way. TOTAL_IMPRESSIONS is the same as IMPRESSIONS. Not asked:
//   WEBSEARCH_RESULT_PAGES (Google's own time zone only; Pragnatics' days
//   are the account's).
// Not stated on Google's pages read: the daily quota, how far back data
// goes, and which metrics PAGE_URL reports take. Pragnatics paces one call a
// second and copies at most 3 years. Each report asks every group at once;
// when Google refuses that (HTTP 400), it asks the base four alone and each
// group in its own report, so a group Google refuses (spam on an account
// that is not premium) is left out and recorded, never the others.

import { PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdMetricField,
  type AdNetworkInfo,
  type AdPage,
  type AdReject,
  type AdSite,
  count,
  currencyOf,
  dayOf,
  decimal,
  metricReject,
  newOutcome,
  outcomeOf,
  pageLimitOf,
  readMetrics,
  redact,
  withMetricGroups,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { type GoogleOAuthClient, GoogleUserAuth } from "../google/oauth.ts";
import { HttpError, requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";

export const ADSENSE_API = "https://adsense.googleapis.com/v2";
export const ADSENSE_SCOPES = ["https://www.googleapis.com/auth/adsense.readonly"] as const;
/** Google's most rows per report. */
export const ADSENSE_MAX_ROWS = 100_000;

export const ADSENSE_INFO: AdNetworkInfo = {
  title: "Google AdSense",
  // The account's own time zone: set per connector from accounts.list.
  timeZone: null,
  numbers: { impressions: true, clicks: true, pageviews: true },
  pages: true,
  metrics: true,
  historyDays: 3 * 365,
  notes: [
    "AdSense revenue is ESTIMATED_EARNINGS: Google says earnings up to yesterday are accurate and more recent ones are estimated, so Pragnatics reads the last 3 days again every day.",
    "AdSense page rows (PAGE_URL) show only pages with a minimum number of impressions, so pages can add up to less than the day's total.",
    "AdSense days are in the AdSense account's time zone.",
  ],
};

/** Settings of an AdSense connector (`connectors.config`). The refresh token is the secret. */
export interface AdsenseConfig {
  /** pub-1234567890123456 */
  accountId: string;
  /** The AdSense site the reports are cut to (its reportingDimensionId), or null for the whole account. */
  siteId: string | null;
  /** The site's domain as AdSense lists it, for labels. */
  domain: string | null;
  /** The account's time zone (accounts.list), the zone of its days. */
  timeZone: string;
  pageLimit: number;
}

export function adsenseConfig(config: Record<string, unknown>): AdsenseConfig {
  const accountId = String(config.accountId ?? "").replace(/^accounts\//, "");
  if (!/^pub-\d{1,30}$/.test(accountId))
    throw new PragnaticsError("An AdSense connector needs accountId, like pub-1234567890123456");
  const siteId =
    config.siteId === null || config.siteId === undefined || config.siteId === ""
      ? null
      : String(config.siteId);
  if (siteId !== null && !/^[\w.:-]{1,200}$/.test(siteId))
    throw new PragnaticsError("AdSense siteId is the site's reportingDimensionId");
  const timeZone = typeof config.timeZone === "string" && config.timeZone ? config.timeZone : "UTC";
  return {
    accountId,
    siteId,
    domain: typeof config.domain === "string" ? config.domain : null,
    timeZone,
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

/** The stored secret: `{"refreshToken": "…"}`. */
export function adsenseRefreshToken(secret: string | null): string {
  if (!secret) throw new PragnaticsError("AdSense connector has no saved sign-in");
  const parsed = JSON.parse(secret) as { refreshToken?: unknown };
  if (typeof parsed.refreshToken !== "string" || !parsed.refreshToken)
    throw new PragnaticsError("AdSense connector credentials have no refresh token");
  return parsed.refreshToken;
}

export interface AdsenseAccount {
  /** pub-… */
  id: string;
  name: string | null;
  timeZone: string | null;
  state: string | null;
}

export interface AdsenseClientOptions {
  oauth: GoogleOAuthClient;
  refreshToken: string;
  /** The account and site to report on; not needed for listing accounts. */
  config?: AdsenseConfig;
  baseUrl?: string;
  tokenUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
  /** Groups Google refused for this connector (`days:spam`, …): not asked. */
  skipMetricGroups?: readonly string[];
}

const METRICS = ["ESTIMATED_EARNINGS", "IMPRESSIONS", "CLICKS", "PAGE_VIEWS"] as const;

/** The catalog metrics a report asks for, by group and Google's metric name. */
export const ADSENSE_GROUPS: Record<string, readonly AdMetricField[]> = {
  requests: [
    { key: "ad_requests", field: "AD_REQUESTS", kind: "count" },
    { key: "matched_ad_requests", field: "MATCHED_AD_REQUESTS", kind: "count" },
    { key: "individual_ad_impressions", field: "INDIVIDUAL_AD_IMPRESSIONS", kind: "count" },
    { key: "gross_revenue", field: "TOTAL_EARNINGS", kind: "decimal" },
  ],
  funnel: [
    { key: "funnel_requests", field: "FUNNEL_REQUESTS", kind: "count" },
    { key: "funnel_impressions", field: "FUNNEL_IMPRESSIONS", kind: "count" },
    { key: "funnel_clicks", field: "FUNNEL_CLICKS", kind: "count" },
  ],
  activeview: [
    // "Decimal 0-1": stored as percents.
    { key: "viewability", field: "ACTIVE_VIEW_VIEWABILITY", kind: "decimal", shift: 2 },
    { key: "measurability", field: "ACTIVE_VIEW_MEASURABILITY", kind: "decimal", shift: 2 },
    // "Decimal (as milliseconds)": stored in seconds.
    { key: "active_view_time", field: "ACTIVE_VIEW_TIME", kind: "decimal", shift: -3 },
  ],
  // Premium accounts only; "Decimal 0-1", stored as percents.
  spam: [
    { key: "page_views_spam_ratio", field: "PAGE_VIEWS_SPAM_RATIO", kind: "decimal", shift: 2 },
    { key: "ad_requests_spam_ratio", field: "AD_REQUESTS_SPAM_RATIO", kind: "decimal", shift: 2 },
    {
      key: "matched_ad_requests_spam_ratio",
      field: "MATCHED_AD_REQUESTS_SPAM_RATIO",
      kind: "decimal",
      shift: 2,
    },
    { key: "impressions_spam_ratio", field: "IMPRESSIONS_SPAM_RATIO", kind: "decimal", shift: 2 },
    {
      key: "individual_ad_impressions_spam_ratio",
      field: "INDIVIDUAL_AD_IMPRESSIONS_SPAM_RATIO",
      kind: "decimal",
      shift: 2,
    },
    { key: "clicks_spam_ratio", field: "CLICKS_SPAM_RATIO", kind: "decimal", shift: 2 },
  ],
};
/** Every catalog metric of every group. */
export const ADSENSE_METRICS: readonly AdMetricField[] = Object.values(ADSENSE_GROUPS).flat();
type Scope = "days" | "pages";

/** A value for a filter: comma and backslash escaped (Google's filtering guide). */
const filterValue = (v: string) => v.replaceAll("\\", "\\\\").replaceAll(",", "\\,");

export class AdsenseClient implements AdClient {
  readonly type = "adsense" as const;
  readonly auth: GoogleUserAuth;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly refreshToken: string;
  /** Groups not asked: refused before (the sync's list) or in this client's life. */
  private readonly skip: Set<string>;
  readonly metricGroups = (["days", "pages"] as const).flatMap((scope) =>
    Object.keys(ADSENSE_GROUPS).map((g) => `${scope}:${g}`),
  );
  requests = 0;

  constructor(private readonly options: AdsenseClientOptions) {
    this.auth = new GoogleUserAuth(options.oauth, options.refreshToken, {
      tokenUrl: options.tokenUrl,
    });
    this.refreshToken = options.refreshToken;
    this.baseUrl = (options.baseUrl ?? ADSENSE_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 1000);
    this.skip = new Set(options.skipMetricGroups ?? []);
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private get config(): AdsenseConfig {
    if (!this.options.config)
      throw new PragnaticsError("AdSense client has no account to report on");
    return this.options.config;
  }

  /** One GET with a fresh access token; a 401 renews the token once. */
  private async get(path: string, query: URLSearchParams, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.token(signal);
      try {
        return await requestJson<unknown>(`${this.baseUrl}${path}?${query}`, {
          headers: { authorization: `Bearer ${token}` },
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          signal,
          // Money stays exact text (types.ts decimal).
          exactNumbers: true,
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401 && attempt === 0) {
          this.auth.reset();
          continue;
        }
        throw redact(adsenseError(error), token, this.refreshToken);
      }
    }
  }

  /** The AdSense accounts the signed-in Google account can read. */
  async accounts(signal?: AbortSignal): Promise<AdsenseAccount[]> {
    const out: AdsenseAccount[] = [];
    let pageToken = "";
    do {
      const q = new URLSearchParams({ pageSize: "10000" });
      if (pageToken) q.set("pageToken", pageToken);
      const answer = (await this.get("/accounts", q, signal)) as {
        accounts?: unknown;
        nextPageToken?: unknown;
      };
      for (const a of Array.isArray(answer.accounts) ? answer.accounts : []) {
        const row = a as Record<string, unknown>;
        const id = String(row.name ?? "").replace(/^accounts\//, "");
        if (!/^pub-\d+$/.test(id)) continue;
        out.push({
          id,
          name: typeof row.displayName === "string" ? row.displayName : null,
          timeZone:
            typeof (row.timeZone as { id?: unknown })?.id === "string"
              ? ((row.timeZone as { id: string }).id ?? null)
              : null,
          state: typeof row.state === "string" ? row.state : null,
        });
      }
      pageToken = typeof answer.nextPageToken === "string" ? answer.nextPageToken : "";
    } while (pageToken);
    return out;
  }

  /** The sites of one account: reportingDimensionId and domain. */
  async accountSites(accountId: string, signal?: AbortSignal) {
    const out: { siteId: string; domain: string; state: string | null }[] = [];
    let pageToken = "";
    do {
      const q = new URLSearchParams({ pageSize: "10000" });
      if (pageToken) q.set("pageToken", pageToken);
      const answer = (await this.get(`/accounts/${accountId}/sites`, q, signal)) as {
        sites?: unknown;
        nextPageToken?: unknown;
      };
      for (const s of Array.isArray(answer.sites) ? answer.sites : []) {
        const row = s as Record<string, unknown>;
        if (typeof row.reportingDimensionId !== "string" || typeof row.domain !== "string")
          continue;
        out.push({
          siteId: row.reportingDimensionId,
          domain: row.domain,
          state: typeof row.state === "string" ? row.state : null,
        });
      }
      pageToken = typeof answer.nextPageToken === "string" ? answer.nextPageToken : "";
    } while (pageToken);
    return out;
  }

  /**
   * For the owner to pick from: each account as a whole (`pub-…`), then each
   * of its sites (`pub-…/siteId`), whose reports are cut to that site.
   */
  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    const out: AdSite[] = [];
    for (const account of await this.accounts(signal)) {
      out.push({ id: account.id, name: account.name, domain: null, timeZone: account.timeZone });
      for (const site of await this.accountSites(account.id, signal))
        out.push({
          id: `${account.id}/${site.siteId}`,
          name: account.name,
          domain: site.domain,
          timeZone: account.timeZone,
        });
    }
    return out;
  }

  /**
   * One report with every catalog group not refused before: rows as
   * {header name: cell value}, whether rows were cut, and what became of the
   * groups (withMetricGroups: one request, or the base four and each group
   * on its own when Google refuses them together).
   */
  async report(
    scope: Scope,
    dimensions: string[],
    from: string,
    to: string,
    limit: number,
    signal?: AbortSignal,
  ) {
    const outcome = newOutcome();
    const wanted = this.metricGroups.filter((g) => g.startsWith(`${scope}:`) && !this.skip.has(g));
    const keyOf = (r: Record<string, unknown>) => `${r.DATE}\u0000${r.PAGE_URL ?? ""}`;
    const report = await withMetricGroups(
      wanted,
      (groups) => this.reportWith(groups, dimensions, from, to, limit, signal),
      (into, got, group) => {
        const rows = new Map(got.rows.map((r) => [keyOf(r), r]));
        const fields = ADSENSE_GROUPS[group.slice(scope.length + 1)] ?? [];
        for (const r of into.rows) {
          const g = rows.get(keyOf(r));
          if (g) for (const f of fields) r[f.field] = g[f.field] ?? null;
        }
      },
      outcome,
      signal,
    );
    for (const g of outcome.unsupported) this.skip.add(g);
    // Fields of groups not in the answer are absent from its rows, so never read as 0.
    return { ...report, metrics: outcomeOf(outcome) };
  }

  private async reportWith(
    groups: readonly string[],
    dimensions: string[],
    from: string,
    to: string,
    limit: number,
    signal?: AbortSignal,
  ) {
    const c = this.config;
    const q = new URLSearchParams();
    for (const d of dimensions) q.append("dimensions", d);
    for (const m of METRICS) q.append("metrics", m);
    for (const g of groups)
      for (const m of ADSENSE_GROUPS[g.replace(/^\w+:/, "")] ?? []) q.append("metrics", m.field);
    if (c.siteId) q.append("filters", `OWNED_SITE_ID==${filterValue(c.siteId)}`);
    const [fy, fm, fd] = from.split("-").map(Number);
    const [ty, tm, td] = to.split("-").map(Number);
    q.set("dateRange", "CUSTOM");
    q.set("startDate.year", String(fy));
    q.set("startDate.month", String(fm));
    q.set("startDate.day", String(fd));
    q.set("endDate.year", String(ty));
    q.set("endDate.month", String(tm));
    q.set("endDate.day", String(td));
    q.set("limit", String(Math.min(ADSENSE_MAX_ROWS, Math.max(1, limit))));
    if (dimensions.includes("PAGE_URL")) q.append("orderBy", "-ESTIMATED_EARNINGS");
    const answer = await this.get(`/accounts/${c.accountId}/reports:generate`, q, signal);
    return readReport(answer);
  }

  async days(from: string, to: string, signal?: AbortSignal) {
    const report = await this.report("days", ["DATE"], from, to, ADSENSE_MAX_ROWS, signal);
    const rows: AdDay[] = [];
    const rejected: AdReject[] = [];
    for (const r of report.rows) {
      const day = toDay(r, report.currency, rejected);
      if ("reason" in day) rejected.push(day);
      else rows.push(day);
    }
    return { rows, rejected, metrics: report.metrics };
  }

  async pages(date: string, maxRows: number, signal?: AbortSignal) {
    const report = await this.report("pages", ["DATE", "PAGE_URL"], date, date, maxRows, signal);
    const rows: AdPage[] = [];
    const rejected: AdReject[] = [];
    for (const r of report.rows) {
      const day = toDay(r, report.currency, rejected);
      const page = r.PAGE_URL;
      if ("reason" in day) rejected.push(day);
      else if (typeof page !== "string" || !page)
        rejected.push({ sourceId: `adsense:page:${date}`, reason: "no PAGE_URL", raw: r });
      else rows.push({ ...day, page });
    }
    return {
      rows,
      rejected,
      capped: report.matched > report.rows.length,
      metrics: report.metrics,
    };
  }
}

/** Reads a ReportResult into rows keyed by header name. */
export function readReport(answer: unknown) {
  const a = answer as { headers?: unknown; rows?: unknown; totalMatchedRows?: unknown };
  if (!Array.isArray(a?.headers)) throw new ServiceFormatError("AdSense answered without headers");
  const headers = a.headers.map((h) => h as { name?: unknown; currencyCode?: unknown });
  const names = headers.map((h) => String(h.name ?? ""));
  const currency =
    headers.map((h) => currencyOf(h.currencyCode)).find((c) => c !== undefined) ?? null;
  const rows = (Array.isArray(a.rows) ? a.rows : []).map((row) => {
    const cells = (row as { cells?: unknown }).cells;
    const out: Record<string, unknown> = {};
    if (Array.isArray(cells))
      names.forEach((name, i) => {
        out[name] = (cells[i] as { value?: unknown } | undefined)?.value ?? null;
      });
    return out;
  });
  const matched = Number(a.totalMatchedRows ?? rows.length);
  return { rows, currency, matched: Number.isFinite(matched) ? matched : rows.length };
}

/** A report row as a day; a metric that is not readable is left out (and set aside in `rejected`). */
function toDay(
  r: Record<string, unknown>,
  currency: string | null,
  rejected: AdReject[],
): AdDay | AdReject {
  const date = dayOf(r.DATE);
  const revenue = decimal(r.ESTIMATED_EARNINGS);
  const impressions = count(r.IMPRESSIONS);
  const clicks = count(r.CLICKS);
  const pageviews = count(r.PAGE_VIEWS);
  const invalid: string[] = [];
  const metrics = readMetrics(r, ADSENSE_METRICS, invalid);
  if (!date) return { sourceId: "adsense:row", reason: "no DATE", raw: r };
  if (!currency)
    return { sourceId: `adsense:${date}`, reason: "no currency in the headers", raw: r };
  if (
    revenue === undefined ||
    impressions === undefined ||
    clicks === undefined ||
    pageviews === undefined
  )
    return { sourceId: `adsense:${date}`, reason: "a number is not readable", raw: r };
  if (invalid.length)
    rejected.push(metricReject(`adsense:${date}${r.PAGE_URL ? `:${r.PAGE_URL}` : ""}`, invalid, r));
  return { date, currency, revenue, impressions, clicks, pageviews, metrics };
}

/**
 * Google's error answer as one line, with its status and fixed reason code
 * (PERMISSION_DENIED, RESOURCE_EXHAUSTED), never its message text. A quota
 * answer is HTTP 429, so the sync pauses instead of failing.
 */
export function adsenseError(error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let status = "";
  try {
    const parsed = JSON.parse(body) as { error?: { status?: unknown } };
    if (typeof parsed.error?.status === "string" && /^[A-Z_]{3,40}$/.test(parsed.error.status))
      status = parsed.error.status;
  } catch {}
  const quota = status === "RESOURCE_EXHAUSTED";
  return new HttpError(
    `AdSense failed: HTTP ${error.status}${status ? ` ${status}` : ""}`,
    quota ? 429 : error.status,
    error.retryAfter,
  );
}
