// The event properties step: fetches the properties of events that wait for them, and marks events to fetch again after a re-import.

import { HttpError } from "@pragnatics/connectors";
import {
  ingestEventProperties,
  PragnaticsError,
  pendingPropertyEvents,
  type RejectedRecord,
} from "@pragnatics/core";
import { and, desc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { describeError } from "../errors.ts";
import { saveRejects } from "./bookkeeping.ts";
import { add, DAY, events, floorTo, HOUR, type RunCtx, syncRejects, type Tx } from "./context.ts";

/** Event properties: two requests at once, up to four once the endpoint answers, fewer after failures. */
export async function syncProperties(ctx: RunCtx) {
  const { conn, connector, target, stats, signal } = ctx;
  const since = propertiesSince(ctx);
  type PendingEvent = Awaited<ReturnType<typeof pendingPropertyEvents>>[number];
  const failures: { event: PendingEvent; rejected: RejectedRecord[] }[] = [];
  let healthy = false;
  let consecutiveFailures = 0;
  const outage = () =>
    new PragnaticsError(
      "Umami event properties are temporarily unavailable. Failed events remain pending.",
    );
  const saveAside = async (tx: Tx, event: PendingEvent, rejected: RejectedRecord[]) => {
    await tx
      .update(events)
      .set({ propertiesFetchedAt: sql`now()` })
      .where(and(eq(events.id, event.id), eq(events.occurredAt, event.occurredAt)));
    return saveRejects(tx, target.connectorId, rejected);
  };

  let budget = ctx.propertiesBudget;
  const started = performance.now();
  while ((budget > 0 || (!healthy && failures.length > 0)) && ctx.timeLeft()) {
    const diagnosticBudget = !healthy && failures.length > 0 ? 3 - failures.length : 0;
    const pending = await pendingPropertyEvents(
      conn.db,
      target.connectorId,
      since,
      Math.min(Math.max(budget, diagnosticBudget) + failures.length, 300),
    );
    const untried = pending.filter(
      (event) => !failures.some((failure) => failure.event.id === event.id),
    );
    if (untried.length === 0) break;
    for (let offset = 0; offset < untried.length; ) {
      if (!ctx.timeLeft()) {
        stats.more = true;
        return;
      }
      // The connector's client paces all HTTP attempts, including these lookups.
      // Two at once until the endpoint answers in this run, then up to four (the
      // gate's limit). Fewer after a failure, so a down endpoint gets at most
      // three requests in a row before the run stops.
      const size = healthy && consecutiveFailures === 0 ? 4 : Math.min(2, 3 - consecutiveFailures);
      const group = untried.slice(offset, offset + size);
      const settled = await Promise.allSettled(
        group.map((event) => connector.readEventProperties(event.sourceEventId, ctx)),
      );
      add(stats, "requests", group.length);
      const throttle = settled.find(
        (r) =>
          r.status === "rejected" &&
          r.reason instanceof HttpError &&
          (r.reason.status === 429 || r.reason.status === 503 || r.reason.retryAfter !== null),
      );
      const error = throttle?.status === "rejected" ? (throttle.reason as HttpError) : null;
      if (error) throw error;
      const saved = await conn.db.transaction(async (tx) => {
        let properties = 0;
        let rejected = 0;
        let processed = 0;
        for (const [index, event] of group.entries()) {
          const result = settled[index];
          if (!result) throw new PragnaticsError("Missing event properties response");
          if (result.status === "fulfilled") {
            const { properties: values, rejected: invalid } = result.value;
            if (invalid.length > 0 && values.length === 0) {
              consecutiveFailures++;
              failures.push({ event, rejected: invalid });
              if (consecutiveFailures >= 3) break;
              continue;
            }
            consecutiveFailures = 0;
            healthy = true;
            for (const failure of failures.splice(0)) {
              rejected += await saveAside(tx, failure.event, failure.rejected);
              processed++;
            }
            properties += await ingestEventProperties(
              tx,
              target,
              event,
              values,
              invalid.length > 0 ? "merge" : "replace",
            );
            rejected += await saveRejects(tx, target.connectorId, invalid);
            processed++;
            continue;
          }
          const error: unknown = result.reason;
          if (signal.aborted && !(error instanceof HttpError)) continue;
          if (!(error instanceof HttpError) || ![404, 500].includes(error.status)) throw error;
          consecutiveFailures++;
          failures.push({
            event,
            rejected: [
              {
                kind: "properties",
                sourceId: event.sourceEventId,
                reason: describeError(error).slice(0, 300),
                raw: null,
              },
            ],
          });
          if (consecutiveFailures >= 3) break;
        }
        return { properties, rejected, processed };
      });
      add(stats, "properties", saved.properties);
      add(stats, "rejected", saved.rejected);
      add(stats, "propertyEventsProcessed", saved.processed);
      stats.propertyEventsPerSecond =
        (stats.propertyEventsProcessed ?? 0) / Math.max((performance.now() - started) / 1000, 0.5);
      if (consecutiveFailures >= 3) throw outage();
      offset += group.length;
      budget -= group.length;
    }
  }
  if (failures.length > 0 && !healthy && ctx.timeLeft()) {
    // If only failed events remain in the queue, one previously imported event
    // can prove the endpoint is still healthy for a different event.
    const [sample] = await conn.db
      .select({ id: events.sourceEventId })
      .from(events)
      .where(
        and(
          eq(events.connectorId, target.connectorId),
          isNotNull(events.propertiesFetchedAt),
          sql`exists (select 1 from event_properties p where p.event_id = events.id
          and p.occurred_at = events.occurred_at)`,
        ),
      )
      .orderBy(desc(events.occurredAt))
      .limit(1);
    if (sample) {
      add(stats, "requests", 1);
      try {
        const result = await connector.readEventProperties(sample.id, ctx);
        healthy = result.rejected.length === 0 || result.properties.length > 0;
      } catch (error) {
        if (!(error instanceof HttpError) || ![404, 500].includes(error.status)) throw error;
      }
    }
  }
  if (failures.length > 0) {
    if (!healthy) throw outage();
    const rejected = await conn.db.transaction(async (tx) => {
      let count = 0;
      for (const { event, rejected } of failures) count += await saveAside(tx, event, rejected);
      return count;
    });
    add(stats, "rejected", rejected);
    add(stats, "propertyEventsProcessed", failures.length);
  }
  // Budget or time used up: more is waiting if any event still is.
  const left = await pendingPropertyEvents(conn.db, target.connectorId, since, 1);
  if (left.length > 0) stats.more = true;
}

export const propertiesSince = (ctx: RunCtx) =>
  ctx.propertiesDays === undefined
    ? null
    : floorTo(new Date(ctx.now().getTime() - ctx.propertiesDays * DAY), HOUR);

/**
 * After a re-import: fetch the properties of those events again (the
 * properties step does it, within its budget). Also retries set-aside ones.
 */
/**
 * After a re-import, retry the properties of events that were set aside. New
 * events already wait for theirs, and Umami never changes stored event
 * properties, so events that have them are not fetched again.
 */
export async function markPropertiesPending(
  ctx: RunCtx,
  from: Date,
  to: Date,
  tx: Tx = ctx.conn.db,
) {
  if (!ctx.importEvents) return;
  const since = propertiesSince(ctx);
  const setAside = tx
    .select({ id: syncRejects.sourceId })
    .from(syncRejects)
    .where(
      and(eq(syncRejects.connectorId, ctx.target.connectorId), eq(syncRejects.kind, "properties")),
    );
  await tx
    .update(events)
    .set({ propertiesFetchedAt: null })
    .where(
      and(
        eq(events.connectorId, ctx.target.connectorId),
        eq(events.hasProperties, true),
        inArray(events.sourceEventId, setAside),
        // Only events inside the properties period: older ones keep what they
        // have, as the setting says (otherwise they would wait forever).
        gte(events.occurredAt, since && since > from ? since : from),
        lt(events.occurredAt, to),
      ),
    );
}
