import { sql } from "drizzle-orm";
import { checkFilters } from "../filters.ts";
import type { StatsQuery, StatsStores } from "../stats.ts";
import { compareText } from "../top-order.ts";
import { type Breakdown, cannotAnswerError, numbersOf } from "./breakdowns.ts";
import { meta, missingOf } from "./meta.ts";
import type { Totals } from "./question.ts";
import { counted, cutDays, filterAll } from "./rows.ts";
import { readOr, type Sums, sums, unreadEventDays } from "./sums.ts";
import {
  bothRanges,
  cutVisitorsNote,
  periodVisitors,
  storedWeekNote,
  visitorsBefore,
  widened,
} from "./visitors.ts";

// ---------------------------------------------------------------------------
// Key events: events with key event counts, per name and per day
// ---------------------------------------------------------------------------

export async function totalsKeyEvents(
  s: StatsStores,
  q: StatsQuery & { limit?: number; offset?: number; all?: boolean },
  t: Totals,
) {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  const filters = q.filters ?? [];
  checkFilters(filters);
  if (t.metricPages !== undefined)
    throw cannotAnswerError(
      "Key events can't be combined with performance filters on daily totals.",
      "Daily totals store key events per event name without page keys.",
      ["page"],
    );
  const events = t.stored.find((b) => b.kind === "event");
  const days = t.stored[0] as Breakdown;
  if (!events || !numbersOf(t.profile, events).has("key_events"))
    return {
      meta: await meta(s, t, days, missingOf(t, days)),
      rows: [],
      days: [],
      more: false,
    };
  const bad = filters.map((f) => f.field).filter((f) => !(f in events.fields));
  if (bad.length)
    throw new Error(
      `Key events can be filtered only by event (${t.keptFrom ? `days before ${t.keptFrom} were saved as daily totals by raw data retention` : "this connector's events are totals per day"}), not by ${bad.join(", ")}.`,
    );
  const one = { ...t, prev: null };
  // Only events with key events in the range are ranked and paged.
  const rows = await sums(s, one, events, filters, sql`event`, [
    sql`event in (select event from totals_breakdowns where kind = 'event'
      and date >= ${t.range.start}::date and date < ${t.range.end}::date
      group by 1 having sum(key_events) > 0)`,
  ]);
  const periods = await periodVisitors(s, one, events, filters, bothRanges(one), {
    fields: ["event"],
    key: () => "value",
  });
  const rank = (r: Sums) => r.visits ?? r.events ?? 0;
  const current = rows.sort(
    (a, b) => rank(b) - rank(a) || compareText(String(a.key), String(b.key)),
  );
  const unread = await unreadEventDays(s, one, events);
  const shown = q.all ? current : current.slice(offset, offset + limit);
  // Days cut by hours: at least as before hours, at most every counted hour's days (widened).
  const cut = cutDays(one) && numbersOf(t.profile, events).has("visitors");
  const before =
    cut && shown.length
      ? await visitorsBefore(
          s,
          one,
          events,
          filters,
          "event",
          shown.map((r) => r.key),
        )
      : null;
  const page = shown.map((stored) => {
    const r = readOr(stored, unread, t.range.start, t.range.end);
    const base = periods.get("0")?.get(r.key) ?? before?.get(`0|${r.key}`);
    const v = (cut ? widened(base, stored) : base) ?? {
      atLeast: r.atLeast ?? 0,
      atMost: r.atMost,
    };
    return {
      event: r.key,
      keyEvents: r.keyEvents,
      events: r.events,
      visitors: v.atLeast === v.atMost ? v.atLeast : null,
      ...(v.atLeast === v.atMost ? {} : { visitorsAtLeast: v.atLeast, visitorsAtMost: v.atMost }),
      revenue: numbersOf(t.profile, events).has("revenue") ? r.revenue : null,
    };
  });
  // Filtered: the day counts of the matching events only, not the whole site's.
  const daily = await counted<{ date: string; key_events: number | null }>(
    s,
    one,
    filters.length
      ? sql`
    select d.date::varchar as date, (select case when d.events is not null and count(*) = count(e.key_events)
          then coalesce(sum(e.key_events), 0) end
        from totals_breakdowns e
        where e.kind = 'event' and e.date = d.date and ${sql.join(filterAll(events, filters, one, "e"), sql` and `)})::float8 as key_events
    from totals_days d
    where d.date >= ${t.range.start}::date and d.date < ${t.range.end}::date
    order by d.date`
      : sql`
    select date::varchar as date, key_events::float8 as key_events from totals_days
    where date >= ${t.range.start}::date and date < ${t.range.end}::date
    order by date`,
  );
  const m = await meta(s, one, events, []);
  const stored = cut ? cutVisitorsNote(one, events, periods) : storedWeekNote(one, periods);
  if (stored) m.notes.push(stored);
  m.notes.push(
    "Key events are the events the connector marks as key events (conversions). A connector can still change recent key events; Pragnatics reads recent days again every day.",
  );
  return {
    meta: m,
    rows: page,
    days: daily.map((d) => ({ date: d.date, keyEvents: d.key_events })),
    more: !q.all && current.length > offset + limit,
  };
}
