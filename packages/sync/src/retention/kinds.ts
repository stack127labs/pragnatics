// What a saved month keeps: the breakdowns, the kinds of exact visitors, and the parts of a day.
import type { Limit } from "./connectors.ts";

// ---------------------------------------------------------------------------
// Saving a month as totals days
// ---------------------------------------------------------------------------

/** What the saved days can have, from the connector. */
export interface Has {
  /** Visitor IDs never reset, so a visitor's first day is known. */
  newVisitors: boolean;
  /** The raw days have key events and revenue (an export: GA4's BigQuery copy). */
  keyEvents: boolean;
  revenue: boolean;
}

export const exportedOf = (c: Pick<Limit, "config">) =>
  c.config.bigQuery !== undefined && c.config.bigQuery !== null;

export function hasOf(c: Limit): Has {
  const exported = exportedOf(c);
  const currency = c.config.currency;
  return {
    newVisitors: c.salt_period === null || c.salt_period === "fixed",
    keyEvents: exported,
    // The export's revenue is in USD; the totals tables hold the connector's currency.
    revenue: exported && (currency === undefined || currency === null || currency === "USD"),
  };
}

/** A key column of a breakdown: its totals_breakdowns column and its raw value (`x` the row). */
export interface Key {
  col: string;
  raw: string;
}

/**
 * A stored breakdown, as the raw answers count it. `visit`: visit time runs
 * to the visit's last event (whole-visit breakdowns); otherwise only the
 * matching pageviews count. `cap`: rows kept one by one per day (the first
 * key of the rest is (other)). `month`: the kind of its rows per month.
 */
export interface KindDef {
  kind: string;
  keys: Key[];
  visit: boolean;
  cap?: "pageDay" | "splitDay";
  month?: string;
}

const PATH = { col: "path", raw: "x.page_key" };
export const KINDS: KindDef[] = [
  { kind: "page", keys: [PATH], visit: false, cap: "pageDay", month: "page_month" },
  {
    kind: "entry_page",
    keys: [{ col: "path", raw: "vi.entry_page_key" }],
    visit: true,
    cap: "pageDay",
    month: "entry_page_month",
  },
  {
    kind: "traffic",
    keys: [
      { col: "channel", raw: "vi.channel" },
      { col: "utm_source", raw: "vi.utm_source" },
      { col: "utm_medium", raw: "vi.utm_medium" },
      { col: "utm_campaign", raw: "vi.utm_campaign" },
    ],
    visit: true,
  },
  {
    kind: "place",
    keys: [
      { col: "country", raw: "vr.country" },
      { col: "region", raw: "vr.region" },
      { col: "city", raw: "vr.city" },
    ],
    visit: true,
  },
  {
    kind: "tech",
    keys: [
      { col: "device", raw: "vr.device" },
      { col: "browser", raw: "vr.browser" },
      { col: "os", raw: "vr.os" },
    ],
    visit: true,
  },
  {
    kind: "page_split",
    keys: [
      PATH,
      { col: "channel", raw: "vi.channel" },
      { col: "country", raw: "vr.country" },
      { col: "device", raw: "vr.device" },
    ],
    visit: false,
    cap: "splitDay",
  },
];
export const MONTH_KINDS = KINDS.filter((k) => k.month);

/** The exact week and month visitors stored, each with its raw value (and a second for utm_source_medium). */
export const PERIOD_KINDS: { kind: string; value?: string; value2?: string; page?: boolean }[] = [
  { kind: "site" },
  { kind: "page", value: "x.page_key", page: true },
  { kind: "entry_page", value: "vi.entry_page_key", page: true },
  { kind: "channel", value: "vi.channel" },
  { kind: "utm_source", value: "vi.utm_source" },
  { kind: "utm_medium", value: "vi.utm_medium" },
  { kind: "utm_campaign", value: "vi.utm_campaign" },
  { kind: "utm_source_medium", value: "vi.utm_source", value2: "vi.utm_medium" },
  { kind: "country", value: "vr.country" },
  { kind: "region", value: "vr.region" },
  { kind: "city", value: "vr.city" },
  { kind: "device", value: "vr.device" },
  { kind: "browser", value: "vr.browser" },
  { kind: "os", value: "vr.os" },
];

/**
 * The fields whose one value's exact visitors are saved per day too: their
 * breakdowns (traffic sources, places, technology) keep several fields per
 * row, so a day's visitors of one value would otherwise be at least and at
 * most. A page, entry page and event are one row per day already.
 */
export const DAY_KINDS = [
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "country",
  "region",
  "device",
  "browser",
  "os",
];

/**
 * The parts of a saved day, each saved alone (and in its own step once a
 * connector's steps are split): the site's numbers, each breakdown, events
 * by name, and one value's visitors of each DAY_KINDS field.
 */
export const DAY_PARTS = [
  "site",
  ...KINDS.map((k) => k.kind),
  "event",
  ...DAY_KINDS.map((k) => `day:${k}`),
];

/** Every kind of exact week and month visitors a saved month keeps. */
export const PERIOD_KIND_NAMES = [...PERIOD_KINDS.map((k) => k.kind), "event"];
export const PAGE_PERIOD_KINDS = new Set(["page", "entry_page"]);
