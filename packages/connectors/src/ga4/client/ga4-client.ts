// The Ga4Client class: paced, budget-aware requests to the GA4 Data and Admin APIs.

import { setTimeout as sleep } from "node:timers/promises";
import { PragnaticsError } from "@pragnatics/core";
import { PacedGate } from "../../bing/client.ts";
import { GoogleAuth, type ServiceAccountKey } from "../../google/auth.ts";
import { HttpError, requestJson } from "../../http.ts";
import { ServiceFormatError } from "../../types.ts";
import {
  type Ga4Property,
  type Ga4PropertySummary,
  type Ga4Quota,
  type Ga4Report,
  THRESHOLDING_NOTE,
  translateAccountSummaries,
  translateMetadata,
  translateProperty,
  translateReport,
} from "../translate.ts";
import {
  BUDGET_FLOOR,
  GA4_MAX_SERVER_ERRORS,
  ga4Budget,
  ga4Error,
  HOUR_MS,
  nextHour,
  nextPacificMidnight,
} from "./quota.ts";
import {
  GA4_EARLIEST_DAY,
  GA4_REPORTS,
  GA4_ROWS_PER_CALL,
  type Ga4PageOptions,
  type Ga4Period,
  type Ga4PeriodKind,
  type Ga4ReportName,
  type Ga4ReportOptions,
  ga4Dimensions,
  ga4PeriodReport,
  type ReportSpec,
} from "./reports.ts";

export const GA4_DATA_API = "https://analyticsdata.googleapis.com";
export const GA4_ADMIN_API = "https://analyticsadmin.googleapis.com";
export const GA4_SCOPES = ["https://www.googleapis.com/auth/analytics.readonly"] as const;

export interface Ga4ClientOptions {
  key: ServiceAccountKey;
  /** The Data API address. Tests point it at a local server. */
  dataUrl?: string;
  /** The Admin API address. Tests point it at a local server. */
  adminUrl?: string;
  /** Google's token address. Tests point it at a local server. */
  tokenUrl?: string;
  /** GOOGLE_ANALYTICS_STANDARD (default) or GOOGLE_ANALYTICS_360: the token budget. */
  serviceLevel?: string;
  /** Gap between calls. Default 200 ms. */
  spacingMs?: number;
  /** Wait before trying a server error again. Default 2 s, then 4 s. */
  retryMs?: number;
  timeoutMs?: number;
  now?: () => Date;
  /**
   * Page reports also ask for the hostname, and with `query` the path with
   * its query string (ga4Dimensions). Left out: GA4_REPORTS as listed.
   */
  pages?: Ga4PageOptions;
}

export class Ga4Client {
  readonly auth: GoogleAuth;
  readonly gate: PacedGate;
  private readonly dataUrl: string;
  private readonly adminUrl: string;
  private readonly timeoutMs: number;
  private readonly retryMs: number;
  private readonly budget: ReturnType<typeof ga4Budget>;
  private readonly now: () => Date;
  private readonly pages: Ga4PageOptions | undefined;
  /** Set once a budget is at 10% or less: no calls before its reset. */
  private stop: HttpError | null = null;
  requests = 0;
  /** Tokens GA4 counted for this client's reports. */
  tokensUsed = 0;
  serverErrors = 0;
  /** The latest quota GA4 reported. */
  quota: Ga4Quota | null = null;

  constructor(options: Ga4ClientOptions) {
    this.dataUrl = (options.dataUrl ?? GA4_DATA_API).replace(/\/+$/, "");
    this.adminUrl = (options.adminUrl ?? GA4_ADMIN_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.retryMs = options.retryMs ?? 2000;
    this.gate = new PacedGate(options.spacingMs ?? 200);
    this.budget = ga4Budget(options.serviceLevel ?? "GOOGLE_ANALYTICS_STANDARD");
    this.now = options.now ?? (() => new Date());
    this.pages = options.pages;
    this.auth = new GoogleAuth(options.key, GA4_SCOPES, {
      ...(options.tokenUrl ? { tokenUrl: options.tokenUrl } : {}),
    });
  }

  /** The service account's email: what the owner adds as a Viewer of the property. */
  get email() {
    return this.auth.email;
  }

  /** Tokens GA4 says are left today for the property, after the latest answer. */
  get tokensLeftToday() {
    return this.quota?.tokensPerDay?.remaining ?? null;
  }

  /**
   * One call at a time (the gate). A 401 signs in again once; a server error
   * is tried again after a short wait, and the third one in this client's life
   * stops it with an hour's pause (HTTP 503 with retryAfter).
   */
  private async call(
    what: string,
    url: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    if (this.stop) throw this.stop;
    let signedInAgain = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.token(signal);
      // Paced here, not through requestJson's cooldown: a server error must
      // not add its 60-second wait on top of Pragnatics' own retry rules.
      const release = await this.gate.acquire(signal);
      try {
        return await requestJson<unknown>(url, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}` },
          body,
          timeoutMs: this.timeoutMs,
          retries: 0,
          onRequest: () => this.requests++,
          signal,
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401 && !signedInAgain) {
          signedInAgain = true;
          this.auth.reset();
          continue;
        }
        if (error instanceof HttpError && error.status >= 500) {
          this.serverErrors++;
          if (this.serverErrors >= GA4_MAX_SERVER_ERRORS) {
            this.stop = new HttpError(
              `GA4 ${what} failed: HTTP ${error.status}, the ${this.serverErrors}th server error in this run. Pragnatics waits an hour before asking again (GA4 blocks the project after 10 server errors an hour).`,
              503,
              HOUR_MS,
            );
            throw this.stop;
          }
          await sleep(this.retryMs * 2 ** attempt, undefined, { signal });
          continue;
        }
        // Network trouble (no answer at all): two more tries.
        if (!(error instanceof HttpError) && attempt < 2 && !signal?.aborted) {
          await sleep(this.retryMs * 2 ** attempt, undefined, { signal });
          continue;
        }
        throw ga4Error(what, error, this.now());
      } finally {
        release();
      }
    }
  }

  /** Reads the quota of an answer: refuses further calls once 10% or less is left. */
  private spend(quota: Ga4Quota | null) {
    if (!quota) return;
    this.quota = quota;
    this.tokensUsed += quota.tokensPerDay?.consumed ?? 0;
    const now = this.now();
    const low = (part: { remaining: number } | null, limit: number) =>
      part !== null && part.remaining <= limit * BUDGET_FLOOR;
    let until: Date | null = null;
    let which = "";
    if (low(quota.tokensPerDay, this.budget.day)) {
      until = nextPacificMidnight(now);
      which = "daily";
    } else if (low(quota.tokensPerHour, this.budget.hour)) {
      until = nextHour(now);
      which = "hourly";
    } else if (low(quota.tokensPerProjectPerHour, this.budget.projectHour)) {
      until = nextHour(now);
      which = "hourly (per Google project)";
    }
    if (until)
      this.stop = new HttpError(
        `GA4's ${which} token budget for this property is down to 10% or less; Pragnatics goes on after it resets (${until.toISOString()})`,
        429,
        Math.max(60_000, until.getTime() - now.getTime()),
      );
  }

  /**
   * One page of a report over [startDate, endDate] (the property's days),
   * `limit` rows from `offset`. Asks GA4 for the quota left after it.
   */
  async report(
    propertyId: string,
    name: Ga4ReportName,
    startDate: string,
    endDate: string,
    page: { offset?: number; limit?: number } = {},
    signal?: AbortSignal,
    options: Ga4ReportOptions = {},
  ): Promise<Ga4Report> {
    return this.run(propertyId, GA4_REPORTS[name], startDate, endDate, page, signal, options);
  }

  /**
   * One page of GA4's own users per ISO week or month for each value of a
   * breakdown, over [startDate, endDate] (whole weeks or months).
   */
  async periodReport(
    propertyId: string,
    kind: Ga4PeriodKind,
    period: Ga4Period,
    startDate: string,
    endDate: string,
    page: { offset?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Ga4Report> {
    return this.run(propertyId, ga4PeriodReport(kind, period), startDate, endDate, page, signal);
  }

  private async run(
    propertyId: string,
    spec: ReportSpec,
    startDate: string,
    endDate: string,
    page: { offset?: number; limit?: number },
    signal: AbortSignal | undefined,
    options: Ga4ReportOptions = {},
  ): Promise<Ga4Report> {
    spec = { ...spec, dimensions: ga4Dimensions(spec.dimensions, options.pages ?? this.pages) };
    const orderBys = spec.byMetric
      ? [
          { dimension: { dimensionName: "date" } },
          { metric: { metricName: spec.byMetric }, desc: true },
          ...spec.dimensions.slice(1).map((d) => ({ dimension: { dimensionName: d } })),
        ]
      : spec.dimensions.map((d) => ({ dimension: { dimensionName: d } }));
    const answer = await this.call(
      `runReport (${spec.dimensions.join(", ")})`,
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        dimensions: spec.dimensions.map((d) => ({ name: d })),
        metrics: spec.metrics.map((m) => ({ name: m })),
        orderBys,
        limit: page.limit ?? GA4_ROWS_PER_CALL,
        offset: page.offset ?? 0,
        ...(options.filter ? { dimensionFilter: options.filter } : {}),
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport(spec.dimensions, spec.metrics, answer);
    this.spend(report.quota);
    return report;
  }

  /**
   * GA4's own users and sessions for one date range [startDate, endDate] (the
   * property's days), with an optional dimension filter (GA4's
   * FilterExpression): one row, no dimensions. `metric` is activeUsers, or
   * totalUsers for events (as the daily breakdowns use). GA4 de-duplicates
   * users over the whole range; `sessions` counts each session with a
   * matching event once (the filter decides which events match: the range
   * question asks page_view events for page filters).
   * `incomplete` says why GA4 left data out (response metadata: sampling, an
   * "(other)" row, truncation, an empty reason), else null: then the number
   * is exact. Thresholding alone does not make the total inexact (GA4 says
   * only that the report is subject to it); with no row at all, it does (the
   * one row may have been withheld).
   */
  async rangeUsers(
    propertyId: string,
    startDate: string,
    endDate: string,
    metric: "activeUsers" | "totalUsers",
    filter: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<{
    users: number;
    sessions: number;
    quota: Ga4Quota | null;
    incomplete: string | null;
  }> {
    const answer = await this.call(
      `runReport (${metric} for a range)`,
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        metrics: [{ name: metric }, { name: "sessions" }],
        ...(filter ? { dimensionFilter: filter } : {}),
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport([], [metric, "sessions"], answer);
    this.spend(report.quota);
    if (report.rejected.length)
      throw new ServiceFormatError(
        `Google's answer to runReport (${metric} for a range) has a row Pragnatics cannot read (${report.rejected[0]?.reason}).`,
      );
    // No row: no users in the range (with the filter), when GA4 left nothing out.
    const incomplete = [...report.incomplete];
    if (report.thresholded && report.rows.length === 0) incomplete.push(THRESHOLDING_NOTE);
    return {
      users: report.rows[0]?.values[0] ?? 0,
      sessions: report.rows[0]?.values[1] ?? 0,
      quota: report.quota,
      incomplete: incomplete.join("; ") || null,
    };
  }

  /**
   * rangeUsers for up to 5 questions in one request (batchRunReports), each
   * answered on its own as rangeUsers answers it. Used for chart steps cut at
   * a project's midnight, each its own range of hours.
   */
  async batchRangeUsers(
    propertyId: string,
    asks: {
      startDate: string;
      endDate: string;
      metric: "activeUsers" | "totalUsers";
      filter: Record<string, unknown> | null;
    }[],
    signal?: AbortSignal,
  ): Promise<
    { users: number; sessions: number; incomplete: string | null }[] & { quota?: Ga4Quota | null }
  > {
    if (asks.length > 5) throw new PragnaticsError("GA4 takes at most 5 reports in one batch");
    const answer = (await this.call(
      `batchRunReports (${asks.length} ranges)`,
      `${this.dataUrl}/v1beta/properties/${propertyId}:batchRunReports`,
      {
        requests: asks.map((a) => ({
          dateRanges: [{ startDate: a.startDate, endDate: a.endDate }],
          metrics: [{ name: a.metric }, { name: "sessions" }],
          ...(a.filter ? { dimensionFilter: a.filter } : {}),
          returnPropertyQuota: true,
        })),
      },
      signal,
    )) as { reports?: unknown[] };
    const reports = Array.isArray(answer?.reports) ? answer.reports : [];
    if (reports.length !== asks.length)
      throw new ServiceFormatError(
        `Google's answer to batchRunReports has ${reports.length} reports for ${asks.length} questions.`,
      );
    let quota: Ga4Quota | null = null;
    // Each report says its own tokens: the request's are their sum.
    let consumed = 0;
    const out = reports.map((r, i) => {
      const metric = asks[i]?.metric ?? "activeUsers";
      const report = translateReport([], [metric, "sessions"], r);
      if (report.quota) {
        quota = report.quota;
        consumed += report.quota.tokensPerDay?.consumed ?? 0;
      }
      if (report.rejected.length)
        throw new ServiceFormatError(
          `Google's answer to batchRunReports has a row Pragnatics cannot read (${report.rejected[0]?.reason}).`,
        );
      const incomplete = [...report.incomplete];
      if (report.thresholded && report.rows.length === 0) incomplete.push(THRESHOLDING_NOTE);
      return {
        users: report.rows[0]?.values[0] ?? 0,
        sessions: report.rows[0]?.values[1] ?? 0,
        incomplete: incomplete.join("; ") || null,
      };
    });
    const last = quota as Ga4Quota | null;
    if (last?.tokensPerDay) quota = { ...last, tokensPerDay: { ...last.tokensPerDay, consumed } };
    this.spend(quota);
    return Object.assign(out, { quota });
  }

  /**
   * GA4's own users (de-duplicated) and sessions of each day, ISO week or
   * month in one range, with a dimension filter: one report with that time dimension
   * (`date`, `isoYearIsoWeek`, `yearMonth`). A step at the range's edge
   * counts only its days inside the range. `incomplete` says why GA4 left
   * data out (sampling, an "(other)" row, truncation, an empty reason, more
   * rows than one page): then nothing in it is exact. Else the steps with a
   * row are exact, and a step without a row had no users, unless
   * `thresholded` (GA4 may have withheld it: not 0).
   * Keys as GA4 gives them (20251115, 202547, 202511), except `date`
   * (2025-11-15).
   */
  async stepUsers(
    propertyId: string,
    startDate: string,
    endDate: string,
    dimension: "date" | "isoYearIsoWeek" | "yearMonth",
    metric: "activeUsers" | "totalUsers",
    filter: Record<string, unknown> | null,
    signal?: AbortSignal,
  ): Promise<{
    users: Map<string, number>;
    sessions: Map<string, number>;
    quota: Ga4Quota | null;
    incomplete: string | null;
    thresholded: boolean;
  }> {
    const what = `runReport (${metric} per ${dimension})`;
    const answer = await this.call(
      what,
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        dimensions: [{ name: dimension }],
        metrics: [{ name: metric }, { name: "sessions" }],
        ...(filter ? { dimensionFilter: filter } : {}),
        // Every step of the range in one page (days of 30 years fit).
        limit: 12_000,
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport([dimension], [metric, "sessions"], answer);
    this.spend(report.quota);
    if (report.rejected.length)
      throw new ServiceFormatError(
        `Google's answer to ${what} has a row Pragnatics cannot read (${report.rejected[0]?.reason}).`,
      );
    const incomplete = [...report.incomplete];
    if (report.rowCount > report.rows.length)
      incomplete.push(`GA4 gave ${report.rows.length} of ${report.rowCount} rows`);
    const users = new Map<string, number>();
    const sessions = new Map<string, number>();
    for (const r of report.rows) {
      users.set(r.keys[0] as string, r.values[0] ?? 0);
      sessions.set(r.keys[0] as string, r.values[1] ?? 0);
    }
    return {
      users,
      sessions,
      quota: report.quota,
      incomplete: incomplete.join("; ") || null,
      thresholded: report.thresholded,
    };
  }

  /** The property's first day with data, or null when it has none: one small report. */
  async firstDay(propertyId: string, today: string, signal?: AbortSignal): Promise<string | null> {
    const answer = await this.call(
      "runReport (first day)",
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate: GA4_EARLIEST_DAY, endDate: today }],
        dimensions: [{ name: "date" }],
        metrics: [{ name: "sessions" }],
        orderBys: [{ dimension: { dimensionName: "date" } }],
        limit: 1,
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport(["date"], ["sessions"], answer);
    this.spend(report.quota);
    return report.rows[0]?.keys[0] ?? null;
  }

  /** The names of every dimension and metric of the property (standard and custom). */
  async metadata(propertyId: string, signal?: AbortSignal) {
    return translateMetadata(
      await this.call(
        "getMetadata",
        `${this.dataUrl}/v1beta/properties/${propertyId}/metadata`,
        undefined,
        signal,
      ),
    );
  }

  /** The properties the key can read (Admin API; it must be turned on). */
  async properties(signal?: AbortSignal): Promise<Ga4PropertySummary[]> {
    const out: Ga4PropertySummary[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ pageSize: "200" });
      if (pageToken) query.set("pageToken", pageToken);
      const answer = translateAccountSummaries(
        await this.call(
          "accountSummaries.list",
          `${this.adminUrl}/v1beta/accountSummaries?${query}`,
          undefined,
          signal,
        ),
      );
      out.push(...answer.properties);
      pageToken = answer.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  /**
   * The most viewed page paths of [startDate, endDate], up to `limit`: to
   * suggest page rules when a site is added (are /About and /about both there?).
   */
  async pagePaths(
    propertyId: string,
    startDate: string,
    endDate: string,
    limit = 10_000,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const dimensions = ["pagePath"];
    const metrics = ["screenPageViews"];
    const answer = await this.call(
      "runReport (pagePath)",
      `${this.dataUrl}/v1beta/properties/${propertyId}:runReport`,
      {
        dateRanges: [{ startDate, endDate }],
        dimensions: [{ name: "pagePath" }],
        metrics: [{ name: "screenPageViews" }],
        orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }],
        limit,
        returnPropertyQuota: true,
      },
      signal,
    );
    const report = translateReport(dimensions, metrics, answer);
    this.spend(report.quota);
    return report.rows.map((r) => r.keys[0] ?? "").filter(Boolean);
  }

  /**
   * The hostnames of the property's web streams (each stream's default URL,
   * lowercase), in GA4's order: the site's own hostnames when it is added.
   */
  async webStreamHosts(propertyId: string, signal?: AbortSignal): Promise<string[]> {
    const answer = (await this.call(
      "dataStreams.list",
      `${this.adminUrl}/v1beta/properties/${propertyId}/dataStreams?pageSize=200`,
      undefined,
      signal,
    )) as { dataStreams?: unknown };
    const streams = Array.isArray(answer?.dataStreams) ? answer.dataStreams : [];
    const hosts: string[] = [];
    for (const raw of streams) {
      const uri = (raw as { webStreamData?: { defaultUri?: unknown } })?.webStreamData?.defaultUri;
      if (typeof uri !== "string" || !uri.trim()) continue;
      try {
        const host = new URL(/^[a-z]+:\/\//i.test(uri) ? uri : `https://${uri}`).hostname;
        if (host && !hosts.includes(host)) hosts.push(host);
      } catch {
        // Not an address: skipped.
      }
    }
    return hosts;
  }

  /**
   * The property's BigQuery links (Admin API v1alpha; works with Viewer
   * access and analytics.readonly, checked 2026-11-25). `project` is the
   * linked Google Cloud project's number.
   */
  async bigQueryLinks(propertyId: string, signal?: AbortSignal) {
    const answer = (await this.call(
      "bigQueryLinks.list",
      `${this.adminUrl}/v1alpha/properties/${propertyId}/bigQueryLinks?pageSize=200`,
      undefined,
      signal,
    )) as { bigqueryLinks?: unknown };
    const links = Array.isArray(answer?.bigqueryLinks) ? answer.bigqueryLinks : [];
    return links.flatMap((raw) => {
      const l = raw as Record<string, unknown>;
      const project = typeof l.project === "string" ? l.project.replace(/^projects\//, "") : "";
      if (!project) return [];
      return [
        {
          project,
          location: typeof l.datasetLocation === "string" ? l.datasetLocation : "US",
          dailyExportEnabled: l.dailyExportEnabled === true,
          streamingExportEnabled: l.streamingExportEnabled === true,
        },
      ];
    });
  }

  /**
   * The property's key events (Admin API): each event name and whether it
   * counts once per event or once per session.
   */
  async keyEvents(propertyId: string, signal?: AbortSignal) {
    const out: { name: string; once: "event" | "session" }[] = [];
    let pageToken: string | null = null;
    for (let page = 0; page < 20; page++) {
      const query = new URLSearchParams({ pageSize: "200" });
      if (pageToken) query.set("pageToken", pageToken);
      const answer = (await this.call(
        "keyEvents.list",
        `${this.adminUrl}/v1beta/properties/${propertyId}/keyEvents?${query}`,
        undefined,
        signal,
      )) as { keyEvents?: unknown; nextPageToken?: unknown };
      for (const raw of Array.isArray(answer?.keyEvents) ? answer.keyEvents : []) {
        const k = raw as Record<string, unknown>;
        if (typeof k.eventName === "string" && k.eventName)
          out.push({
            name: k.eventName,
            once: k.countingMethod === "ONCE_PER_SESSION" ? "session" : "event",
          });
      }
      pageToken =
        typeof answer?.nextPageToken === "string" && answer.nextPageToken
          ? answer.nextPageToken
          : null;
      if (!pageToken) break;
    }
    return out;
  }

  /** A property's time zone, currency and service level (Admin API). */
  async property(propertyId: string, signal?: AbortSignal): Promise<Ga4Property> {
    return translateProperty(
      await this.call(
        "properties.get",
        `${this.adminUrl}/v1beta/properties/${propertyId}`,
        undefined,
        signal,
      ),
    );
  }
}
