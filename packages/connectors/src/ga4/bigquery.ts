// GA4's BigQuery export: the link check and the read of one day table.
// Read-only.
//
// - The owner links a Google Cloud project to the property by hand (GA4
//   Admin → BigQuery links, daily export) and gives Pragnatics' service account
//   BigQuery Data Viewer and BigQuery Job User on that project.
// - Pragnatics finds the link with the GA4 Admin API (v1alpha bigQueryLinks, which
//   works with Viewer access and analytics.readonly), then the dataset
//   `analytics_<property>` and its day tables `events_YYYYMMDD` with the
//   BigQuery API (bigquery.readonly). With the link's streaming export on,
//   Google also fills `events_intraday_YYYYMMDD` during the day (deleted once
//   the day's daily table is complete): those are listed too, and read the
//   same way while a day has no daily table yet.
// - Each day table is read with one query job in the linked project, reading
//   only the columns Pragnatics uses, ordered by visit, and paged.
//
// Signs in with the same service account key as the Data API. The access
// token travels in a header, never in a URL, and never reaches a log.

import { setTimeout as sleep } from "node:timers/promises";
import { PragnaticsError } from "@pragnatics/core";
import { GoogleAuth, type ServiceAccountKey } from "../google/auth.ts";
import { HttpError, requestJson } from "../http.ts";
import { ServiceFormatError } from "../types.ts";
import type { Ga4Client } from "./client.ts";

export const BIGQUERY_API = "https://bigquery.googleapis.com";
export const BIGQUERY_SCOPES = ["https://www.googleapis.com/auth/bigquery.readonly"] as const;

/** Rows per result page. A page also stays under BigQuery's 10 MB answer limit. */
export const BIGQUERY_PAGE_ROWS = 20_000;
/**
 * A query that would read more than this fails without cost. A normal
 * property exports at most 1 million events a day (about 1 GB with the
 * columns Pragnatics reads); this is a guard, not a budget. The connector's
 * `bigQueryMaxGb` setting changes it (GA4 360 days can be far bigger).
 */
export const BIGQUERY_MAX_BYTES = 20 * 1024 ** 3;

/** What the link check found. Stored on the connector config as `bigQuery`. */
export interface BigQueryLink {
  /**
   * `ready`: day tables can be read. `no_link`: the property has no BigQuery
   * link. `daily_off`: the link has no daily export. `no_access`: the key
   * cannot read the dataset or run jobs. `pending`: linked, but Google has not
   * created the dataset or a day table yet. `error`: something else (the
   * message says what).
   */
  status: "ready" | "no_link" | "daily_off" | "no_access" | "pending" | "error";
  /** One line for people: what was found, or exactly what is missing. */
  message: string;
  checkedAt: string;
  /** The linked Google Cloud project (its number, as the link names it). */
  project?: string;
  /** Where the dataset lives (US, EU, a region). Query jobs run there. */
  location?: string;
  dataset?: string;
  /** Day tables found (the property's days): the first, the last and how many. */
  tables?: { first: string; last: string; count: number };
  /**
   * Streaming export: the link says it is on (`streamingExportEnabled`), or
   * the dataset has intraday tables. Absent on checks made before it was kept.
   */
  streaming?: boolean;
  /** The days of the dataset's intraday tables (`events_intraday_YYYYMMDD`), oldest first. */
  intraday?: string[];
}

export interface BigQueryClientOptions {
  key: ServiceAccountKey;
  /** The BigQuery API address. Tests point it at a local server. */
  apiUrl?: string;
  /** Google's token address. Tests point it at a local server. */
  tokenUrl?: string;
  /** Wait before trying a server error again. Default 2 s, then 4 s. */
  retryMs?: number;
  timeoutMs?: number;
}

/** Google's canonical error statuses (`"status": "PERMISSION_DENIED"`). */
const GOOGLE_STATUSES = new Set([
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
]);

/** Google's and BigQuery's error reasons (`"reason": "accessDenied"`) Pragnatics repeats. */
const GOOGLE_REASONS = new Set([
  "accessDenied",
  "backendError",
  "billingNotEnabled",
  "billingTierLimitExceeded",
  "blocked",
  "bytesBilledLimitExceeded",
  "duplicate",
  "forbidden",
  "internalError",
  "invalid",
  "invalidQuery",
  "jobBackendError",
  "jobInternalError",
  "jobRateLimitExceeded",
  "notFound",
  "notImplemented",
  "quotaExceeded",
  "rateLimitExceeded",
  "resourceInUse",
  "resourcesExceeded",
  "responseTooLarge",
  "stopped",
  "tableUnavailable",
  "timeout",
  "userRateLimitExceeded",
  "SERVICE_DISABLED",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
]);

/** A reason code when Pragnatics knows it, otherwise "other": the code is still the service's text. */
export const googleReason = (code: unknown) =>
  typeof code === "string" && GOOGLE_REASONS.has(code) ? code : "other";

/**
 * Google's fixed codes in an error answer (`"status": "PERMISSION_DENIED"`,
 * `"reason": "accessDenied"`), only those Pragnatics knows, never its message:
 * the message is free text.
 */
export function googleCodes(text: string): string {
  const status = /"status":\s*"([A-Z_]{1,40})"/.exec(text)?.[1];
  const reason = /"reason":\s*"([A-Za-z_]{1,40})"/.exec(text)?.[1];
  const codes = [
    status && GOOGLE_STATUSES.has(status) ? status : undefined,
    reason && GOOGLE_REASONS.has(reason) ? reason : undefined,
  ].filter((code): code is string => !!code);
  return [...new Set(codes)].join(" ");
}

/** BigQuery's "too many calls" reasons: a pause, never a refused key. */
const QUOTA = /rateLimitExceeded|quotaExceeded|RESOURCE_EXHAUSTED|jobRateLimitExceeded/i;

/**
 * BigQuery's errors as Pragnatics': quota answers become 429 (a pause of at least
 * 15 minutes); a 403 for access becomes `BigQueryAccessError`, which is
 * never a refused key (the key signed in; it lacks a role).
 */
export class BigQueryAccessError extends PragnaticsError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BigQueryAccessError";
  }
}

/**
 * A query that failed because the day table has no batch fields (exports
 * written before Google added them). Told apart from Google's text before
 * that text is dropped, so the read tries again without those columns.
 */
export class BatchFieldsMissing extends PragnaticsError {
  constructor(what: string) {
    super(`BigQuery ${what} failed: the day table has no batch fields`);
    this.name = "BatchFieldsMissing";
  }
}

const NO_BATCH_FIELD = /Unrecognized name: batch_/i;

/**
 * A day table bigger than the connector's limit on bytes billed
 * (`bigQueryMaxGb`): BigQuery refused the query before it read anything, so
 * nothing was billed. `neededBytes` is what BigQuery said the query needs,
 * when it said.
 */
export class BigQueryTooBig extends PragnaticsError {
  constructor(
    readonly limitBytes: number,
    readonly neededBytes: number | null,
  ) {
    super(
      `BigQuery refused the query: the day table needs ${neededBytes === null ? "more than" : `${gib(neededBytes)} GB, more than`} the limit of ${gib(limitBytes)} GB billed per query`,
    );
    this.name = "BigQueryTooBig";
  }
}

/** Bytes as GB (GiB), one decimal. */
const gib = (bytes: number) => String(Math.round((bytes / 1024 ** 3) * 10) / 10);

const TOO_BIG = /bytesBilledLimitExceeded|exceeded limit for bytes billed/i;
/** BigQuery's "N or higher required": a number, never free text. */
const neededBytes = (text: string) => {
  const n = Number(/(\d{1,20}) or higher required/i.exec(text)?.[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

/** A query that failed because the table has no batch fields (older exports). */
export const lacksBatchFields = (error: unknown) => error instanceof BatchFieldsMissing;

function bigQueryError(what: string, error: unknown, limitBytes: number): unknown {
  if (!(error instanceof HttpError)) return error;
  if (error.status === 400 && NO_BATCH_FIELD.test(error.message))
    return new BatchFieldsMissing(what);
  if (error.status === 400 && TOO_BIG.test(error.message))
    return new BigQueryTooBig(limitBytes, neededBytes(error.message));
  const codes = googleCodes(error.message);
  const line = `BigQuery ${what} failed: HTTP ${error.status}${codes ? ` ${codes}` : ""}`;
  if (error.status === 429 || QUOTA.test(error.message))
    return new HttpError(line, 429, Math.max(15 * 60_000, error.retryAfter ?? 0));
  // 401 stays 401: the key itself was refused, so the next key is tried.
  if (error.status === 403 || error.status === 404)
    return new BigQueryAccessError(line, error.status);
  return new HttpError(line, error.status, error.retryAfter);
}

/** One field of a result schema (RECORD fields have their own fields). */
export interface BigQueryField {
  name: string;
  type: string;
  mode?: string;
  fields?: BigQueryField[];
}

interface QueryAnswer {
  jobComplete?: boolean;
  jobReference?: { projectId?: string; jobId?: string; location?: string };
  schema?: { fields?: BigQueryField[] };
  rows?: { f: { v: unknown }[] }[];
  pageToken?: string;
  totalRows?: string;
  totalBytesProcessed?: string;
  totalBytesBilled?: string;
  errors?: { message?: string; reason?: string }[];
}

/** One page of a query's rows, as plain objects. */
export interface BigQueryPage {
  jobId: string;
  location: string;
  rows: Record<string, unknown>[];
  /** Null on the last page. */
  pageToken: string | null;
  totalRows: number;
  /** Bytes the query read (billed once, on the job). */
  bytes: number;
}

/**
 * Turns BigQuery's row format (`{f: [{v}]}`, nested for RECORD and
 * REPEATED fields) into plain objects. Numbers stay text: INT64 values such
 * as microsecond times do not fit a JavaScript number exactly.
 */
export function parseRows(fields: BigQueryField[], rows: { f: { v: unknown }[] }[]) {
  const value = (field: BigQueryField, v: unknown): unknown => {
    if (field.mode === "REPEATED")
      return Array.isArray(v) ? v.map((item) => one(field, (item as { v: unknown }).v)) : [];
    return one(field, v);
  };
  const one = (field: BigQueryField, v: unknown): unknown => {
    if (v === null || v === undefined) return null;
    if (field.type === "RECORD" || field.type === "STRUCT") return record(field.fields ?? [], v);
    if (typeof v !== "string")
      throw new ServiceFormatError("BigQuery's answer has a value that is not text");
    return v;
  };
  const record = (fs: BigQueryField[], v: unknown) => {
    const cells = (v as { f?: { v: unknown }[] }).f;
    if (!Array.isArray(cells) || cells.length !== fs.length)
      throw new ServiceFormatError("BigQuery's answer does not match its schema");
    const out: Record<string, unknown> = {};
    fs.forEach((f, i) => {
      out[f.name] = value(f, cells[i]?.v);
    });
    return out;
  };
  return rows.map((row) => record(fields, row));
}

export class BigQueryClient {
  readonly auth: GoogleAuth;
  private readonly apiUrl: string;
  private readonly retryMs: number;
  private readonly timeoutMs: number;
  requests = 0;
  /** Bytes read by this client's query jobs. */
  bytes = 0;

  constructor(options: BigQueryClientOptions) {
    this.apiUrl = (options.apiUrl ?? BIGQUERY_API).replace(/\/+$/, "");
    this.retryMs = options.retryMs ?? 2000;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.auth = new GoogleAuth(options.key, BIGQUERY_SCOPES, {
      ...(options.tokenUrl ? { tokenUrl: options.tokenUrl } : {}),
    });
  }

  private async call<T>(
    what: string,
    path: string,
    body: unknown,
    signal?: AbortSignal,
    limitBytes = BIGQUERY_MAX_BYTES,
  ) {
    let signedInAgain = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.auth.token(signal);
      try {
        return await requestJson<T>(`${this.apiUrl}/bigquery/v2${path}`, {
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
        // Server errors and network trouble: two more tries.
        const again =
          attempt < 2 && !signal?.aborted && (!(error instanceof HttpError) || error.status >= 500);
        if (again) {
          await sleep(this.retryMs * 2 ** attempt, undefined, { signal });
          continue;
        }
        throw bigQueryError(what, error, limitBytes);
      }
    }
  }

  /** The dataset, or null when it does not exist (yet). */
  async dataset(project: string, dataset: string, signal?: AbortSignal) {
    try {
      return await this.call<{ location?: string }>(
        "datasets.get",
        `/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(dataset)}`,
        undefined,
        signal,
      );
    } catch (error) {
      if (error instanceof BigQueryAccessError && error.status === 404) return null;
      throw error;
    }
  }

  /** The days of the dataset's daily tables (`events_YYYYMMDD`), oldest first. */
  async dayTables(project: string, dataset: string, signal?: AbortSignal): Promise<string[]> {
    return (await this.exportTables(project, dataset, signal)).days;
  }

  /**
   * The days of the dataset's daily tables (`events_YYYYMMDD`) and of its
   * intraday tables (`events_intraday_YYYYMMDD`, streaming export), each
   * oldest first. User tables and anything else are left out.
   */
  async exportTables(
    project: string,
    dataset: string,
    signal?: AbortSignal,
  ): Promise<{ days: string[]; intraday: string[] }> {
    const days: string[] = [];
    const intraday: string[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 100; page++) {
      const query = new URLSearchParams({ maxResults: "1000" });
      if (pageToken) query.set("pageToken", pageToken);
      const answer = await this.call<{
        tables?: { tableReference?: { tableId?: string } }[];
        nextPageToken?: string;
      }>(
        "tables.list",
        `/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(dataset)}/tables?${query}`,
        undefined,
        signal,
      );
      for (const t of answer.tables ?? []) {
        const m = /^events_(intraday_)?(\d{4})(\d{2})(\d{2})$/.exec(
          t.tableReference?.tableId ?? "",
        );
        if (m) (m[1] ? intraday : days).push(`${m[2]}-${m[3]}-${m[4]}`);
      }
      pageToken = answer.nextPageToken;
      if (!pageToken) break;
    }
    return { days: days.sort(), intraday: intraday.sort() };
  }

  private page(answer: QueryAnswer, fallback: { jobId: string; location: string }): BigQueryPage {
    const fields = answer.schema?.fields;
    if (!fields) throw new ServiceFormatError("BigQuery's query answer has no schema");
    const bytes = Number(answer.totalBytesProcessed ?? 0);
    return {
      jobId: answer.jobReference?.jobId ?? fallback.jobId,
      location: answer.jobReference?.location ?? fallback.location,
      rows: parseRows(fields, answer.rows ?? []),
      pageToken: answer.pageToken || null,
      totalRows: Number(answer.totalRows ?? 0),
      bytes: Number.isFinite(bytes) ? bytes : 0,
    };
  }

  /** Waits for a job to finish (BigQuery answers at most about every 10 seconds). */
  private async results(
    project: string,
    job: { jobId: string; location: string },
    pageToken: string | null,
    signal?: AbortSignal,
    limitBytes = BIGQUERY_MAX_BYTES,
  ): Promise<BigQueryPage> {
    for (;;) {
      const query = new URLSearchParams({
        location: job.location,
        maxResults: String(BIGQUERY_PAGE_ROWS),
        timeoutMs: "10000",
      });
      if (pageToken) query.set("pageToken", pageToken);
      const answer = await this.call<QueryAnswer>(
        "getQueryResults",
        `/projects/${encodeURIComponent(project)}/queries/${encodeURIComponent(job.jobId)}?${query}`,
        undefined,
        signal,
      );
      if (answer.errors?.length) {
        // Only a known reason code: the error's message is free text.
        const first = answer.errors[0];
        if (NO_BATCH_FIELD.test(String(first?.message ?? "")))
          throw new BatchFieldsMissing("query");
        if (first?.reason === "bytesBilledLimitExceeded")
          throw new BigQueryTooBig(limitBytes, neededBytes(String(first.message ?? "")));
        throw new PragnaticsError(`BigQuery query failed (${googleReason(first?.reason)})`);
      }
      if (answer.jobComplete) return this.page(answer, job);
      signal?.throwIfAborted();
    }
  }

  /**
   * Starts a query job in `project` (GoogleSQL) and returns its first page,
   * waiting for it to finish. A query that would bill more than `maxBytes`
   * fails with BigQueryTooBig, before it reads (or bills) anything.
   */
  async query(
    project: string,
    location: string,
    sql: string,
    signal?: AbortSignal,
    maxBytes = BIGQUERY_MAX_BYTES,
  ): Promise<BigQueryPage> {
    const answer = await this.call<QueryAnswer>(
      "jobs.query",
      `/projects/${encodeURIComponent(project)}/queries`,
      {
        query: sql,
        useLegacySql: false,
        location,
        maxResults: BIGQUERY_PAGE_ROWS,
        timeoutMs: 20_000,
        maximumBytesBilled: String(maxBytes),
        labels: { app: "pragnatics" },
      },
      signal,
      maxBytes,
    );
    const jobId = answer.jobReference?.jobId;
    if (!jobId) throw new ServiceFormatError("BigQuery's query answer has no job");
    const job = { jobId, location: answer.jobReference?.location ?? location };
    const first = answer.jobComplete
      ? this.page(answer, job)
      : await this.results(project, job, null, signal, maxBytes);
    this.bytes += first.bytes;
    return first;
  }

  /** The next page of a finished job. */
  async next(
    project: string,
    job: { jobId: string; location: string },
    pageToken: string,
    signal?: AbortSignal,
  ): Promise<BigQueryPage> {
    return this.results(project, job, pageToken, signal);
  }
}

// ---------------------------------------------------------------------------
// The link check
// ---------------------------------------------------------------------------

const ROLES = "BigQuery Data Viewer and BigQuery Job User";

/** The dataset Google creates for a property's export. */
export const exportDataset = (propertyId: string) => `analytics_${propertyId}`;

/** A failed Admin API call in Pragnatics' words: the status and known codes, never Google's text. */
const adminFailure = (error: HttpError) => {
  const codes = googleCodes(error.message);
  return `HTTP ${error.status}${codes ? ` ${codes}` : ""}`;
};

/**
 * Finds the property's BigQuery link, its dataset and day tables, and says
 * exactly what is missing. Never throws for something the owner has to set
 * up: that is the answer's status. A refused key (401) still throws, so the
 * sync tries the next key.
 */
export async function checkBigQuery(
  ga4: Ga4Client,
  bigQuery: BigQueryClient,
  propertyId: string,
  now: Date,
  signal?: AbortSignal,
): Promise<BigQueryLink & { days?: string[] }> {
  // `days`: the daily tables' days (not kept on the connector; `intraday` is).
  const checkedAt = now.toISOString();
  const email = bigQuery.auth.email;
  let links: Awaited<ReturnType<Ga4Client["bigQueryLinks"]>>;
  try {
    links = await ga4.bigQueryLinks(propertyId, signal);
  } catch (error) {
    if (
      error instanceof HttpError &&
      error.status !== 401 &&
      error.status !== 429 &&
      error.status < 500
    )
      return {
        status: "error",
        message: `Pragnatics could not read the property's BigQuery links (GA4 Admin API v1alpha): ${adminFailure(error)}. Turn on the Google Analytics Admin API in the key's Google Cloud project, and keep ${email} a Viewer of the property.`,
        checkedAt,
      };
    throw error;
  }
  const link = links.find((l) => l.dailyExportEnabled) ?? links[0];
  if (!link)
    return {
      status: "no_link",
      message:
        "The property has no BigQuery link. Link a Google Cloud project in GA4 (Admin → Product links → BigQuery links) with the daily export on.",
      checkedAt,
    };
  const dataset = exportDataset(propertyId);
  const base = {
    checkedAt,
    project: link.project,
    location: link.location,
    dataset,
    streaming: link.streamingExportEnabled,
  };
  if (!link.dailyExportEnabled)
    return {
      ...base,
      status: "daily_off",
      message: `The BigQuery link to project ${link.project} has no daily export. Turn on "Daily" under export frequency in GA4 (Admin → BigQuery links → the link). Pragnatics needs the daily tables (the streaming export alone is not enough: its tables are deleted each day).`,
    };
  const noAccess = (error: BigQueryAccessError): BigQueryLink => ({
    ...base,
    status: "no_access",
    message: `The key (${email}) cannot read BigQuery in project ${link.project}: ${error.message}. Give it ${ROLES} on that Google Cloud project (IAM), and turn on the BigQuery API there.`,
  });
  let found: Awaited<ReturnType<BigQueryClient["dataset"]>>;
  try {
    found = await bigQuery.dataset(link.project, dataset, signal);
  } catch (error) {
    if (error instanceof BigQueryAccessError) return noAccess(error);
    throw error;
  }
  if (!found)
    return {
      ...base,
      status: "pending",
      message: `Linked to project ${link.project} (${link.location}), but Google has not created the dataset ${dataset} yet. The first daily export usually arrives within a day of linking; Pragnatics checks again every 6 hours. If it never comes, check that ${email} has ${ROLES} on the project.`,
    };
  let days: string[];
  let intraday: string[];
  try {
    ({ days, intraday } = await bigQuery.exportTables(link.project, dataset, signal));
  } catch (error) {
    if (error instanceof BigQueryAccessError) return noAccess(error);
    throw error;
  }
  const location = found.location ?? link.location;
  const streaming = link.streamingExportEnabled || intraday.length > 0;
  if (!days.length && !intraday.length)
    return {
      ...base,
      streaming,
      location,
      status: "pending",
      message: `Dataset ${link.project}.${dataset} exists but has no daily table (events_YYYYMMDD) yet. Google writes the first one after the first full day of the export.`,
    };
  const daily = days.length
    ? `${days.length} day table(s) of ${link.project}.${dataset} (${location}), ${days[0]} to ${days.at(-1)}`
    : `no day table of ${link.project}.${dataset} (${location}) yet`;
  const filling = intraday.length
    ? `; streaming export on: ${intraday.length} intraday table(s) (${intraday.join(", ")}) are read while those days have no day table`
    : streaming
      ? "; streaming export on, no intraday table now"
      : "";
  return {
    ...base,
    streaming,
    location,
    status: "ready",
    message: `Reading ${daily}${filling}.`,
    ...(days.length
      ? { tables: { first: days[0] as string, last: days.at(-1) as string, count: days.length } }
      : {}),
    intraday,
    days,
  };
}

// ---------------------------------------------------------------------------
// The query of one day table
// ---------------------------------------------------------------------------

/** A day's table: the daily `events_YYYYMMDD`, or the streaming export's `events_intraday_YYYYMMDD`. */
export const dayTable = (day: string, intraday = false) =>
  `events_${intraday ? "intraday_" : ""}${day.replaceAll("-", "")}`;

/**
 * The query for one day table: only the columns Pragnatics uses (BigQuery bills
 * by the columns read), ordered so each visit's rows come together and in
 * time order. `batch` reads GA4's batch fields, which order events that share
 * a time; tables written before Google added them lack them. `intraday` reads
 * the day's intraday table (streaming export) instead: Google documents the
 * same schema, with first-touch `traffic_source`, `user_ltv`,
 * `is_active_user` and `publisher` not filled (Pragnatics reads none of them).
 */
export function dayQuery(
  project: string,
  dataset: string,
  day: string,
  batch = true,
  intraday = false,
) {
  const table = `\`${project}.${dataset}.${dayTable(day, intraday)}\``;
  const batchCols = batch
    ? "batch_page_id, batch_ordering_id, batch_event_index"
    : "null as batch_page_id, null as batch_ordering_id, null as batch_event_index";
  return `select event_timestamp, event_name, user_pseudo_id, user_first_touch_timestamp,
  (select value.int_value from unnest(event_params) where key = 'ga_session_id') as session_id,
  event_params,
  device.category as device, device.web_info.browser as browser,
  device.operating_system as os, device.language as language,
  geo.country as country, geo.region as region, geo.city as city,
  collected_traffic_source.manual_source as utm_source,
  collected_traffic_source.manual_medium as utm_medium,
  collected_traffic_source.manual_campaign_name as utm_campaign,
  collected_traffic_source.manual_content as utm_content,
  collected_traffic_source.manual_term as utm_term,
  collected_traffic_source.gclid as gclid, collected_traffic_source.dclid as dclid,
  event_value_in_usd, ${batchCols}
from ${table}
order by user_pseudo_id, session_id, event_timestamp, batch_page_id, batch_ordering_id, batch_event_index, event_name`;
}
