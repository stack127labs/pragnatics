// Numbers GA4 has not sent yet.
//
// GA4 sends a day's numbers hours late, hour by hour, and in order. The sync
// stores a day it read with no rows as 0 (ga4.ts), so right after midnight
// the new day reads 0 and a chart of today falls to 0: but those hours are
// not in yet, which is not the same as no visits.
//
// The instant GA4 has sent its numbers up to (`ga4InUntil`), from the
// counting copy:
//
// - the newest connector day that is in: a final day (GA4 no longer changes
//   it), a day with any number above 0, visitors included (GA4 sends in
//   order, so an earlier day without numbers had none), or a raw day copied
//   whole from the export;
// - when that day is not final and has hours (totals_hours), the end of its
//   last hour with numbers; otherwise the end of the day.
//
// Everything after it, up to now, is not in yet. A period wholly after it
// has no numbers (null, "—"), not 0. A period with more than
// NOT_IN_YET_SHARE of its length not in yet keeps its numbers (exact for
// what is in) but gives no change: it would compare a part with a whole.
// Chart steps that start after it are unknown, as are hours that end after
// it. One plain note says so.
//
// A small site with no visits in its last hours reads the same as hours not
// sent yet: GA4 sends no rows for either. The note says what is true of
// both ("GA4 hasn't sent … yet"); the day is whole once final.
//
// Page and page group questions read GA4's page report, which the daily job
// copies (the today job copies only the site's numbers): the page report of
// today, or of yesterday, can be missing or older than the site's numbers.
// So for them the spans of days whose page report isn't copied yet
// (`pagesNotIn`) are not in yet too, each day on its own: a day copied whole
// after one that isn't keeps its numbers. When they start before the site's
// instant, the note names page numbers ("Page numbers for today aren't
// copied from GA4 yet.").

import { type CopyProfile, TOTALS_NUMBERS } from "@pragnatics/analytics";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { dayStart, inRuns, localTime, planDays } from "./hours.ts";
import { addDays, today } from "./range.ts";
import type { StatsStores } from "./stats.ts";
import { connectorZoneOn, type Totals } from "./totals.ts";

/** A period with more than this share of its length not in yet gives no change. */
export const NOT_IN_YET_SHARE = 0.1;

/** A day with any stored number above 0 (visitors too): GA4 has sent it. */
const BUSY = TOTALS_NUMBERS.map((n) => `coalesce(${n}, 0) > 0`).join(" or ");

/** `f` once per key for the questions of one answer (StatsStores.lateShared). */
function shared<T>(s: Pick<StatsStores, "lateShared">, key: string, f: () => Promise<T>) {
  if (!s.lateShared) return f();
  let p = s.lateShared.get(key) as Promise<T> | undefined;
  if (!p) {
    p = f();
    s.lateShared.set(key, p);
  }
  return p;
}

/**
 * The instant (ms) GA4 has sent a connector's numbers up to, when it is
 * before `now`; undefined when everything up to now is in, or for another
 * connector (only GA4's totals days come in late).
 */
export async function ga4InUntil(
  s: Pick<StatsStores, "analytics" | "lateShared">,
  connector: AnalyticsConnectorRow,
  profile: CopyProfile,
  now: number,
): Promise<number | undefined> {
  if (connector.type !== "ga4" || !profile.totals) return undefined;
  return shared(s, `site|${connector.id}|${now}`, () => siteInUntil(s, connector, profile, now));
}

async function siteInUntil(
  s: Pick<StatsStores, "analytics">,
  connector: AnalyticsConnectorRow,
  profile: CopyProfile,
  now: number,
): Promise<number | undefined> {
  const [row] = await s.analytics.query<{ busy: string | null; final: string | null }>(
    connector.id,
    sql`select
      (select max(date)::varchar from totals_days where ${sql.raw(BUSY)}) as busy,
      (select max(start)::varchar from totals_day_state
        where period = 'day' and kind = 'site' and final) as final`,
  );
  const raw = profile.raw.days?.at(-1)?.[1];
  const days = [row?.busy, row?.final, raw].filter((d): d is string => !!d).sort();
  const inDay = days.at(-1);
  if (!inDay) return undefined;
  const zoneOn = connectorZoneOn(connector);
  let until = dayStart(addDays(inDay, 1), zoneOn(inDay));
  // A day still coming in: up to its last hour with numbers.
  if (inDay === row?.busy && inDay !== row?.final && inDay !== raw) {
    const [h] = await s.analytics.query<{ until: string | null }>(
      connector.id,
      sql`select epoch_ms(max(starts_at + minutes * interval '1 minute'))::varchar as until
        from totals_hours where kind = 'site' and date = ${inDay}::date`,
      { days: [inDay] },
    );
    if (h?.until) until = Math.min(until, Number(h.until));
  }
  return until < now ? until : undefined;
}

/** totals_day_state kind of a day whose page report was copied (the sync's PAGE_READ). */
const PAGE_READ = "read:page";

/**
 * Page reports are checked this many of the connector's days back, today
 * included: the daily job reads them again 12 days back, so an older day
 * without a mark is not waiting for one (as before the marks existed). An
 * older day whose mark isn't whole (a read that stopped, or a replacement
 * still under way) is checked too, until its page report is copied.
 */
export const PAGE_READ_DAYS = 14;

/**
 * The spans (ms) of a page or page group question that the copied page
 * reports don't hold yet, one per day not copied whole ([up to where its
 * rows hold it, the day's end)), sorted, each starting before `now`;
 * undefined when they hold all of it up to now (or another connector).
 *
 * Each day of the question read from GA4's daily page rows counts (the
 * sync's marks, PAGE_READ: when the day's rows hold GA4's numbers up to). A
 * day the question counts from its page hours (cut by the project's
 * midnight or a chart step: hours.ts, planDays, with `t.hours.cuts` the
 * chart's step starts) is left out here: they come with the site's every 15
 * minutes. A day with page hours still counted
 * whole (zones the same that day, or a period counted as before hours)
 * reads its daily rows, so it counts. A day with no mark is not copied yet
 * (its start); days before the first mark (copied before marks existed)
 * and raw days count as before; days older than PAGE_READ_DAYS only when
 * their mark isn't whole.
 *
 * The marks are read in Postgres, with the months of page rows still
 * waiting to be rewritten in the counting copy: for those, the copy's own
 * marks say how far its rows hold each day (whole, or up to its in_until),
 * and a day without one counts from its start (the copy may still hold an
 * earlier read's rows). A month the copy wrote before it kept in_until (its
 * file has no such column: late_absent) has no marks of its own to go by,
 * so it reads the Postgres marks, which count its rows as before the marks.
 */
export async function pagesNotIn(
  s: Pick<StatsStores, "analytics" | "db" | "lateShared">,
  t: Pick<Totals, "connector" | "range" | "prev" | "hours" | "day">,
  raw: [string, string][] | undefined,
  now: number,
): Promise<Span[] | undefined> {
  if (t.connector.type !== "ga4") return undefined;
  const zoneOn = connectorZoneOn(t.connector);
  const oldest = addDays(t.day, -(PAGE_READ_DAYS - 1));
  // The connector's days the question reads from daily page rows.
  const days = new Set<string>();
  if (t.hours) {
    const dates = [t.range, ...(t.prev ? [t.prev] : [])];
    for (const u of planDays(t.hours, dates, "page").uses)
      if (u.mode === "whole" && u.day <= t.day) days.add(u.day);
  } else
    for (const r of [t.range, t.prev])
      if (r) for (let d = r.start; d < r.end && d <= t.day; d = addDays(d, 1)) days.add(d);
  const asked = [...days].filter((d) => !inRuns(raw, d)).sort();
  if (!asked.length) return undefined;
  const [copy, pg] = await shared(s, `pages|${t.connector.id}|${asked[0]}|${oldest}`, () =>
    pageMarks(s, t.connector.id, asked[0] as string, oldest),
  );
  const first = pg.find((r) => r.row === "first")?.day;
  if (!first) return undefined;
  const inCopy = new Map(copy.filter((r) => !r.old).map((r) => [r.day, r]));
  // Months the copy wrote before it kept in_until (late_absent): read as
  // the Postgres marks, which count the copy's rows as before the marks.
  const oldMonths = new Set(copy.filter((r) => r.old).map((r) => r.day));
  const marks = new Map(pg.filter((r) => r.row === "mark").map((r) => [r.day as string, r]));
  const waiting = new Set(pg.filter((r) => r.row === "waiting").map((r) => r.day as string));
  const gaps: Span[] = [];
  for (const d of asked) {
    // Older days: only one whose mark isn't whole (else as before the marks).
    if (d < first || (d < oldest && !marks.has(d))) continue;
    const start = dayStart(d, zoneOn(d));
    const end = dayStart(addDays(d, 1), zoneOn(addDays(d, 1)));
    let until = start;
    // While the copy's month of page rows waits to be rewritten, it may
    // still hold an earlier read's rows: its own marks say how far.
    const month = d.slice(0, 7);
    const waits = waiting.has("*") || waiting.has(month);
    const m = waits && !oldMonths.has(month) ? inCopy.get(d) : marks.get(d);
    if (m?.complete) until = end;
    else if (m && m.until !== null) until = Math.max(start, Number(m.until));
    if (until < end && until < now) gaps.push({ from: until, to: end });
  }
  return gaps.length ? gaps : undefined;
}

/** The page reports' marks pagesNotIn reads, of days from `from` on. */
function pageMarks(
  s: Pick<StatsStores, "analytics" | "db">,
  id: string,
  from: string,
  oldest: string,
) {
  return Promise.all([
    // The copy's marks, and its months written before it kept in_until (old).
    s.analytics.query<{
      day: string;
      complete: boolean | null;
      until: string | null;
      old: boolean;
    }>(
      id,
      sql`select start::varchar as day, complete, epoch_ms(in_until)::varchar as until,
          false as old
        from totals_day_state
        where period = 'day' and kind = ${PAGE_READ} and start >= ${from}::date
          and not late_absent
        union all
        select distinct strftime(start, '%Y-%m'), null, null, true
        from totals_day_state where late_absent and start >= ${from}::date`,
    ),
    // One snapshot: the first mark, the marks (of a day older than
    // PAGE_READ_DAYS only one that isn't whole), and the copy's months of
    // page rows still waiting to be rewritten (the day marks' own wait
    // doesn't matter: the copy's page rows are what's counted).
    s.db.execute<{
      row: string;
      day: string | null;
      complete: boolean | null;
      until: number | null;
    }>(sql`
      select 'first' as row, min(start)::varchar as day, null::boolean as complete,
        null::float8 as until
      from totals_day_state
      where connector_id = ${id} and period = 'day' and kind = ${PAGE_READ}
      union all
      select 'mark', start::varchar, complete, (extract(epoch from in_until) * 1000)::float8
      from totals_day_state
      where connector_id = ${id} and period = 'day' and kind = ${PAGE_READ}
        and start >= ${from}::date and (start >= ${oldest}::date or not coalesce(complete, false))
      union all
      select 'waiting', part, null, null from analytics_dirty
      where connector_id = ${id} and kind = 'totals_breakdowns'`),
  ]);
}

/**
 * The one note on page numbers not copied yet (pagesNotIn), as notInYetNote.
 * `some`: what isn't copied is not one stretch up to now (a day copied whole
 * after one that isn't), so no "up to" time.
 */
export function pagesNote(
  what: "today" | "range" | "earlier" | "part" | "steps",
  inUntil: number,
  tz: string,
  now: number,
  some = false,
): string {
  switch (what) {
    case "today":
      return "Page numbers for today aren't copied from GA4 yet.";
    case "range":
      return "Page numbers for these days aren't copied from GA4 yet.";
    case "earlier":
      return "Page numbers for the earlier period aren't copied from GA4 yet, so no change is shown.";
    case "part":
      return some
        ? "Page numbers for some of these days aren't copied from GA4 yet, so no change is shown."
        : `Page numbers are copied from GA4 up to ${sentTime(inUntil, tz, now)} so far, so no change is shown.`;
    case "steps":
      return some
        ? "Page numbers for some of these days aren't copied from GA4 yet."
        : `Page numbers are copied from GA4 up to ${sentTime(inUntil, tz, now)} so far.`;
  }
}

/** Instants [from, to) in milliseconds. */
export interface Span {
  from: number;
  to: number;
}

/** Spans sorted, with those that touch or overlap joined. */
export function joinSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const x of [...spans].sort((a, b) => a.from - b.from)) {
    const last = out.at(-1);
    if (last && x.from <= last.to) last.to = Math.max(last.to, x.to);
    else out.push({ ...x });
  }
  return out;
}

/** How long [from, to) is inside joined spans. */
export function spanIn(spans: Span[], from: number, to: number): number {
  let n = 0;
  for (const x of spans) n += Math.max(0, Math.min(x.to, to) - Math.max(x.from, from));
  return n;
}

/**
 * How much of a period is in, given what isn't: an instant everything after
 * it isn't in (GA4's), or joined spans. "none" when nothing GA4 should have
 * sent by now is in, "part" when more than NOT_IN_YET_SHARE of its length is
 * not in yet, else null (all in, or too little missing to matter). Each
 * period is judged by its own days: a span outside it doesn't count.
 */
export function periodIn(notIn: number | Span[], now: number, w: Span): "none" | "part" | null {
  const spans =
    typeof notIn === "number" ? [{ from: notIn, to: Number.POSITIVE_INFINITY }] : joinSpans(notIn);
  const end = Math.min(w.to, now);
  if (!(w.from < end)) return null;
  const out = spanIn(spans, w.from, end);
  if (out >= end - w.from) return "none";
  if (out <= 0) return null;
  return out > NOT_IN_YET_SHARE * (w.to - w.from) ? "part" : null;
}

/** "03:30" when today in the project's time zone, else "7 Dec 19:00". */
export function sentTime(inUntil: number, tz: string, now: number) {
  const text = localTime(inUntil, tz);
  return today(tz, new Date(inUntil)) === today(tz, new Date(now))
    ? (text.split(" ").at(-1) as string)
    : text;
}

/** The one note on numbers not in yet: the asked period wholly, or in part. */
export function notInYetNote(
  what: "today" | "range" | "earlier" | "part" | "steps",
  inUntil: number,
  tz: string,
  now: number,
): string {
  switch (what) {
    case "today":
      return "GA4 hasn't sent today's numbers yet.";
    case "range":
      return "GA4 hasn't sent numbers for these days yet.";
    case "earlier":
      return "GA4 hasn't sent the earlier period's numbers yet, so no change is shown.";
    case "part":
      return `GA4 has sent numbers up to ${sentTime(inUntil, tz, now)} so far, so no change is shown.`;
    case "steps":
      return `GA4 has sent numbers up to ${sentTime(inUntil, tz, now)} so far.`;
  }
}

/** A chart step's time ("2026-12-08T00:00", or an hour with its offset) as an instant. */
export function stepInstant(time: string, tz: string): number {
  if (/(Z|[+-]\d{2}:\d{2})$/.test(time)) return Date.parse(time);
  const day = time.slice(0, 10);
  const at = dayStart(day, tz);
  const hm = /T(\d{2}):(\d{2})/.exec(time);
  return hm ? at + (Number(hm[1]) * 60 + Number(hm[2])) * 60_000 : at;
}
