// Translates Umami's data into Pragnatics' records. Pure functions, no I/O.
//
// Names:
//   Umami session        -> Pragnatics visitor
//   Umami visit          -> Pragnatics visit
//   Umami event type 1   -> Pragnatics pageview
//   Umami event type 2   -> Pragnatics event
//   Umami event data     -> Pragnatics event property
//   Umami types 3 and 4  -> Pragnatics pageviews (link and pixel)
//   Other event types    -> Visible rejects, if returned by Umami

import type {
  EventPropertyRecord,
  EventRecord,
  PageviewRecord,
  RawBatch,
  RejectedRecord,
  SourceCampaign,
  VisitorRecord,
  VisitRecord,
} from "@pragnatics/core";
import type { UmamiEventDataRow, UmamiEventRow, UmamiSessionRow } from "./schemas.ts";

type UmamiEvent = UmamiEventRow;
type UmamiSession = UmamiSessionRow;

export const UMAMI_PAGEVIEW = 1;
export const UMAMI_CUSTOM_EVENT = 2;

export function viewKind(type: number) {
  if (type === UMAMI_PAGEVIEW) return "pageview";
  if (type === 3) return "link";
  if (type === 4) return "pixel";
  return undefined;
}

export const UTM_FIELDS = {
  utmSource: "utm_source",
  utmMedium: "utm_medium",
  utmCampaign: "utm_campaign",
  utmContent: "utm_content",
  utmTerm: "utm_term",
} satisfies Record<Exclude<keyof SourceCampaign, "recoveryDeferred" | "clickIds">, string>;
export const utmTypes = Object.keys(UTM_FIELDS) as (keyof typeof UTM_FIELDS)[];

export function campaignFromQuery(query: string | null | undefined): SourceCampaign {
  const params = new URLSearchParams(query ?? "");
  return Object.fromEntries(
    utmTypes.map((key) => [key, empty(params.get(UTM_FIELDS[key])?.slice(0, 255))]),
  ) as unknown as SourceCampaign;
}

export interface TranslateOptions {
  /** Import custom events (connector setting, on by default). */
  importEvents: boolean;
  /** Umami session details by session ID, for visitor device and location. */
  sessions: Map<string, UmamiSession>;
  recoveredCampaigns?: Map<string, SourceCampaign>;
}

/** Removes characters PostgreSQL cannot store in text (NUL). */
const clean = (v: string) => (v.includes("\u0000") ? v.replaceAll("\u0000", "") : v);
const empty = (v: string | null | undefined) => (v == null || v === "" ? null : clean(v) || null);

export function translateEvents(rows: UmamiEvent[], options: TranslateOptions): RawBatch {
  const visitors = new Map<string, VisitorRecord>();
  const visits = new Map<string, VisitRecord>();
  const pageviews: PageviewRecord[] = [];
  const events: EventRecord[] = [];
  const rejected: RejectedRecord[] = [];

  for (const row of rows) {
    const kind = viewKind(row.eventType);
    const isEvent = row.eventType === UMAMI_CUSTOM_EVENT;
    if (!kind && !isEvent) {
      rejected.push({
        kind: "event",
        sourceId: row.id,
        reason:
          row.eventType === 5
            ? "Umami performance event (type 5) has no Pragnatics record type"
            : `Unsupported Umami event type ${row.eventType}`,
        raw: row,
      });
      continue;
    }

    const at = new Date(row.createdAt);

    const visitor = visitors.get(row.sessionId);
    if (!visitor) {
      const session = options.sessions.get(row.sessionId);
      visitors.set(row.sessionId, {
        sourceVisitorId: row.sessionId,
        ...(session ? { legacyAttributesObserved: true } : {}),
        ...(!session &&
        [row.device, row.browser, row.os, row.country, row.city].every((v) => v !== undefined)
          ? { rawAttributesObserved: true }
          : {}),
        firstSeenAt: at,
        lastSeenAt: at,
        device: empty(session?.device ?? row.device),
        browser: empty(session?.browser ?? row.browser),
        os: empty(session?.os ?? row.os),
        screen: empty(session?.screen),
        language: empty(session?.language),
        country: empty(session?.country ?? row.country),
        region: empty(session?.region),
        city: empty(session?.city ?? row.city),
      });
    } else {
      if (at < visitor.firstSeenAt) visitor.firstSeenAt = at;
      if (at > visitor.lastSeenAt) visitor.lastSeenAt = at;
    }

    const visit = visits.get(row.visitId);
    if (!visit) {
      visits.set(row.visitId, {
        sourceVisitId: row.visitId,
        sourceVisitorId: row.sessionId,
        startedAt: at,
        endedAt: at,
      });
    } else {
      if (at < visit.startedAt) {
        visit.startedAt = at;
        visit.sourceVisitorId = row.sessionId;
      }
      if (at > visit.endedAt) visit.endedAt = at;
    }

    const base = { sourceVisitId: row.visitId, sourceVisitorId: row.sessionId };
    if (kind) {
      const campaign = options.recoveredCampaigns?.get(row.id) ?? campaignFromQuery(row.urlQuery);
      pageviews.push({
        ...base,
        sourcePageviewId: row.id,
        kind,
        ...(Object.values(campaign).some(Boolean) || options.recoveredCampaigns?.has(row.id)
          ? { sourceCampaign: campaign }
          : {}),
        viewedAt: at,
        hostname: empty(row.hostname),
        urlPath: empty(row.urlPath) ?? "",
        urlQuery: empty(row.urlQuery),
        pageTitle: empty(row.pageTitle),
        referrerDomain: empty(row.referrerDomain),
        referrerPath: empty(row.referrerPath),
      });
    } else {
      events.push({
        ...base,
        sourceEventId: row.id,
        occurredAt: at,
        name: options.importEvents ? (empty(row.eventName) ?? "") : "",
        engagementOnly: !options.importEvents,
        hostname: options.importEvents ? empty(row.hostname) : null,
        urlPath: options.importEvents ? empty(row.urlPath) : null,
        urlQuery: options.importEvents ? empty(row.urlQuery) : null,
        hasProperties: options.importEvents && row.hasData,
      });
    }
  }

  return {
    visitors: [...visitors.values()],
    visits: [...visits.values()],
    pageviews,
    events,
    ...(rejected.length ? { rejected } : {}),
  };
}

/** Umami event data types: 1 string, 2 number, 3 boolean, 4 date, 5 array. */
export function translateEventData(rows: UmamiEventDataRow[]): EventPropertyRecord[] {
  const out: EventPropertyRecord[] = [];
  for (const raw of rows) {
    const row = {
      ...raw,
      dataKey: clean(raw.dataKey),
      stringValue: raw.stringValue == null ? null : clean(raw.stringValue),
    };
    if (!row.dataKey) continue;
    switch (row.dataType) {
      case 2: {
        if (row.numberValue == null) break;
        const n = Number(row.numberValue);
        // A number Postgres cannot store (NaN, Infinity) is kept as text.
        out.push({
          key: row.dataKey,
          value: Number.isFinite(n)
            ? { type: "number", value: String(n) }
            : { type: "text", value: String(row.numberValue) },
        });
        break;
      }
      case 3:
        if (row.stringValue != null)
          out.push({
            key: row.dataKey,
            value: { type: "boolean", value: row.stringValue === "true" },
          });
        break;
      case 4:
        if (row.dateValue != null) {
          const at = new Date(row.dateValue);
          out.push({
            key: row.dataKey,
            value: Number.isNaN(at.getTime())
              ? { type: "text", value: clean(row.dateValue) }
              : { type: "date", value: at },
          });
        }
        break;
      case 5:
        // Umami retains the key and list type when the array itself exceeds its storage limit.
        out.push({ key: row.dataKey, value: { type: "list", value: row.stringValue ?? "null" } });
        break;
      default:
        if (row.stringValue != null)
          out.push({ key: row.dataKey, value: { type: "text", value: row.stringValue } });
    }
  }
  return out;
}
