// Writes Pragnatics-shaped raw records into the raw layer. Every write is an upsert
// keyed by connector + the service's own ID, so the same data can be written
// any number of times without creating duplicates. A row that is already
// stored as it would be written is not written again (no new row version),
// and the counting copy's parts are marked only for rows that changed: GA4's
// intraday tables are read again every hour or so, mostly unchanged.

import {
  analyticsBlock,
  analyticsDay,
  type Database,
  ensurePartitions,
  markAnalytics,
  markAnalyticsMany,
  schema,
} from "@pragnatics/db";
import { and, desc, eq, gte, isNull, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { PragnaticsError } from "./errors.ts";
import { buildPageKey, type PageKeySettings } from "./page-key.ts";
import type { EventPropertyRecord, RawBatch, VisitorRecord } from "./records.ts";

import { refreshVisitSummaries } from "./visit-summary.ts";

const { visitors, visits, pageviews, events, eventProperties } = schema;

/** A transaction or the database itself. */
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

export interface IngestTarget {
  connectorId: string;
  pageKeys: PageKeySettings;
  /** Caller already ensured monthly partitions for this batch's time range. */
  partitionsEnsured?: boolean;
}

export interface IngestCounts {
  visitors: number;
  visits: number;
  pageviews: number;
  events: number;
}

/** Rows per insert. Keeps each statement well under Postgres's parameter limit. */
const CHUNK = 1000;

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Keeps the last record per key (one statement must not upsert the same row twice). */
function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  return [...new Map(items.map((item) => [key(item), item])).values()];
}

/**
 * The `where` of an upsert's update: the row changes. With it, a conflicting
 * row that is already as it would be written is left alone (Postgres locks
 * it but writes no new row version), and `returning` leaves it out.
 */
function changes<T extends object>(table: T, set: { [K in keyof T]?: SQL }): SQL {
  const keys = Object.keys(set) as (keyof T)[];
  const next = keys.map((k) => set[k] as SQL);
  const now = keys.map((k) => sql`${table[k] as unknown as PgColumn}`);
  return sql`(${sql.join(next, sql`, `)}) is distinct from (${sql.join(now, sql`, `)})`;
}

const jsonList = (items: unknown[]) => JSON.stringify(items);

const minDate = (a: Date, b: Date) => (a < b ? a : b);
const maxDate = (a: Date, b: Date) => (a > b ? a : b);
const blank = (v: string | null | undefined) => (v === undefined || v === "" ? null : v);

/**
 * Writes one batch. Run it inside a transaction together with the cursor
 * update, so a window is either fully stored or not at all.
 */
export async function ingestBatch(
  tx: Tx,
  target: IngestTarget,
  batch: RawBatch,
): Promise<IngestCounts> {
  const { connectorId } = target;
  const base = { connectorId };

  // Make sure monthly partitions exist for every row's time.
  // A loop, not Math.min(...all): a very large batch would overflow the call stack.
  if (!target.partitionsEnsured) {
    let first = Number.POSITIVE_INFINITY;
    let last = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < batch.pageviews.length; i++) {
      const t = (batch.pageviews[i] as (typeof batch.pageviews)[number]).viewedAt.getTime();
      if (t < first) first = t;
      if (t > last) last = t;
    }
    for (let i = 0; i < batch.events.length; i++) {
      const t = (batch.events[i] as (typeof batch.events)[number]).occurredAt.getTime();
      if (t < first) first = t;
      if (t > last) last = t;
    }
    if (first <= last) await ensurePartitions(tx as Database, new Date(first), new Date(last));
  }

  // Merge duplicates inside the batch (first and last seen across all records).
  const visitorRows = new Map<string, VisitorRecord>();
  for (const v of batch.visitors) {
    const prev = visitorRows.get(v.sourceVisitorId);
    visitorRows.set(v.sourceVisitorId, {
      ...prev,
      ...v,
      firstSeenAt: prev ? minDate(prev.firstSeenAt, v.firstSeenAt) : v.firstSeenAt,
      lastSeenAt: prev ? maxDate(prev.lastSeenAt, v.lastSeenAt) : v.lastSeenAt,
    });
  }

  // 1. Visitors
  const visitorIds = new Map<string, number>();
  /** Visitors inserted or changed: their counting-copy blocks are rewritten. */
  const changedVisitors: number[] = [];
  for (const part of chunks([...visitorRows.entries()])) {
    const fullIds: string[] = [];
    const rawIds: string[] = [];
    for (const [id, v] of part) {
      if (v.legacyAttributesObserved) {
        fullIds.push(id);
        rawIds.push(id);
      } else if (v.rawAttributesObserved) {
        rawIds.push(id);
      }
    }
    const fullAttributes =
      fullIds.length > 0
        ? sql`excluded.source_visitor_id in (select jsonb_array_elements_text(${JSON.stringify(fullIds)}::jsonb))`
        : null;
    const rawAttributes =
      rawIds.length > 0
        ? sql`excluded.source_visitor_id in (select jsonb_array_elements_text(${JSON.stringify(rawIds)}::jsonb))`
        : null;
    const attribute = (name: string, authoritative: SQL | null = rawAttributes) => {
      const field = sql.identifier(name);
      if (!authoritative) return sql`coalesce(excluded.${field}, visitors.${field})`;
      return sql`case when ${authoritative} then excluded.${field}
        else coalesce(excluded.${field}, visitors.${field}) end`;
    };
    const set = {
      legacyAttributesPending: fullAttributes
        ? sql`visitors.legacy_attributes_pending and not (${fullAttributes})`
        : sql`visitors.legacy_attributes_pending`,
      firstSeenAt: sql`least(${visitors.firstSeenAt}, excluded.first_seen_at)`,
      lastSeenAt: sql`greatest(${visitors.lastSeenAt}, excluded.last_seen_at)`,
      device: attribute("device"),
      browser: attribute("browser"),
      os: attribute("os"),
      screen: attribute("screen", fullAttributes),
      language: attribute("language", fullAttributes),
      country: attribute("country"),
      region: attribute("region", fullAttributes),
      city: attribute("city"),
      isBot: sql`${visitors.isBot} or excluded.is_bot`,
    };
    const rows = await tx
      .insert(visitors)
      .values(part.map(([, v]) => ({ ...base, ...v, isBot: v.isBot ?? false })))
      .onConflictDoUpdate({
        target: [visitors.connectorId, visitors.sourceVisitorId],
        set,
        setWhere: changes(visitors, set),
      })
      .returning({ id: visitors.id, sourceId: visitors.sourceVisitorId });
    for (const r of rows) {
      visitorIds.set(r.sourceId, r.id);
      changedVisitors.push(r.id);
    }
    // Rows left as they were: their IDs.
    const same = part.map(([id]) => id).filter((id) => !visitorIds.has(id));
    if (same.length)
      for (const r of await tx
        .select({ id: visitors.id, sourceId: visitors.sourceVisitorId })
        .from(visitors)
        .where(
          and(
            eq(visitors.connectorId, connectorId),
            sql`${visitors.sourceVisitorId} in (select jsonb_array_elements_text(${jsonList(same)}::jsonb))`,
          ),
        ))
        visitorIds.set(r.sourceId, r.id);
  }
  const visitorId = (sourceId: string) => {
    const id = visitorIds.get(sourceId);
    if (id === undefined) throw new PragnaticsError(`Batch is missing visitor ${sourceId}`);
    return id;
  };

  // 2. Visits. Times widen here; the summary picks the earliest visitor.
  const visitIds = new Map<string, number>();
  /** Visits inserted or whose times changed. */
  const changedVisits: number[] = [];
  for (const part of chunks(uniqueBy(batch.visits, (v) => v.sourceVisitId))) {
    const set = {
      startedAt: sql`least(${visits.startedAt}, excluded.started_at)`,
      endedAt: sql`greatest(${visits.endedAt}, excluded.ended_at)`,
      isBot: sql`${visits.isBot} or excluded.is_bot`,
    };
    const rows = await tx
      .insert(visits)
      .values(
        part.map((v) => ({
          ...base,
          visitorId: visitorId(v.sourceVisitorId),
          sourceVisitId: v.sourceVisitId,
          startedAt: v.startedAt,
          endedAt: v.endedAt,
          isBot: v.isBot ?? false,
        })),
      )
      .onConflictDoUpdate({
        target: [visits.connectorId, visits.sourceVisitId],
        set,
        setWhere: changes(visits, set),
      })
      .returning({ id: visits.id, sourceId: visits.sourceVisitId });
    for (const r of rows) {
      visitIds.set(r.sourceId, r.id);
      changedVisits.push(r.id);
    }
    const same = part.map((v) => v.sourceVisitId).filter((id) => !visitIds.has(id));
    if (same.length)
      for (const r of await tx
        .select({ id: visits.id, sourceId: visits.sourceVisitId })
        .from(visits)
        .where(
          and(
            eq(visits.connectorId, connectorId),
            sql`${visits.sourceVisitId} in (select jsonb_array_elements_text(${jsonList(same)}::jsonb))`,
          ),
        ))
        visitIds.set(r.sourceId, r.id);
  }
  const visitId = (sourceId: string) => {
    const id = visitIds.get(sourceId);
    if (id === undefined) throw new PragnaticsError(`Batch is missing visit ${sourceId}`);
    return id;
  };

  // 3. Pageviews
  let pageviewCount = 0;
  /** Times of pageviews inserted or changed. */
  const changedPageviews: Date[] = [];
  const pageviewSet = {
    visitorId: sql`excluded.visitor_id`,
    kind: sql`excluded.kind`,
    sourceCampaign: sql`case when excluded.source_campaign ? 'recoveryDeferred'
      and ${pageviews.sourceCampaign} is not null
      and not (${pageviews.sourceCampaign} ? 'recoveryDeferred')
      and ${pageviews.urlQuery} is not distinct from excluded.url_query
      then ${pageviews.sourceCampaign} else excluded.source_campaign end`,
    hostname: sql`excluded.hostname`,
    urlPath: sql`excluded.url_path`,
    urlQuery: sql`excluded.url_query`,
    pageKey: sql`excluded.page_key`,
    pageTitle: sql`excluded.page_title`,
    referrerDomain: sql`excluded.referrer_domain`,
    referrerPath: sql`excluded.referrer_path`,
    isBot: sql`excluded.is_bot`,
  };
  for (const part of chunks(uniqueBy(batch.pageviews, (p) => p.sourcePageviewId))) {
    const written = await tx
      .insert(pageviews)
      .values(
        part.map((p) => ({
          ...base,
          visitId: visitId(p.sourceVisitId),
          visitorId: visitorId(p.sourceVisitorId),
          sourcePageviewId: p.sourcePageviewId,
          kind: p.kind,
          sourceCampaign: p.sourceCampaign,
          viewedAt: p.viewedAt,
          hostname: blank(p.hostname),
          urlPath: p.urlPath,
          urlQuery: blank(p.urlQuery),
          pageKey: buildPageKey(
            { hostname: p.hostname, path: p.urlPath, query: p.urlQuery },
            target.pageKeys,
          ).pageKey,
          pageTitle: blank(p.pageTitle),
          referrerDomain: blank(p.referrerDomain),
          referrerPath: blank(p.referrerPath),
          isBot: p.isBot ?? false,
        })),
      )
      .onConflictDoUpdate({
        target: [pageviews.connectorId, pageviews.viewedAt, pageviews.sourcePageviewId],
        set: pageviewSet,
        setWhere: changes(pageviews, pageviewSet),
      })
      .returning({ viewedAt: pageviews.viewedAt });
    for (const r of written) changedPageviews.push(r.viewedAt);
    pageviewCount += part.length;
  }

  // 4. Events
  let eventCount = 0;
  /** Pragnatics IDs of events whose properties come with them (GA4's BigQuery export). */
  const withProperties: { id: number; occurredAt: Date; properties: EventPropertyRecord[] }[] = [];
  /** Times of events inserted or changed. */
  const changedEvents: Date[] = [];
  const eventSet = {
    visitorId: sql`excluded.visitor_id`,
    name: sql`case when excluded.engagement_only then events.name else excluded.name end`,
    engagementOnly: sql`events.engagement_only and excluded.engagement_only`,
    hostname: sql`case when excluded.engagement_only then events.hostname else excluded.hostname end`,
    urlPath: sql`case when excluded.engagement_only then events.url_path else excluded.url_path end`,
    urlQuery: sql`case when excluded.engagement_only then events.url_query else excluded.url_query end`,
    pageKey: sql`case when excluded.engagement_only then events.page_key else excluded.page_key end`,
    hasProperties: sql`case when excluded.engagement_only then events.has_properties else excluded.has_properties end`,
    isKeyEvent: sql`excluded.is_key_event`,
    revenue: sql`excluded.revenue`,
    currency: sql`excluded.currency`,
    engagementMs: sql`coalesce(excluded.engagement_ms, events.engagement_ms)`,
    isBot: sql`excluded.is_bot`,
  };
  for (const part of chunks(uniqueBy(batch.events, (e) => e.sourceEventId))) {
    const written = await tx
      .insert(events)
      .values(
        part.map((e) => ({
          ...base,
          visitId: visitId(e.sourceVisitId),
          visitorId: visitorId(e.sourceVisitorId),
          sourceEventId: e.sourceEventId,
          occurredAt: e.occurredAt,
          name: e.name,
          engagementOnly: e.engagementOnly,
          hostname: blank(e.hostname),
          urlPath: blank(e.urlPath),
          // '' when the page had no query string: null is left for events
          // stored before url_query existed (a fresh import fills it).
          urlQuery: e.urlPath == null ? null : (blank(e.urlQuery) ?? ""),
          // Built like a pageview's key, query parameters included, so a
          // page's views and its events land on the same page.
          pageKey:
            e.urlPath == null
              ? null
              : buildPageKey(
                  { hostname: e.hostname, path: e.urlPath, query: e.urlQuery },
                  target.pageKeys,
                ).pageKey,
          hasProperties: e.hasProperties,
          isKeyEvent: e.isKeyEvent ?? null,
          revenue: e.revenue ?? null,
          currency: e.revenue == null ? null : (e.currency ?? null),
          engagementMs: e.engagementMs ?? null,
          isBot: e.isBot ?? false,
        })),
      )
      .onConflictDoUpdate({
        target: [events.connectorId, events.occurredAt, events.sourceEventId],
        set: eventSet,
        setWhere: changes(events, eventSet),
      })
      .returning({
        id: events.id,
        sourceId: events.sourceEventId,
        occurredAt: events.occurredAt,
      });
    for (const r of written) changedEvents.push(r.occurredAt);
    const withProps = part.filter((e) => e.properties !== undefined);
    if (withProps.length) {
      const key = (sourceId: string, at: Date) => `${sourceId}|${at.getTime()}`;
      const ids = new Map(written.map((r) => [key(r.sourceId, r.occurredAt), r]));
      // Events left as they were: their IDs (their properties may still differ).
      const same = withProps.filter((e) => !ids.has(key(e.sourceEventId, e.occurredAt)));
      if (same.length)
        for (const r of await tx
          .select({
            id: events.id,
            sourceId: events.sourceEventId,
            occurredAt: events.occurredAt,
          })
          .from(events)
          .where(
            and(
              eq(events.connectorId, connectorId),
              sql`(${events.occurredAt}, ${events.sourceEventId}) in (
                select (k ->> 0)::timestamptz, k ->> 1 from jsonb_array_elements(${jsonList(
                  same.map((e) => [e.occurredAt.toISOString(), e.sourceEventId]),
                )}::jsonb) k)`,
            ),
          ))
          ids.set(key(r.sourceId, r.occurredAt), r);
      for (const e of withProps) {
        const row = ids.get(key(e.sourceEventId, e.occurredAt));
        if (row && e.properties !== undefined)
          withProperties.push({ id: row.id, occurredAt: row.occurredAt, properties: e.properties });
      }
    }
    eventCount += part.filter((e) => !e.engagementOnly).length;
  }
  if (withProperties.length) await replaceProperties(tx, connectorId, withProperties);

  // Summaries of visits that did not change are not written again.
  for (const ids of chunks([...visitIds.values()]))
    await refreshVisitSummaries(tx, ids, { markAll: false });

  // The counting copy rewrites what changed here (refreshVisitSummaries
  // marked the visits whose summary changed).
  await markAnalyticsMany(tx, connectorId, [
    ["pageviews", changedPageviews.map(analyticsDay)],
    ["events", changedEvents.map(analyticsDay)],
    ["visits", changedVisits.map(analyticsBlock)],
    ["visitors", changedVisitors.map(analyticsBlock)],
  ]);

  return {
    visitors: visitorRows.size,
    visits: visitIds.size,
    pageviews: pageviewCount,
    events: eventCount,
  };
}

/** One property as an event_properties row. */
function propertyRow(event: { id: number; occurredAt: Date }, p: EventPropertyRecord) {
  const row = {
    eventId: event.id,
    occurredAt: event.occurredAt,
    key: p.key,
    valueType: p.value.type,
    textValue: null as string | null,
    numberValue: null as string | null,
    booleanValue: null as boolean | null,
    dateValue: null as Date | null,
  };
  if (p.value.type === "number") row.numberValue = p.value.value;
  else if (p.value.type === "boolean") row.booleanValue = p.value.value;
  else if (p.value.type === "date") row.dateValue = p.value.value;
  else row.textValue = p.value.value;
  return row;
}

/** A property row as one text, to tell a stored set of properties from a new one. */
const propertyText = (r: ReturnType<typeof propertyRow>) =>
  JSON.stringify([
    r.key,
    r.valueType,
    r.textValue,
    r.numberValue,
    r.booleanValue,
    r.dateValue?.getTime() ?? null,
  ]);

/**
 * Replaces the properties of events that came with them, in bulk, and marks
 * the events processed (nothing is fetched for them later). An event whose
 * stored properties are already the same is left alone. (Numbers are compared
 * as Postgres writes them: one written differently, 1e3 for 1000, is just
 * written again.)
 */
async function replaceProperties(
  tx: Tx,
  connectorId: string,
  list: { id: number; occurredAt: Date; properties: EventPropertyRecord[] }[],
) {
  const changedDays: string[] = [];
  for (const part of chunks(list)) {
    const keyOf = (id: number, at: Date) => `${id}|${at.getTime()}`;
    const keys = JSON.stringify(part.map((e) => [e.id, e.occurredAt.toISOString()]));
    const matching = (k: string) => sql`(event_id, occurred_at) in (
      select (k ->> 0)::bigint, (k ->> 1)::timestamptz from jsonb_array_elements(${k}::jsonb) k)`;
    const stored = new Map<string, string[]>();
    for (const r of await tx
      .select({
        eventId: eventProperties.eventId,
        occurredAt: eventProperties.occurredAt,
        key: eventProperties.key,
        valueType: eventProperties.valueType,
        textValue: eventProperties.textValue,
        numberValue: sql<string | null>`${eventProperties.numberValue}::text`,
        booleanValue: eventProperties.booleanValue,
        dateValue: eventProperties.dateValue,
      })
      .from(eventProperties)
      .where(matching(keys))) {
      const k = keyOf(r.eventId, r.occurredAt);
      const texts = stored.get(k) ?? [];
      texts.push(propertyText(r));
      stored.set(k, texts);
    }
    const changed = part
      .map((e) => ({ e, rows: uniqueBy(e.properties, (p) => p.key).map((p) => propertyRow(e, p)) }))
      .filter(({ e, rows }) => {
        const before = (stored.get(keyOf(e.id, e.occurredAt)) ?? []).sort();
        const after = rows.map(propertyText).sort();
        return before.length !== after.length || before.some((t, i) => t !== after[i]);
      });
    if (changed.length) {
      const changedKeys = JSON.stringify(
        changed.map(({ e }) => [e.id, e.occurredAt.toISOString()]),
      );
      await tx.execute(sql`delete from event_properties where ${matching(changedKeys)}`);
      for (const rowsPart of chunks(changed.flatMap(({ rows }) => rows)))
        await tx.insert(eventProperties).values(rowsPart);
      for (const { e } of changed) changedDays.push(analyticsDay(e.occurredAt));
    }
    await tx.execute(sql`update events set properties_fetched_at = now()
      where properties_fetched_at is null and (id, occurred_at) in (
        select (k ->> 0)::bigint, (k ->> 1)::timestamptz from jsonb_array_elements(${keys}::jsonb) k)`);
  }
  await markAnalytics(tx, connectorId, "event_properties", changedDays);
}

/**
 * Events still waiting for their properties, newest first, optionally from `since` on.
 * Progress is kept per event (properties_fetched_at), so any batch size works
 * and events with the same time are never skipped.
 */
export async function pendingPropertyEvents(
  db: Tx,
  connectorId: string,
  since: Date | null,
  limit: number,
): Promise<{ id: number; occurredAt: Date; sourceEventId: string }[]> {
  return db
    .select({ id: events.id, occurredAt: events.occurredAt, sourceEventId: events.sourceEventId })
    .from(events)
    .where(
      and(
        eq(events.connectorId, connectorId),
        eq(events.hasProperties, true),
        isNull(events.propertiesFetchedAt),
        since ? gte(events.occurredAt, since) : undefined,
      ),
    )
    .orderBy(desc(events.occurredAt), desc(events.id))
    .limit(limit);
}

/** How many events are still waiting for their properties, from `since` on. */
export async function countPendingPropertyEvents(db: Tx, connectorId: string, since: Date | null) {
  return db.$count(
    events,
    and(
      eq(events.connectorId, connectorId),
      eq(events.hasProperties, true),
      isNull(events.propertiesFetchedAt),
      since ? gte(events.occurredAt, since) : undefined,
    ),
  );
}

/**
 * Saves an event's properties and marks it processed. A complete response
 * replaces earlier data. A partial response updates only the keys it returned.
 */
export async function ingestEventProperties(
  tx: Tx,
  target: { connectorId: string },
  event: { id: number; occurredAt: Date },
  properties: EventPropertyRecord[],
  mode: "replace" | "merge" = "replace",
): Promise<number> {
  if (mode === "replace")
    await tx
      .delete(eventProperties)
      .where(
        and(
          eq(eventProperties.eventId, event.id),
          eq(eventProperties.occurredAt, event.occurredAt),
        ),
      );
  const rows = uniqueBy(properties, (p) => p.key).map((p) => propertyRow(event, p));
  for (const part of chunks(rows)) {
    const insert = tx.insert(eventProperties).values(part);
    if (mode === "replace") await insert;
    else
      await insert.onConflictDoUpdate({
        target: [eventProperties.eventId, eventProperties.occurredAt, eventProperties.key],
        set: {
          valueType: sql`excluded.value_type`,
          textValue: sql`excluded.text_value`,
          numberValue: sql`excluded.number_value`,
          booleanValue: sql`excluded.boolean_value`,
          dateValue: sql`excluded.date_value`,
        },
      });
  }
  await markAnalytics(tx, target.connectorId, "event_properties", [analyticsDay(event.occurredAt)]);
  await tx
    .update(events)
    .set({ propertiesFetchedAt: sql`now()` })
    .where(and(eq(events.id, event.id), eq(events.occurredAt, event.occurredAt)));
  return rows.length;
}
