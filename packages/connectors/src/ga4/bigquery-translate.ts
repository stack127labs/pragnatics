// GA4's BigQuery export rows → Pragnatics' raw records. Pure functions, no I/O.
// This is GA4's raw clean up step:
//
//   user_pseudo_id                 → visitor (first seen: user_first_touch_timestamp)
//   user_pseudo_id + ga_session_id → visit
//   page_view                      → pageview (page_location, page_title, page_referrer)
//   session_start, first_visit,    → engagement-only records at their own
//   user_engagement                  times: visit activity (visit time),
//                                    never counted as events
//   every other event              → event, with event_params as properties
//
// - Device, browser, OS, language, country (name → ISO code), region and city
//   are the visitor's, from its latest event read. No screen.
// - UTM tags and click IDs (gclid, dclid) come from collected_traffic_source
//   of the visit's first event that has any; click IDs in the page URL count
//   too (Pragnatics' channel rules read both). Only the kind of click ID is kept.
// - GA4 has no event IDs. Each row gets a stable ID from its visitor, time,
//   name and GA4's batch fields (and a counter for identical rows), so reading
//   a day table again updates the same rows and never duplicates them.
// - Visit time is first to last activity, the engagement-only records
//   included. GA4's engagement_time_msec is not added on top: Google sends it
//   with a later event for time already passed, so the last activity covers it.
// - Revenue: GA4's totalRevenue, the number GA4 report days use: purchase
//   revenue (purchase, ecommerce_purchase, in_app_purchase and the App Store
//   subscription events) plus ad revenue (ad_impression) minus refunds
//   (refund, app_store_refund), each event's event_value_in_usd, in US
//   dollars (GA4_REVENUE_EVENTS). Any other event's value (a lead's value, a
//   custom event's) is not revenue. Pragnatics never adds different
//   currencies (totals days are in the property's currency).
// - Key events: every event of a key event's name is flagged here. A
//   once-per-session key event counts only the first of the visit; that is
//   decided after the rows are written, over every stored row of the visit
//   (packages/sync/src/ga4-bigquery.ts, resolveSessionKeyEvents), since a
//   visit across midnight is in two day tables.

import { createHash } from "node:crypto";
import type {
  EventPropertyRecord,
  EventRecord,
  PageviewRecord,
  RawBatch,
  SourceCampaign,
  VisitorRecord,
  VisitRecord,
} from "@pragnatics/core";
import { countryCode } from "./countries.ts";

/**
 * The events GA4's totalRevenue adds up, and how: +1 adds the event's value,
 * -1 takes it away (refunds). totalRevenue is "purchase, subscription and ad
 * revenue minus refunds" (GA4 Data API schema); purchaseRevenue counts
 * purchase, ecommerce_purchase, in_app_purchase, app_store_subscription_convert
 * and app_store_subscription_renew, and adRevenue counts ad_impression.
 */
export const GA4_REVENUE_EVENTS: Readonly<Record<string, 1 | -1>> = {
  purchase: 1,
  ecommerce_purchase: 1,
  in_app_purchase: 1,
  app_store_subscription_convert: 1,
  app_store_subscription_renew: 1,
  ad_impression: 1,
  refund: -1,
  app_store_refund: -1,
};

/** GA4 events that are visit bookkeeping, not custom actions. */
export const GA4_VISIT_EVENTS = new Set(["session_start", "first_visit", "user_engagement"]);

/** GA4's own event parameters: kept out of event properties. */
export const GA4_BOOKKEEPING_PARAMS = new Set([
  "ga_session_id",
  "ga_session_number",
  "page_location",
  "page_title",
  "page_referrer",
  "engagement_time_msec",
  "engaged_session_event",
  "session_engaged",
  "entrances",
  "ignore_referrer",
  "debug_mode",
  "synthetic_bundle",
  "batch_page_id",
  "batch_ordering_id",
  "firebase_conversion",
  "firebase_event_origin",
  "firebase_screen",
  "firebase_screen_class",
  "firebase_screen_id",
  "source",
  "medium",
  "campaign",
  "campaign_id",
  "term",
  "content",
  "gclid",
  "dclid",
  "gbraid",
  "wbraid",
  "srsltid",
  "gad_source",
  "gad_campaignid",
]);

/** A key event of the property: once per event, or once per visit (session). */
export interface Ga4KeyEvent {
  name: string;
  once: "event" | "session";
}

interface ParamValue {
  string_value?: string | null;
  int_value?: string | null;
  float_value?: string | null;
  double_value?: string | null;
}

/** One row of the day query (packages/connectors/src/ga4/bigquery.ts, dayQuery). */
export interface Ga4ExportRow {
  event_timestamp: string | null;
  event_name: string | null;
  user_pseudo_id: string | null;
  user_first_touch_timestamp: string | null;
  session_id: string | null;
  event_params: { key: string | null; value: ParamValue | null }[] | null;
  device: string | null;
  browser: string | null;
  os: string | null;
  language: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  utm_term: string | null;
  gclid?: string | null;
  dclid?: string | null;
  event_value_in_usd: string | null;
  batch_page_id: string | null;
  batch_ordering_id: string | null;
  batch_event_index: string | null;
}

/** Rows that could not become Pragnatics rows, by reason (counted, never stored). */
export interface Ga4Skipped {
  /** No user_pseudo_id (for example consent mode without analytics cookies). */
  noVisitor: number;
  /** No ga_session_id. */
  noVisit: number;
  /** No time or name. */
  broken: number;
  /** Country names Pragnatics has no ISO code for (the visitor keeps no country). */
  unknownCountries: string[];
}

/** The visit key of a row, or null when it has no visitor or no visit. */
export const visitKey = (row: Pick<Ga4ExportRow, "user_pseudo_id" | "session_id">) =>
  row.user_pseudo_id && row.session_id ? `${row.user_pseudo_id}:${row.session_id}` : null;

/** "(not set)" and empty text are no value. */
const value = (v: string | null | undefined) =>
  v === null || v === undefined || v === "" || v === "(not set)"
    ? null
    : v.replaceAll("\u0000", "");

/** Microseconds since 1970 (INT64 text) as a Date (milliseconds). */
const micros = (v: string | null) => {
  if (!v || !/^\d+$/.test(v)) return null;
  const at = new Date(Number(BigInt(v) / 1000n));
  return Number.isNaN(at.getTime()) ? null : at;
};

const param = (row: Ga4ExportRow, key: string) =>
  row.event_params?.find((p) => p.key === key)?.value ?? null;
const paramText = (row: Ga4ExportRow, key: string) => {
  const v = param(row, key);
  return value(v?.string_value ?? v?.int_value ?? null);
};

/** A URL as host, path and query (without `?`), or null when it is not a URL. */
function urlParts(text: string | null) {
  if (!text) return null;
  try {
    const u = new URL(text);
    return {
      hostname: u.hostname.toLowerCase(),
      path: u.pathname || "/",
      query: u.search.replace(/^\?/, "") || null,
    };
  } catch {
    return null;
  }
}

const bareHost = (host: string) => host.replace(/^www\./, "");

/** UTM tags and the kinds of click ID of a row's collected_traffic_source, or null. */
function campaignOf(row: Ga4ExportRow): SourceCampaign | null {
  const tags = {
    utmSource: value(row.utm_source),
    utmMedium: value(row.utm_medium),
    utmCampaign: value(row.utm_campaign),
    utmContent: value(row.utm_content),
    utmTerm: value(row.utm_term),
  };
  // Only which kind of click ID, never the ID itself.
  const clickIds = (["gclid", "dclid"] as const).filter((k) => value(row[k]));
  if (!Object.values(tags).some(Boolean) && !clickIds.length) return null;
  return { ...tags, ...(clickIds.length ? { clickIds } : {}) };
}

/** A stable ID for an export row: GA4 gives events none. */
function rowId(row: Ga4ExportRow, n: number) {
  return createHash("sha256")
    .update(
      [
        row.user_pseudo_id,
        row.event_timestamp,
        row.event_name,
        row.batch_page_id ?? "",
        row.batch_ordering_id ?? "",
        row.batch_event_index ?? "",
        n,
      ].join("|"),
    )
    .digest("base64url")
    .slice(0, 24);
}

/** event_params as Pragnatics event properties, without GA4's bookkeeping keys. */
function properties(row: Ga4ExportRow): EventPropertyRecord[] {
  const out: EventPropertyRecord[] = [];
  for (const p of row.event_params ?? []) {
    if (!p.key || GA4_BOOKKEEPING_PARAMS.has(p.key) || !p.value) continue;
    const v = p.value;
    if (v.string_value !== null && v.string_value !== undefined)
      out.push({
        key: p.key,
        value: { type: "text", value: v.string_value.replaceAll("\u0000", "") },
      });
    else {
      const n = v.int_value ?? v.double_value ?? v.float_value;
      if (n !== null && n !== undefined && Number.isFinite(Number(n)))
        out.push({ key: p.key, value: { type: "number", value: String(Number(n)) } });
    }
  }
  return out;
}

/**
 * The event's revenue in US dollars as GA4's totalRevenue counts it, or null
 * when it has none: only the events of GA4_REVENUE_EVENTS (a refund's value
 * is taken away), never another event's value. Always USD: the export
 * converts every event to USD, while events sent in other currencies cannot
 * be turned into the property's currency, so one currency for all raw days
 * keeps them addable.
 */
export function revenueOf(row: Pick<Ga4ExportRow, "event_name" | "event_value_in_usd">) {
  const name = row.event_name;
  const sign =
    name && Object.hasOwn(GA4_REVENUE_EVENTS, name) ? GA4_REVENUE_EVENTS[name] : undefined;
  if (!sign) return null;
  const usd = row.event_value_in_usd === null ? Number.NaN : Number(row.event_value_in_usd);
  if (!Number.isFinite(usd)) return null;
  // A refund sent with a negative value still takes money away.
  return { revenue: sign * (sign < 0 ? Math.abs(usd) : usd), currency: "USD" };
}

/**
 * One set of complete visits (all rows of each visit together, ordered by
 * time) → Pragnatics records. `currency` is the property's currency.
 */
export function translateExportRows(
  rows: Ga4ExportRow[],
  options: { keyEvents: Ga4KeyEvent[]; currency?: string },
): { batch: RawBatch; skipped: Ga4Skipped } {
  const keyEvents = new Set(options.keyEvents.map((k) => k.name));
  const skipped: Ga4Skipped = { noVisitor: 0, noVisit: 0, broken: 0, unknownCountries: [] };
  const unknown = new Set<string>();
  const visitors = new Map<string, VisitorRecord>();
  const visits = new Map<string, VisitRecord & { campaign: SourceCampaign | null }>();
  const pageviews: PageviewRecord[] = [];
  const events: EventRecord[] = [];
  const seen = new Map<string, number>();

  for (const row of rows) {
    if (!row.user_pseudo_id) {
      skipped.noVisitor++;
      continue;
    }
    const at = micros(row.event_timestamp);
    if (!at || !row.event_name) {
      skipped.broken++;
      continue;
    }
    const visitId = visitKey(row);
    if (!visitId) {
      skipped.noVisit++;
      continue;
    }
    const visitorId = row.user_pseudo_id;

    // Visitor: details from its latest event read.
    const firstTouch = micros(row.user_first_touch_timestamp);
    const country = countryCode(row.country);
    if (!country && value(row.country)) unknown.add(row.country as string);
    const details = {
      device: value(row.device),
      browser: value(row.browser),
      os: value(row.os),
      language: value(row.language)?.toLowerCase() ?? null,
      country,
      region: value(row.region),
      city: value(row.city),
    };
    const visitor = visitors.get(visitorId);
    if (!visitor)
      visitors.set(visitorId, {
        sourceVisitorId: visitorId,
        firstSeenAt: firstTouch && firstTouch < at ? firstTouch : at,
        lastSeenAt: at,
        ...details,
      });
    else {
      if (at < visitor.firstSeenAt) visitor.firstSeenAt = at;
      if (at >= visitor.lastSeenAt) {
        visitor.lastSeenAt = at;
        Object.assign(visitor, details);
      }
    }

    // Visit: first to last activity; traffic source of its first event that has one.
    let visit = visits.get(visitId);
    if (!visit) {
      visit = {
        sourceVisitId: visitId,
        sourceVisitorId: visitorId,
        startedAt: at,
        endedAt: at,
        campaign: null,
      };
      visits.set(visitId, visit);
    }
    if (at < visit.startedAt) visit.startedAt = at;
    if (at > visit.endedAt) visit.endedAt = at;
    if (!visit.campaign) visit.campaign = campaignOf(row);

    const name = row.event_name;

    // Each visit's rows must be whole in one call (one page): the counter
    // below numbers identical rows (GA4 can export duplicates) from 1 within
    // this call, and the visit's page views take the campaign of its first
    // row in this call. A visit split over two calls would give its second
    // half's duplicates IDs the first half already used (overwriting a row
    // instead of adding one), and its page views another campaign. The day
    // query orders rows by visit and time (dayQuery in bigquery.ts), and the
    // copy carries the rows of a visit cut by a page end over to the next
    // page (copyDay in packages/sync/src/ga4-bigquery.ts): each visit is whole.
    const identity = [
      visitorId,
      row.event_timestamp,
      name,
      row.batch_page_id,
      row.batch_ordering_id,
      row.batch_event_index,
    ].join("|");
    const n = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, n);
    const id = rowId(row, n);
    const page = urlParts(paramText(row, "page_location"));
    const base = { sourceVisitId: visitId, sourceVisitorId: visitorId };

    // Visit bookkeeping: activity at its own time (visit time), never an event.
    if (GA4_VISIT_EVENTS.has(name)) {
      events.push({
        ...base,
        sourceEventId: id,
        occurredAt: at,
        name,
        engagementOnly: true,
        hostname: page?.hostname ?? null,
        urlPath: page?.path ?? null,
        hasProperties: false,
      });
      continue;
    }

    if (name === "page_view") {
      const referrer = urlParts(paramText(row, "page_referrer"));
      // A referrer on the page's own host is a move inside the site, not a source.
      const external =
        referrer && (!page || bareHost(referrer.hostname) !== bareHost(page.hostname))
          ? referrer
          : null;
      pageviews.push({
        ...base,
        sourcePageviewId: id,
        viewedAt: at,
        ...(visit.campaign ? { sourceCampaign: visit.campaign } : {}),
        hostname: page?.hostname ?? null,
        urlPath: page?.path ?? "/",
        urlQuery: page?.query ?? null,
        pageTitle: paramText(row, "page_title"),
        referrerDomain: external ? bareHost(external.hostname) : null,
        referrerPath: external ? external.path : null,
      });
      continue;
    }

    const money = revenueOf(row);
    const props = properties(row);
    events.push({
      ...base,
      sourceEventId: id,
      occurredAt: at,
      name: name.replaceAll("\u0000", ""),
      hostname: page?.hostname ?? null,
      urlPath: page?.path ?? null,
      urlQuery: page?.query ?? null,
      hasProperties: props.length > 0,
      properties: props,
      isKeyEvent: keyEvents.has(name),
      ...(money ?? {}),
    });
  }

  skipped.unknownCountries = [...unknown].sort();
  return {
    batch: {
      visitors: [...visitors.values()],
      visits: [...visits.values()].map(
        ({ sourceVisitId, sourceVisitorId, startedAt, endedAt }) => ({
          sourceVisitId,
          sourceVisitorId,
          startedAt,
          endedAt,
        }),
      ),
      pageviews,
      events,
    },
    skipped,
  };
}
