// Turns Search Console API answers into Pragnatics rows.
//
// - The envelope of an answer must match, or the sync stops with a
//   ServiceFormatError (Google changed its API).
// - Rows are checked one by one. A bad row is set aside (rejected), so one
//   strange row never blocks a sync.
// - Dates and hours are Pacific Time, as Google gives them. They are kept as
//   given and never moved into another time zone.

import { z } from "zod";
import { ServiceFormatError } from "../types.ts";

/** A row Pragnatics could not read, set aside with its reason. */
export interface GscReject {
  sourceId: string;
  reason: string;
  raw: unknown;
}

export interface GscTranslated<T> {
  rows: T[];
  rejected: GscReject[];
}

/** Rows a list may set aside before Pragnatics assumes Google's format changed: over 10 and over 1%. */
const MAX_REJECTED = { rows: 10, share: 0.01 };

function formatError(what: string, expected: string): ServiceFormatError {
  return new ServiceFormatError(
    `Google's answer to ${what} is not in the expected format (expected ${expected}). ` +
      "Google may have changed the Search Console API: check for a Pragnatics update.",
  );
}

function describe(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "unexpected format";
  const where = issue.path.length > 0 ? issue.path.join(".") : "row";
  return `${where}: ${issue.message}`;
}

/** Reads every row of a list, setting bad rows aside. */
function readRows<T>(
  what: string,
  list: unknown[],
  schema: z.ZodType<T>,
  id: (raw: unknown, index: number) => string,
): GscTranslated<T> {
  const out: GscTranslated<T> = { rows: [], rejected: [] };
  list.forEach((raw, index) => {
    const parsed = schema.safeParse(raw);
    if (parsed.success) out.rows.push(parsed.data);
    else
      out.rejected.push({
        sourceId: `${what}:${id(raw, index)}`.slice(0, 500),
        reason: describe(parsed.error),
        raw,
      });
  });
  if (
    out.rejected.length > MAX_REJECTED.rows &&
    out.rejected.length > list.length * MAX_REJECTED.share
  )
    throw new ServiceFormatError(
      `Google's answer to ${what} has ${out.rejected.length} of ${list.length} rows Pragnatics cannot read ` +
        `(first: ${out.rejected[0]?.reason}). Google may have changed the Search Console API: check for a Pragnatics update.`,
    );
  return out;
}

const object = (what: string, value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw formatError(what, "{…}");
  return value as Record<string, unknown>;
};

/** A list field that Google leaves out when it is empty. */
const listField = (what: string, value: unknown, name: string) => {
  const body = object(what, value);
  const list = body[name];
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw formatError(what, `{"${name}": […]}`);
  return list as unknown[];
};

// ---------------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------------

export interface GscSite {
  /** Exactly as Google lists it: sc-domain:example.com or https://example.com/ */
  siteUrl: string;
  permissionLevel: string;
}

const site = z.object({ siteUrl: z.string().min(1), permissionLevel: z.string() });

/** sites.list. Sites the key cannot read (siteUnverifiedUser) are left out. */
export function translateSites(value: unknown): GscSite[] {
  const list = listField("sites.list", value, "siteEntry");
  return readRows("sites.list", list, site, (_, i) => String(i))
    .rows.filter((s) => s.permissionLevel !== "siteUnverifiedUser")
    .map((s) => ({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel }));
}

// ---------------------------------------------------------------------------
// Search analytics
// ---------------------------------------------------------------------------

/** The breakdowns Pragnatics asks for, as Google names them. */
export const GSC_DIMENSIONS = [
  "date",
  "hour",
  "query",
  "page",
  "country",
  "device",
  "searchAppearance",
  "brandedClassification",
] as const;
export type GscDimension = (typeof GSC_DIMENSIONS)[number];

/** One row: its keys (one per dimension asked) and Google's numbers. */
export interface GscRow {
  keys: string[];
  clicks: number;
  impressions: number;
  /** Google's average position, or null when there were no impressions. */
  position: number | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;

/** Google sends whole numbers as doubles; anything else is a bad row. */
const whole = z.number().nonnegative().refine(Number.isSafeInteger, "not a whole number");

function rowSchema(dimensions: readonly GscDimension[]) {
  return z
    .object({
      keys: z.array(z.string()).optional(),
      clicks: whole,
      impressions: whole,
      position: z.number().nonnegative().optional(),
    })
    .superRefine((row, ctx) => {
      const keys = row.keys ?? [];
      if (keys.length !== dimensions.length) {
        ctx.addIssue({
          code: "custom",
          path: ["keys"],
          message: `expected ${dimensions.length} keys, got ${keys.length}`,
        });
        return;
      }
      dimensions.forEach((d, i) => {
        const k = keys[i] ?? "";
        const bad =
          (d === "date" && (!DAY.test(k) || Number.isNaN(Date.parse(k)))) ||
          (d === "hour" && (!HOUR.test(k) || Number.isNaN(Date.parse(k)))) ||
          k === "";
        if (bad)
          ctx.addIssue({
            code: "custom",
            path: ["keys", i],
            message: `${d} is missing or not valid`,
          });
      });
    })
    .transform(
      (row): GscRow => ({
        keys: row.keys ?? [],
        clicks: row.clicks,
        impressions: row.impressions,
        position: row.impressions > 0 && row.position !== undefined ? row.position : null,
      }),
    );
}

export interface GscAnswer extends GscTranslated<GscRow> {
  /** byProperty, byPage or byNewsShowcasePanel, as Google says. */
  aggregation: string | null;
  /** Pacific day from which data is still being processed (date breakdown with dataState all). */
  firstIncompleteDate: string | null;
  /** Pacific hour from which data is still being processed (hour breakdown). */
  firstIncompleteHour: string | null;
}

/** searchanalytics.query: rows for the dimensions asked, in that order. */
export function translateQuery(dimensions: readonly GscDimension[], value: unknown): GscAnswer {
  const what = `searchAnalytics.query (${dimensions.join(", ") || "totals"})`;
  const body = object(what, value);
  const list = listField(what, value, "rows");
  const out = readRows(what, list, rowSchema(dimensions), (raw, index) => {
    const keys = (raw as { keys?: unknown })?.keys;
    return Array.isArray(keys) ? keys.join("|") : String(index);
  });
  const metadata = (body.metadata ?? {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    ...out,
    aggregation: text(body.responseAggregationType),
    firstIncompleteDate: text(metadata.firstIncompleteDate),
    firstIncompleteHour: text(metadata.firstIncompleteHour),
  };
}

// ---------------------------------------------------------------------------
// Sitemaps
// ---------------------------------------------------------------------------

export interface GscSitemap {
  path: string;
  type: string | null;
  isIndex: boolean | null;
  isPending: boolean | null;
  lastSubmitted: Date | null;
  lastDownloaded: Date | null;
  warnings: number | null;
  errors: number | null;
  /** Submitted URLs per content type. Google's "indexed" is always 0 and is not kept. */
  contents: { type: string; submitted: number }[];
}

/** Google sends counts as strings ("1152"). */
const countText = z
  .union([z.string().regex(/^\d+$/), z.number().int().nonnegative()])
  .optional()
  .transform((v) => (v === undefined ? null : Number(v)));
const time = z
  .string()
  .optional()
  .transform((v) => {
    if (!v) return null;
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : new Date(t);
  });

const sitemap = z
  .object({
    path: z.string().min(1),
    type: z.string().optional(),
    isSitemapsIndex: z.boolean().optional(),
    isPending: z.boolean().optional(),
    lastSubmitted: time,
    lastDownloaded: time,
    warnings: countText,
    errors: countText,
    contents: z
      .array(z.object({ type: z.string(), submitted: countText }))
      .optional()
      .default([]),
  })
  .transform(
    (s): GscSitemap => ({
      path: s.path,
      type: s.type ?? null,
      isIndex: s.isSitemapsIndex ?? null,
      isPending: s.isPending ?? null,
      lastSubmitted: s.lastSubmitted,
      lastDownloaded: s.lastDownloaded,
      warnings: s.warnings,
      errors: s.errors,
      contents: s.contents.map((c) => ({ type: c.type, submitted: c.submitted ?? 0 })),
    }),
  );

export function translateSitemaps(value: unknown): GscTranslated<GscSitemap> {
  const list = listField("sitemaps.list", value, "sitemap");
  return readRows("sitemaps.list", list, sitemap, (raw, index) => {
    const path = (raw as { path?: unknown })?.path;
    return typeof path === "string" ? path : String(index);
  });
}

// ---------------------------------------------------------------------------
// URL inspection
// ---------------------------------------------------------------------------

export interface GscInspection {
  page: string;
  verdict: string | null;
  coverageState: string | null;
  indexingState: string | null;
  robotsTxtState: string | null;
  pageFetchState: string | null;
  lastCrawlAt: Date | null;
  googleCanonical: string | null;
  userCanonical: string | null;
  crawledAs: string | null;
  referringUrls: string[] | null;
  sitemaps: string[] | null;
}

const optionalText = z
  .string()
  .optional()
  .transform((v) => v ?? null);
const textList = z
  .array(z.string())
  .optional()
  .transform((v) => v ?? null);
const indexStatus = z.object({
  verdict: optionalText,
  coverageState: optionalText,
  indexingState: optionalText,
  robotsTxtState: optionalText,
  pageFetchState: optionalText,
  lastCrawlTime: time,
  googleCanonical: optionalText,
  userCanonical: optionalText,
  crawledAs: optionalText,
  referringUrls: textList,
  sitemap: textList,
});

/** urlInspection.index.inspect: the index status part (Google's AMP and rich result parts are not kept). */
export function translateInspection(value: unknown, page: string): GscInspection {
  const what = "urlInspection.index.inspect";
  const result = object(what, object(what, value).inspectionResult);
  const parsed = indexStatus.safeParse(result.indexStatusResult ?? {});
  if (!parsed.success) throw formatError(what, `indexStatusResult (${describe(parsed.error)})`);
  const s = parsed.data;
  return {
    page,
    verdict: s.verdict,
    coverageState: s.coverageState,
    indexingState: s.indexingState,
    robotsTxtState: s.robotsTxtState,
    pageFetchState: s.pageFetchState,
    lastCrawlAt: s.lastCrawlTime,
    googleCanonical: s.googleCanonical,
    userCanonical: s.userCanonical,
    crawledAs: s.crawledAs,
    referringUrls: s.referringUrls,
    sitemaps: s.sitemap,
  };
}
