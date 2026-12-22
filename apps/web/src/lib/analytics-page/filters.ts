// The filter picker's rules: field groups, what each field is, whether a field can be used and why not, and the notes.
import {
  type AnalyticsSearch,
  type ConnectorCapabilities,
  countryName,
  daysSpan,
  FILTER_KEYS,
  type FilterKey,
  type PageFilter,
  rangeOf,
  rowName,
  type StatsMeta,
  setFilter,
} from "../analytics.ts";
import type { FieldState } from "../filters.ts";
import { FIELD_LABEL } from "./cards.ts";

// ---------------------------------------------------------------------------
// Filters (components/dashboard/Filters.tsx; the generic rules in lib/filters.ts)
// ---------------------------------------------------------------------------

/** A value as chips and pop-ups show it: countries by name. */
export const filterValueName = (field: FilterKey, value: string, locale?: string) =>
  value === ""
    ? rowName(field, null)
    : field === "country" && /^[A-Za-z]{2}$/.test(value)
      ? countryName(value.toUpperCase(), locale)
      : value;

/** A group of the filter menu: a list card's fields under its name. */
export type FieldGroupId = "pages" | "sources" | "locations" | "devices" | "events";

export interface FieldGroup {
  id: FieldGroupId;
  title: string;
  fields: FilterKey[];
}

/**
 * The filter menu's groups, in order (the cards' order and names). The menu
 * lists the groups; a group's pop-up has one tab per field, in this order.
 */
export const FIELD_GROUPS: FieldGroup[] = [
  { id: "pages", title: "Pages", fields: ["page", "entry_page", "exit_page", "group", "title"] },
  {
    id: "sources",
    title: "Sources",
    fields: [
      "referrer",
      "channel",
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_content",
      "utm_term",
    ],
  },
  { id: "locations", title: "Locations", fields: ["country", "region", "city", "language"] },
  { id: "devices", title: "Devices", fields: ["device", "browser", "os", "screen"] },
  { id: "events", title: "Events", fields: ["event"] },
];

/** The group a field is in. */
export const groupOf = (field: FilterKey): FieldGroup =>
  FIELD_GROUPS.find((g) => g.fields.includes(field)) as FieldGroup;

/** In a sentence, for "No … in this range" and "Search …": "pages", "UTM sources". */
export const FIELD_WHAT: Record<FilterKey, string> = {
  group: "page groups",
  page: "pages",
  title: "page titles",
  entry_page: "entry pages",
  exit_page: "exit pages",
  channel: "channels",
  referrer: "referrers",
  utm_source: "UTM sources",
  utm_medium: "UTM mediums",
  utm_campaign: "UTM campaigns",
  utm_content: "UTM contents",
  utm_term: "UTM terms",
  country: "countries",
  region: "regions",
  city: "cities",
  language: "languages",
  device: "devices",
  browser: "browsers",
  os: "operating systems",
  screen: "screen sizes",
  event: "events",
};

export interface FieldContext {
  caps: ConnectorCapabilities | undefined;
  /** Which days answer this range (the page's overview); undefined until it comes. */
  days: StatsMeta["days"] | undefined;
  /** A mixed range's parts (the overview's meta.parts). */
  parts?: StatsMeta["parts"];
  /** The fields filtered now, in the address's order (FILTER_KEYS). */
  active: FilterKey[];
  /** "GA4", for "Not in GA4's daily totals". */
  service: string;
  /** Whether the project has page groups. */
  groups: boolean;
  locale?: string;
}

const listAnd = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");

/**
 * Why the connector's daily totals can't filter by `field` with the other
 * active fields, or null when they can. Totals answer a filter only from one
 * stored breakdown that has all its fields (capabilities: `combine`).
 */
function totalsReason(field: FilterKey, ctx: FieldContext): string | null {
  const stored = ctx.caps?.totals?.breakdowns ?? [];
  const others = ctx.active.filter((f) => f !== field);
  const has = (fields: FilterKey[]) =>
    stored.some((b) => fields.every((f) => b.fields.includes(f)));
  if (!has([field])) return `Not in ${ctx.service}'s daily totals`;
  if (has([field, ...others])) return null;
  // Name the fields it can't go with; all of them when only the set together fails.
  const clash = others.filter((o) => !has([field, o]));
  const names = (clash.length ? clash : others).map((f) => FIELD_LABEL[f]);
  return `Not with ${listAnd(names)} on ${ctx.service}'s daily totals`;
}

/** The days of a mixed range's parts of one kind: "24 – 29 Nov", or "1 – 3 Nov and 24 – 29 Nov". */
function partDays(ctx: FieldContext, days: "raw" | "totals"): string | null {
  const spans = (ctx.parts ?? []).filter((p) => p.days === days);
  if (!spans.length) return null;
  return listAnd(spans.map((p) => daysSpan(p.start, p.end, ctx.locale)));
}

/**
 * Whether the menu offers a field. Raw days filter by anything; daily totals
 * only by fields one stored breakdown has together with the other active
 * filters. On a mixed range a field that only one kind of days can answer
 * stays usable, with the days it covers. A field already filtered is always
 * usable, so its filter can be changed.
 */
export function fieldState(field: FilterKey, ctx: FieldContext): FieldState {
  const ok: FieldState = { off: null, note: null };
  if (ctx.active.includes(field)) return ok;
  if (field === "group" && !ctx.groups)
    return { off: "No page groups in this project", note: null };
  const caps = ctx.caps;
  if (!caps || (!caps.raw && !caps.totals)) return ok;
  const rawOk = !!caps.raw?.breakdowns.includes(field);
  const totalsWhy = caps.totals ? totalsReason(field, ctx) : "none";
  const days =
    ctx.days ??
    (caps.raw && !caps.totals ? "raw" : caps.totals && !caps.raw ? "totals" : undefined);
  if (days === "raw" || (days === undefined && rawOk))
    return rawOk ? ok : { off: `${ctx.service} doesn't give ${FIELD_WHAT[field]}`, note: null };
  if (days === "totals" || days === undefined) return { off: totalsWhy, note: null };
  // Mixed: each kind answers its own days.
  if (rawOk && !totalsWhy) return ok;
  if (rawOk) {
    const when = partDays(ctx, "raw");
    return { off: null, note: when ? `Only ${when}` : "Not on daily-totals days" };
  }
  if (!totalsWhy) {
    const when = partDays(ctx, "totals");
    return { off: null, note: when ? `Only ${when}` : "Only on daily-totals days" };
  }
  return { off: totalsWhy, note: null };
}

/** Fields in the address's order (FILTER_KEYS), so reasons name them in the chips' order. */
export const inKeyOrder = (fields: FilterKey[]): FilterKey[] =>
  FILTER_KEYS.filter((k) => fields.includes(k));

/**
 * The line under the fields menu when the days limit it: "Last month is
 * GA4's daily totals: some fields can't be filtered, or can't be used
 * together." Null on raw days.
 */
export function fieldsNote(
  rangeName: string,
  days: StatsMeta["days"] | undefined,
  service: string,
): string | null {
  if (days === "totals")
    return `${rangeName} is ${service}'s daily totals: some fields can't be filtered, or can't be used together.`;
  if (days === "mixed")
    return `${rangeName} has raw days and ${service}'s daily totals: some fields work only on some days.`;
  return null;
}

/**
 * What an open filter pop-up stands on: the range and every filter (each
 * field's values in order, "is" or "is not"). When the address changes under
 * an open pop-up (Back, Forward, a typed link), its draft and the numbers it
 * has seen belong to another view, so the pop-up closes. Compare and the
 * chart's step don't change its list, so they are left out.
 */
export function pickerScope(s: AnalyticsSearch, filters: PageFilter[]): string {
  const range = rangeOf(s);
  const days = range === "custom" ? `${s.from ?? ""}..${s.to ?? ""}` : range;
  return JSON.stringify([days, filters.map((f) => [f.field, !!f.not, f.values]), s.pf ?? []]);
}

/**
 * One Apply's changes (Filters' onApply: each changed field, no values to
 * remove it) made to the page's filters, kept in the address's order.
 */
export const applyFilterChanges = (filters: PageFilter[], changes: PageFilter[]): PageFilter[] =>
  changes.reduce((now, c) => setFilter(now, c.field, c.values, c.not), filters);
