// The note on events stored before they kept their query string: the re-count records their days, the project's settings read them.
import { type Database, eq } from "@pragnatics/db";
import { and, sql } from "drizzle-orm";
import { syncWindowWork, type Tx } from "./rules.ts";

/** Where the re-count keeps what it found about stored events (sync_window_work). */
const WORK_SCOPE = "page-rules";
const EVENTS_WITHOUT_QUERY = "events-without-query";

/**
 * The days of a connector's events stored before events kept their query
 * string (url_query null on an event with a path), as the last re-count
 * found them, or null. Checked again here, within those days: once a fresh
 * import has replaced them, the record goes.
 */
export async function eventsWithoutQuery(
  db: Pick<Database, "select" | "execute" | "delete">,
  connectorId: string,
): Promise<{ from: string; to: string } | null> {
  const lane = and(
    eq(syncWindowWork.connectorId, connectorId),
    eq(syncWindowWork.scope, WORK_SCOPE),
    eq(syncWindowWork.key, EVENTS_WITHOUT_QUERY),
  );
  const [row] = await db.select({ value: syncWindowWork.value }).from(syncWindowWork).where(lane);
  if (!row) return null;
  const range = JSON.parse(row.value.encoded) as { from: string; to: string };
  const [left] = await db.execute<{ from: string | null; to: string | null }>(sql`
    select (min(occurred_at) at time zone 'UTC')::date::text as "from",
      (max(occurred_at) at time zone 'UTC')::date::text as "to"
    from events where connector_id = ${connectorId}
      and occurred_at >= ${range.from}::date and occurred_at < ${range.to}::date + 1
      and url_path is not null and url_query is null`);
  if (!left?.from || !left.to) {
    await db.delete(syncWindowWork).where(lane);
    return null;
  }
  return { from: left.from, to: left.to };
}

/** Records the days of a connector's events stored before they kept their query string (S7 note), or clears it. */
export async function noteEventsWithoutQuery(tx: Tx, connectorId: string) {
  const [range] = await tx.execute<{ from: string | null; to: string | null }>(sql`
    select (min(occurred_at) at time zone 'UTC')::date::text as "from",
      (max(occurred_at) at time zone 'UTC')::date::text as "to"
    from events where connector_id = ${connectorId} and url_path is not null and url_query is null`);
  const lane = and(
    eq(syncWindowWork.connectorId, connectorId),
    eq(syncWindowWork.scope, WORK_SCOPE),
    eq(syncWindowWork.key, EVENTS_WITHOUT_QUERY),
  );
  if (!range?.from || !range.to) {
    await tx.delete(syncWindowWork).where(lane);
    return;
  }
  const value = { encoded: JSON.stringify({ from: range.from, to: range.to }) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId, scope: WORK_SCOPE, key: EVENTS_WITHOUT_QUERY, value })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value },
    });
}
