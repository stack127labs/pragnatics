// The raw rows a read wrote: kept per read (ga4_export_rows), removed when a later read no longer has them, and once-per-session key events.

import { type RawBatch, refreshVisitSummaries } from "@pragnatics/core";
import { ANALYTICS_BLOCK, analyticsDay, type Database, markAnalytics } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import type { BigQueryCtx } from "./context.ts";
import type { DayRange } from "./day-range.ts";
import { ga4ExportRows, type Tx } from "./state.ts";

/**
 * Once-per-session key events: of each such name, only the first event of a
 * visit (by time, then ID) is a key event, over every stored row of the visit.
 * Run after a page's rows are written, for the visits it wrote.
 */
export async function resolveSessionKeyEvents(
  tx: Tx,
  connectorId: string,
  names: string[],
  sourceVisitIds: string[],
) {
  if (!names.length || !sourceVisitIds.length) return;
  const changed = await tx.execute<{ at: string }>(sql`
    with v as (
      select id from visits where connector_id = ${connectorId}
        and source_visit_id in (select jsonb_array_elements_text(${JSON.stringify(sourceVisitIds)}::jsonb))
    ), r as (
      select e.id, e.occurred_at,
        row_number() over (partition by e.visit_id, e.name order by e.occurred_at, e.source_event_id) = 1 as first
      from events e
      where e.visit_id in (select id from v) and not e.engagement_only
        and e.name in (select jsonb_array_elements_text(${JSON.stringify(names)}::jsonb))
    )
    update events e set is_key_event = r.first from r
    where e.id = r.id and e.occurred_at = r.occurred_at and e.is_key_event is distinct from r.first
    returning e.occurred_at::text as at`);
  if (changed.length)
    await markAnalytics(
      tx,
      connectorId,
      "events",
      changed.map((c) => analyticsDay(new Date(c.at))),
    );
}

/** Drops the kept rows of reads of days before `from` (they are not read again). */
export async function dropExportRows(tx: Tx, connectorId: string, from: string | undefined) {
  if (!from) return;
  await tx.execute(sql`
    delete from ga4_export_rows where connector_id = ${connectorId} and day < ${from}`);
}

/** Whether a read of the day other than `read` is kept (ga4_export_rows). */
export async function earlierRead(tx: Tx, ctx: BigQueryCtx, day: string, read: string) {
  const [row] = await tx.execute<{ found: boolean }>(sql`
    select exists (select 1 from ga4_export_rows where connector_id = ${ctx.connectorId}
      and day = ${day} and read <> ${read}) as found`);
  return Boolean(row?.found);
}

/** Keeps which raw rows a read of a day wrote (ga4_export_rows). */
export async function keepExportRows(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  read: string,
  records: RawBatch,
) {
  const rows = [
    ...records.pageviews.map((p) => ({
      connectorId: ctx.connectorId,
      day,
      read,
      kind: "pageview" as const,
      sourceId: p.sourcePageviewId,
      at: p.viewedAt,
    })),
    ...records.events.map((e) => ({
      connectorId: ctx.connectorId,
      day,
      read,
      kind: "event" as const,
      sourceId: e.sourceEventId,
      at: e.occurredAt,
    })),
  ];
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(ga4ExportRows)
      .values(rows.slice(i, i + 1000))
      .onConflictDoNothing();
}

/**
 * The raw rows a day owns that `read` did not write: the connector's page
 * views and events in the day's hours, except rows a read of this day
 * (`read`) or of another day kept (ga4_export_rows). With `read` null, every
 * row of the day's hours that no other day kept.
 */
const dayRowsNot = (ctx: BigQueryCtx, day: string, range: DayRange, read: string | null) => sql`
  select 'pageview' as kind, x.source_pageview_id as source_id, x.viewed_at as at from pageviews x
  where x.connector_id = ${ctx.connectorId} and x.viewed_at >= ${range.start.toISOString()}::timestamptz
    and x.viewed_at < ${range.end.toISOString()}::timestamptz
    and not exists (select 1 from ga4_export_rows n where n.connector_id = x.connector_id
      and n.kind = 'pageview' and n.source_id = x.source_pageview_id and n.at = x.viewed_at
      and (n.day <> ${day} or n.read = ${read}))
  union all
  select 'event', x.source_event_id, x.occurred_at from events x
  where x.connector_id = ${ctx.connectorId} and x.occurred_at >= ${range.start.toISOString()}::timestamptz
    and x.occurred_at < ${range.end.toISOString()}::timestamptz
    and not exists (select 1 from ga4_export_rows n where n.connector_id = x.connector_id
      and n.kind = 'event' and n.source_id = x.source_event_id and n.at = x.occurred_at
      and (n.day <> ${day} or n.read = ${read}))`;

/**
 * The read `read` of a day is complete: the raw rows earlier reads of the day
 * wrote that this read does not have are removed (Google corrected the
 * export). A day copied before its reads were kept (ga4_export_rows started
 * empty: copies before it existed) has no earlier read to compare with: then
 * every raw row in the day's hours that this read did not write goes (the
 * day is replaced). Then only this read's rows stay kept. Run in the
 * transaction that writes the read's last page. Returns how many raw rows went.
 */
export async function removeVanished(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  read: string,
  sessionNames: string[],
  /**
   * The day's sure hours (dayRange), when the day was raw before this read
   * and no earlier read of it was kept; "none" when no hour is sure: then no
   * row goes.
   */
  replace: DayRange | "none" | null,
): Promise<number> {
  if (replace === "none") {
    await tx.execute(sql`
      delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}
        and read <> ${read}`);
    return 0;
  }
  const old = replace
    ? dayRowsNot(ctx, day, replace, read)
    : sql`
      select o.kind, o.source_id, o.at from ga4_export_rows o
      where o.connector_id = ${ctx.connectorId} and o.day = ${day} and o.read <> ${read}
        and not exists (select 1 from ga4_export_rows n where n.connector_id = o.connector_id
          and n.day = o.day and n.read = ${read} and n.kind = o.kind and n.source_id = o.source_id
          and n.at = o.at)`;
  const gone = await removeRows(tx, ctx, old, sessionNames);
  await tx.execute(sql`
    delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}
      and read <> ${read}`);
  return gone;
}

/**
 * Removes the raw rows `old` lists (kind, source_id, at), with what depends
 * on them: visits left without activity (and visitors without visits) go;
 * the other visits' times, their visitors' first and last seen, the
 * once-per-session key events and then the visits' summaries are worked out
 * again. Returns how many raw rows went.
 */
async function removeRows(tx: Tx, ctx: BigQueryCtx, old: SQL, sessionNames: string[]) {
  const gone = await tx.execute<{ kind: string; visit_id: number; at: string }>(sql`
    with old as (${old}), p as (
      delete from pageviews x using old
      where old.kind = 'pageview' and x.connector_id = ${ctx.connectorId}
        and x.viewed_at = old.at and x.source_pageview_id = old.source_id
      returning x.visit_id, x.viewed_at as at
    ), e as (
      delete from events x using old
      where old.kind = 'event' and x.connector_id = ${ctx.connectorId}
        and x.occurred_at = old.at and x.source_event_id = old.source_id
      returning x.visit_id, x.occurred_at as at
    )
    select 'pageview' as kind, visit_id::float8 as visit_id, at::text from p
    union all select 'event', visit_id::float8, at::text from e`);
  if (!gone.length) return 0;
  const days = (kind: string) =>
    gone.filter((g) => g.kind === kind).map((g) => analyticsDay(new Date(g.at)));
  await markAnalytics(tx, ctx.connectorId, "pageviews", days("pageview"));
  await markAnalytics(tx, ctx.connectorId, "events", days("event"));
  // Their properties went with them (cascade).
  await markAnalytics(tx, ctx.connectorId, "event_properties", days("event"));
  const visitIds = [...new Set(gone.map((g) => Number(g.visit_id)))];
  const list = JSON.stringify(visitIds);
  // Each touched visit's visitor, and the earliest removed row of each visitor.
  const owners = await tx.execute<{ id: number; visitor_id: number }>(sql`
    select id::float8 as id, visitor_id::float8 as visitor_id from visits
    where id in (select value::bigint from jsonb_array_elements_text(${list}::jsonb))`);
  const ownerOf = new Map(owners.map((o) => [Number(o.id), Number(o.visitor_id)]));
  const firstGone = new Map<number, string>();
  for (const g of gone) {
    const visitor = ownerOf.get(Number(g.visit_id));
    if (visitor === undefined) continue;
    const at = new Date(g.at).toISOString();
    const known = firstGone.get(visitor);
    if (!known || at < known) firstGone.set(visitor, at);
  }
  // Visits without any activity left go, with visitors left without visits.
  const emptied = await tx.execute<{ id: number; visitor_id: number }>(sql`
    delete from visits v
    where v.id in (select value::bigint from jsonb_array_elements_text(${list}::jsonb))
      and not exists (select 1 from pageviews p where p.visit_id = v.id)
      and not exists (select 1 from events e where e.visit_id = v.id)
    returning v.id::float8 as id, v.visitor_id::float8 as visitor_id`);
  const block = (id: number) => String(Math.floor(Number(id) / ANALYTICS_BLOCK));
  await markAnalytics(
    tx,
    ctx.connectorId,
    "visits",
    emptied.map((v) => block(v.id)),
  );
  const visitorList = JSON.stringify([...new Set(emptied.map((v) => Number(v.visitor_id)))]);
  const lonely = await tx.execute<{ id: number }>(sql`
    delete from visitors r
    where r.id in (select value::bigint from jsonb_array_elements_text(${visitorList}::jsonb))
      and not exists (select 1 from visits v where v.visitor_id = r.id)
    returning r.id::float8 as id`);
  await markAnalytics(
    tx,
    ctx.connectorId,
    "visitors",
    lonely.map((v) => block(v.id)),
  );
  // The other visits: first to last activity again.
  const emptiedIds = new Set(emptied.map((v) => Number(v.id)));
  const kept = visitIds.filter((id) => !emptiedIds.has(id));
  let touched: { source: string }[] = [];
  if (kept.length) {
    const keptList = JSON.stringify(kept);
    touched = await tx.execute<{ source: string }>(sql`
      with a as (
        select visit_id, min(at) as first, max(at) as last from (
          select visit_id, viewed_at as at from pageviews
          where visit_id in (select value::bigint from jsonb_array_elements_text(${keptList}::jsonb))
          union all
          select visit_id, occurred_at from events
          where visit_id in (select value::bigint from jsonb_array_elements_text(${keptList}::jsonb))
        ) x group by visit_id
      )
      update visits v set started_at = a.first, ended_at = a.last
      from a where a.visit_id = v.id
      returning v.source_visit_id as source`);
  }
  // The visitors still there: last seen is their last visit's end; first
  // seen moves only when a removed row could have set it (GA4's first touch,
  // earlier than any removed row, stays).
  const lonelyIds = new Set(lonely.map((v) => Number(v.id)));
  const left = [...firstGone].filter(([id]) => !lonelyIds.has(id));
  if (left.length) {
    const seen = await tx.execute<{ id: number }>(sql`
      with g as (
        select (value ->> 0)::bigint as id, (value ->> 1)::timestamptz as gone
        from jsonb_array_elements(${JSON.stringify(left)}::jsonb)
      ), a as (
        select v.visitor_id, min(v.started_at) as first, max(v.ended_at) as last
        from visits v join g on g.id = v.visitor_id group by v.visitor_id
      )
      update visitors r set
        last_seen_at = a.last,
        first_seen_at = case when r.first_seen_at >= g.gone then a.first else r.first_seen_at end
      from g join a on a.visitor_id = g.id
      where r.id = g.id and (r.last_seen_at is distinct from a.last
        or (r.first_seen_at >= g.gone and r.first_seen_at is distinct from a.first))
      returning r.id::float8 as id`);
    await markAnalytics(
      tx,
      ctx.connectorId,
      "visitors",
      seen.map((v) => block(v.id)),
    );
  }
  // Once-per-session key events first (a removed first key event moves the
  // flag to the next one), then the summaries, which count key events.
  await resolveSessionKeyEvents(
    tx,
    ctx.connectorId,
    sessionNames,
    touched.map((t) => t.source),
  );
  if (kept.length) await refreshVisitSummaries(tx as Database, kept);
  return gone.length;
}

/**
 * A day that was raw and is no longer read from BigQuery (its table became
 * bigger than the limit): its raw rows go, in the same transaction it stops
 * being raw, so the day is answered by GA4's daily totals alone.
 */
export async function dropRawDay(
  tx: Tx,
  ctx: BigQueryCtx,
  day: string,
  /** The day's sure hours (dayRange); null: none, only kept rows go. */
  range: DayRange | null,
  sessionNames: string[],
): Promise<number> {
  // The rows reads of the day kept, wherever their hours, and the rows no
  // read kept in the day's sure hours (dayRange).
  const kept = sql`
    select kind, source_id, at from ga4_export_rows
    where connector_id = ${ctx.connectorId} and day = ${day}`;
  const gone = await removeRows(
    tx,
    ctx,
    range ? sql`${dayRowsNot(ctx, day, range, null)} union ${kept}` : kept,
    sessionNames,
  );
  await tx.execute(sql`
    delete from ga4_export_rows where connector_id = ${ctx.connectorId} and day = ${day}`);
  return gone;
}
