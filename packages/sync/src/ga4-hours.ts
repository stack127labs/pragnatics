// GA4's own hours of totals days.
//
// Totals days are one row per property day, so answers could not cut them at
// a project's midnight when the project's time zone differs from the
// property's. Every totals day also gets GA4's numbers per hour (`dateHour`,
// the property's wall-clock hour) in `totals_hours`: the site's numbers and
// the breakdowns' (pages, entry pages, traffic sources, places, technology,
// events), only numbers that add up over hours. The daily rows stay as they
// are; answers use the hours only for days a range or a chart step cuts.
//
// - Pieces: when a linked project's midnight falls inside the property's hour
//   (a 30- or 45-minute zone), every hour is read in pieces cut at that
//   minute, each piece its own report with a `minute` filter, so GA4 counts
//   each piece's sessions itself.
// - Clock changes: an hour starts at the first instant the property's clock
//   reads it that day and lasts to the next hour; the hour a clock change
//   repeats is one piece of 120 minutes.
// - A read stages its pages (totals_hours_stage, under its own id) and, in
//   the transaction of its last page, replaces the days' rows of its kind
//   with them and marks each day complete (totals_day_state kind
//   `hours:<kind>`). So a read paused between pages, and another read of the
//   same days meanwhile (the 15-minute today job), never count a day twice
//   or leave it half read. Copied (raw) days get no hours.
// - Which kinds: every kind, back to the first day, only when a linked
//   project's time zone is not the property's (its answers cut days);
//   otherwise only `site`, for hourly charts (ga4.ts, hourKindsOf).

import { randomUUID } from "node:crypto";
import {
  GA4_ROWS_PER_CALL,
  type Ga4Client,
  type Ga4Config,
  type Ga4Report,
  type Ga4ReportName,
  type Ga4Row,
  ga4HourPieces,
  ga4MinuteFilter,
} from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import { analyticsMonths, type Database, markAnalytics, schema } from "@pragnatics/db";

type HourKind = schema.HourKind;

import { and, eq, gte, lt, lte, sql } from "drizzle-orm";
import { inSpans } from "./ga4-bigquery.ts";

const { totalsHours, totalsHoursStage, totalsDayState } = schema;

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

/** The kinds read per hour, in the order a plan reads them (events last: they set the site's). */
export const GA4_HOUR_KINDS: HourKind[] = [
  "site",
  "page",
  "entry_page",
  "traffic",
  "place",
  "tech",
  "event",
];

/** The GA4 report of each kind's hours. */
export const HOUR_REPORT: Record<HourKind, Ga4ReportName> = {
  site: "hourSite",
  page: "hourPages",
  entry_page: "hourLanding",
  traffic: "hourSources",
  place: "hourGeo",
  tech: "hourTech",
  event: "hourEvents",
};

/** The day state kind saying a day's hours of a kind are all stored. */
export const hoursState = (kind: HourKind) => `hours:${kind}`;

/** GA4's automatic events: not Pragnatics events (as in the daily reads). */
const NOT_EVENTS = ["page_view", "session_start", "first_visit", "user_engagement"];

/** What the hours reads need from the GA4 sync. */
export interface HoursCtx {
  db: Database;
  connectorId: string;
  config: Ga4Config;
  client: Ga4Client;
  /** Days copied whole from BigQuery: they get no hours. */
  copied: [string, string][];
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
  stats: { ga4: { pages?: number; rows?: number } };
  /** The connector's time zone on a stored day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string;
  /** Pragnatics' page key and channel of GA4's values (the daily reads' clean up). */
  pageKey: (page: string) => string;
  page: (name: Ga4ReportName, keys: string[], at: number) => string;
  channel: (group: string) => string;
  /** Reads the copied days again from the database (in a write's transaction). */
  reloadCopied: (tx?: Tx) => Promise<void>;
  /** A report says the property's time zone or currency. */
  notice: (report: Ga4Report) => Promise<void>;
}

/** One kind's hours over [from, to] (the property's days), paged; `piece` the piece of each hour read now. */
export interface HourItem {
  table: "hours";
  kind: HourKind;
  from: string;
  to: string;
  /** The piece of each hour (ga4HourPieces of `cuts`) being read. */
  part: number;
  offset: number;
  /** The minutes hours are cut at (a linked project's midnight). */
  cuts: number[];
  /** A row of GA4's "(other)" was seen in this read. */
  other?: boolean;
  /** GA4 applied thresholding to a page of this read (it may have withheld rows). */
  thresholded?: boolean;
  /** The read's id: its pages are staged under it (totals_hours_stage) until its last page. */
  read?: string;
  /** Days GA4 sent no hours for though they have numbers (not marked complete). */
  empty?: number;
}

export const hourItems = (
  from: string,
  to: string,
  cuts: number[],
  kinds: HourKind[] = GA4_HOUR_KINDS,
): HourItem[] =>
  kinds.map((kind) => ({ table: "hours", kind, from, to, part: 0, offset: 0, cuts }));

// ---------------------------------------------------------------------------
// Wall-clock hours as instants
// ---------------------------------------------------------------------------

const formats = new Map<string, Intl.DateTimeFormat>();
/** The offset of a time zone at an instant, in milliseconds (local − UTC). */
export function zoneOffset(tz: string, ms: number) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(tz, f);
  }
  const parts = f.formatToParts(ms);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] as Intl.DateTimeFormatPart;
    switch (p.type) {
      case "year":
        year = Number(p.value);
        break;
      case "month":
        month = Number(p.value);
        break;
      case "day":
        day = Number(p.value);
        break;
      case "hour":
        hour = Number(p.value);
        break;
      case "minute":
        minute = Number(p.value);
        break;
      case "second":
        second = Number(p.value);
        break;
    }
  }
  return Date.UTC(year, month - 1, day, hour, minute, second) - ms;
}

/**
 * The first instant a time zone's clock reads `day` `hour`:`minute`, or null
 * when the clock skips that minute (clocks going forward). Of a minute the
 * clock reads twice (clocks going back), the first.
 */
export function wallInstant(day: string, hour: number, minute: number, tz: string): number | null {
  const local = Date.parse(`${day}T00:00:00Z`) + hour * 3_600_000 + minute * 60_000;
  // The offsets half a day either side: clock changes are months apart.
  const before = local - zoneOffset(tz, local - 14 * 3_600_000);
  const after = local - zoneOffset(tz, local + 14 * 3_600_000);
  const reads = (ms: number) => ms + zoneOffset(tz, ms) === local;
  return [before, after].filter(reads).sort((x, y) => x - y)[0] ?? null;
}

/**
 * The first instant of an hour's wall-clock minutes [from, to) that the clock
 * reads, or null when it skips them all. Clock changes are whole quarters of
 * an hour (Lord Howe Island: 30 minutes; the Chatham Islands at 02:45), so
 * quarters are enough.
 */
function firstMinute(day: string, hour: number, from: number, to: number, tz: string) {
  for (let m = from; m < to; m = (Math.floor(m / 15) + 1) * 15) {
    const at = wallInstant(day, hour, m, tz);
    if (at !== null) return at;
  }
  return null;
}

/**
 * The first instant a time zone's clock reads `hour` on `day` (any minute of
 * it: on the Chatham Islands' spring day, hour 3 starts at 03:45); a skipped
 * hour: where the clock goes on after the gap.
 */
export function wallClock(day: string, hour: number, tz: string) {
  const at = firstMinute(day, hour, 0, 60, tz);
  if (at !== null) return at;
  for (let h = hour + 1; h < 24; h++) {
    const next = firstMinute(day, h, 0, 60, tz);
    if (next !== null) return next;
  }
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return firstMinute(next, 0, 0, 60, tz) ?? Date.parse(`${next}T00:00:00Z`);
}

/**
 * The hours of a day in a time zone, by GA4's hour (0 to 23): each hour's
 * start and its length in minutes (60; 120 for an hour a clock change
 * repeats; less for an hour a clock change cuts). An hour the clock skips
 * starts where the next one does (0 minutes): GA4 has no row for it, and a
 * row it might have is added there.
 */
export function dayHours(day: string, tz: string): { at: number; minutes: number }[] {
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const starts = Array.from({ length: 24 }, (_, h) => firstMinute(day, h, 0, 60, tz));
  const end = wallClock(next, 0, tz);
  return starts.map((start, h) => {
    // The next hour the clock reads, later than this one.
    let to = end;
    for (let k = h + 1; k < 24; k++) {
      const s = starts[k];
      if (s !== null && s !== undefined && (start === null || s > start)) {
        to = s;
        break;
      }
    }
    if (start === null || start === undefined) return { at: to, minutes: 0 };
    return { at: start, minutes: Math.round((to - start) / 60_000) };
  });
}

/**
 * The instants of the wall-clock minutes [from, to) of an hour (a piece cut
 * at a project's midnight): its first instant and its length. On a day the
 * clocks change, minutes the clock skips are not in it (Lord Howe Island's
 * spring hour 2 is 02:30 to 03:00: its piece [0, 30) is empty, [30, 60) is
 * 30 minutes), and the last piece of a repeated hour runs to its end.
 */
export function pieceOf(
  day: string,
  hour: number,
  [from, to]: [number, number],
  tz: string,
  hours = dayHours(day, tz),
): { at: number; minutes: number } {
  const h = hours[hour] as { at: number; minutes: number };
  const end = h.at + h.minutes * 60_000;
  if (!h.minutes) return { at: h.at, minutes: 0 };
  const stop = to >= 60 ? end : (firstMinute(day, hour, to, 60, tz) ?? end);
  const start = firstMinute(day, hour, from, to, tz);
  if (start === null) return { at: stop, minutes: 0 };
  return { at: start, minutes: Math.max(0, Math.round((stop - start) / 60_000)) };
}

/** The property's time zone on a day: one zone, or one per day (a zone change). */
type PropertyZone = string | ((day: string) => string);

/** The instant a day starts in a time zone (twice, so a day after a clock change is exact). */
export function midnight(day: string, tz: string) {
  const local = Date.parse(`${day}T00:00:00Z`);
  return local - zoneOffset(tz, local - zoneOffset(tz, local));
}

/**
 * Every day whose midnights are compared: from the property's first day (the
 * copied history; without it, the start of last year) to the end of this
 * year, so a zone whose rules differed in the past, or differ only some
 * days (daylight saving time on other dates), counts.
 */
function daysToCheck(now: Date, firstDay?: string | null): string[] {
  const year = now.getUTCFullYear();
  const from = firstDay && /^\d{4}-\d{2}-\d{2}$/.test(firstDay) ? firstDay : `${year - 1}-01-01`;
  const out: string[] = [];
  for (let ms = Date.parse(`${from}T00:00:00Z`); ms <= Date.UTC(year, 11, 31); ms += 86_400_000)
    out.push(new Date(ms).toISOString().slice(0, 10));
  return out;
}

const zoneOf = (zone: PropertyZone, day: string) => (typeof zone === "string" ? zone : zone(day));

/**
 * The minutes a project's midnight falls on inside the property's hour, for
 * every linked project whose time zone is not a whole number of hours from
 * the property's (Asia/Kolkata and America/New_York: 30), on every day of
 * the history and this year (daysToCheck), so daylight saving time and past
 * rules of either zone count.
 */
export function cutMinutes(
  property: PropertyZone,
  projectTzs: string[],
  now: Date,
  firstDay?: string | null,
): number[] {
  const out = new Set<number>();
  if (!projectTzs.length) return [];
  for (const day of daysToCheck(now, firstDay)) {
    const ptz = zoneOf(property, day);
    for (const tz of projectTzs) {
      if (tz === ptz) continue;
      const at = midnight(day, tz);
      const diff = Math.round((zoneOffset(tz, at) - zoneOffset(ptz, at)) / 60_000);
      const minute = ((diff % 60) + 60) % 60;
      if (minute) out.add(minute);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Whether some linked project's days are not the property's: on some day of
 * the history or this year (daysToCheck) the two midnights differ, also when
 * only for some days (daylight saving time on other dates) or in the past.
 * Such a project's answers cut the property's days by hours.
 */
export function zonesDiffer(
  property: PropertyZone,
  projectTzs: string[],
  now: Date,
  firstDay?: string | null,
): boolean {
  if (!projectTzs.length) return false;
  return daysToCheck(now, firstDay).some((day) => {
    const ptz = zoneOf(property, day);
    return projectTzs.some((tz) => tz !== ptz && midnight(day, tz) !== midnight(day, ptz));
  });
}

/** The time zones of the projects linked to a connector. */
export async function linkedZones(db: Database, connectorId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ tz: schema.projects.timeZone })
    .from(schema.projectConnectors)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.projectConnectors.projectId))
    .where(eq(schema.projectConnectors.connectorId, connectorId));
  return rows.map((r) => r.tz);
}

// ---------------------------------------------------------------------------
// Report rows as totals_hours rows
// ---------------------------------------------------------------------------

const clean = (text: string) => text.replaceAll("\u0000", "");
const whole = (n: number | undefined) => Math.round(n ?? 0);

/** The columns of totals_hours' primary key, as row fields. */
const HOUR_KEY = [
  "connectorId",
  "kind",
  "date",
  "startsAt",
  "path",
  "channel",
  "utmSource",
  "utmMedium",
  "utmCampaign",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
] as const;
/** The numbers added when two rows are one (two GA4 groups of one channel, an hour a clock change repeats). */
const HOUR_SUMS = [
  "visits",
  "engagedVisits",
  "pageviews",
  "events",
  "visitSeconds",
  "engagementSeconds",
  "newVisitors",
  "keyEvents",
  "revenue",
] as const;

const addKnown = (a: unknown, b: unknown) =>
  a === null || b === null || a === undefined || b === undefined
    ? null
    : (a as number) + (b as number);

/** One GA4 row's numbers and values for a kind (as the daily reads name them). */
function rowValues(
  ctx: HoursCtx,
  kind: HourKind,
  name: Ga4ReportName,
  k: string[],
  v: number[],
): Record<string, unknown> | null {
  switch (kind) {
    case "site":
      return {
        visits: whole(v[0]),
        engagedVisits: whole(v[1]),
        pageviews: whole(v[2]),
        engagementSeconds: v[3] ?? 0,
        keyEvents: v[4] ?? 0,
        revenue: v[5] ?? 0,
        newVisitors: whole(v[6]),
        // GA4's average session length × sessions, as the day totals keep it.
        visitSeconds: (v[7] ?? 0) * (v[0] ?? 0),
        // Set from the event rows (events of the site are custom events only).
        events: null,
      };
    case "page": {
      const path = ctx.page(name, k, 1);
      return {
        path,
        pageKey: ctx.pageKey(path),
        pageviews: whole(v[0]),
        visits: whole(v[1]),
        engagementSeconds: v[2] ?? 0,
        keyEvents: v[3] ?? 0,
      };
    }
    case "entry_page": {
      const path = ctx.page(name, k, 1);
      return {
        path,
        pageKey: ctx.pageKey(path),
        visits: whole(v[0]),
        engagedVisits: whole(v[1]),
        keyEvents: v[2] ?? 0,
      };
    }
    case "traffic":
      return {
        utmSource: k[1],
        utmMedium: k[2],
        utmCampaign: k[3],
        channel: ctx.channel(k[4] ?? ""),
        visits: whole(v[0]),
        engagedVisits: whole(v[1]),
        newVisitors: whole(v[2]),
        keyEvents: v[3] ?? 0,
        revenue: v[4] ?? 0,
      };
    case "place":
      return {
        country: k[1],
        region: k[2],
        city: k[3],
        visits: whole(v[0]),
        pageviews: whole(v[1]),
      };
    case "tech":
      return { device: k[1], browser: k[2], os: k[3], visits: whole(v[0]), pageviews: whole(v[1]) };
    case "event":
      // Automatic events are not events.
      if (NOT_EVENTS.includes(k[1] ?? "")) return null;
      return { event: k[1], events: whole(v[0]), keyEvents: v[1] ?? 0 };
  }
}

/**
 * A report page as totals_hours rows of the piece [from, to) minutes of each
 * hour. Rows that are one row (merged channels, a skipped hour GA4 gave
 * anyway) are added up.
 */
export function hourRows(
  ctx: HoursCtx,
  kind: HourKind,
  name: Ga4ReportName,
  rows: Ga4Row[],
  piece: [number, number],
): Record<string, unknown>[] {
  const days = new Map<string, { zone: string; hours: { at: number; minutes: number }[] }>();
  const spans = new Map<string, { at: number; minutes: number }>();
  const out = new Map<string, Record<string, unknown>>();
  for (const { keys, values } of rows) {
    const k = keys.map(clean);
    const dh = k[0] ?? "";
    const date = `${dh.slice(0, 4)}-${dh.slice(4, 6)}-${dh.slice(6, 8)}`;
    if (inSpans(ctx.copied, date)) continue;
    let day = days.get(date);
    if (!day) {
      const zone = ctx.zoneOn(date);
      day = { zone, hours: dayHours(date, zone) };
      days.set(date, day);
    }
    const index = Number(dh.slice(8, 10));
    if (!day.hours[index]) continue;
    // The piece [from, to) of the hour, as the clock reads it that day.
    const spanKey = `${date}:${index}`;
    let span = spans.get(spanKey);
    if (!span) {
      span = pieceOf(date, index, piece, day.zone, day.hours);
      spans.set(spanKey, span);
    }
    const v = rowValues(ctx, kind, name, k, values);
    if (!v) continue;
    const row: Record<string, unknown> = {
      connectorId: ctx.connectorId,
      kind,
      date,
      startsAt: new Date(span.at),
      minutes: span.minutes,
      ...v,
    };
    const id = JSON.stringify(
      HOUR_KEY.map((c) => (row[c] instanceof Date ? (row[c] as Date).getTime() : (row[c] ?? ""))),
    );
    const seen = out.get(id);
    if (!seen) out.set(id, row);
    else for (const n of HOUR_SUMS) if (n in seen || n in row) seen[n] = addKnown(seen[n], row[n]);
  }
  return [...out.values()];
}

/** totals_hours' columns, in one order (the swap copies staged rows with them). */
const HOUR_COLUMNS = [
  "connector_id",
  "date",
  "kind",
  "starts_at",
  "minutes",
  "path",
  "page_key",
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "event",
  "visits",
  "engaged_visits",
  "pageviews",
  "events",
  "visit_seconds",
  "engagement_seconds",
  "new_visitors",
  "key_events",
  "revenue",
].join(", ");

/**
 * Stages a page's rows under its read (totals_hours_stage); a row already
 * staged by this read (an earlier page or piece) is added to.
 */
async function stageHours(tx: Tx, read: string, rows: Record<string, unknown>[]) {
  const add = Object.fromEntries(
    HOUR_SUMS.map((n) => {
      const column = totalsHoursStage[n].name;
      return [n, sql.raw(`totals_hours_stage.${column} + excluded.${column}`)];
    }),
  );
  for (let i = 0; i < rows.length; i += 1000)
    await tx
      .insert(totalsHoursStage)
      .values(rows.slice(i, i + 1000).map((r) => ({ ...r, readId: read })) as never)
      .onConflictDoUpdate({
        target: [totalsHoursStage.readId, ...HOUR_KEY.map((k) => totalsHoursStage[k])],
        set: add,
      });
  return rows.length;
}

const between = (ctx: HoursCtx, from: string, to: string) =>
  and(
    eq(totalsHours.connectorId, ctx.connectorId),
    gte(totalsHours.date, from),
    lte(totalsHours.date, to),
  );

/** Staged rows older than this are of reads given up (a plan replaced): deleted. */
const STAGE_KEEP_MS = 30 * 86_400_000;
/** A read paused longer than this starts again, so its staged rows are never half deleted. */
const READ_RESTART_MS = 21 * 86_400_000;

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The days [from, to]. */
function daysOf(from: string, to: string) {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** The counting copy's parts of totals_hours: one per property day (layout.ts). */
export const hourParts = (from: string, to: string) => daysOf(from, to);

/**
 * The site's events per piece from the event rows of [from, to] (custom
 * events only): every site row of those days, and a site row for a piece
 * with events only. `eventDays`: only days whose event hours are all stored
 * (a site read swapped in after them); else every day (an event read).
 */
async function siteEvents(tx: Tx, ctx: HoursCtx, from: string, to: string, eventDays = false) {
  const only = eventDays
    ? sql` and date in (select start from totals_day_state where connector_id = ${ctx.connectorId}
        and period = 'day' and kind = ${hoursState("event")} and complete
        and start between ${from}::date and ${to}::date)`
    : sql``;
  await tx.execute(sql`
    update totals_hours set events = 0
    where connector_id = ${ctx.connectorId} and kind = 'site'
      and date between ${from}::date and ${to}::date${only}`);
  // The event rows per piece (site rows have no values: one per piece).
  const pieces = sql`select date, starts_at, max(minutes) as minutes, sum(events) as events
    from totals_hours
    where connector_id = ${ctx.connectorId} and kind = 'event'
      and date between ${from}::date and ${to}::date${only}
    group by date, starts_at`;
  await tx.execute(sql`
    update totals_hours s set events = e.events
    from (${pieces}) e
    where s.connector_id = ${ctx.connectorId} and s.kind = 'site'
      and s.date = e.date and s.starts_at = e.starts_at`);
  await tx.execute(sql`
    insert into totals_hours (connector_id, date, kind, starts_at, minutes, visits, engaged_visits,
      pageviews, events, visit_seconds, engagement_seconds, new_visitors, key_events, revenue)
    select ${ctx.connectorId}, e.date, 'site', e.starts_at, e.minutes, 0, 0, 0, e.events, 0, 0, 0, 0, 0
    from (${pieces}) e
    where not exists (select 1 from totals_hours s where s.connector_id = ${ctx.connectorId}
      and s.kind = 'site' and s.date = e.date and s.starts_at = e.starts_at)`);
}

/**
 * Days of a read just swapped in that have no hours of its kind though their
 * daily rows have numbers: GA4 answered the hourly read with nothing for
 * them (it does for older days). Such a day is not marked complete.
 */
async function emptyDays(tx: Tx, ctx: HoursCtx, item: HourItem): Promise<string[]> {
  const busy = sql`(coalesce(r.visits, 0) > 0 or coalesce(r.pageviews, 0) > 0
    or coalesce(r.events, 0) > 0 or coalesce(r.key_events, 0) > 0)`;
  const daily =
    item.kind === "site"
      ? sql`select 1 from totals_days r where r.connector_id = ${ctx.connectorId} and r.date = d.day and ${busy}`
      : sql`select 1 from totals_breakdowns r where r.connector_id = ${ctx.connectorId} and r.kind = ${item.kind}
          and r.date = d.day and ${busy}`;
  const rows = await tx.execute<{ day: string }>(sql`
    select d.day::date::varchar as day
    from generate_series(${item.from}::date, ${item.to}::date, interval '1 day') d(day)
    where exists (${daily})
      and not exists (select 1 from totals_hours h where h.connector_id = ${ctx.connectorId}
        and h.kind = ${item.kind} and h.date = d.day::date)`);
  return [...rows].map((r) => String(r.day));
}

/**
 * The last page of a read: its staged rows replace the stored hours of its
 * kind and days, in one transaction (another read of the same days, done
 * while this one was paused, is replaced whole, never added to). One swap
 * of a connector's kind at a time.
 */
async function swapIn(tx: Tx, ctx: HoursCtx, item: HourItem & { read: string }) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`ga4-hours:${ctx.connectorId}:${item.kind}`}))`,
  );
  await tx
    .delete(totalsHours)
    .where(and(between(ctx, item.from, item.to), eq(totalsHours.kind, item.kind)));
  const copied = daysOf(item.from, item.to).filter((d) => inSpans(ctx.copied, d));
  await tx.execute(sql`
    insert into totals_hours (${sql.raw(HOUR_COLUMNS)})
    select ${sql.raw(HOUR_COLUMNS)} from totals_hours_stage
    where connector_id = ${ctx.connectorId} and read_id = ${item.read} and kind = ${item.kind}
      and date between ${item.from}::date and ${item.to}::date
      ${
        copied.length
          ? sql`and date not in (${sql.join(
              copied.map((d) => sql`${d}::date`),
              sql`, `,
            )})`
          : sql``
      }`);
  await dropStage(tx, ctx, item.read);
  if (item.kind === "event") await siteEvents(tx, ctx, item.from, item.to);
  if (item.kind === "site") await siteEvents(tx, ctx, item.from, item.to, true);
}

const dropStage = (tx: Tx, ctx: HoursCtx, read: string) =>
  tx
    .delete(totalsHoursStage)
    .where(
      and(eq(totalsHoursStage.connectorId, ctx.connectorId), eq(totalsHoursStage.readId, read)),
    );

/** A new read's id (its start, base 36, and a random part): its staged rows are its own. */
const newRead = (ctx: HoursCtx) => `${ctx.now().getTime().toString(36)}-${randomUUID()}`;

/**
 * Reads one kind's hours over [from, to] to its end, piece by piece and page
 * by page; `save` stores the item's next place (or null when done) in the
 * same transaction as each page. Pages are staged (totals_hours_stage) and
 * swapped in on the last page, so the stored hours of the days change only
 * then, all at once. False when out of time.
 */
export async function runHourItem(
  ctx: HoursCtx,
  item: HourItem,
  save: (tx: Tx, next: HourItem | null) => Promise<void>,
): Promise<boolean> {
  const name = HOUR_REPORT[item.kind];
  const pieces = ga4HourPieces(item.cuts);
  await ctx.reloadCopied();
  // A read saved without its id (an older version), or paused so long that
  // its staged rows may be gone, starts again.
  const started = item.read ? Number.parseInt(item.read.split("-")[0] ?? "", 36) : Number.NaN;
  if (
    (item.part > 0 || item.offset > 0) &&
    (!item.read || !(ctx.now().getTime() - started < READ_RESTART_MS))
  ) {
    if (item.read) await dropStage(ctx.db, ctx, item.read);
    item.part = 0;
    item.offset = 0;
    delete item.read;
    delete item.other;
    delete item.thresholded;
  }
  // Copied days get no hours: a read whose days are all copied is not sent,
  // and one leaves out the copied days at its ends.
  if (item.part === 0 && item.offset === 0) {
    let { from, to } = item;
    while (from <= to && inSpans(ctx.copied, from)) from = addDays(from, 1);
    while (to >= from && inSpans(ctx.copied, to)) to = addDays(to, -1);
    if (from > to) {
      await ctx.db.transaction((tx) => save(tx, null));
      return true;
    }
    item.from = from;
    item.to = to;
  }
  for (;;) {
    if (!ctx.timeLeft()) return false;
    const piece = pieces[item.part] as [number, number];
    const report = await ctx.client.report(
      ctx.config.propertyId,
      name,
      item.from,
      item.to,
      { offset: item.offset, limit: GA4_ROWS_PER_CALL },
      ctx.signal,
      { filter: ga4MinuteFilter(piece) },
    );
    ctx.stats.ga4.pages = (ctx.stats.ga4.pages ?? 0) + 1;
    await ctx.notice(report);
    const read = report.rows.length + report.rejected.length;
    const nextOffset = item.offset + read;
    const more = read > 0 && nextOffset < report.rowCount;
    if (report.rows.some((r) => r.keys.slice(1).includes("(other)"))) item.other = true;
    // GA4 may have withheld rows (thresholding): said in the log.
    if (report.thresholded) item.thresholded = true;
    let done = false;
    await ctx.db.transaction(async (tx) => {
      await ctx.reloadCopied(tx);
      if (item.part === 0 && item.offset === 0) {
        // A new read: its own id; staged rows of reads given up long ago go.
        item.read = newRead(ctx);
        await tx
          .delete(totalsHoursStage)
          .where(
            and(
              eq(totalsHoursStage.connectorId, ctx.connectorId),
              lt(totalsHoursStage.stagedAt, new Date(ctx.now().getTime() - STAGE_KEEP_MS)),
            ),
          );
      }
      const readId = item.read as string;
      const rows = hourRows(ctx, item.kind, name, report.rows, piece);
      ctx.stats.ga4.rows = (ctx.stats.ga4.rows ?? 0) + (await stageHours(tx, readId, rows));
      if (more) item.offset = nextOffset;
      else {
        item.offset = 0;
        item.part++;
        if (item.part >= pieces.length) {
          await swapIn(tx, ctx, { ...item, read: readId });
          // Every day of the read not copied now has its hours of this kind,
          // unless GA4 sent none for a day with numbers (older days, live):
          // that day is not complete, so answers count it whole, as before.
          const empty = await emptyDays(tx, ctx, item);
          if (empty.length) item.empty = empty.length;
          const states: (typeof totalsDayState.$inferInsert)[] = [];
          for (const d of daysOf(item.from, item.to))
            if (!inSpans(ctx.copied, d))
              states.push({
                connectorId: ctx.connectorId,
                period: "day",
                start: d,
                kind: hoursState(item.kind),
                complete: !empty.includes(d),
                otherRows: item.other === true,
                readAt: ctx.now(),
              });
          for (let i = 0; i < states.length; i += 1000)
            await tx
              .insert(totalsDayState)
              .values(states.slice(i, i + 1000))
              .onConflictDoUpdate({
                target: [
                  totalsDayState.connectorId,
                  totalsDayState.period,
                  totalsDayState.start,
                  totalsDayState.kind,
                ],
                set: {
                  complete: sql`excluded.complete`,
                  otherRows: sql`excluded.other_rows`,
                  readAt: sql`excluded.read_at`,
                },
              });
          await markAnalytics(tx, ctx.connectorId, "totals_hours", hourParts(item.from, item.to));
          await markAnalytics(
            tx,
            ctx.connectorId,
            "totals_day_state",
            analyticsMonths(item.from, item.to),
          );
          done = true;
        }
      }
      await save(tx, done ? null : item);
    });
    if (done) {
      if (item.other)
        ctx.log(
          `GA4 hours (${item.kind}) ${item.from}..${item.to}: GA4 grouped rare values into "(other)"`,
        );
      if (item.empty)
        ctx.log(
          `GA4 hours (${item.kind}) ${item.from}..${item.to}: GA4 sent no hours for ${item.empty} day(s) with day totals; answers count those days whole`,
        );
      if (item.thresholded)
        ctx.log(
          `GA4 hours (${item.kind}) ${item.from}..${item.to}: GA4 applied thresholding, so it may have withheld some rows`,
        );
      return true;
    }
  }
}

/** Checks an hour kind (plans saved by a later version are refused clearly). */
export function checkHourKind(kind: string): HourKind {
  if (!(GA4_HOUR_KINDS as string[]).includes(kind))
    throw new PragnaticsError(`Unknown GA4 hour kind in a saved plan: ${kind}`);
  return kind as HourKind;
}
