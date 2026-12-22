// Event properties and key events over raw and totals days.
import {
  eventProperties as anyEventProperties,
  keyEvents as anyKeyEvents,
  type KeyEventsQuery,
  type Meta,
  type StatsQuery,
  type StatsStores,
} from "../stats.ts";
import { compareText } from "../top-order.ts";
import { bounds, noRevenue, sum } from "./add-parts.ts";
import { type Answered, answerParts, oks, partQuery } from "./answer-parts.ts";
import { mixedMeta } from "./meta.ts";
import type { Split } from "./split-range.ts";

// ---------------------------------------------------------------------------
// 4. Events and key events
// ---------------------------------------------------------------------------

interface PropertiesAnswer {
  meta: Meta;
  event: string;
  properties: { key: string; events: number }[];
}

export async function mixedEventProperties(
  s: StatsStores,
  q: StatsQuery & { event: string },
  split: Split,
): Promise<PropertiesAnswer> {
  const reason =
    "Totals days have event counts by name only, with no event properties (top by=event, or key_events).";
  const answers: Answered<PropertiesAnswer>[] = await Promise.all(
    split.parts.map(async (p) =>
      p.days === "totals"
        ? { reason }
        : { ok: (await anyEventProperties(s, partQuery(q, p))) as PropertiesAnswer },
    ),
  );
  const keys = new Map<string, number>();
  for (const a of oks(answers))
    for (const p of a.properties) keys.set(p.key, (keys.get(p.key) ?? 0) + p.events);
  return {
    meta: mixedMeta(split, answers).meta,
    event: q.event,
    properties: [...keys]
      .map(([key, events]) => ({ key, events }))
      .sort((a, b) => b.events - a.events || compareText(a.key, b.key)),
  };
}

type KeyEventRow = {
  event: string | null;
  keyEvents: number | null;
  events: number | null;
  visitors: number | null;
  visitorsAtLeast?: number;
  visitorsAtMost?: number | null;
  revenue: number | null;
};

interface KeyEventsAnswer {
  meta: Meta;
  rows: KeyEventRow[];
  days: { date: string; keyEvents: number | null }[];
  more: boolean;
}

export async function mixedKeyEvents(
  s: StatsStores,
  q: KeyEventsQuery,
  split: Split,
): Promise<KeyEventsAnswer> {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 50), 1), 1000);
  const offset = Math.max(Math.trunc(q.offset ?? 0), 0);
  // Every key event of each part (they are counted in memory on both kinds of days).
  const answers = await answerParts(
    split,
    async (p) => (await anyKeyEvents(s, { ...partQuery(q, p), all: true })) as KeyEventsAnswer,
  );
  const { meta, clash } = mixedMeta(split, answers);
  const rows = new Map<string | null, KeyEventRow>();
  const add = (r: KeyEventRow) => {
    const there = rows.get(r.event);
    if (!there) return rows.set(r.event, { ...r });
    const x = bounds(there);
    const y = bounds(r);
    rows.set(r.event, {
      event: r.event,
      keyEvents: sum(there.keyEvents, r.keyEvents),
      events: sum(there.events, r.events),
      visitors: null,
      visitorsAtLeast: Math.max(x.lo, y.lo),
      visitorsAtMost: x.hi === null || y.hi === null ? null : x.hi + y.hi,
      revenue:
        there.revenue === null && r.revenue === null
          ? null
          : sum(there.revenue ?? 0, r.revenue ?? 0),
    });
  };
  for (const a of oks(answers)) for (const r of a.rows) add(r);
  const merged = [...rows.values()].sort(
    (a, b) =>
      (b.keyEvents ?? 0) - (a.keyEvents ?? 0) ||
      (b.events ?? 0) - (a.events ?? 0) ||
      compareText(String(a.event), String(b.event)),
  );
  // A day where two parts meet (two time zones) is one day.
  const days = new Map<string, number | null>();
  for (const a of oks(answers))
    for (const d of a.days)
      days.set(d.date, days.has(d.date) ? sum(days.get(d.date), d.keyEvents) : d.keyEvents);
  return {
    meta,
    rows: merged.slice(offset, offset + limit).map((r) => noRevenue(r, clash)),
    days: [...days].map(([date, keyEvents]) => ({ date, keyEvents })),
    more: merged.length > offset + limit,
  };
}
