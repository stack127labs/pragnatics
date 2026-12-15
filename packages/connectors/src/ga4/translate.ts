// Turns Google Analytics Data API and Admin API answers into Pragnatics rows.
//
// - The envelope of an answer must match (the headers name exactly the
//   dimensions and metrics asked), or the sync stops with a ServiceFormatError
//   (Google changed its API).
// - Rows are checked one by one. A bad row is set aside (rejected), so one
//   strange row never blocks a sync.
// - Days are the property's days (its time zone), as GA4 gives them
//   (20251115 becomes 2025-11-15). They are never moved into another zone.

import { ServiceFormatError } from "../types.ts";

/** A row Pragnatics could not read, set aside with its reason. */
export interface Ga4Reject {
  sourceId: string;
  reason: string;
  raw: unknown;
}

/** One report row: its dimension values (in the order asked) and metric values. */
export interface Ga4Row {
  keys: string[];
  values: number[];
}

/** What GA4 says is left of the property's token budget after an answer. */
export interface Ga4Quota {
  tokensPerDay: { consumed: number; remaining: number } | null;
  tokensPerHour: { consumed: number; remaining: number } | null;
  tokensPerProjectPerHour: { consumed: number; remaining: number } | null;
  serverErrorsPerProjectPerHour: { consumed: number; remaining: number } | null;
}

export interface Ga4Report {
  rows: Ga4Row[];
  rejected: Ga4Reject[];
  /** Rows GA4 has for the whole request (all pages). */
  rowCount: number;
  /** GA4 grouped the rarest values of a dimension into an `(other)` row. */
  otherRow: boolean;
  /**
   * Why GA4's answer is not the whole data, from its response metadata:
   * sampling, the `(other)` row, truncation, an empty reason. Empty when GA4
   * says nothing is left out. Thresholding is not here (see `thresholded`).
   */
  incomplete: string[];
  /**
   * GA4's `subjectToThresholding`: the report only gives rows above GA4's
   * thresholds. Rows it gives are exact; a row that is missing may have been
   * withheld (or had no users), so it is not 0.
   */
  thresholded: boolean;
  quota: Ga4Quota | null;
  timeZone: string | null;
  currency: string | null;
}

/** Rows a report may set aside before Pragnatics assumes Google's format changed: over 10 and over 1%. */
const MAX_REJECTED = { rows: 10, share: 0.01 };

function formatError(what: string, expected: string): ServiceFormatError {
  return new ServiceFormatError(
    `Google's answer to ${what} is not in the expected format (expected ${expected}). ` +
      "Google may have changed the Google Analytics API: check for a Pragnatics update.",
  );
}

const object = (what: string, value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw formatError(what, "{…}");
  return value as Record<string, unknown>;
};

/** A list field that Google leaves out when it is empty. */
const listField = (what: string, body: Record<string, unknown>, name: string) => {
  const list = body[name];
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw formatError(what, `{"${name}": […]}`);
  return list as unknown[];
};

const DATE = /^\d{8}$/;
/** GA4's 20251115 as 2025-11-15. */
export const ga4Date = (value: string) =>
  `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;

const headerNames = (what: string, body: Record<string, unknown>, name: string) =>
  listField(what, body, name).map((h) => {
    const n = (h as { name?: unknown })?.name;
    if (typeof n !== "string") throw formatError(what, `${name}[].name`);
    return n;
  });

const quotaPart = (value: unknown) => {
  const v = value as { consumed?: unknown; remaining?: unknown } | undefined;
  if (!v || typeof v !== "object") return null;
  return {
    consumed: typeof v.consumed === "number" ? v.consumed : 0,
    remaining: typeof v.remaining === "number" ? v.remaining : 0,
  };
};

/** The property quota part of an answer (asked with returnPropertyQuota). */
export function translateQuota(value: unknown): Ga4Quota | null {
  if (!value || typeof value !== "object") return null;
  const q = value as Record<string, unknown>;
  return {
    tokensPerDay: quotaPart(q.tokensPerDay),
    tokensPerHour: quotaPart(q.tokensPerHour),
    tokensPerProjectPerHour: quotaPart(q.tokensPerProjectPerHour),
    serverErrorsPerProjectPerHour: quotaPart(q.serverErrorsPerProjectPerHour),
  };
}

/** One row, or the reason it cannot be read. */
function readRow(
  dimensions: readonly string[],
  metrics: readonly string[],
  keys: unknown[],
  values: unknown[],
): Ga4Row | string {
  if (keys.length !== dimensions.length || keys.some((k) => typeof k !== "string"))
    return `expected ${dimensions.length} dimension values`;
  if (values.length !== metrics.length) return `expected ${metrics.length} metric values`;
  const numbers = values.map((v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN));
  const bad = numbers.findIndex((n) => !Number.isFinite(n));
  if (bad >= 0) return `${metrics[bad]} is not a number`;
  const texts = [...(keys as string[])];
  const dateAt = dimensions.indexOf("date");
  if (dateAt >= 0) {
    const d = texts[dateAt] as string;
    if (!DATE.test(d) || Number.isNaN(Date.parse(ga4Date(d)))) return "date is not a valid date";
    texts[dateAt] = ga4Date(d);
  }
  const hourAt = dimensions.indexOf("dateHour");
  if (hourAt >= 0) {
    const h = texts[hourAt] as string;
    if (
      !/^\d{10}$/.test(h) ||
      Number(h.slice(8)) > 23 ||
      Number.isNaN(Date.parse(ga4Date(h.slice(0, 8))))
    )
      return "dateHour is not a valid hour";
  }
  return { keys: texts, values: numbers };
}

/** The reason for rows a thresholded report may leave out (`thresholded`). */
export const THRESHOLDING_NOTE = "GA4 may have withheld small numbers (thresholding)";

/**
 * Why a runReport answer leaves data out, from its ResponseMetaData:
 * `samplingMetadatas` (sampled), `dataLossFromOtherRow` (rare values grouped
 * into "(other)"), `dataTruncationReasons` (part of the range not served),
 * `emptyReason` (no rows, for that reason). Google documents no values for
 * `emptyReason`, so any one is taken as data GA4 did not give; a report with
 * no rows and no empty reason is ordinary emptiness (nothing matched: 0).
 * `subjectToThresholding` is not here: it only says the report is subject to
 * thresholding, not that rows were left out (see `thresholded`).
 */
export function incompleteReasons(metadata: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (Array.isArray(metadata.samplingMetadatas) && metadata.samplingMetadatas.length > 0)
    out.push("GA4 sampled the data");
  if (metadata.dataLossFromOtherRow === true) out.push('GA4 grouped some rows into "(other)"');
  if (Array.isArray(metadata.dataTruncationReasons) && metadata.dataTruncationReasons.length > 0) {
    const what = metadata.dataTruncationReasons
      .map((r) => {
        const t = r as { dataTruncationType?: unknown; dataTruncationMessage?: unknown };
        return typeof t?.dataTruncationMessage === "string" && t.dataTruncationMessage.trim()
          ? t.dataTruncationMessage.trim()
          : typeof t?.dataTruncationType === "string"
            ? t.dataTruncationType
            : "";
      })
      .filter(Boolean)
      .join("; ");
    out.push(`GA4 truncated the data${what ? ` (${what.slice(0, 200)})` : ""}`);
  }
  if (typeof metadata.emptyReason === "string" && metadata.emptyReason.trim())
    out.push(`GA4 gave no rows (${metadata.emptyReason.trim().slice(0, 200)})`);
  return out;
}

/**
 * runReport: rows for the dimensions and metrics asked, in that order. A
 * `date` dimension must be a day (20251115) and is given back as 2025-11-15;
 * a metric value must be a number.
 */
export function translateReport(
  dimensions: readonly string[],
  metrics: readonly string[],
  value: unknown,
): Ga4Report {
  const what = `runReport (${dimensions.join(", ") || "totals"})`;
  const body = object(what, value);
  const dims = headerNames(what, body, "dimensionHeaders");
  const mets = headerNames(what, body, "metricHeaders");
  const list = listField(what, body, "rows");
  // GA4 leaves the headers out of an empty answer.
  if (
    (list.length > 0 || dims.length > 0 || mets.length > 0) &&
    (dims.join() !== dimensions.join() || mets.join() !== metrics.join())
  )
    throw formatError(
      what,
      `dimensions ${dimensions.join(", ")} and metrics ${metrics.join(", ")}`,
    );
  const out: Ga4Report = {
    rows: [],
    rejected: [],
    rowCount: typeof body.rowCount === "number" ? body.rowCount : 0,
    otherRow: false,
    incomplete: [],
    thresholded: false,
    quota: translateQuota(body.propertyQuota),
    timeZone: null,
    currency: null,
  };
  const metadata = (body.metadata ?? {}) as Record<string, unknown>;
  out.otherRow = metadata.dataLossFromOtherRow === true;
  out.incomplete = incompleteReasons(metadata);
  out.thresholded = metadata.subjectToThresholding === true;
  if (typeof metadata.timeZone === "string") out.timeZone = metadata.timeZone;
  if (typeof metadata.currencyCode === "string") out.currency = metadata.currencyCode;
  for (const [index, raw] of list.entries()) {
    const row = raw as { dimensionValues?: unknown; metricValues?: unknown };
    const keys = Array.isArray(row?.dimensionValues)
      ? row.dimensionValues.map((v) => (v as { value?: unknown })?.value)
      : [];
    const values = Array.isArray(row?.metricValues)
      ? row.metricValues.map((v) => (v as { value?: unknown })?.value)
      : [];
    const read = readRow(dimensions, metrics, keys, values);
    if (typeof read === "string")
      out.rejected.push({
        sourceId: `${what}:${keys.map(String).join("|") || index}`.slice(0, 500),
        reason: read,
        raw,
      });
    else out.rows.push(read);
  }
  if (
    out.rejected.length > MAX_REJECTED.rows &&
    out.rejected.length > list.length * MAX_REJECTED.share
  )
    throw new ServiceFormatError(
      `Google's answer to ${what} has ${out.rejected.length} of ${list.length} rows Pragnatics cannot read ` +
        `(first: ${out.rejected[0]?.reason}). Google may have changed the Google Analytics API: check for a Pragnatics update.`,
    );
  return out;
}

/** A GA4 property the key can read, from the Admin API. */
export interface Ga4PropertySummary {
  /** The numeric property ID (412345678). */
  propertyId: string;
  displayName: string;
  account: string;
  propertyType: string | null;
}

/** accountSummaries.list: every property of every account the key can read. */
export function translateAccountSummaries(value: unknown): {
  properties: Ga4PropertySummary[];
  nextPageToken: string | null;
} {
  const what = "accountSummaries.list";
  const body = object(what, value);
  const properties: Ga4PropertySummary[] = [];
  for (const raw of listField(what, body, "accountSummaries")) {
    const account = object(what, raw);
    for (const p of listField(what, account, "propertySummaries")) {
      const prop = p as { property?: unknown; displayName?: unknown; propertyType?: unknown };
      const id =
        typeof prop.property === "string" ? /^properties\/(\d+)$/.exec(prop.property) : null;
      if (!id?.[1]) continue;
      properties.push({
        propertyId: id[1],
        displayName: typeof prop.displayName === "string" ? prop.displayName : "",
        account: typeof account.displayName === "string" ? account.displayName : "",
        propertyType: typeof prop.propertyType === "string" ? prop.propertyType : null,
      });
    }
  }
  return {
    properties,
    nextPageToken:
      typeof body.nextPageToken === "string" && body.nextPageToken ? body.nextPageToken : null,
  };
}

/** A property's settings, from the Admin API. */
export interface Ga4Property {
  propertyId: string;
  displayName: string;
  timeZone: string;
  currency: string;
  /** GOOGLE_ANALYTICS_STANDARD or GOOGLE_ANALYTICS_360 (ten times the tokens). */
  serviceLevel: string | null;
  createTime: string | null;
}

/** properties.get. */
export function translateProperty(value: unknown): Ga4Property {
  const what = "properties.get";
  const body = object(what, value);
  const id = typeof body.name === "string" ? /^properties\/(\d+)$/.exec(body.name) : null;
  if (!id?.[1] || typeof body.timeZone !== "string" || typeof body.currencyCode !== "string")
    throw formatError(what, "name, timeZone and currencyCode");
  return {
    propertyId: id[1],
    displayName: typeof body.displayName === "string" ? body.displayName : "",
    timeZone: body.timeZone,
    currency: body.currencyCode,
    serviceLevel: typeof body.serviceLevel === "string" ? body.serviceLevel : null,
    createTime: typeof body.createTime === "string" ? body.createTime : null,
  };
}

/** getMetadata: the API names of every dimension and metric of the property. */
export function translateMetadata(value: unknown): { dimensions: string[]; metrics: string[] } {
  const what = "getMetadata";
  const body = object(what, value);
  const names = (name: string) =>
    listField(what, body, name)
      .map((x) => (x as { apiName?: unknown })?.apiName)
      .filter((n): n is string => typeof n === "string");
  return { dimensions: names("dimensions"), metrics: names("metrics") };
}
