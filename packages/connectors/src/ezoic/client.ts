// Ezoic Big Data Analytics (BDA) API v2, read-only.
// Checked on Ezoic's docs (2026-12-04): https://docs.ezoic.com/docs/api/,
// https://docs.ezoic.com/docs/api/bdaservices/v1-migration/ and the public
// OpenAPI spec,
// https://api-gateway.ezoic.com/gateway/bdaservices/v2/docs/bda-services-api.yaml
// - Auth: the key from the dashboard (Settings → API,
//   pubdash.ezoic.com/settings/api), sent as the `X-API-Key` header.
// - Base https://api-gateway.ezoic.com/gateway/bdaservices/v2/ with
//   GET /domains ({domains: [{domain_id, domain_name}]}), GET /columns
//   ({columns: [{name, data_type, column_type, description, unit: {type,
//   value}, data_sets}]}; revenue's unit is {type: "currency", value: "USD"}),
//   POST /query with a JSON body: data_set ("pageview"), date_range
//   {start_date, end_date} (YYYY-MM-DD), dimensions, metrics, sort
//   [{column, direction}], limit (at most 100,000), offset, domain_id.
//   Answer: {rows: [...], total_rows}; metric values are raw JSON numbers.
//   Dimensions report_day and page (a URL column); metrics revenue,
//   pageviews, visits ("Number of visits (sessions)", kept as sessions) and
//   epmv (revenue per 1,000 visits: Pragnatics works it out as session RPM).
//   The spec's other metrics (response_time and the like) are site speed
//   and engagement, not ad numbers.
// - "All time values are in the America/Chicago timezone" (/query and
//   /date-range).
// - Errors: {error: {code, message, details}}; codes include unauthorized,
//   forbidden, rate_limit_exceeded, concurrent_request_limit.
//
// NOT CONFIRMED: the name of an ad impressions column for /query (the spec
// names `impression_count` only for /realtime). So this client never sends a
// column it has not seen in GET /columns: it reads the column list first and
// asks only for names it finds there. An answer in another shape fails with a
// clear "format changed" error, never a guessed value.

import { PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdNetworkInfo,
  type AdPage,
  type AdReject,
  type AdSite,
  count,
  currencyOf,
  dayOf,
  decimal,
  metricReject,
  networkError,
  pageLimitOf,
  readMetrics,
  redact,
  secretField,
  totalOf,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";

export const EZOIC_API = "https://api-gateway.ezoic.com/gateway/bdaservices/v2";
export const EZOIC_MAX_ROWS = 100_000;
const DATA_SET = "pageview";

export const EZOIC_INFO: AdNetworkInfo = {
  title: "Ezoic",
  // Ezoic's OpenAPI spec: "All time values are in the America/Chicago timezone."
  timeZone: "America/Chicago",
  numbers: { impressions: true, clicks: false, pageviews: true },
  pages: true,
  pagesInPageOrder: true,
  metrics: true,
  historyDays: 3 * 365,
  notes: [
    "Ezoic's days are in America/Chicago (US Central) time. Revenue is in the currency Ezoic's column list gives for it (USD in Ezoic's docs).",
    "Ezoic numbers come from its Big Data Analytics pageview data set. Pageviews, impressions and visits (sessions) are kept only when Ezoic's column list has them for this account.",
  ],
};

/** Column names Pragnatics looks for, in order. Only names found in GET /columns are sent. */
export const EZOIC_COLUMNS = {
  day: ["report_day"],
  revenue: ["revenue"],
  pageviews: ["pageviews"],
  sessions: ["visits"],
  // Not named for /query in Ezoic's spec: only sent when the column list has it.
  impressions: ["impressions", "impression_count", "ad_impressions"],
  page: ["page"],
} as const;

export interface EzoicConfig {
  domainId: string;
  domain: string | null;
  pageLimit: number;
}

export function ezoicConfig(config: Record<string, unknown>): EzoicConfig {
  const domainId = String(config.domainId ?? "").trim();
  if (!/^[\w.-]{1,100}$/.test(domainId))
    throw new PragnaticsError("An Ezoic connector needs domainId, the domain's ID (from /domains)");
  return {
    domainId,
    domain: typeof config.domain === "string" ? config.domain : null,
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

export const ezoicApiKey = (secret: string | null) => secretField(secret, "apiKey", "Ezoic");

interface Column {
  name: string;
  dataSets: string[] | null;
  /** Ezoic's ColumnUnit: {type: count|percent|currency|duration|data_size, value?}. */
  unit: { type: string; value: string | null } | null;
}

/** GET /columns: {columns: [{name, data_type, column_type, unit: {type, value}, data_sets}]}. */
export function readColumns(answer: unknown): Column[] {
  const list = (answer as Record<string, unknown> | null)?.columns;
  if (!Array.isArray(list)) throw new ServiceFormatError("Ezoic /columns answered without a list");
  return list.flatMap((raw) => {
    const r = raw as Record<string, unknown>;
    if (typeof r?.name !== "string" || !r.name) return [];
    const sets = r.data_sets;
    const unit = r.unit as { type?: unknown; value?: unknown } | null | undefined;
    return [
      {
        name: r.name,
        dataSets: Array.isArray(sets)
          ? sets.filter((s): s is string => typeof s === "string")
          : null,
        unit:
          unit && typeof unit.type === "string"
            ? { type: unit.type, value: typeof unit.value === "string" ? unit.value : null }
            : null,
      },
    ];
  });
}

/**
 * The currency of Ezoic's revenue column: its unit must be {type:
 * "currency", value: a 3-letter code}. Anything else fails clearly: revenue
 * in an unknown currency is never stored as USD.
 */
export function revenueCurrency(column: Column | undefined): string {
  const unit = column?.unit;
  const code = unit?.type === "currency" ? currencyOf(unit.value) : undefined;
  if (!code)
    throw new ServiceFormatError(
      `Ezoic's column list gives no currency for ${column?.name ?? "revenue"} (its unit is ${JSON.stringify(unit ?? null)}), so Pragnatics can't tell which currency the revenue is in`,
    );
  return code;
}

/** GET /domains: {domains: [{domain_id, domain_name}]}. */
export function readDomains(answer: unknown): AdSite[] {
  const list = (answer as Record<string, unknown> | null)?.domains;
  if (!Array.isArray(list)) throw new ServiceFormatError("Ezoic /domains answered without a list");
  return list.flatMap((raw) => {
    const r = raw as Record<string, unknown>;
    const id = r?.domain_id;
    if (typeof id !== "number" && typeof id !== "string") return [];
    const name = typeof r.domain_name === "string" ? r.domain_name : null;
    return [{ id: String(id), name, domain: name }];
  });
}

export interface EzoicClientOptions {
  apiKey: string;
  domainId?: string;
  baseUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
}

export class EzoicClient implements AdClient {
  readonly type = "ezoic" as const;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private found: Promise<{
    day: string;
    revenue: string;
    pageviews: string | null;
    impressions: string | null;
    sessions: string | null;
    page: string | null;
    currency: string;
  }> | null = null;
  requests = 0;

  constructor(private readonly options: EzoicClientOptions) {
    this.baseUrl = (options.baseUrl ?? EZOIC_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    // Ezoic limits requests running at once: one at a time, a second apart.
    this.gate = new PacedGate(options.spacingMs ?? 1000);
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    try {
      return await requestJson<unknown>(`${this.baseUrl}${path}`, {
        method,
        headers: { "x-api-key": this.options.apiKey },
        body,
        cooldown: this.gate,
        timeoutMs: this.timeoutMs,
        onRequest: () => this.requests++,
        signal,
        // Money stays exact text (types.ts decimal).
        exactNumbers: true,
      });
    } catch (error) {
      throw redact(networkError("Ezoic", error), this.options.apiKey);
    }
  }

  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    return readDomains(await this.call("GET", "/domains", undefined, signal));
  }

  /** The column names this account has, once per client. */
  columns(signal?: AbortSignal) {
    this.found ??= this.call("GET", "/columns", undefined, signal).then((answer) => {
      const columns = readColumns(answer).filter(
        (c) => c.dataSets === null || c.dataSets.includes(DATA_SET),
      );
      const pick = (names: readonly string[]) =>
        names.find((n) => columns.some((c) => c.name === n)) ?? null;
      const day = pick(EZOIC_COLUMNS.day);
      const revenue = pick(EZOIC_COLUMNS.revenue);
      if (!day || !revenue)
        throw new ServiceFormatError(
          "Ezoic's column list has no report_day or revenue for the pageview data set",
        );
      const currency = revenueCurrency(columns.find((c) => c.name === revenue));
      return {
        day,
        revenue,
        pageviews: pick(EZOIC_COLUMNS.pageviews),
        impressions: pick(EZOIC_COLUMNS.impressions),
        sessions: pick(EZOIC_COLUMNS.sessions),
        page: pick(EZOIC_COLUMNS.page),
        currency,
      };
    });
    this.found.catch(() => {
      this.found = null;
    });
    return this.found;
  }

  private domain() {
    if (!this.options.domainId) throw new PragnaticsError("Ezoic client has no domain");
    return /^\d+$/.test(this.options.domainId)
      ? Number(this.options.domainId)
      : this.options.domainId;
  }

  private async query(
    dimensions: string[],
    metrics: string[],
    from: string,
    to: string,
    limit: number,
    sort: { column: string; direction: "asc" | "desc" }[],
    signal?: AbortSignal,
    offset = 0,
  ) {
    const answer = (await this.call(
      "POST",
      "/query",
      {
        data_set: DATA_SET,
        date_range: { start_date: from, end_date: to },
        dimensions,
        metrics,
        sort,
        limit,
        offset,
        domain_id: this.domain(),
      },
      signal,
    )) as { rows?: unknown; total_rows?: unknown };
    if (!Array.isArray(answer?.rows)) throw new ServiceFormatError("Ezoic answered without rows");
    const rows = answer.rows as Record<string, unknown>[];
    return { rows, total: totalOf(answer.total_rows, offset, rows.length, limit) };
  }

  private metrics(c: Awaited<ReturnType<EzoicClient["columns"]>>) {
    return [c.revenue, c.pageviews, c.impressions, c.sessions].filter(
      (m): m is string => m !== null,
    );
  }

  /** A row's numbers (null: a base number is not readable); a metric that is not readable goes in `invalid`. */
  private row(
    c: Awaited<ReturnType<EzoicClient["columns"]>>,
    r: Record<string, unknown>,
    invalid: string[],
  ) {
    const revenue = decimal(r[c.revenue]);
    const pageviews = c.pageviews ? count(r[c.pageviews]) : null;
    const impressions = c.impressions ? count(r[c.impressions]) : null;
    const metrics = readMetrics(
      r,
      c.sessions ? [{ key: "sessions", field: c.sessions, kind: "count" }] : [],
      invalid,
    );
    if (revenue === undefined || pageviews === undefined || impressions === undefined) return null;
    return { currency: c.currency, revenue, impressions, clicks: null, pageviews, metrics };
  }

  async days(from: string, to: string, signal?: AbortSignal) {
    const c = await this.columns(signal);
    const { rows: raw } = await this.query(
      [c.day],
      this.metrics(c),
      from,
      to,
      EZOIC_MAX_ROWS,
      [{ column: c.day, direction: "desc" }],
      signal,
    );
    const rows: AdDay[] = [];
    const rejected: AdReject[] = [];
    for (const r of raw) {
      const date = dayOf(r[c.day]);
      const invalid: string[] = [];
      const numbers = this.row(c, r, invalid);
      if (!date || !numbers)
        rejected.push({
          sourceId: `ezoic:day:${date ?? "?"}`,
          reason: "a day row is not readable",
          raw: r,
        });
      else {
        if (invalid.length) rejected.push(metricReject(`ezoic:day:${date}`, invalid, r));
        rows.push({ date, ...numbers });
      }
    }
    return { rows, rejected };
  }

  /**
   * One part of a day's pages: at most `maxRows` (the rows still wanted) and
   * at most Ezoic's 100,000 a query. Ezoic has no snapshot of a report, and
   * its revenue still changes after the day, so the parts are read in an
   * order that can't change while a day is read: by page (each page is one
   * row). Only a day with more pages than wanted (`total_rows` says so) is
   * read most revenue first instead (then page), so the pages kept are the
   * top earners; that day is marked capped anyway. (Without a total, a
   * capped day keeps its first pages by page.)
   *
   * `cursor` (EzoicPlace) is where the part before ended: its offset and its
   * last page. A part asks again from that last page: if the row there is not
   * that page any more, pages were added or removed before it (or moved, by
   * revenue), so rows could be read twice or missed: the answer is `restart`
   * and the sync reads the day again from the start. `total_rows` tells
   * whether the day has more; a total Ezoic gives that is not a whole number
   * of at least the rows given is not trusted, and then only a part shorter
   * than asked ends the day (a full one asks on).
   */
  async pages(date: string, maxRows: number, signal?: AbortSignal, cursor?: string | null) {
    const c = await this.columns(signal);
    // No page column for this account: no page rows (the sync says so).
    if (!c.page) return { rows: [], rejected: [], capped: false, unavailable: true };
    const page = c.page;
    const wanted = Math.max(1, maxRows);
    const place = cursor ? readPlace(cursor) : null;
    // A place this client can't read (written by another version): start again.
    if (cursor && !place) return { rows: [], rejected: [], capped: false, restart: true };
    const sorts = {
      page: [{ column: page, direction: "asc" as const }],
      revenue: [
        { column: c.revenue, direction: "desc" as const },
        { column: page, direction: "asc" as const },
      ],
    };
    const ask = (by: EzoicPlace["by"], rows: number, from: number) =>
      this.query([page], this.metrics(c), date, date, rows, sorts[by], signal, from);
    let by: EzoicPlace["by"] = place?.by ?? "page";
    const offset = place?.offset ?? 0;
    // A part after the first asks one row early: the last page of the part before.
    const skip = place ? 1 : 0;
    const size = Math.min(EZOIC_MAX_ROWS, wanted + skip);
    let answer = await ask(by, size, offset - skip);
    if (place && (!answer.rows.length || String(answer.rows[0]?.[page]) !== place.last))
      return { rows: [], rejected: [], capped: false, restart: true };
    if (!place && answer.total !== undefined && answer.total > wanted) {
      // More pages than wanted: the day is capped; keep the top earners.
      by = "revenue";
      answer = await ask(by, size, 0);
    }
    const got = answer.rows.slice(skip, size);
    const given = Math.min(got.length, wanted);
    let more: boolean;
    if (answer.total !== undefined) more = offset + given < answer.total;
    else if (answer.rows.length < size) more = false;
    else if (given < wanted) more = true;
    // A full part and no total: one more row past it tells whether the day has more.
    else more = (await ask(by, 1, offset + given)).rows.length > 0;
    const raw = got.slice(0, given);
    const rows: AdPage[] = [];
    const rejected: AdReject[] = [];
    for (const r of raw) {
      const url = r[page];
      const invalid: string[] = [];
      const numbers = this.row(c, r, invalid);
      if (typeof url !== "string" || !url || !numbers)
        rejected.push({
          sourceId: `ezoic:page:${date}:${String(url ?? "?")}`,
          reason: "a page row is not readable",
          raw: r,
        });
      else {
        if (invalid.length) rejected.push(metricReject(`ezoic:page:${date}:${url}`, invalid, r));
        rows.push({ date, page: url, ...numbers });
      }
    }
    const next =
      more && given < wanted && given > 0
        ? JSON.stringify({
            offset: offset + given,
            last: String(raw[given - 1]?.[page]),
            by,
          } satisfies EzoicPlace)
        : null;
    return { rows, rejected, capped: more && !next, next, total: answer.total };
  }
}

/** Where a read of a day's pages stopped: the rows read, the last page, the order. */
interface EzoicPlace {
  offset: number;
  last: string;
  by: "page" | "revenue";
}

function readPlace(cursor: string): EzoicPlace | null {
  try {
    const p = JSON.parse(cursor) as Partial<EzoicPlace>;
    return Number.isSafeInteger(p.offset) &&
      (p.offset as number) > 0 &&
      typeof p.last === "string" &&
      (p.by === "page" || p.by === "revenue")
      ? (p as EzoicPlace)
      : null;
  } catch {
    return null;
  }
}
