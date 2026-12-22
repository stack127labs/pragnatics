// When a connector's data starts and how far it is in, and the notes for periods before its first data.

import { filtersBots } from "@pragnatics/core";
import { copyState } from "../copy-state.ts";
import { dayStart, ownDayOf } from "../hours.ts";
import { ga4InUntil } from "../not-in-yet.ts";
import { addDays, dayText, noEarlierDataNote, today } from "../range.ts";
import { connectorTimeZone, connectorZoneOn } from "../totals.ts";
import type { Meta } from "./answer.ts";
import type { StatsQuery, StatsStores } from "./question.ts";
import { firstRawAt } from "./resolve.ts";
import { pick } from "./route.ts";

/**
 * The first instant the connector can have data at, and the project's day it
 * is in: the start of its first raw or totals day in the connector's time
 * zone (a totals day's numbers may be anywhere in it), or its first
 * pageview. Undefined when it can't tell.
 */
async function firstDataAt(
  s: StatsStores,
  q: StatsQuery,
): Promise<{ at: number; day: string } | undefined> {
  const picked = await pick(s, q);
  const { connector, profile } = picked;
  const zoneOn = connectorZoneOn(connector);
  const starts: number[] = [];
  const own = [profile.raw.days?.[0]?.[0], profile.totals?.firstData ?? undefined].filter(
    (d): d is string => Boolean(d),
  );
  for (const d of own) starts.push(dayStart(d, zoneOn(d)));
  if (!profile.raw.days) {
    // No export: the first recorded pageview or event itself.
    const first = await firstRawAt(s, connector.id, profile, filtersBots(connector));
    if (first !== undefined) starts.push(first);
  }
  if (!starts.length) return undefined;
  const at = Math.min(...starts);
  return { at, day: today(picked.tz, new Date(at)) };
}

/**
 * The project's day of the connector's first data (firstDataAt), or
 * undefined when it can't tell. The cards use it to say how much of a range
 * a source covers.
 */
export async function firstDataDayOf(s: StatsStores, q: StatsQuery): Promise<string | undefined> {
  return (await firstDataAt(s, q).catch(() => undefined))?.day;
}

/**
 * The instant up to which the connector has all its data (compare-tool.ts):
 * GA4's instant it has sent its numbers up to (not-in-yet.ts; Infinity when
 * it has sent everything up to now); a synced connector's copy cursor, the
 * end of its latest copied window (-Infinity when it has none), however
 * recent; Infinity for Pragnatics' tag (its hits are stored as they come).
 */
export async function dataInUntil(s: StatsStores, q: StatsQuery): Promise<number> {
  const { connector, profile } = await pick(s, q);
  const now = (q.now ?? new Date()).getTime();
  if (connector.type === "pragnatics") return Number.POSITIVE_INFINITY;
  if (connector.type === "ga4")
    return (await ga4InUntil(s, connector, profile, now)) ?? Number.POSITIVE_INFINITY;
  const copy = await copyState(s.db, connector.id, new Date(now), new Date(now));
  return copy.mainData.completeUntil
    ? Date.parse(copy.mainData.completeUntil)
    : Number.NEGATIVE_INFINITY;
}

/**
 * The instants a connector has all its data between (compare-tool.ts): from
 * its first data (firstDataAt: the start of its first day, or its first
 * pageview without days; undefined when it can't tell) up to dataInUntil.
 */
export async function dataSpanOf(
  s: StatsStores,
  q: StatsQuery,
): Promise<{ from: number | undefined; until: number }> {
  const [first, until] = await Promise.all([
    firstDataAt(s, q).catch(() => undefined),
    dataInUntil(s, q).catch(() => Number.NEGATIVE_INFINITY),
  ]);
  return { from: first?.at, until };
}

/**
 * Where the answer's periods stand against the connector's first data
 * (compared as instants: a property day starts at another hour than the
 * project's, so a project day before the property's first date may still
 * hold its first hours), with one short note first for each:
 *
 * - `none`: the asked range ends before it (its numbers are unknown, not 0);
 * - `noData`: the compared period ends before it (nothing to compare with),
 *   marked `meta.previous.noData`;
 * - `partial`: the first data falls inside the compared period, marked
 *   `meta.previous.partial`: it keeps its numbers (a real 0 too), but a
 *   change against part of a period would be a made-up jump, so none is given.
 *
 * `at` and `day`: the first data's instant and the project's day it is in
 * (absent when unknown). The callers make the numbers null.
 */
export async function firstDataMarks(
  s: StatsStores,
  q: StatsQuery,
  meta: Meta,
): Promise<{ at?: number; day?: string; noData?: boolean; partial?: boolean; none?: boolean }> {
  const first = await firstDataAt(s, q).catch(() => undefined);
  if (!first) return {};
  const out: { at: number; day: string; noData?: boolean; partial?: boolean; none?: boolean } = {
    ...first,
  };
  const notes: string[] = [];
  // The asked range itself ends before the first data: nothing to show (unknown, not 0).
  const rangeTo = Date.parse(meta.range.to);
  if (!Number.isNaN(rangeTo) && rangeTo <= first.at) {
    out.none = true;
    notes.push(noDataBeforeNote(first.day));
  }
  const prev = meta.previous;
  if (prev) {
    const from = Date.parse(prev.from);
    const to = Date.parse(prev.to);
    if (!Number.isNaN(to) && to <= first.at) {
      prev.noData = true;
      out.noData = true;
      if (!out.none) notes.push(noEarlierDataNote(first.day));
    } else if (!Number.isNaN(from) && from < first.at && first.at < to) {
      prev.partial = true;
      out.partial = true;
      notes.push(partlyCoveredNote(first.day));
    }
  }
  if (notes.length)
    meta.notes = [...notes, ...(meta.notes ?? []).filter((n) => !notes.includes(n))];
  return out;
}

/** How every note on days before a connector's first data starts (the page shows them by the chart). */
export const NO_DATA_BEFORE = "No data before ";

/** "No data before 11 Jul 2026.": steps (or a whole range) before the connector's first data. */
export const noDataBeforeNote = (first: string) => `${NO_DATA_BEFORE}${dayText(first)}.`;

/**
 * "No data before 11 Jul 2026, so the earlier period is only partly covered
 * and no change is shown.": the compared period holds the first data.
 */
export const partlyCoveredNote = (first: string) =>
  `${NO_DATA_BEFORE}${dayText(first)}, so the earlier period is only partly covered and no change is shown.`;

/**
 * Whether a connector's raw rows hold every visit of [from, to) (ms), so it
 * can count any instants there (compare-tool.ts): a connector without an
 * export or totals days (Umami, the tag), or one whose every day touching
 * them is copied whole from its export.
 */
export async function rawCovers(
  s: StatsStores,
  q: StatsQuery,
  from: number,
  to: number,
): Promise<boolean> {
  if (!(from < to)) return false;
  const { connector, profile } = await pick(s, q);
  const copied = profile.raw.days;
  if (!copied) return !profile.totals;
  if (!profile.raw.from) return false;
  const zoneOn = connectorZoneOn(connector);
  const first = ownDayOf(from, zoneOn, connectorTimeZone(connector));
  // At most about 11 years of days.
  for (let d = first, i = 0; i < 4000; d = addDays(d, 1), i++) {
    if (dayStart(d, zoneOn(d)) >= to) return true;
    if (!copied.some(([a, b]) => d >= a && d <= b)) return false;
  }
  return false;
}
