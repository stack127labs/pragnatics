// Exact hours: the GA4 filter that leaves out the hours and minutes of the property's days outside a window.

import { createHash } from "node:crypto";
import { today } from "@pragnatics/core/range";
import { addDays } from "./ask.ts";
import { and_, type Expr, inList_, type Node, not_, or_ } from "./filter.ts";
import type { RangeQuestion } from "./question.ts";

// ---------------------------------------------------------------------------
// Exact hours
// ---------------------------------------------------------------------------

const MINUTE_MS = 60_000;
const zoneFormats = new Map<string, Intl.DateTimeFormat>();
/** A time zone's local time of an instant as YYYYMMDDHHmm. */
function localMinute(ms: number, tz: string) {
  let f = zoneFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    zoneFormats.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}${p.hour}${p.minute}`;
}

/** The instant a day starts in a time zone (twice, so a day after a clock change is exact). */
function zoneDayStart(day: string, tz: string) {
  const local = Date.parse(`${day}T00:00:00Z`);
  return local - zoneOffsetAt(local - zoneOffsetAt(local, tz), tz);
}

/** A time zone's offset at an instant (local − UTC), in milliseconds, to the minute. */
function zoneOffsetAt(ms: number, tz: string) {
  const m = localMinute(ms, tz);
  return (
    Date.UTC(+m.slice(0, 4), +m.slice(4, 6) - 1, +m.slice(6, 8), +m.slice(8, 10), +m.slice(10)) -
    Math.floor(ms / MINUTE_MS) * MINUTE_MS
  );
}

/** Offsets change only on a quarter hour: one look-up per quarter hour, then plain arithmetic. */
const QUARTER_MS = 15 * MINUTE_MS;

/**
 * GA4's filter that leaves out the instants of the property's days [start,
 * end) outside `window` (ISO, [from, to)): whole local hours by dateHour,
 * the minutes of a cut hour by dateHourMinute, in the property's time zone
 * of each day (`zoneOn`). Null when the window is the whole days. A local
 * hour repeated when clocks go back is one dateHour: when the window cuts
 * one of its two copies, both are left out, as GA4 cannot tell them apart.
 */
export function hourFilter(
  start: string,
  end: string,
  window: { from: string; to: string },
  zoneOn: (day: string) => string,
): Expr | null {
  const first = zoneDayStart(start, zoneOn(start));
  const last = zoneDayStart(end, zoneOn(addDays(end, -1)));
  const from = Math.max(Date.parse(window.from), first);
  const to = Math.min(Date.parse(window.to), last);
  if (!(from < to)) throw new Error("the asked hours are not inside the asked days");
  const out = new Map<string, Set<string>>();
  const leave = (a: number, b: number) => {
    for (let q = Math.floor(a / QUARTER_MS) * QUARTER_MS; q < b; q += QUARTER_MS) {
      // The property's zone of the day the quarter hour is in (a day before a
      // zone change keeps the old one), and its offset then.
      const day = today(zoneOn(today(zoneOn(start), new Date(q))), new Date(q));
      const offset = zoneOffsetAt(q, zoneOn(day));
      const lo = Math.max(q, Math.ceil(a / MINUTE_MS) * MINUTE_MS);
      for (let at = lo; at < Math.min(q + QUARTER_MS, b); at += MINUTE_MS) {
        const local = new Date(at + offset).toISOString();
        const hour = local.slice(0, 13).replace(/[-T]/g, "");
        const set = out.get(hour) ?? new Set<string>();
        set.add(local.slice(14, 16));
        out.set(hour, set);
      }
    }
  };
  leave(first, from);
  leave(to, last);
  if (!out.size) return null;
  const hours: string[] = [];
  const minutes: string[] = [];
  for (const [hour, set] of [...out].sort(([a], [b]) => a.localeCompare(b)))
    if (set.size === 60) hours.push(hour);
    else minutes.push(...[...set].sort().map((m) => `${hour}${m}`));
  const parts: Node[] = [];
  if (hours.length) parts.push(inList_("dateHour", hours));
  if (minutes.length) parts.push(inList_("dateHourMinute", minutes));
  return not_(or_(parts)) as Expr;
}

/** A question for exact hours: the hour filter joined to its filter, and its own key. */
export function windowed(q: RangeQuestion, hours: Expr | null): RangeQuestion {
  if (!hours || q.never) return q;
  const filter = (q.filter ? and_([q.filter as Node, hours as Node]) : hours) as Expr;
  const body = { metric: q.metric, filter };
  return {
    ...body,
    key: createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 40),
    never: false,
  };
}
