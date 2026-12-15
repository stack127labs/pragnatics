// A test day of GA4's BigQuery export, as the day query (bigquery.ts,
// dayQuery) returns it, in BigQuery's answer format. Built from Google's
// documented export schema (https://support.google.com/analytics/answer/7029846):
// no real export of the test property existed yet when it was written.

import type { BigQueryField } from "../bigquery.ts";

const text = (name: string): BigQueryField => ({ name, type: "STRING", mode: "NULLABLE" });
const int = (name: string): BigQueryField => ({ name, type: "INTEGER", mode: "NULLABLE" });

/** The columns of the day query, as BigQuery describes them. */
export const DAY_SCHEMA: BigQueryField[] = [
  int("event_timestamp"),
  text("event_name"),
  text("user_pseudo_id"),
  int("user_first_touch_timestamp"),
  int("session_id"),
  {
    name: "event_params",
    type: "RECORD",
    mode: "REPEATED",
    fields: [
      text("key"),
      {
        name: "value",
        type: "RECORD",
        mode: "NULLABLE",
        fields: [
          text("string_value"),
          int("int_value"),
          { name: "float_value", type: "FLOAT", mode: "NULLABLE" },
          { name: "double_value", type: "FLOAT", mode: "NULLABLE" },
        ],
      },
    ],
  },
  text("device"),
  text("browser"),
  text("os"),
  text("language"),
  text("country"),
  text("region"),
  text("city"),
  text("utm_source"),
  text("utm_medium"),
  text("utm_campaign"),
  text("utm_content"),
  text("utm_term"),
  text("gclid"),
  text("dclid"),
  { name: "event_value_in_usd", type: "FLOAT", mode: "NULLABLE" },
  int("batch_page_id"),
  int("batch_ordering_id"),
  int("batch_event_index"),
];

type Param = [string, string | number];

/** One export row as plain values (what parseRows gives back). */
export function exportRow(row: {
  at: string;
  name: string;
  user: string | null;
  session: number | null;
  firstTouch?: string;
  params?: Param[];
  device?: string;
  browser?: string;
  os?: string;
  language?: string;
  country?: string;
  region?: string;
  city?: string;
  utm?: { source?: string; medium?: string; campaign?: string };
  gclid?: string;
  usd?: number;
  batch?: [number, number, number];
}) {
  const micros = (iso: string) => String(Date.parse(iso) * 1000);
  const params: Param[] = [
    ...(row.session === null ? [] : [["ga_session_id", row.session] as Param]),
    ...(row.params ?? []),
  ];
  return {
    event_timestamp: micros(row.at),
    event_name: row.name,
    user_pseudo_id: row.user,
    user_first_touch_timestamp: row.firstTouch ? micros(row.firstTouch) : null,
    session_id: row.session === null ? null : String(row.session),
    event_params: params.map(([key, v]) => ({
      key,
      value: {
        string_value: typeof v === "string" ? v : null,
        int_value: typeof v === "number" && Number.isInteger(v) ? String(v) : null,
        float_value: null,
        double_value: typeof v === "number" && !Number.isInteger(v) ? String(v) : null,
      },
    })),
    device: row.device ?? "desktop",
    browser: row.browser ?? "Chrome",
    os: row.os ?? "Windows",
    language: row.language ?? "en-us",
    country: row.country ?? "United States",
    region: row.region ?? "California",
    city: row.city ?? "San Jose",
    utm_source: row.utm?.source ?? null,
    utm_medium: row.utm?.medium ?? null,
    utm_campaign: row.utm?.campaign ?? null,
    utm_content: null,
    utm_term: null,
    gclid: row.gclid ?? null,
    dclid: null,
    event_value_in_usd: row.usd === undefined ? null : String(row.usd),
    batch_page_id: row.batch ? String(row.batch[0]) : null,
    batch_ordering_id: row.batch ? String(row.batch[1]) : null,
    batch_event_index: row.batch ? String(row.batch[2]) : null,
  };
}

export type ExportRowValues = ReturnType<typeof exportRow>;

/** Plain values in BigQuery's answer format (`{f: [{v}]}`, nested for records and lists). */
export function encodeRows(fields: BigQueryField[], rows: Record<string, unknown>[]) {
  const cell = (field: BigQueryField, v: unknown): unknown => {
    if (field.mode === "REPEATED") return (v as unknown[]).map((item) => ({ v: one(field, item) }));
    return one(field, v);
  };
  const one = (field: BigQueryField, v: unknown): unknown => {
    if (v === null || v === undefined) return null;
    if (field.type === "RECORD") return record(field.fields ?? [], v as Record<string, unknown>);
    return String(v);
  };
  const record = (fs: BigQueryField[], v: Record<string, unknown>) => ({
    f: fs.map((f) => ({ v: cell(f, v[f.name]) })),
  });
  return rows.map((r) => record(fields, r));
}

const PAGE = "https://example.com";
const T0 = "2026-11-26T15:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(T0) + seconds * 1000).toISOString();

/**
 * One day (2026-11-26, a New York day), ordered as the day query orders it:
 * by visitor, visit and time.
 *
 * - Visitor 111.1 (United States, desktop): one visit with first_visit,
 *   session_start, two page views (the first with UTM tags and a gclid,
 *   referred by Google; the second referred by the site itself), a scroll and
 *   an ad_click key event with a property and revenue, and a final
 *   user_engagement (the visit's last activity).
 * - Visitor 222.2 (Türkiye, mobile Safari): one page view, sent twice
 *   identically (GA4 can export duplicates).
 * - A row without user_pseudo_id (consent mode) and one without ga_session_id.
 */
export const DAY_ROWS = [
  exportRow({
    at: at(0),
    name: "first_visit",
    user: "111.1",
    session: 1001,
    firstTouch: T0,
    params: [
      [
        "page_location",
        `${PAGE}/shop/trail-shoe-sizes?utm_source=newsletter&utm_medium=email&gclid=abc`,
      ],
    ],
    utm: { source: "newsletter", medium: "email", campaign: "nov" },
    gclid: "abc",
    batch: [1, 1, 0],
  }),
  exportRow({
    at: at(0),
    name: "page_view",
    user: "111.1",
    session: 1001,
    firstTouch: T0,
    params: [
      [
        "page_location",
        `${PAGE}/shop/trail-shoe-sizes?utm_source=newsletter&utm_medium=email&gclid=abc`,
      ],
      ["page_title", "Shoe Sizes"],
      ["page_referrer", "https://www.google.com/"],
      ["ga_session_number", 1],
    ],
    utm: { source: "newsletter", medium: "email", campaign: "nov" },
    gclid: "abc",
    batch: [1, 1, 1],
  }),
  exportRow({
    at: at(0),
    name: "session_start",
    user: "111.1",
    session: 1001,
    firstTouch: T0,
    params: [["page_location", `${PAGE}/shop/trail-shoe-sizes`]],
    batch: [1, 1, 2],
  }),
  exportRow({
    at: at(5),
    name: "scroll",
    user: "111.1",
    session: 1001,
    firstTouch: T0,
    params: [
      ["page_location", `${PAGE}/shop/trail-shoe-sizes`],
      ["percent_scrolled", 90],
      ["engagement_time_msec", 5000],
    ],
    batch: [1, 2, 0],
  }),
  exportRow({
    at: at(20),
    name: "page_view",
    user: "111.1",
    session: 1001,
    firstTouch: T0,
    params: [
      ["page_location", `${PAGE}/blog`],
      ["page_title", "Blog"],
      ["page_referrer", `${PAGE}/shop/trail-shoe-sizes`],
      ["engagement_time_msec", 15000],
    ],
    batch: [2, 1, 0],
  }),
  exportRow({
    at: at(30),
    name: "ad_click",
    user: "111.1",
    session: 1001,
    firstTouch: T0,
    params: [
      ["page_location", `${PAGE}/blog`],
      ["ad_unit", "top"],
      ["value", 0.5],
      ["engagement_time_msec", 10000],
    ],
    usd: 0.5,
    batch: [2, 2, 0],
  }),
  exportRow({
    at: at(40),
    name: "user_engagement",
    user: "111.1",
    session: 1001,
    firstTouch: T0,
    params: [
      ["page_location", `${PAGE}/blog`],
      ["engagement_time_msec", 60000],
    ],
    batch: [2, 3, 0],
  }),
  exportRow({
    at: at(100),
    name: "page_view",
    user: "222.2",
    session: 2002,
    firstTouch: at(100),
    params: [
      ["page_location", `${PAGE}/Blog/`],
      ["page_title", "Blog"],
    ],
    device: "mobile",
    browser: "Safari",
    os: "iOS",
    country: "Türkiye",
    region: "Istanbul",
    city: "Istanbul",
  }),
  exportRow({
    at: at(100),
    name: "page_view",
    user: "222.2",
    session: 2002,
    firstTouch: at(100),
    params: [
      ["page_location", `${PAGE}/Blog/`],
      ["page_title", "Blog"],
    ],
    device: "mobile",
    browser: "Safari",
    os: "iOS",
    country: "Türkiye",
    region: "Istanbul",
    city: "Istanbul",
  }),
  exportRow({
    at: at(200),
    name: "page_view",
    user: "333.3",
    session: null,
    params: [["page_location", `${PAGE}/x`]],
  }),
  exportRow({
    at: at(300),
    name: "page_view",
    user: null,
    session: 3003,
    params: [["page_location", `${PAGE}/y`]],
  }),
];
