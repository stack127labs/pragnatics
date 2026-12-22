// The SQL that counts a breakdown's rows per day or month from the raw rows, as the raw answers count them.
import { sql } from "drizzle-orm";
import { OTHER, RETENTION_CAPS } from "./connectors.ts";
import type { Has, Key, KindDef } from "./kinds.ts";

export interface Window {
  connectorId: string;
  tz: string;
  /** The connector's days [start, end). */
  start: string;
  end: string;
  /** Exclude bot rows when compacting Pragnatics' tag raw rows. */
  filterBots?: boolean;
}

/** One part of the values: those whose text hashes to `i` of `n`. */
export interface Part {
  i: number;
  n: number;
}

export const at = (day: string, tz: string) => sql`(${day}::timestamp at time zone ${tz})`;
export const dayOf = (col: string, tz: string) => sql`((${sql.raw(col)} at time zone ${tz})::date)`;
export const joins = sql.raw(
  " left join visits vi on vi.id = x.visit_id left join visitors vr on vr.id = x.visitor_id",
);
/** A value text's part (0 to n - 1), the same in every query. */
const partOf = (value: string, n: number) => `mod(hashtext(${value})::bigint + 2147483648, ${n})`;
export const inPart = (value: string, part?: Part) =>
  part && part.n > 1 ? sql.raw(` and ${partOf(value, part.n)} = ${part.i}`) : sql``;

/**
 * One breakdown's rows per day (or per month, `month`) over a window (the
 * site's, `keys` empty), as the raw answers count them: visitors and visits
 * with a pageview that day, a bounce is a visit that is not engaged, visit
 * time first to last activity per visit (whole seconds): the matching
 * pageviews and the visit's events (every event of the visit for whole-visit
 * breakdowns; else the events with the same values, such as those on the
 * same page), custom events by the event's own value (a value with events
 * and no pageviews keeps its events, as the raw answers count them). A new
 * visitor is first seen on the row's day (month). With `cap`, only the
 * `cap` most viewed combinations of the day keep their first key; the rest
 * have (other) there. With `part`, only values of the first key in that part.
 */
export function daySql(
  w: Window,
  has: Has,
  keys: Key[],
  visit: boolean,
  title: boolean,
  o: { cap?: number; month?: boolean; part?: Part } = {},
) {
  const { connectorId: c, tz } = w;
  const from = at(w.start, tz);
  const to = at(w.end, tz);
  const k = keys.map((_, i) => `k${i}`);
  const kCols = (prefix: string) => k.map((n) => `, ${prefix}${n}`).join("");
  const dOf = (col: string) =>
    o.month ? sql`(date_trunc('month', ${dayOf(col, tz)})::date)` : dayOf(col, tz);
  const plain = (key: Key) => `coalesce(${key.raw}, '')`;
  const tuple = keys.map(plain).join(", ");
  const value = (key: Key, i: number) =>
    o.cap && i === 0
      ? `case when (${tuple}) in (select * from top_keys) then ${plain(key)} else '${OTHER}' end`
      : plain(key);
  const raw = sql.raw(keys.map((key, i) => `, ${value(key, i)} as k${i}`).join(""));
  const part = keys[0] ? inPart(plain(keys[0]), o.part) : sql``;
  const bot = w.filterBots ? sql` and not x.is_bot` : sql``;
  const same = k.map((n) => ` and ev.${n} = v.${n}`).join("");
  // A new visitor, as the raw answers count one: first seen in the same day
  // (or month, for month rows) as the pageview.
  const newCol = has.newVisitors
    ? sql`, coalesce(${dOf("vr.first_seen_at")} = ${dOf("x.viewed_at")}, false) as is_new`
    : sql`, false as is_new`;
  // The most viewed combinations, then those with only events (a page no
  // pageview had keeps its events one by one too, while there is room).
  const keyCols = sql.raw(keys.map((key, i) => `${plain(key)} as k${i}`).join(", "));
  const top = o.cap
    ? sql`top_keys as (
      select ${sql.raw(k.join(", "))} from (
        select ${keyCols}, 1 as n from pageviews x ${joins}
        where x.connector_id = ${c} and x.viewed_at >= ${from} and x.viewed_at < ${to}${bot}
        union all
        select ${keyCols}, 0 as n from events x ${joins}
        where x.connector_id = ${c} and x.occurred_at >= ${from} and x.occurred_at < ${to}
          and not x.engagement_only${bot}) y
      group by ${sql.raw(k.join(", "))}
      order by sum(n) desc, ${sql.raw(k.join(", "))}
      limit ${o.cap}),`
    : sql``;
  return sql`
    with ${top} pv as (
      select ${dOf("x.viewed_at")} as d, x.visit_id, x.visitor_id, x.viewed_at,
        x.page_title as title, coalesce(vi.engaged, false) as engaged ${newCol} ${raw}
      from pageviews x ${joins}
      where x.connector_id = ${c} and x.viewed_at >= ${from} and x.viewed_at < ${to}${bot} ${part}
    ), pairs as (
      select d ${sql.raw(kCols(""))}, visit_id, visitor_id, count(*) as views,
        min(viewed_at) as f, max(viewed_at) as l, bool_or(engaged) as engaged, bool_or(is_new) as is_new
      from pv group by d ${sql.raw(kCols(""))}, visit_id, visitor_id
    ), act as (
      select ${dOf("x.occurred_at")} as d ${visit ? sql`` : raw}, x.visit_id, x.visitor_id,
        min(x.occurred_at) as f, max(x.occurred_at) as l, sum(x.engagement_ms) as ms
      from events x ${visit || !keys.length ? sql`` : joins}
      where x.connector_id = ${c} and x.occurred_at >= ${from} and x.occurred_at < ${to}${bot}
        ${visit ? sql`` : part}
      group by ${sql.raw(
        Array.from({ length: (visit ? 0 : keys.length) + 3 }, (_, i) => i + 1).join(", "),
      )}
    ), v as (
      select p.d ${sql.raw(kCols("p."))},
        count(distinct p.visitor_id)::int as visitors, count(distinct p.visit_id)::int as visits,
        (count(distinct p.visit_id) filter (where p.engaged))::int as engaged_visits,
        sum(p.views)::int as pageviews,
        -- As the raw answers count it (stats.ts countSql): first to last
        -- activity, or the tag's engagement pings' visible time when longer
        -- (bounded to wall + 5 s against forged pings or side-by-side tabs).
        sum(greatest(
          floor(extract(epoch from (greatest(p.l, coalesce(a.l, p.l)) - least(p.f, coalesce(a.f, p.f))))),
          least(
            floor(coalesce(a.ms, 0) / 1000.0),
            floor(extract(epoch from (greatest(p.l, coalesce(a.l, p.l)) - least(p.f, coalesce(a.f, p.f))))) + 5
          )
        ))::float8 as visit_seconds,
        (count(distinct p.visitor_id) filter (where p.is_new))::int as new_visitors
      from pairs p left join act a on a.d = p.d and a.visit_id = p.visit_id and a.visitor_id = p.visitor_id
        ${sql.raw(visit ? "" : k.map((n) => ` and a.${n} = p.${n}`).join(""))}
      group by p.d ${sql.raw(kCols("p."))}
    ), ev as (
      select ${dOf("x.occurred_at")} as d ${raw}, count(*)::int as events,
        (count(*) filter (where x.is_key_event))::float8 as key_events,
        coalesce(sum(x.revenue), 0)::float8 as revenue
      from events x ${keys.length ? joins : sql``}
      where x.connector_id = ${c} and x.occurred_at >= ${from} and x.occurred_at < ${to}
        and not x.engagement_only${bot} ${part}
      group by 1 ${sql.raw(k.map((_, i) => `, ${i + 2}`).join(""))}
    )${
      title
        ? sql`, t as (
      select distinct on (d, k0) d, k0, title from (
        select d, k0, title, count(*) as n from pv where title is not null group by 1, 2, 3) y
      order by d, k0, n desc, title)`
        : sql``
    }
    select coalesce(v.d, ev.d)::text as d ${sql.raw(k.map((n) => `, coalesce(v.${n}, ev.${n}) as ${n}`).join(""))},
      ${title ? sql.raw(`case when v.k0 = '${OTHER}' then null else t.title end`) : sql`null::text`} as title,
      coalesce(v.visitors, 0) as visitors, coalesce(v.visits, 0) as visits,
      coalesce(v.engaged_visits, 0) as engaged_visits, coalesce(v.pageviews, 0) as pageviews,
      coalesce(ev.events, 0) as events, coalesce(v.visit_seconds, 0) as visit_seconds,
      ${has.newVisitors ? sql`coalesce(v.new_visitors, 0)` : sql`null::int`} as new_visitors,
      ${has.keyEvents ? sql`coalesce(ev.key_events, 0)` : sql`null::float8`} as key_events,
      ${has.revenue ? sql`coalesce(ev.revenue, 0)` : sql`null::float8`} as revenue
    from v full join ev on ev.d = v.d ${sql.raw(same)}
    ${title ? sql`left join t on t.d = v.d and t.k0 = v.k0` : sql``}`;
}

export const NUMBERS = sql.raw(
  "visitors, visits, engaged_visits, pageviews, events, visit_seconds, new_visitors, key_events, revenue",
);

/** One day's rows of a breakdown (the most viewed one by one, with `cap`). */
export function kindDaySql(w: Window, has: Has, kd: KindDef, exported: boolean) {
  // A GA4 export saves no month rows (its months mix copied and Data API
  // days): its days keep every page.
  const capped = kd.cap && !(exported && kd.month);
  return daySql(w, has, kd.keys, kd.visit, kd.kind === "page", {
    cap: capped && kd.cap ? RETENTION_CAPS[kd.cap] : undefined,
  });
}

/** Events by name, from the custom events alone (columns d, event, visitors, visits, events, key_events, revenue). */
export function eventDaySql(w: Window, has: Has) {
  const bot = w.filterBots ? sql` and not x.is_bot` : sql``;
  return sql`
    select ${dayOf("x.occurred_at", w.tz)} as d, coalesce(x.name, '') as event,
      count(distinct x.visitor_id)::int as visitors, count(distinct x.visit_id)::int as visits, count(*)::int as events,
      ${has.keyEvents ? sql`(count(*) filter (where x.is_key_event))::float8` : sql`null::float8`} as key_events,
      ${has.revenue ? sql`coalesce(sum(x.revenue), 0)::float8` : sql`null::float8`} as revenue
    from events x
    where x.connector_id = ${w.connectorId} and x.occurred_at >= ${at(w.start, w.tz)}
      and x.occurred_at < ${at(w.end, w.tz)} and not x.engagement_only${bot}
    group by 1, 2`;
}
