// Shapes Pragnatics expects from the Umami API (checked against Umami 3.x).
// Every answer is checked before use, so a changed API fails loudly with a
// clear message instead of storing wrong data quietly.
//
// - The envelope of an answer (lists, counts, totals) must match, or the sync
//   stops with a ServiceFormatError (a problem that will not fix itself).
// - Single rows are checked one by one. A bad row is set aside (rejected), so
//   one strange row never blocks a sync.

import { z } from "zod";
import { ServiceFormatError } from "../types.ts";

const text = z.string().nullish();
const instant = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "not a valid date");
/** Umami sends some numbers as strings, and older versions as { value }. */
const count = z.preprocess(
  (v) => (v && typeof v === "object" && "value" in v ? (v as { value: unknown }).value : v),
  z
    .union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
    .pipe(z.number().int().nonnegative()),
);

export const umamiEventRow = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  visitId: z.string().min(1),
  createdAt: instant,
  eventType: z.coerce.number().int(),
  hostname: text,
  urlPath: text,
  urlQuery: text,
  referrerPath: text,
  referrerQuery: text,
  referrerDomain: text,
  country: text,
  city: text,
  device: text,
  os: text,
  browser: text,
  pageTitle: text,
  eventName: text,
  hasData: z
    .union([z.boolean(), z.number()])
    .nullish()
    .transform((v) => Boolean(v)),
});

export const umamiSessionRow = z.object({
  id: z.string().min(1),
  browser: text,
  os: text,
  device: text,
  screen: text,
  language: text,
  country: text,
  region: text,
  city: text,
});

export const umamiEventDataRow = z.object({
  dataKey: z.string().min(1),
  dataType: z.coerce.number().int(),
  stringValue: text,
  numberValue: z.union([z.string(), z.number()]).nullish(),
  dateValue: text,
});

/** A page of a list answer. Rows are checked one by one later. */
export const umamiPage = z.object({
  data: z.array(z.unknown()),
  count,
  isCapped: z.boolean().optional(),
});

export const umamiStats = z.object({
  pageviews: count,
  visitors: count,
  visits: count,
  bounces: count,
  totaltime: count,
});

export const umamiDateRange = z.union([
  z.object({ startDate: instant.nullable(), endDate: instant.nullable() }),
  z
    .object({ mindate: z.unknown(), maxdate: z.unknown() })
    .refine((value) => Object.hasOwn(value, "mindate") && Object.hasOwn(value, "maxdate")),
]);

/** GET /api/websites/:id: the website's name and domain (other fields are not used). */
export const umamiWebsite = z.object({
  name: z.string().nullish(),
  domain: z.string().nullish(),
});

export const umamiMetricValues = z.array(z.object({ x: z.string().nullish(), y: count }));

export type UmamiEventRow = z.infer<typeof umamiEventRow>;
export type UmamiSessionRow = z.infer<typeof umamiSessionRow>;
export type UmamiEventDataRow = z.infer<typeof umamiEventDataRow>;

/** One short line naming the first problem, for error messages and rejects. */
export function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "unexpected format";
  const where = issue.path.length > 0 ? issue.path.join(".") : "answer";
  const more = error.issues.length > 1 ? ` (+${error.issues.length - 1} more)` : "";
  return `${where}: ${issue.message}${more}`;
}

/** Checks a whole answer. Throws ServiceFormatError naming the endpoint and the problem. */
export function parseAnswer<T>(schema: z.ZodType<T>, value: unknown, endpoint: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ServiceFormatError(
    `Umami's answer to ${endpoint} is not in the expected format (${describeIssues(result.error)}). ` +
      "Umami may have changed: check that this Pragnatics version supports your Umami version.",
  );
}
