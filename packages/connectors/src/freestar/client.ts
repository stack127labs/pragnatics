// Freestar Reporting API, read-only.
// Checked on Freestar's "Reporting API Guide" (updated 2025-08-22, read
// 2026-12-04),
// https://freestarhelp.zendesk.com/hc/en-us/articles/34744468302740-Reporting-API-Guide
// and its FAQ (https://freestarhelp.zendesk.com/hc/en-us/articles/34504940169364-FAQ):
// - Auth: a token from the dashboard (publisher.freestar.io → Site
//   Configuration → API Tokens), sent as `Authorization: Bearer {token}`.
// - Queries: a Cube.js API. POST https://analytics.pub.network/cubejs-api/v1/load
//   with {"query": {measures, dimensions, timeDimensions: [{dimension,
//   dateRange: ["YYYY-MM-DD", "YYYY-MM-DD"] (inclusive)}], filters: [{member,
//   operator: "equals", values}], order: {member: "asc"|"desc"}, limit (default
//   10,000, at most 50,000), offset ("for pagination support"), total (true:
//   "A total will be included in the response")}}.
//   Answer: {query: {..., timezone: "UTC"}, data: [{"Cube.member": value}],
//   annotation, total}. Members are "Cube.name", e.g.
//   "NdrWebCombinedWithPageviews.net_revenue".
// - A query running longer than 5 seconds answers {"error": "Continue wait",
//   ...}: "You can re-run the same query until results are returned."
// - Cubes used: NdrWebCombinedWithPageviews (dimensions record_date (time),
//   site_name, site_domain, site_type; measures impressions, net_revenue,
//   pageviews, …) for days, NdrUrl (dimensions record_date (a string),
//   clean_url, site_domain, …; measures impressions, net_revenue) for pages.
// - Catalog metrics (the guide's cube tables): NdrWebCombinedWithPageviews
//   also gives sessions (kept), fill_rate (kept as Freestar's own
//   freestar_fill_rate, as given: Freestar does not say whether it is a
//   fraction or a percent, or what it divides), net_cpm, page_rpm and
//   session_rpm (worked out from the counts). Three more cubes, each its own
//   query (group): requests, NdrWebCombinedWithRequests (requests, kept as
//   ad requests; record_date is a time); viewability, NdrViewability
//   (eligible_, measurable_ and viewable_impressions kept; viewable_rate
//   worked out; record_date is a string: asked with startsWith, one value
//   per day); adblock, NdrAdBlockRecovery (record_date a string as well:
//   detected_pageviews, recovered_pageviews, estimated_recovered_revenue and
//   _impressions summed per day; detected_users, recovered_users and
//   pageviews_recovered_percentage kept only when Freestar gives the day as
//   one row: users and percentages can't be added up). NdrUrl (pages) gives
//   only impressions, net_revenue and net_cpm. A cube Freestar refuses (HTTP
//   400, 403, 404, 422) is left out and recorded for the connector; one that
//   fails another way (a server error, a timeout, an error answer) leaves
//   its metrics to be read again later, never the revenue.
// - "the dashboard operates in UTC timezone"; the answers say timezone UTC.
//   Freestar asks to allow at least 48 hours for fully accurate numbers.
// NOT CONFIRMED (not on Freestar's pages):
// - The currency of net_revenue (the annotation only says format "currency").
//   Pragnatics never guesses it: the owner gives it at setup (`currency` in
//   the connector's config), and its notes say so.
// - The format of NdrUrl's record_date (typed string, not time). Before a
//   day's pages, the client reads one value and goes on only when it starts
//   with YYYY-MM-DD; another format fails clearly, never an empty day.
// - Rate limits (none documented) and how far back data goes.
// - A list of sites: there is none, so the sites are the domains with
//   revenue in the last 90 days.

import { setTimeout as sleep } from "node:timers/promises";
import { type AdMetricValues, type AdStoredKey, PragnaticsError } from "@pragnatics/core";
import {
  type AdClient,
  type AdDay,
  type AdMetricField,
  type AdMetricsOutcome,
  type AdNetworkInfo,
  type AdPage,
  type AdReject,
  type AdSite,
  addDay,
  count,
  dayOf,
  decimal,
  eachDay,
  listOf,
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
  totalOf,
} from "../ads/types.ts";
import { PacedGate } from "../bing/client.ts";
import { HttpError, requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";

export const FREESTAR_API = "https://analytics.pub.network/cubejs-api/v1";
/** Freestar's most rows per query. */
export const FREESTAR_MAX_ROWS = 50_000;
/** Tries of a query that answers "Continue wait", a few seconds apart. */
const CONTINUE_TRIES = 30;

const DAYS = "NdrWebCombinedWithPageviews";
const URLS = "NdrUrl";
const REQUESTS = "NdrWebCombinedWithRequests";
const VIEWS = "NdrViewability";
const ADBLOCK = "NdrAdBlockRecovery";
/** NdrAdBlockRecovery's measures: counts summed per day, the rest kept for one-row days only. */
const ADBLOCK_COUNTS: readonly AdMetricField[] = [
  { key: "abr_detected_pageviews", field: `${ADBLOCK}.detected_pageviews`, kind: "count" },
  { key: "abr_recovered_pageviews", field: `${ADBLOCK}.recovered_pageviews`, kind: "count" },
  {
    key: "abr_recovered_impressions",
    field: `${ADBLOCK}.estimated_recovered_impressions`,
    kind: "count",
  },
];
const ADBLOCK_MONEY: AdMetricField = {
  key: "abr_recovered_revenue",
  field: `${ADBLOCK}.estimated_recovered_revenue`,
  kind: "decimal",
};
const ADBLOCK_SINGLE: readonly AdMetricField[] = [
  { key: "abr_detected_users", field: `${ADBLOCK}.detected_users`, kind: "count" },
  { key: "abr_recovered_users", field: `${ADBLOCK}.recovered_users`, kind: "count" },
  {
    key: "abr_recovered_share",
    field: `${ADBLOCK}.pageviews_recovered_percentage`,
    kind: "decimal",
  },
];

export const FREESTAR_INFO: AdNetworkInfo = {
  title: "Freestar",
  // "the dashboard operates in UTC timezone" (Freestar's FAQ).
  timeZone: "UTC",
  numbers: { impressions: true, clicks: false, pageviews: true },
  pages: true,
  pagesInPageOrder: true,
  metrics: true,
  historyDays: 3 * 365,
  notes: [
    "Freestar revenue is net revenue. Freestar's API docs do not name its currency: the currency was set by the owner at setup.",
    "Freestar's days are UTC days. Freestar asks to allow at least 48 hours for fully accurate numbers.",
    "Freestar page rows come from its URL report (clean_url), which can differ from the site's day totals.",
  ],
};

export interface FreestarConfig {
  /** The site's domain, as Freestar's reports name it (site_domain). */
  siteId: string;
  domain: string | null;
  /** The currency of net_revenue, as the owner gave it (Freestar does not say). */
  currency: string;
  pageLimit: number;
}

export function freestarConfig(config: Record<string, unknown>): FreestarConfig {
  const siteId = String(config.siteId ?? "").trim();
  if (!/^[\w.-]{1,253}$/.test(siteId))
    throw new PragnaticsError("A Freestar connector needs siteId, the site's domain in Freestar");
  return {
    siteId,
    domain: typeof config.domain === "string" ? config.domain : siteId,
    currency: ownerCurrency(config.currency, "Freestar"),
    pageLimit: pageLimitOf(config.pageLimit),
  };
}

export const freestarToken = (secret: string | null) => secretField(secret, "token", "Freestar");

export interface FreestarClientOptions {
  token: string;
  siteId?: string;
  /** The currency of the site's revenue, as the owner gave it. Needed for days and pages. */
  currency?: string;
  baseUrl?: string;
  spacingMs?: number;
  timeoutMs?: number;
  /** Wait between "Continue wait" tries. Default 3 s. */
  continueWaitMs?: number;
  now?: () => number;
  /** Groups Freestar refused for this connector (`days:adblock`, …): not asked. */
  skipMetricGroups?: readonly string[];
}

type Query = Record<string, unknown>;
type Row = Record<string, unknown>;

export class FreestarClient implements AdClient {
  readonly type = "freestar" as const;
  readonly gate: PacedGate;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  /** NdrUrl's record_date was checked to start with YYYY-MM-DD. */
  private urlDaysChecked = false;
  /** Groups not asked: refused before (the sync's list) or in this client's life. */
  private readonly skip: Set<string>;
  readonly metricGroups = ["days:requests", "days:viewability", "days:adblock"] as const;
  requests = 0;

  constructor(private readonly options: FreestarClientOptions) {
    this.baseUrl = (options.baseUrl ?? FREESTAR_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.gate = new PacedGate(options.spacingMs ?? 1000);
    this.now = options.now ?? Date.now;
    this.skip = new Set(options.skipMetricGroups ?? []);
  }

  get cooldownRemainingMs() {
    return this.gate.remainingMs;
  }

  private get site() {
    if (!this.options.siteId) throw new PragnaticsError("Freestar client has no site");
    return this.options.siteId;
  }

  private get currency() {
    if (!this.options.currency) throw new PragnaticsError("Freestar client has no currency");
    return this.options.currency;
  }

  /** One query's rows, asked again while Freestar answers "Continue wait". */
  async load(query: Query, signal?: AbortSignal): Promise<Row[]> {
    return (await this.query(query, signal)).rows;
  }

  /** One query, with Freestar's `total` (asked with `total: true`) as it came (totalOf reads it). */
  async query(query: Query, signal?: AbortSignal): Promise<{ rows: Row[]; total: unknown }> {
    for (let attempt = 1; ; attempt++) {
      let answer: unknown;
      try {
        answer = await requestJson<unknown>(`${this.baseUrl}/load`, {
          method: "POST",
          headers: { authorization: `Bearer ${this.options.token}` },
          body: { query },
          cooldown: this.gate,
          timeoutMs: this.timeoutMs,
          onRequest: () => this.requests++,
          signal,
          // Money stays exact text (types.ts decimal).
          exactNumbers: true,
        });
      } catch (error) {
        throw redact(networkError("Freestar", error), this.options.token);
      }
      const a = answer as { error?: unknown; data?: unknown; total?: unknown };
      if (a?.error === "Continue wait") {
        if (attempt >= CONTINUE_TRIES)
          // Still running after many tries: a pause, the next run asks again.
          throw new HttpError("Freestar /load is still running the query: HTTP 503", 503, 60_000);
        await sleep(this.options.continueWaitMs ?? 3000, undefined, { signal });
        continue;
      }
      if (typeof a?.error === "string")
        throw new ServiceFormatError("Freestar answered the query with an error");
      const rows = listOf(answer, "data", "Freestar /load") as Row[];
      return { rows, total: a.total };
    }
  }

  /** The domains with Freestar revenue in the last 90 days (Freestar has no site list). */
  async sites(signal?: AbortSignal): Promise<AdSite[]> {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    const rows = await this.load(
      {
        measures: [`${DAYS}.net_revenue`],
        dimensions: [`${DAYS}.site_domain`, `${DAYS}.site_name`],
        timeDimensions: [
          { dimension: `${DAYS}.record_date`, dateRange: [addDay(today, -90), today] },
        ],
        limit: 1000,
      },
      signal,
    );
    const out = new Map<string, AdSite>();
    for (const r of rows) {
      const domain = r[`${DAYS}.site_domain`];
      if (typeof domain !== "string" || !domain || out.has(domain)) continue;
      const name = r[`${DAYS}.site_name`];
      out.set(domain, { id: domain, name: typeof name === "string" ? name : domain, domain });
    }
    return [...out.values()];
  }

  /**
   * The three more cubes per day (requests, viewability, ad-block
   * recovery), each its own query: what Freestar refuses or fails is in
   * `outcome`, never the day's revenue.
   */
  private async dayExtras(
    from: string,
    to: string,
    outcome: Required<AdMetricsOutcome>,
    rejected: AdReject[],
    signal?: AbortSignal,
  ) {
    const out = new Map<string, AdMetricValues>();
    const sumInto = (day: string | undefined, values: AdMetricValues) => {
      if (!day) return;
      const m = out.get(day) ?? {};
      for (const [k, v] of Object.entries(values)) {
        const key = k as AdStoredKey;
        m[key] =
          typeof v === "string"
            ? addDecimals(String(m[key] ?? "0"), v)
            : Number(m[key] ?? 0) + Number(v);
      }
      out.set(day, m);
    };
    const read = (r: Row, fields: readonly AdMetricField[], day: string | undefined) => {
      const invalid: string[] = [];
      const values = readMetrics(r, fields, invalid);
      if (invalid.length) rejected.push(metricReject(`freestar:metrics:${day ?? "?"}`, invalid, r));
      return values;
    };
    const ask = (group: string, query: Query) =>
      this.skip.has(group)
        ? Promise.resolve(null)
        : optionalGroup(group, () => this.load(query, signal), outcome, signal);
    const days = eachDay(from, to);
    const requests = await ask("days:requests", {
      measures: [`${REQUESTS}.requests`],
      dimensions: [`${REQUESTS}.record_date`],
      timeDimensions: [{ dimension: `${REQUESTS}.record_date`, dateRange: [from, to] }],
      filters: [{ member: `${REQUESTS}.site_domain`, operator: "equals", values: [this.site] }],
      limit: FREESTAR_MAX_ROWS,
    });
    for (const r of requests ?? []) {
      const day = dayOf(r[`${REQUESTS}.record_date`]);
      sumInto(
        day,
        read(r, [{ key: "ad_requests", field: `${REQUESTS}.requests`, kind: "count" }], day),
      );
    }
    const views = await ask("days:viewability", {
      measures: ["eligible", "measurable", "viewable"].map((m) => `${VIEWS}.${m}_impressions`),
      dimensions: [`${VIEWS}.record_date`],
      filters: [
        { member: `${VIEWS}.site_domain`, operator: "equals", values: [this.site] },
        { member: `${VIEWS}.record_date`, operator: "startsWith", values: days },
      ],
      limit: FREESTAR_MAX_ROWS,
    });
    const viewFields: AdMetricField[] = (["eligible", "measurable", "viewable"] as const).map(
      (m) => ({ key: `${m}_impressions`, field: `${VIEWS}.${m}_impressions`, kind: "count" }),
    );
    for (const r of views ?? []) {
      const day = dayOf(r[`${VIEWS}.record_date`]);
      sumInto(day, read(r, viewFields, day));
    }
    const adblock = await ask("days:adblock", {
      measures: [...ADBLOCK_COUNTS, ADBLOCK_MONEY, ...ADBLOCK_SINGLE].map((m) => m.field),
      dimensions: [`${ADBLOCK}.record_date`],
      filters: [
        { member: `${ADBLOCK}.site_domain`, operator: "equals", values: [this.site] },
        { member: `${ADBLOCK}.record_date`, operator: "startsWith", values: days },
      ],
      limit: FREESTAR_MAX_ROWS,
    });
    const perDay = new Map<string, Row[]>();
    for (const r of adblock ?? []) {
      const day = dayOf(r[`${ADBLOCK}.record_date`]);
      if (day) perDay.set(day, [...(perDay.get(day) ?? []), r]);
    }
    for (const [day, parts] of perDay) {
      for (const r of parts) sumInto(day, read(r, [...ADBLOCK_COUNTS, ADBLOCK_MONEY], day));
      // Users and a percentage can't be added up: kept for a day given as one row.
      if (parts.length === 1)
        out.set(day, { ...out.get(day), ...read(parts[0] as Row, ADBLOCK_SINGLE, day) });
    }
    return out;
  }

  async days(from: string, to: string, signal?: AbortSignal) {
    const currency = this.currency;
    const rows = await this.load(
      {
        measures: [
          `${DAYS}.net_revenue`,
          `${DAYS}.impressions`,
          `${DAYS}.pageviews`,
          `${DAYS}.sessions`,
          `${DAYS}.fill_rate`,
        ],
        dimensions: [`${DAYS}.record_date`],
        timeDimensions: [{ dimension: `${DAYS}.record_date`, dateRange: [from, to] }],
        filters: [{ member: `${DAYS}.site_domain`, operator: "equals", values: [this.site] }],
        order: { [`${DAYS}.record_date`]: "asc" },
        limit: FREESTAR_MAX_ROWS,
      },
      signal,
    );
    const out: AdDay[] = [];
    const rejected: AdReject[] = [];
    const outcome = newOutcome();
    const extras = rows.length
      ? await this.dayExtras(from, to, outcome, rejected, signal)
      : new Map<string, AdMetricValues>();
    for (const g of outcome.unsupported) this.skip.add(g);
    for (const r of rows) {
      const date = dayOf(r[`${DAYS}.record_date`]);
      const numbers = readNumbers(r, DAYS, true, currency);
      const invalid: string[] = [];
      const metrics = readMetrics(
        r,
        [
          { key: "sessions", field: `${DAYS}.sessions`, kind: "count" },
          { key: "freestar_fill_rate", field: `${DAYS}.fill_rate`, kind: "decimal" },
        ],
        invalid,
      );
      if (date && (date < from || date > to)) continue;
      if (!date || !numbers)
        rejected.push({
          sourceId: `freestar:day:${date ?? "?"}`,
          reason: "a day row is not readable",
          raw: r,
        });
      else {
        if (invalid.length) rejected.push(metricReject(`freestar:day:${date}`, invalid, r));
        out.push({ date, ...numbers, metrics: { ...metrics, ...extras.get(date) } });
      }
    }
    return { rows: out, rejected, metrics: outcomeOf(outcome) };
  }

  /**
   * NdrUrl's record_date is a string whose format Freestar does not give:
   * the newest value must start with YYYY-MM-DD. Null: no URL rows at all.
   */
  private async checkUrlDays(signal?: AbortSignal): Promise<boolean> {
    if (this.urlDaysChecked) return true;
    const [row] = await this.load(
      {
        dimensions: [`${URLS}.record_date`],
        filters: [{ member: `${URLS}.site_domain`, operator: "equals", values: [this.site] }],
        order: { [`${URLS}.record_date`]: "desc" },
        limit: 1,
      },
      signal,
    );
    if (!row) return false;
    const value = row[`${URLS}.record_date`];
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value) || !dayOf(value))
      throw new ServiceFormatError(
        "Freestar's URL report gives days in a format Pragnatics can't read (not YYYY-MM-DD)",
      );
    this.urlDaysChecked = true;
    return true;
  }

  /**
   * One part of a day's pages: at most `maxRows` (the rows still wanted) and
   * at most Freestar's 50,000 a query. Freestar has no snapshot of a report
   * and its numbers still change for 48 hours, so the parts are read in an
   * order that can't change while a day is read: by URL (then record_date).
   * Only a day with more rows than wanted (Freestar's `total`, asked with
   * `total: true`, says so) is read most revenue first instead (then URL),
   * so the pages kept are the top earners; that day is marked capped anyway.
   * (Without a total, a capped day keeps its first pages by URL.)
   *
   * `cursor` (FreestarPlace) is where the part before ended: its offset (in
   * Freestar's documented `offset`) and its last row. A part asks again from
   * that last row: if the row there is not that row any more, rows were added
   * or removed before it (or moved, by revenue), so rows could be read twice
   * or missed: the answer is `restart` and the sync reads the day again from
   * the start. `total` tells whether the day has more (only a whole number
   * that fits the rows given counts: totalOf); without one, a part shorter
   * than asked ends the day and one extra one-row query past a full part
   * tells.
   */
  async pages(date: string, maxRows: number, signal?: AbortSignal, cursor?: string | null) {
    const currency = this.currency;
    if (!(await this.checkUrlDays(signal)))
      return { rows: [], rejected: [], capped: false, unavailable: true };
    const wanted = Math.max(1, maxRows);
    const place = cursor ? readPlace(cursor) : null;
    // A place this client can't read (written by another version): start again.
    if (cursor && !place) return { rows: [], rejected: [], capped: false, restart: true };
    const url = `${URLS}.clean_url`;
    const day = `${URLS}.record_date`;
    const orders = {
      url: { [url]: "asc", [day]: "asc" },
      revenue: { [`${URLS}.net_revenue`]: "desc", [url]: "asc", [day]: "asc" },
    };
    const ask = async (by: FreestarPlace["by"], rows: number, from: number) => {
      const answer = await this.query(
        {
          measures: [`${URLS}.net_revenue`, `${URLS}.impressions`],
          dimensions: [url, day],
          filters: [
            { member: `${URLS}.site_domain`, operator: "equals", values: [this.site] },
            { member: day, operator: "startsWith", values: [date] },
          ],
          order: orders[by],
          limit: rows,
          offset: from,
          total: true,
        },
        signal,
      );
      return { ...answer, total: totalOf(answer.total, from, answer.rows.length, rows) };
    };
    let by: FreestarPlace["by"] = place?.by ?? "url";
    const offset = place?.offset ?? 0;
    // A part after the first asks one row early: the last row of the part before.
    const skip = place ? 1 : 0;
    const size = Math.min(FREESTAR_MAX_ROWS, wanted + skip);
    let answer = await ask(by, size, offset - skip);
    if (place && (!answer.rows.length || keyOf(answer.rows[0] as Row) !== place.last))
      return { rows: [], rejected: [], capped: false, restart: true };
    if (!place && answer.total !== undefined && answer.total > wanted) {
      // More rows than wanted: the day is capped; keep the top earners.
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
      const page = r[url];
      const numbers = readNumbers(r, URLS, false, currency);
      if (typeof page !== "string" || !page || dayOf(r[day]) !== date || !numbers)
        rejected.push({
          sourceId: `freestar:page:${date}:${String(page ?? "?")}`,
          reason: "a page row is not readable",
          raw: r,
        });
      else rows.push({ date, page, ...numbers });
    }
    const next =
      more && given < wanted && given > 0
        ? JSON.stringify({
            offset: offset + given,
            last: keyOf(raw[given - 1] as Row),
            by,
          } satisfies FreestarPlace)
        : null;
    return { rows, rejected, capped: more && !next, next, total: answer.total };
  }
}

/** Where a read of a day's pages stopped: the rows read, the last row (keyOf), the order. */
interface FreestarPlace {
  offset: number;
  last: string;
  by: "url" | "revenue";
}

/** One NdrUrl row's place in the order: its URL and its record_date. */
const keyOf = (r: Row) =>
  JSON.stringify([String(r[`${URLS}.clean_url`]), String(r[`${URLS}.record_date`])]);

function readPlace(cursor: string): FreestarPlace | null {
  try {
    const p = JSON.parse(cursor) as Partial<FreestarPlace>;
    return Number.isSafeInteger(p.offset) &&
      (p.offset as number) > 0 &&
      typeof p.last === "string" &&
      (p.by === "url" || p.by === "revenue")
      ? (p as FreestarPlace)
      : null;
  } catch {
    return null;
  }
}

/** Revenue, impressions and (for days) pageviews of one row. Undefined when unreadable. */
function readNumbers(r: Row, cube: string, withPageviews: boolean, currency: string) {
  const revenue = decimal(r[`${cube}.net_revenue`]);
  const impressions = count(r[`${cube}.impressions`]);
  const pageviews = withPageviews ? count(r[`${cube}.pageviews`]) : null;
  if (revenue === undefined || impressions === undefined || pageviews === undefined)
    return undefined;
  return {
    currency,
    revenue,
    impressions,
    clicks: null,
    pageviews,
  };
}

/** Two exact decimal texts added, digit for digit (money is never a float). */
export function addDecimals(a: string, b: string): string {
  const scale = Math.max(a.split(".")[1]?.length ?? 0, b.split(".")[1]?.length ?? 0);
  const big = (v: string) => {
    const [i = "0", f = ""] = v.replace(/^-/, "").split(".");
    const n = BigInt(i + f.padEnd(scale, "0"));
    return v.startsWith("-") ? -n : n;
  };
  const total = big(a) + big(b);
  const neg = total < 0n;
  const digits = (neg ? -total : total).toString().padStart(scale + 1, "0");
  const out = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  return neg ? `-${out}` : out;
}
