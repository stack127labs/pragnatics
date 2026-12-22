// Event properties and key events.

import { sql } from "drizzle-orm";
import { mixedEventProperties, mixedKeyEvents } from "../mixed.ts";
import { addDays } from "../range.ts";
import { compareText } from "../top-order.ts";
import { totalsEventProperties, totalsKeyEvents } from "../totals.ts";
import type { Meta } from "./answer.ts";
import { prepareMetricFilters } from "./metric-pages.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { customEvents } from "./raw-counts.ts";
import { counted, usesGroups } from "./raw-rows.ts";
import { meta, type Resolved, resolve } from "./resolve.ts";
import { pick, route } from "./route.ts";

// ---------------------------------------------------------------------------
// 5. Events
// ---------------------------------------------------------------------------

/** Property names used by an event in the range, with how often each was sent. */
export async function eventProperties(s: StatsStores, q0: StatsQuery & { event: string }) {
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const { q, way } = await prepareMetricFilters(s, q0, picked, way0, null);
  if (way.days === "mixed") return mixedEventProperties(s, q, way.split);
  if (way.days === "totals") totalsEventProperties(way.totals);
  const r = await resolve(s, q, picked);
  const filters = [...(q.filters ?? []), { field: "event" as const, values: [q.event] }];
  const one = { ...r, prev: null, prevFrom: null, prevTo: null };
  const rows = await counted<{ key: string; events: number }>(
    s,
    one,
    sql`
    select ep.key, count(*)::float8 as events
    from (${customEvents(one, filters)}) e
    join event_properties ep on ep.event_id = e.id and ep.occurred_at = e.occurred_at
    group by ep.key order by 2 desc, 1`,
    usesGroups(filters),
  );
  return { meta: await meta(s, r), event: q.event, properties: rows };
}

// ---------------------------------------------------------------------------
// 6. Key events
// ---------------------------------------------------------------------------

export interface KeyEventsQuery extends StatsQuery {
  /** Default 50, at most 1000. */
  limit?: number;
  offset?: number;
  /** Internal (mixed.ts): every row, unpaged (they are counted in memory anyway). */
  all?: boolean;
}

/**
 * Key events (conversions): each event name with key events in the range,
 * with its key events, events and visitors, and key events per day. A connector
 * without key events answers no rows and says so.
 */
export async function keyEvents(s: StatsStores, q0: KeyEventsQuery) {
  const picked = await pick(s, q0);
  const way0 = route(q0, picked);
  const { q, way } = await prepareMetricFilters(s, q0, picked, way0, null);
  if (way.days === "mixed") return mixedKeyEvents(s, q, way.split);
  if (way.days === "totals") return totalsKeyEvents(s, q, way.totals);
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const r = await resolve(s, q, picked);
  const one: Resolved = { ...r, prev: null, prevFrom: null, prevTo: null };
  const filters = q.filters ?? [];
  const m: Meta = await meta(s, one);
  if (!r.has.keyEvents)
    return {
      meta: { ...m, notes: ["This connector has no key events, so there is nothing to list."] },
      rows: [],
      days: [],
      more: false,
    };
  const [rows, daily] = await Promise.all([
    counted<{
      event: string;
      keyEvents: number;
      events: number;
      visitors: number;
      revenue: number;
    }>(
      s,
      one,
      sql`select name as event, (count(*) filter (where is_key_event))::float8 as "keyEvents",
          count(*)::float8 as events, count(distinct visitor_id)::float8 as visitors,
          coalesce(sum(revenue), 0)::float8 as revenue
        from (${customEvents(one, filters, sql`, e.name, e.is_key_event, e.revenue`)}) e
        group by 1 having count(*) filter (where is_key_event) > 0`,
      usesGroups(filters),
    ),
    counted<{ date: string; keyEvents: number }>(
      s,
      one,
      sql`select strftime(occurred_at at time zone ${r.tz}, '%Y-%m-%d') as date,
          (count(*) filter (where is_key_event))::float8 as "keyEvents"
        from (${customEvents(one, filters, sql`, e.is_key_event`)}) e group by 1`,
      usesGroups(filters),
    ),
  ]);
  rows.sort(
    (a, b) => b.visitors - a.visitors || b.events - a.events || compareText(a.event, b.event),
  );
  const perDay = new Map(daily.map((d) => [d.date, d.keyEvents]));
  const days: { date: string; keyEvents: number }[] = [];
  for (let d = r.range.start; d < r.range.end; d = addDays(d, 1))
    days.push({ date: d, keyEvents: perDay.get(d) ?? 0 });
  return {
    meta: m,
    rows: (q.all ? rows : rows.slice(offset, offset + limit)).map((x) => ({
      ...x,
      revenue: r.has.revenue ? x.revenue : null,
    })),
    days,
    more: !q.all && rows.length > offset + limit,
  };
}
