// The days a group dashboard question reads (groups.ts: pages without views
// and health; group-reach.ts), split as the stats answers split them
// (mixed.ts, splitRange): raw days (one row per pageview) as exact instants,
// totals days (one row per page and day) as the connector's own dates.
//
// Raw data retention keeps only a saved day's most viewed pages one by one
// (the rest in one (other) row, which is in no page group) and every page of
// the month in month rows (page_month, entry_page_month): the questions here
// read a month with such a day from its month rows.

import type { AnalyticsConnectorRow, Database } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { OTHER_PAGE_KEY } from "./filters.ts";
import { dayStart, ownDayOf } from "./hours.ts";
import { type LeftOut, leftOutMeta, splitRange } from "./mixed.ts";
import { addDays, type DateRange, type Preset, projectWeekStartOf, today } from "./range.ts";
import { allTimeFirstDay, type StatsStores } from "./stats.ts";
import { connectorTimeZone, connectorZoneOn } from "./totals.ts";

/** The range a group question asks: a preset (default last_30_days) or the project's days. */
export type GroupRange = Preset | { from: string; to: string };

export interface GroupDays {
  /** The asked days in the project's time zone, `end` the day after the last. */
  range: DateRange;
  /** Raw parts: [start, end) instants. */
  raw: { start: Date; end: Date }[];
  /** Totals parts: first and last date (the connector's own days). */
  totals: { from: string; to: string }[];
  /**
   * Hours a part leaves out (a raw part at an edge of the range, a day not
   * copied whole; a totals part cut by hours, the hours of a connector day
   * whose own date is not one of the part's dates).
   */
  notes: string[];
  /** Some hours of the asked range are left out (`notes` says which). */
  partial: boolean;
  /** The instants the days read, first to last (null: none). */
  counted: { from: Date; to: Date } | null;
}

/**
 * How a range splits into raw and totals days for the counted connector.
 * Throws CountingCopyNotReady while its counting copy is being built.
 */
export async function groupDays(
  s: Pick<StatsStores, "analytics"> & { db: Pick<Database, "execute"> },
  projectId: string,
  connector: AnalyticsConnectorRow,
  range: GroupRange | undefined,
  now?: Date,
): Promise<GroupDays> {
  const [project] = await s.db.execute<{ tz: string }>(
    sql`select time_zone as tz from projects where id = ${projectId}`,
  );
  const tz = project?.tz ?? "UTC";
  const profile = await s.analytics.profile(connector.id);
  const split = splitRange(
    profile,
    { projectId, range: range ?? "last_30_days", now },
    tz,
    connectorTimeZone(connector),
    connectorZoneOn(connector),
    // Presets (this_week, last_week) follow the project's week start.
    await projectWeekStartOf(s.db, projectId),
    // all_time starts where the stats answers start it, for every connector
    // (one without an export at its first pageview; undefined: its first data day).
    range === "all_time" ? await allTimeFirstDay(s, connector, profile, tz) : undefined,
  );
  const raw: GroupDays["raw"] = [];
  const totals: GroupDays["totals"] = [];
  const notes: string[] = [];
  let partial = false;
  const zoneOn = connectorZoneOn(connector);
  const ctz = connectorTimeZone(connector);
  /** A connector day's own instants. */
  const own = (day: string) => ({
    from: dayStart(day, zoneOn(day)),
    to: dayStart(addDays(day, 1), zoneOn(addDays(day, 1))),
  });
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  for (const part of split.parts) {
    const last = addDays(part.end, -1);
    if (part.days === "totals") {
      // A part cut by hours (mixed.ts, hourParts): these questions read whole
      // days, so as before hours existed a connector day counts only when
      // its own date is one of the part's dates: a one-day range reads one
      // day, not the two its hours touch. In a mixed range only days its
      // instants touch (the other parts hold the rest); a range of totals
      // days alone reads every day of its dates, as before (also one its
      // instants miss: zones 24 hours or more apart). Hours of the part in no
      // day read are left out, and said so (as a raw part's at an edge).
      const b = part.totalsBounds;
      let read: { from: string; to: string } | null = { from: part.start, to: last };
      if (b) {
        const from = dayStart(b.start.day, b.start.tz);
        const to = dayStart(b.end.day, b.end.tz);
        const first = ownDayOf(from, zoneOn, ctz);
        const end = ownDayOf(Math.max(to - 1, from), zoneOn, ctz);
        if (split.parts.length > 1) {
          // Dates (strings): the later first day and the earlier last day.
          const a = [first, part.start].sort()[1] as string;
          const z = [end, last].sort()[0] as string;
          read = a <= z ? { from: a, to: z } : null;
        }
        const left: LeftOut[] = [];
        for (let day = first; day <= end; day = addDays(day, 1)) {
          if (read && day >= read.from && day <= read.to) continue;
          const lo = Math.max(own(day).from, from);
          const hi = Math.min(own(day).to, to);
          if (lo < hi)
            left.push({
              from: new Date(lo).toISOString(),
              to: new Date(hi).toISOString(),
              day,
              tz: zoneOn(day),
              asked: today(tz, new Date(lo)),
              projectTz: tz,
            });
        }
        if (left.length) {
          partial = true;
          notes.push(...leftOutMeta(left, "", true).notes);
        }
      }
      if (read) {
        totals.push(read);
        lo = Math.min(lo, own(read.from).from);
        hi = Math.max(hi, own(read.to).to);
      }
      continue;
    }
    // A whole raw range (no export) starts and ends with the project's days.
    const b = part.bounds ?? {
      start: { day: part.start, tz },
      end: { day: part.end, tz },
    };
    const [at] = await s.db.execute<{ start: string; end: string }>(sql`
      select (${b.start.day}::date::timestamp at time zone ${b.start.tz})::text as start,
        (${b.end.day}::date::timestamp at time zone ${b.end.tz})::text as end`);
    const start = new Date(at?.start ?? `${part.start}T00:00:00Z`);
    const end = new Date(at?.end ?? `${part.end}T00:00:00Z`);
    if (end > start) {
      raw.push({ start, end });
      lo = Math.min(lo, start.getTime());
      hi = Math.max(hi, end.getTime());
    }
    if (part.leftOut?.length) {
      partial = true;
      notes.push(...leftOutMeta(part.leftOut).notes);
    }
  }
  return {
    range: split.range,
    raw,
    totals,
    notes,
    partial,
    counted: lo < hi ? { from: new Date(lo), to: new Date(hi) } : null,
  };
}

const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/** Raw pageviews of the days, as a condition on `col` (a pageview time). */
export const inRawDays = (d: GroupDays, col: SQL) =>
  d.raw.length
    ? sql`(${sql.join(
        d.raw.map((r) => sql`(${col} >= ${ts(r.start)} and ${col} < ${ts(r.end)})`),
        sql` or `,
      )})`
    : sql`false`;

/** The months (their 1st) of a totals part's days with an (other) row of `kind`. */
const otherMonthsSql = (kind: string, t: { from: string; to: string }) =>
  sql`select distinct date_trunc('month', date)::date from totals_breakdowns
    where kind = ${kind} and page_key = ${OTHER_PAGE_KEY}
      and date between ${t.from}::date and ${t.to}::date`;

/**
 * The page keys with at least one pageview in the days, for the counting
 * copy: raw pageviews, and totals days' page rows with pageviews. A month
 * with a day whose least viewed pages are in an (other) row adds its month
 * rows: a page viewed in the month counts as viewed, so a page without views
 * is never one that had some (in a month the days cover only partly, it can
 * be one viewed outside them: otherDaysNote).
 */
export function viewedPagesSql(d: GroupDays, filterBots = false): SQL {
  const parts: SQL[] = [];
  if (d.raw.length)
    parts.push(
      sql`select distinct page_key from pageviews where ${inRawDays(d, sql`viewed_at`)}${filterBots ? sql` and not coalesce(is_bot, false)` : sql``}`,
    );
  for (const t of d.totals) {
    parts.push(sql`select distinct page_key from totals_breakdowns
      where kind = 'page' and page_key is not null and page_key <> ${OTHER_PAGE_KEY} and pageviews > 0
        and date between ${t.from}::date and ${t.to}::date`);
    parts.push(sql`select distinct page_key from totals_breakdowns
      where kind = 'page_month' and page_key is not null and page_key <> ${OTHER_PAGE_KEY} and pageviews > 0
        and date in (${otherMonthsSql("page", t)})`);
  }
  return parts.length
    ? sql.join(parts, sql` union `)
    : sql`select null::varchar as page_key where false`;
}

/** The 1st of the month of a day. */
const monthOf = (day: string) => `${day.slice(0, 7)}-01`;
/** The last day of the month of a day. */
const monthEnd = (day: string) => {
  const [y = 0, m = 1] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/** The whole calendar months (their 1st) in a totals part. */
export function wholeMonthsIn(t: { from: string; to: string }): string[] {
  const out: string[] = [];
  for (let m = monthOf(t.from); m <= t.to; m = addDays(monthEnd(m), 1))
    if (m >= t.from && monthEnd(m) <= t.to) out.push(m);
  return out;
}

/**
 * The totals days of `kind` with an (other) row: `partial`, in months the
 * days cover only partly that have month rows (`monthKind`, raw data
 * retention); `unknown`, in months without month rows (a connector that
 * grouped its rarest values itself, such as GA4).
 */
export async function otherDays(
  s: Pick<StatsStores, "analytics">,
  connectorId: string,
  d: Pick<GroupDays, "totals">,
  kind: "page" | "entry_page",
): Promise<{ partial: string[]; unknown: string[] }> {
  const monthKind = `${kind}_month`;
  const partial: string[] = [];
  const unknown: string[] = [];
  for (const t of d.totals) {
    const rows = await s.analytics.query<{ d: string; months: boolean }>(
      connectorId,
      sql`select distinct o.date::varchar as d, exists (select 1 from totals_breakdowns m
          where m.kind = ${monthKind} and m.date = date_trunc('month', o.date)::date) as months
        from totals_breakdowns o
        where o.kind = ${kind} and o.page_key = ${OTHER_PAGE_KEY}
          and o.date between ${t.from}::date and ${t.to}::date order by 1`,
    );
    const whole = new Set(wholeMonthsIn(t));
    for (const r of rows)
      if (!r.months) unknown.push(r.d);
      else if (!whole.has(monthOf(r.d))) partial.push(r.d);
  }
  return { partial, unknown };
}

const someDays = (days: string[]) =>
  `${days.length} day(s) (${days.slice(0, 5).join(", ")}${days.length > 5 ? ", …" : ""})`;

/** Notes on pages without views for otherDays of `page`. */
export function otherDaysNotes(o: { partial: string[]; unknown: string[] }): string[] {
  return [
    ...(o.partial.length
      ? [
          `On ${someDays(o.partial)} raw data retention kept only the most viewed pages one by one, in months the range covers only partly: a page viewed in the rest of those months counts as viewed, so it is not listed without views.`,
        ]
      : []),
    ...(o.unknown.length
      ? [
          `On ${someDays(o.unknown)} the connector kept its least viewed pages in one (other) row: a page among them can be listed without views though it had some.`,
        ]
      : []),
  ];
}

/**
 * A group's entry page visits on a totals part (`inGroup` tests a page key
 * column), and the days it is only at least for. A whole month with a day
 * whose least viewed entry pages are in an (other) row is read from its
 * month rows (every entry page), when it has them; other (other) days count
 * only the entry pages kept one by one (at least).
 */
export async function groupEntryVisits(
  s: Pick<StatsStores, "analytics">,
  connectorId: string,
  t: { from: string; to: string },
  inGroup: (col: string) => SQL,
  tables: Parameters<StatsStores["analytics"]["query"]>[2],
): Promise<{ visits: number; atLeastDays: string[] }> {
  const whole = wholeMonthsIn(t);
  const list = whole.length
    ? sql.join(
        whole.map((m) => sql`${m}::date`),
        sql`, `,
      )
    : null;
  // The whole months a day of which kept only its most viewed entry pages,
  // and that have month rows.
  const saved = list
    ? sql`select m from (${otherMonthsSql("entry_page", t)}) o(m) where m in (${list})
        intersect select date from totals_breakdowns where kind = 'entry_page_month' and date in (${list})`
    : sql`select null::date as m where false`;
  const [row] = await s.analytics.query<{ n: number }>(
    connectorId,
    sql`with saved as (${saved})
      select coalesce(sum(visits), 0)::float8 as n from totals_breakdowns
      where page_key is not null and ${inGroup("totals_breakdowns.page_key")}
        and ((kind = 'entry_page' and date between ${t.from}::date and ${t.to}::date
            and date_trunc('month', date)::date not in (select m from saved))
          or (kind = 'entry_page_month' and date in (select m from saved)))`,
    tables,
  );
  const o = await otherDays(s, connectorId, { totals: [t] }, "entry_page");
  return { visits: Number(row?.n ?? 0), atLeastDays: [...o.partial, ...o.unknown].sort() };
}
