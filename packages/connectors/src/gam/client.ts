// Google Ad Manager API (REST, v1, still Beta), read-only.
// For ad networks that run inside the publisher's own Ad Manager network
// (SHE Media, and others that work through the publisher's own Ad Manager).
// Checked on Google's docs and the API's discovery document (revision
// 20261203, read 2026-12-04):
// https://admanager.googleapis.com/$discovery/rest?version=v1,
// https://developers.google.com/ad-manager/api/reports,
// https://developers.google.com/ad-manager/api/authentication,
// https://developers.google.com/ad-manager/api/versioning,
// https://developers.google.com/ad-manager/api/migration/report_reference
// - Auth: a Google service account, added in Ad Manager as a user (Admin →
//   Global settings → Network settings: "API access" on, then "Add a service
//   account user") with a role that can run reports. Scope
//   https://www.googleapis.com/auth/admanager: making and changing a report
//   needs it (admanager.readonly only reads).
// - GET /v1/networks: {networks: [{name, networkCode, displayName,
//   currencyCode (ISO 4217), timeZone (IANA), …}], nextPageToken}.
// - A report must be saved before it runs, and the API has no delete. So
//   each connector keeps one hidden report in the network ("visibility:
//   HIDDEN", not shown in Ad Manager), found by its display name, and changes
//   its dates (PATCH ?updateMask=reportDefinition) before each run. The name
//   ends with a hash of the connector's ID (random per connector, so per
//   installation too): two connectors, or two Pragnatics installations, on
//   one network never change each other's report. Within one installation the
//   sync and setup take turns with it (`lockReport`, a database lock), and
//   the dates of a finished run are checked against the asked days.
//   POST /v1/networks/{code}/reports (Report {displayName, visibility,
//   reportDefinition {dimensions, metrics, dateRange {fixed {startDate,
//   endDate}} (both included), reportType: HISTORICAL, timeZoneSource:
//   PUBLISHER, currencyCode}}); POST /v1/{report}:run → Operation {name,
//   done, response {reportResult}, error {code, message}}, where code is a
//   google.rpc.Code (7 PERMISSION_DENIED, 8 RESOURCE_EXHAUSTED, 16
//   UNAUTHENTICATED, …); GET /v1/{operation} (Google: poll
//   every 5 seconds, then back off); GET /v1/{reportResult}:fetchRows
//   ?pageSize (at most 10,000)&pageToken → {rows: [{dimensionValues:
//   [Value], metricValueGroups: [{primaryValues: [Value]}]}], dateRanges
//   (first page only), totalRowCount, nextPageToken}. Value is one of
//   intValue (int64 as text), doubleValue, stringValue, ….
// - Metrics: REVENUE, "Total revenue": "Total amount of CPM, CPC, and CPD
//   revenue based on the number of units served by the Google Ad Manager
//   server, AdSense, Ad Exchange, and third-party Mediation networks" (data
//   format MONEY, the network's currency); IMPRESSIONS ("Total
//   impressions"); CLICKS ("Total clicks"). The catalog's (GAM_GROUPS, all
//   "Total" metrics of the HISTORICAL report type, whole network), in groups:
//   core (AD_REQUESTS, RESPONSES_SERVED kept as matched ad requests,
//   UNMATCHED_AD_REQUESTS, UNFILLED_IMPRESSIONS, CODE_SERVED_COUNT,
//   ACTIVE_VIEW_ELIGIBLE_, _MEASURABLE_ and _VIEWABLE_IMPRESSIONS,
//   ACTIVE_VIEW_REVENUE and REVENUE_WITHOUT_CPD (MONEY),
//   ACTIVE_VIEW_AVERAGE_VIEWABLE_TIME (seconds)); bids (BIDS,
//   BID_AVERAGE_CPM); activeview (ACTIVE_VIEW_NON_MEASURABLE_ and
//   _NON_VIEWABLE_IMPRESSIONS, ACTIVE_VIEW_PLUS_MEASURABLE_COUNT); delivery
//   (AVERAGE_ECPM_WITHOUT_CPD, BEGIN_TO_RENDER_IMPRESSIONS,
//   IMPRESSIONS_WITH_COMPANION, DROPOFF_RATE, MUTED_IMPRESSIONS,
//   MUTE_ELIGIBLE_IMPRESSIONS, OPPORTUNITIES, UNLOADED_IMPRESSIONS_DUE_TO_CPU
//   and _NETWORK); video (the VIDEO_VIEWERSHIP_ totals and rates,
//   VIDEO_INTERACTION_ totals and average rate, and Active View audio:
//   ACTIVE_VIEW_AUDIBLE_IMPRESSIONS, _AUDIO_ENABLED_ and _AUDIO_MEASURABLE_
//   IMPRESSIONS, _IMPRESSIONS_AUDIBLE_AND_VISIBLIE_AT_COMPLETION and the
//   _PERCENT ones); ga, from Google Analytics (SESSIONS, AD_VIEWERS,
//   AD_EXPOSURE_SECONDS, AD_UNIT_EXPOSURE_SECONDS, GOOGLE_ANALYTICS_VIEWS,
//   _IMPRESSIONS, _CLICKS, _REVENUE, _VIEWS_PER_USER): Google sends 0 without
//   a link, so a ga metric that is 0 on every day of a read is left out
//   (absent, not 0). PERCENT values are kept as Google sends them (unit
//   "unknown": Google does not give the scale). Rates Google works out from
//   counts (AVERAGE_ECPM, CTR, FILL_RATE = impressions ÷ ad requests, the
//   Active View rates and the three _DISTRIBUTION shares of eligible
//   impressions, CTR_WITH_COMPANION, VIDEO_VIEWERSHIP_COMPLETION_RATE,
//   GOOGLE_ANALYTICS_CTR and _ECPM) are worked out by Pragnatics from the
//   same counts. Not read: the per-code VIDEO_ERROR_*_COUNT (a breakdown of
//   the total error count), VIDEO_VIEWERSHIP_VIDEO_LENGTH (a creative's
//   length, not a total), metrics per demand channel (AD_SERVER_, ADSENSE_,
//   AD_EXCHANGE_…), and other report types (real-time video, off-property,
//   pods and server-side unwrapping families are not read). Each report asks
//   every group at once; when Google refuses that (HTTP 400), it runs the
//   base three alone and each group on its own, so a group Google refuses is
//   left out and recorded, never the others.
// - Time zone: timeZoneSource PUBLISHER, "the publisher's time zone in
//   network settings" (the default). Currency: currencyCode, the network's.
// - No page rows: Ad Manager's URL dimension only counts "URLs that have been
//   defined under Inventory", only for Ad Exchange and Open Bidding, and
//   counts subdomains twice (support.google.com/admanager/table/7531695), so
//   it is not revenue per page.
// NOT CONFIRMED (not on Google's pages): how a MONEY value arrives (Pragnatics
// reads doubleValue in currency units; a revenue in any other form sets the
// row aside, never a guessed number), how a DATE value arrives (a stringValue
// or intValue, YYYY-MM-DD or YYYYMMDD, are read), the REST API's rate limits
// (Pragnatics paces one call a second) and how far back reports go.

import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type AdStoredKey, PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdMetricField,
  type AdNetworkInfo,
  type AdReject,
  type AdSite,
  count,
  currencyOf,
  decimal,
  metricReject,
  newOutcome,
  outcomeOf,
  pageLimitOf,
  type ReportLock,
  readMetrics,
  redact,
  secretField,
  withMetricGroups,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { GoogleAuth, parseServiceAccount, type ServiceAccountKey } from "../google/auth.ts";
import { HttpError, requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";

export const GAM_API = "https://admanager.googleapis.com/v1";
export const GAM_SCOPES = ["https://www.googleapis.com/auth/admanager"] as const;
/** Google's most rows per fetchRows page. */
const GAM_PAGE_ROWS = 10_000;
/** The start of the hidden report each connector reuses for day totals. */
export const GAM_REPORT_NAME = "Pragnatics: revenue per day";

/**
 * The display name of one connector's hidden report: GAM_REPORT_NAME and a
 * hash of `reportKey` (the connector's ID), never the ID itself.
 */
export const gamReportName = (reportKey: string) =>
  `${GAM_REPORT_NAME} ${createHash("sha256").update(reportKey).digest("hex").slice(0, 16)}`;
const METRICS = ["REVENUE", "IMPRESSIONS", "CLICKS"] as const;

const count_ = (key: AdStoredKey, field: string): AdMetricField => ({ key, field, kind: "count" });
const dec = (key: AdStoredKey, field: string): AdMetricField => ({ key, field, kind: "decimal" });

/** The catalog metrics asked after the base three, by group and Google's metric name. */
export const GAM_GROUPS: Record<string, readonly AdMetricField[]> = {
  core: [
    count_("ad_requests", "AD_REQUESTS"),
    count_("matched_ad_requests", "RESPONSES_SERVED"),
    count_("unmatched_ad_requests", "UNMATCHED_AD_REQUESTS"),
    count_("unfilled_impressions", "UNFILLED_IMPRESSIONS"),
    count_("code_served", "CODE_SERVED_COUNT"),
    count_("eligible_impressions", "ACTIVE_VIEW_ELIGIBLE_IMPRESSIONS"),
    count_("measurable_impressions", "ACTIVE_VIEW_MEASURABLE_IMPRESSIONS"),
    count_("viewable_impressions", "ACTIVE_VIEW_VIEWABLE_IMPRESSIONS"),
    dec("viewable_revenue", "ACTIVE_VIEW_REVENUE"),
    dec("revenue_without_cpd", "REVENUE_WITHOUT_CPD"),
    dec("active_view_time", "ACTIVE_VIEW_AVERAGE_VIEWABLE_TIME"),
  ],
  bids: [count_("bids", "BIDS"), dec("bid_average_cpm", "BID_AVERAGE_CPM")],
  activeview: [
    count_("non_measurable_impressions", "ACTIVE_VIEW_NON_MEASURABLE_IMPRESSIONS"),
    count_("non_viewable_impressions", "ACTIVE_VIEW_NON_VIEWABLE_IMPRESSIONS"),
    count_("active_view_plus_measurable", "ACTIVE_VIEW_PLUS_MEASURABLE_COUNT"),
  ],
  delivery: [
    dec("ecpm_without_cpd", "AVERAGE_ECPM_WITHOUT_CPD"),
    count_("begin_to_render_impressions", "BEGIN_TO_RENDER_IMPRESSIONS"),
    count_("impressions_with_companion", "IMPRESSIONS_WITH_COMPANION"),
    dec("dropoff_rate", "DROPOFF_RATE"),
    count_("muted_impressions", "MUTED_IMPRESSIONS"),
    count_("mute_eligible_impressions", "MUTE_ELIGIBLE_IMPRESSIONS"),
    count_("opportunities", "OPPORTUNITIES"),
    count_("unloaded_impressions_cpu", "UNLOADED_IMPRESSIONS_DUE_TO_CPU"),
    count_("unloaded_impressions_network", "UNLOADED_IMPRESSIONS_DUE_TO_NETWORK"),
  ],
  video: [
    count_("video_starts", "VIDEO_VIEWERSHIP_STARTS"),
    count_("video_first_quartiles", "VIDEO_VIEWERSHIP_FIRST_QUARTILES"),
    count_("video_midpoints", "VIDEO_VIEWERSHIP_MIDPOINTS"),
    count_("video_third_quartiles", "VIDEO_VIEWERSHIP_THIRD_QUARTILES"),
    count_("video_completes", "VIDEO_VIEWERSHIP_COMPLETES"),
    count_("video_engaged_views", "VIDEO_VIEWERSHIP_ENGAGED_VIEWS"),
    count_("video_auto_plays", "VIDEO_VIEWERSHIP_AUTO_PLAYS"),
    count_("video_click_to_plays", "VIDEO_VIEWERSHIP_CLICK_TO_PLAYS"),
    count_("video_skip_buttons_shown", "VIDEO_VIEWERSHIP_SKIP_BUTTONS_SHOWN"),
    count_("video_errors", "VIDEO_VIEWERSHIP_TOTAL_ERROR_COUNT"),
    dec("video_average_view_rate", "VIDEO_VIEWERSHIP_AVERAGE_VIEW_RATE"),
    dec("video_average_view_time", "VIDEO_VIEWERSHIP_AVERAGE_VIEW_TIME"),
    dec("video_view_through_rate", "VIDEO_VIEWERSHIP_VIEW_THROUGH_RATE"),
    dec("video_error_rate", "VIDEO_VIEWERSHIP_TOTAL_ERROR_RATE"),
    count_("video_collapses", "VIDEO_INTERACTION_COLLAPSES"),
    count_("video_expands", "VIDEO_INTERACTION_EXPANDS"),
    count_("video_full_screens", "VIDEO_INTERACTION_FULL_SCREENS"),
    count_("video_mutes", "VIDEO_INTERACTION_MUTES"),
    count_("video_pauses", "VIDEO_INTERACTION_PAUSES"),
    count_("video_resumes", "VIDEO_INTERACTION_RESUMES"),
    count_("video_rewinds", "VIDEO_INTERACTION_REWINDS"),
    count_("video_unmutes", "VIDEO_INTERACTION_UNMUTES"),
    count_("video_skips", "VIDEO_INTERACTION_VIDEO_SKIPS"),
    dec("video_interaction_rate", "VIDEO_INTERACTION_AVERAGE_INTERACTION_RATE"),
    count_("audible_impressions", "ACTIVE_VIEW_AUDIBLE_IMPRESSIONS"),
    count_("audio_enabled_impressions", "ACTIVE_VIEW_AUDIO_ENABLED_IMPRESSIONS"),
    count_("audio_measurable_impressions", "ACTIVE_VIEW_AUDIO_MEASURABLE_IMPRESSIONS"),
    count_(
      "audible_visible_at_completion",
      "ACTIVE_VIEW_IMPRESSIONS_AUDIBLE_AND_VISIBLIE_AT_COMPLETION",
    ),
    dec("audible_impressions_rate", "ACTIVE_VIEW_PERCENT_AUDIBLE_IMPRESSIONS"),
    dec("audible_at_start_rate", "ACTIVE_VIEW_AUDIBLE_AT_START_PERCENT"),
    dec("audible_first_quartile_rate", "ACTIVE_VIEW_AUDIBLE_THROUGH_FIRST_QUARTILE_PERCENT"),
    dec("audible_midpoint_rate", "ACTIVE_VIEW_AUDIBLE_THROUGH_MIDPOINT_PERCENT"),
    dec("audible_third_quartile_rate", "ACTIVE_VIEW_AUDIBLE_THROUGH_THIRD_QUARTILE_PERCENT"),
    dec("audible_completion_rate", "ACTIVE_VIEW_AUDIBLE_THROUGH_COMPLETION_PERCENT"),
    dec("ever_audible_rate", "ACTIVE_VIEW_EVER_AUDIBLE_PERCENT"),
    dec("ever_audible_backgrounded_rate", "ACTIVE_VIEW_EVER_AUDIBLE_BACKGROUNDED_PERCENT"),
    dec("ever_backgrounded_rate", "ACTIVE_VIEW_EVER_BACKGROUNDED_PERCENT"),
    dec("ever_muted_rate", "ACTIVE_VIEW_EVER_MUTED_PERCENT"),
  ],
  // From Google Analytics: 0 without a link (see readDays).
  ga: [
    count_("sessions", "SESSIONS"),
    count_("ad_viewers", "AD_VIEWERS"),
    dec("ad_exposure_seconds", "AD_EXPOSURE_SECONDS"),
    dec("ad_unit_exposure_seconds", "AD_UNIT_EXPOSURE_SECONDS"),
    count_("ga_views", "GOOGLE_ANALYTICS_VIEWS"),
    count_("ga_impressions", "GOOGLE_ANALYTICS_IMPRESSIONS"),
    count_("ga_clicks", "GOOGLE_ANALYTICS_CLICKS"),
    dec("ga_revenue", "GOOGLE_ANALYTICS_REVENUE"),
    dec("ga_views_per_user", "GOOGLE_ANALYTICS_VIEWS_PER_USER"),
  ],
};
/** Every catalog metric of every group. */
export const GAM_METRICS: readonly AdMetricField[] = Object.values(GAM_GROUPS).flat();
/** The fields of some groups (`days:<group>` names), in the order asked. */
const fieldsOf = (groups: readonly string[]) =>
  groups.flatMap((g) => GAM_GROUPS[g.replace(/^days:/, "")] ?? []);

export const GAM_INFO: AdNetworkInfo = {
  title: "Google Ad Manager",
  // The network's own time zone: set per connector from the network settings.
  timeZone: null,
  numbers: { impressions: true, clicks: true, pageviews: false },
  pages: false,
  metrics: true,
  historyDays: 3 * 365,
  notes: [
    "Ad Manager revenue is its Total revenue (REVENUE): ad server, AdSense, Ad Exchange and third-party mediation revenue, in the network's currency. Impressions and clicks are its totals.",
    "Ad Manager days are in the network's time zone (its network settings).",
    "Ad Manager gives no revenue per page through its API (its URL dimension covers only Ad Exchange and Open Bidding for URLs set up under Inventory), so there are no page rows.",
  ],
};

/** Settings of an Ad Manager connector (`connectors.config`). The service account key is the secret. */
export interface GamConfig {
  networkCode: string;
  /** The network's display name, for labels. */
  domain: string | null;
  /** The network's time zone (its settings), the zone of its days. */
  timeZone: string;
  pageLimit: number;
}

export function gamConfig(config: Record<string, unknown>): GamConfig {
  const networkCode = String(config.networkCode ?? "").trim();
  if (!/^\d{1,20}$/.test(networkCode))
    throw new PragnaticsError(
      "A Google Ad Manager connector needs networkCode, the network's number",
    );
  const timeZone = typeof config.timeZone === "string" && config.timeZone ? config.timeZone : "UTC";
  return {
    networkCode,
    domain: typeof config.domain === "string" ? config.domain : null,
    timeZone,
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

/** The stored secret: `{"key": "<the service account key file's JSON>"}`. */
export const gamKey = (secret: string | null): ServiceAccountKey =>
  parseServiceAccount(secretField(secret, "key", "Google Ad Manager"));

export interface GamNetwork {
  code: string;
  name: string | null;
  currency: string | null;
  timeZone: string | null;
}

export interface GamClientOptions {
  key: ServiceAccountKey;
  networkCode?: string;
  baseUrl?: string;
  tokenUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
  /** First wait while a report runs (Google: 5 seconds), doubled up to a minute. */
  pollMs?: number;
  /** Longest wait for one report. Default 10 minutes. */
  runLimitMs?: number;
  /** The connector's ID: its hidden report is named after it (`gamReportName`). Needed for days. */
  reportKey?: string;
  /** Lets one caller at a time change and run the report (sync and setup share it). */
  lockReport?: ReportLock;
  /** Groups Google refused for this connector (`days:video`, …): not asked. */
  skipMetricGroups?: readonly string[];
}

type Value = Record<string, unknown> | null | undefined;

const ymd = (day: string) => {
  const [year, month, d] = day.split("-").map(Number);
  return { year, month, day: d };
};

export class GamClient implements AdClient {
  readonly type = "gam" as const;
  readonly auth: GoogleAuth;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private network: Promise<GamNetwork> | null = null;
  private report: Promise<string> | null = null;
  /** Groups not asked: refused before (the sync's list) or in this client's life. */
  private readonly skip: Set<string>;
  readonly metricGroups = Object.keys(GAM_GROUPS).map((g) => `days:${g}`);
  requests = 0;

  constructor(private readonly options: GamClientOptions) {
    this.auth = new GoogleAuth(options.key, GAM_SCOPES, { tokenUrl: options.tokenUrl });
    this.baseUrl = (options.baseUrl ?? GAM_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 1000);
    this.skip = new Set(options.skipMetricGroups ?? []);
  }

  /** The service account's email: what the owner adds as a user in Ad Manager. */
  get email() {
    return this.auth.email;
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private get code() {
    if (!this.options.networkCode) throw new PragnaticsError("Ad Manager client has no network");
    return this.options.networkCode;
  }

  /** One call with a fresh access token; a 401 renews the token once. */
  private async call(
    method: "GET" | "POST" | "PATCH",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.token(signal);
      try {
        return await requestJson<unknown>(`${this.baseUrl}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
          body,
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          signal,
          // Money stays exact text (types.ts decimal).
          exactNumbers: true,
          // A changed or made report is not asked twice.
          retries: method === "GET" ? 3 : 0,
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 401 && attempt === 0) {
          this.auth.reset();
          continue;
        }
        throw redact(gamError(error), token);
      }
    }
  }

  /** The Ad Manager networks the service account is a user of. */
  async networks(signal?: AbortSignal): Promise<GamNetwork[]> {
    const out: GamNetwork[] = [];
    let pageToken = "";
    for (let page = 0; page < 100; page++) {
      const q = new URLSearchParams({ pageSize: "1000" });
      if (pageToken) q.set("pageToken", pageToken);
      const answer = (await this.call("GET", `/networks?${q}`, undefined, signal)) as {
        networks?: unknown;
        nextPageToken?: unknown;
      };
      for (const raw of Array.isArray(answer?.networks) ? answer.networks : []) {
        const n = raw as Record<string, unknown>;
        const code =
          typeof n.networkCode === "string" || typeof n.networkCode === "number"
            ? String(n.networkCode)
            : String(n.name ?? "").replace(/^networks\//, "");
        if (!/^\d+$/.test(code)) continue;
        out.push({
          code,
          name: typeof n.displayName === "string" ? n.displayName : null,
          currency: currencyOf(n.currencyCode) ?? null,
          timeZone: typeof n.timeZone === "string" && n.timeZone ? n.timeZone : null,
        });
      }
      pageToken = typeof answer?.nextPageToken === "string" ? answer.nextPageToken : "";
      if (!pageToken) break;
    }
    return out;
  }

  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    return (await this.networks(signal)).map((n) => ({
      id: n.code,
      name: n.name,
      domain: null,
      timeZone: n.timeZone,
    }));
  }

  /** This connector's network: its currency and time zone come from its settings. */
  private settings(signal?: AbortSignal): Promise<GamNetwork> {
    this.network ??= (async () => {
      const n = (await this.call("GET", `/networks/${this.code}`, undefined, signal)) as Record<
        string,
        unknown
      >;
      const currency = currencyOf(n?.currencyCode);
      if (!currency)
        throw new ServiceFormatError(
          "Ad Manager's network settings give no currency, so Pragnatics can't tell which currency the revenue is in",
        );
      return {
        code: this.code,
        name: typeof n.displayName === "string" ? n.displayName : null,
        currency,
        timeZone: typeof n.timeZone === "string" ? n.timeZone : null,
      };
    })().catch((error: unknown) => {
      this.network = null;
      throw error;
    });
    return this.network;
  }

  /** The report's definition: the base three metrics, then `extra`'s. */
  private definition(
    from: string,
    to: string,
    currency: string,
    extra: readonly AdMetricField[] = [],
  ) {
    return {
      dimensions: ["DATE"],
      metrics: [...METRICS, ...extra.map((m) => m.field)],
      dateRange: { fixed: { startDate: ymd(from), endDate: ymd(to) } },
      reportType: "HISTORICAL",
      timeZoneSource: "PUBLISHER",
      currencyCode: currency,
    };
  }

  /** This connector's hidden report's display name. */
  get reportDisplayName() {
    if (!this.options.reportKey) throw new PragnaticsError("Ad Manager client has no report key");
    return gamReportName(this.options.reportKey);
  }

  /** This connector's hidden report (found by name), or a new one. */
  private reportName(currency: string, signal?: AbortSignal): Promise<string> {
    const displayName = this.reportDisplayName;
    this.report ??= (async () => {
      let pageToken = "";
      for (let page = 0; page < 20; page++) {
        const q = new URLSearchParams({ pageSize: "1000" });
        if (pageToken) q.set("pageToken", pageToken);
        const answer = (await this.call(
          "GET",
          `/networks/${this.code}/reports?${q}`,
          undefined,
          signal,
        )) as { reports?: unknown; nextPageToken?: unknown };
        for (const raw of Array.isArray(answer?.reports) ? answer.reports : []) {
          const r = raw as { name?: unknown; displayName?: unknown };
          if (r.displayName === displayName && typeof r.name === "string") return r.name;
        }
        pageToken = typeof answer?.nextPageToken === "string" ? answer.nextPageToken : "";
        if (!pageToken) break;
      }
      const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      const made = (await this.call(
        "POST",
        `/networks/${this.code}/reports`,
        {
          displayName,
          visibility: "HIDDEN",
          // The base three: each run sets the full definition first (runLocked).
          reportDefinition: this.definition(yesterday, yesterday, currency),
        },
        signal,
      )) as { name?: unknown };
      if (typeof made?.name !== "string")
        throw new ServiceFormatError("Ad Manager made a report without a name");
      return made.name;
    })().catch((error: unknown) => {
      this.report = null;
      throw error;
    });
    return this.report;
  }

  /**
   * Runs the report for from..to and waits for its result's name. Finding or
   * making the report, changing its dates and running it happen under the
   * report's lock, so no other caller in this installation changes it
   * meanwhile.
   */
  private run(
    name: string,
    from: string,
    to: string,
    currency: string,
    extra: readonly AdMetricField[],
    signal?: AbortSignal,
  ) {
    const lock: ReportLock = this.options.lockReport ?? ((_name, run) => run());
    return lock(name, () => this.runLocked(from, to, currency, extra, signal));
  }

  private async runLocked(
    from: string,
    to: string,
    currency: string,
    extra: readonly AdMetricField[],
    signal?: AbortSignal,
  ) {
    const report = await this.reportName(currency, signal);
    // A metric this network's report can't take is refused here (HTTP 400):
    // days() then asks the base three and each group on its own.
    await this.call(
      "PATCH",
      `/${report}?updateMask=reportDefinition`,
      { reportDefinition: this.definition(from, to, currency, extra) },
      signal,
    );
    let op = (await this.call("POST", `/${report}:run`, {}, signal)) as Record<string, unknown>;
    const started = Date.now();
    let wait = this.options.pollMs ?? 5000;
    while (op?.done !== true) {
      if (typeof op?.name !== "string")
        throw new ServiceFormatError("Ad Manager answered a report run without an operation");
      if (Date.now() - started > (this.options.runLimitMs ?? 10 * 60_000))
        // Still running: a pause, the next run asks again.
        throw new HttpError("Ad Manager report run is still running: HTTP 503", 503, 60_000);
      await sleep(wait, undefined, { signal });
      wait = Math.min(60_000, wait * 2);
      op = (await this.call("GET", `/${op.name}`, undefined, signal)) as Record<string, unknown>;
    }
    if (op.error) throw gamOperationError(op.error);
    const result = (op.response as { reportResult?: unknown } | undefined)?.reportResult;
    if (typeof result !== "string")
      throw new ServiceFormatError("Ad Manager's finished report run has no result");
    return result;
  }

  async days(from: string, to: string, signal?: AbortSignal) {
    // No call at all without the connector's report.
    const name = this.reportDisplayName;
    const { currency } = await this.settings(signal);
    const outcome = newOutcome();
    const wanted = this.metricGroups.filter((g) => !this.skip.has(g));
    const got = await withMetricGroups(
      wanted,
      (groups) => this.readDays(name, from, to, currency as string, groups, signal),
      (into, part, group) => {
        const keys = fieldsOf([group]).map((f) => f.key);
        const byDay = new Map(part.rows.map((r) => [r.date, r]));
        for (const r of into.rows) {
          const g = byDay.get(r.date);
          const metrics = r.metrics ?? {};
          for (const k of keys) if (g?.metrics?.[k] !== undefined) metrics[k] = g.metrics[k];
          r.metrics = metrics;
        }
        into.rejected.push(...part.rejected.filter((x) => x.sourceId.endsWith(":metrics")));
      },
      outcome,
      signal,
    );
    for (const g of outcome.unsupported) this.skip.add(g);
    // Google sends 0 for Google Analytics metrics without a link: one that is
    // 0 on every day read is absent (never a real-looking 0).
    for (const f of GAM_GROUPS.ga ?? [])
      if (!got.rows.some((r) => Number(r.metrics?.[f.key] ?? 0) !== 0))
        for (const r of got.rows) delete r.metrics?.[f.key];
    return { ...got, metrics: outcomeOf(outcome) };
  }

  /** One run of the report with the base three and `groups`, read into days. */
  private async readDays(
    name: string,
    from: string,
    to: string,
    currency: string,
    groups: readonly string[],
    signal?: AbortSignal,
  ) {
    const extra = fieldsOf(groups);
    const result = await this.run(name, from, to, currency, extra, signal);
    const rows: AdDay[] = [];
    const rejected: AdReject[] = [];
    let pageToken = "";
    for (let page = 0; page < 1000; page++) {
      const q = new URLSearchParams({ pageSize: String(GAM_PAGE_ROWS) });
      if (pageToken) q.set("pageToken", pageToken);
      const answer = (await this.call(
        "GET",
        `/${result}:fetchRows?${q}`,
        undefined,
        signal,
      )) as Record<string, unknown>;
      // Another run changed the report's dates meanwhile: never kept as these days.
      if (page === 0) checkDates(answer?.dateRanges, from, to);
      for (const raw of Array.isArray(answer?.rows) ? answer.rows : []) {
        const day = readRow(raw, currency, extra, rejected);
        if ("reason" in day) rejected.push(day);
        else if (day.date >= from && day.date <= to) rows.push(day);
      }
      pageToken = typeof answer?.nextPageToken === "string" ? answer.nextPageToken : "";
      if (!pageToken) break;
    }
    return { rows, rejected };
  }

  /** Ad Manager gives no revenue per page (see the top of this file). */
  async pages() {
    return { rows: [], rejected: [], capped: false, unavailable: true };
  }
}

/** A DATE value: stringValue or intValue, as YYYY-MM-DD or YYYYMMDD. */
export function gamDay(value: Value): string | undefined {
  const raw = value?.stringValue ?? value?.intValue;
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string") return undefined;
  const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(text.trim());
  if (!m) return undefined;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  return new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day ? day : undefined;
}

/** The first page's dateRanges must be the asked days (or absent). */
function checkDates(ranges: unknown, from: string, to: string) {
  if (!Array.isArray(ranges) || !ranges.length) return;
  const r = ranges[0] as { startDate?: Record<string, unknown>; endDate?: Record<string, unknown> };
  const day = (d: Record<string, unknown> | undefined) =>
    d ? `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}` : null;
  const start = day(r.startDate);
  const end = day(r.endDate);
  if ((start && start !== from) || (end && end !== to))
    throw new PragnaticsError(
      "Ad Manager's report changed while it ran (another check?): its days will be read again",
    );
}

/** One fetchRows row (DATE; REVENUE, IMPRESSIONS, CLICKS, then `extra`) as a day. */
function readRow(
  raw: unknown,
  currency: string,
  extra: readonly AdMetricField[],
  rejected: AdReject[],
): AdDay | AdReject {
  const row = raw as {
    dimensionValues?: Value[];
    metricValueGroups?: { primaryValues?: Value[] }[];
  };
  const date = gamDay(row?.dimensionValues?.[0]);
  const values = row?.metricValueGroups?.[0]?.primaryValues ?? [];
  if (!date) return { sourceId: "gam:row", reason: "no DATE", raw };
  // MONEY: doubleValue in currency units (not confirmed by Google; see the top).
  const money = values[0]?.doubleValue;
  const revenue = money === undefined ? undefined : decimal(money);
  const impressions = count(values[1]?.intValue ?? values[1]?.doubleValue);
  const clicks = count(values[2]?.intValue ?? values[2]?.doubleValue);
  if (revenue === undefined || revenue === null)
    return { sourceId: `gam:${date}`, reason: "REVENUE is not a doubleValue", raw };
  // The catalog's values follow the base three, in the order asked.
  const named: Record<string, unknown> = {};
  extra.forEach((m, i) => {
    const v = values[METRICS.length + i];
    named[m.field] = m.kind === "count" ? (v?.intValue ?? v?.doubleValue) : v?.doubleValue;
  });
  const invalid: string[] = [];
  const metrics = readMetrics(named, extra, invalid);
  if (impressions === undefined || clicks === undefined)
    return { sourceId: `gam:${date}`, reason: "a number is not readable", raw };
  if (invalid.length) rejected.push(metricReject(`gam:${date}`, invalid, raw));
  return { date, currency, revenue, impressions, clicks, pageviews: null, metrics };
}

/** google.rpc.Code names, for messages (never Google's own message text). */
const RPC_CODES: Record<number, string> = {
  1: "CANCELLED",
  2: "UNKNOWN",
  3: "INVALID_ARGUMENT",
  4: "DEADLINE_EXCEEDED",
  5: "NOT_FOUND",
  6: "ALREADY_EXISTS",
  7: "PERMISSION_DENIED",
  8: "RESOURCE_EXHAUSTED",
  9: "FAILED_PRECONDITION",
  10: "ABORTED",
  11: "OUT_OF_RANGE",
  12: "UNIMPLEMENTED",
  13: "INTERNAL",
  14: "UNAVAILABLE",
  15: "DATA_LOSS",
  16: "UNAUTHENTICATED",
};

/**
 * A finished report run's `error` (a google.rpc.Status) as an error the sync
 * and setup understand, with only its code, never its message text:
 * PERMISSION_DENIED (7) and UNAUTHENTICATED (16) are a refused key (HTTP 403
 * and 401, so the next project's key is tried), RESOURCE_EXHAUSTED (8) a
 * pause (HTTP 429, as Google's quota answer), INVALID_ARGUMENT (3) a refused
 * definition (HTTP 400, as a refused PATCH), anything else a plain failure.
 */
export function gamOperationError(error: unknown): Error {
  const raw = (error as { code?: unknown } | null)?.code;
  const code = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  const name = Number.isInteger(code) ? (RPC_CODES[code] ?? `code ${code}`) : "no code";
  const message = `Google Ad Manager report run failed: ${name}`;
  if (code === 7) return new HttpError(`${message}: HTTP 403`, 403);
  if (code === 16) return new HttpError(`${message}: HTTP 401`, 401);
  if (code === 8) return new HttpError(`${message}: HTTP 429`, 429);
  // A definition Google could not run (a metric it can't take): a refusal, as a PATCH's 400.
  if (code === 3) return new HttpError(`${message}: HTTP 400`, 400);
  return new PragnaticsError(message);
}

/**
 * Google's error answer as one line, with its status and fixed reason code
 * (PERMISSION_DENIED, RESOURCE_EXHAUSTED), never its message text. A quota
 * answer is HTTP 429, so the sync pauses instead of failing.
 */
export function gamError(error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  const path = error.message.match(/^(GET|POST|PATCH) (\S+)/)?.[2];
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let status = "";
  try {
    const parsed = JSON.parse(body) as { error?: { status?: unknown } };
    if (typeof parsed.error?.status === "string" && /^[A-Z_]{3,40}$/.test(parsed.error.status))
      status = parsed.error.status;
  } catch {}
  if (!path && !status) return error;
  const quota = status === "RESOURCE_EXHAUSTED";
  return new HttpError(
    `Google Ad Manager${path ? ` ${path}` : ""} failed: HTTP ${error.status}${status ? ` ${status}` : ""}`,
    quota ? 429 : error.status,
    error.retryAfter,
  );
}
