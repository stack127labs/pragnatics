// Raw-row retention (second audit G1) and the low-disk warning.
//
// A project can keep raw rows (single pageviews, events, event properties and
// the visits they belong to) for a number of months (projects.raw_keep_months;
// null, the default, keeps everything). A website analytics connector shared
// by several projects keeps the longest time any of them asks for, and
// everything when one of them keeps everything.
//
// Before a month's raw rows go, the worker saves that month as totals days,
// worked out from the raw rows
// with the same rules the raw answers use: per day the site's numbers
// (totals_days), the breakdowns (totals_breakdowns: pages, entry pages,
// traffic sources, places, technology, events, and the page × channel ×
// country × device split) and the exact visitors of one value of each common
// field (totals_period_visitors, period `day`), and the exact visitors of
// each calendar month and of each week, for the week starts the connector's
// projects use when the month is saved (totals_period_visitors, periods
// `month` and `week`).
//
// Retention is there to save disk, so the long tail of pages is kept per
// month, not per day (a site with 100,000 pages seen once or twice a month
// would otherwise keep more rows than it removes):
// - pages and entry pages: per day only the PAGE_DAY_ROWS most viewed, and
//   one (other) row with the rest of the day (its day state says so, as
//   GA4's grouped days do); per month every page (kinds `page_month` and
//   `entry_page_month`, dated the 1st), which answers ranges of whole months.
// - the page split: per day the SPLIT_DAY_ROWS most viewed combinations, and
//   the rest as (other) pages kept by channel, country and device, so a
//   channel, country or device filter stays exact.
// - week visitors of one page or entry page: the WEEK_PAGE_ROWS pages with
//   the most visitors per week; other pages' weeks give at least and at most.
//   Month visitors keep every page.
// A day's totals stay exact either way: the (other) rows hold the rest. A
// GA4 export saves no month rows (its months mix copied and Data API days),
// so its days keep every page; only its page split is cut.
//
// Only months the import has finished are saved: a month (and every week that
// overlaps it) must end on or before the first day the data cursor has not
// finished (Pragnatics' own script has no cursor: its newest stored day); a
// connector never imported saves nothing. So raw_kept_from never passes the
// import, and no day is skipped before it was read.
//
// The days are the connector's days in its time zone (connectors.config
// .timeZone). A connector without one (Umami, Pragnatics' own script) uses
// its projects' time zone (UTC when they differ) and keeps it on its config
// from the first day saved, so the saved days match the project's days.
// Saved days are never moved: a later change of the project's time zone
// leaves them in the zone they were saved in (answers say so).
// A GA4 export's days are in the zone the property had on them (ga4-zones.ts,
// as the copy wrote them): a month is saved in it, and a month with a change
// of the property's time zone pauses saving (propertyZone).
//
// The work is split into short steps, each one transaction holding the
// connector's sync lock, the whole step limited to STEP_LIMIT_MS (or the
// run's time left): before each statement its timeout is set to the step's
// time left. The steps: the start of counting changes to the raw rows the
// month's totals read (raw_changes: its days and those of every week saved
// with it, which can start in the month before or run into the next; triggers
// on the raw tables count every write that changes a value saved, in the
// write's own transaction, migration 0040), each (period, field) of the
// month's visitors, the month's page rows, then each day. An import can add
// or change rows between steps, so a last step checks no change was counted
// since the start (a change undone meanwhile still counts): then it moves
// connectors.raw_kept_from past every day of the month at once; otherwise
// everything saved of the month is saved again (CHANGE_TRIES times over
// runs, then saving pauses for the connector). The first and last steps take
// the connector's raw-write lock for a moment, so no write is half counted. From then
// on those days are totals days for the connector (the stats layer routes
// them, mixed ranges too), and no import brings their raw rows back
// (engine.ts, ga4-bigquery.ts). A step that runs out of its full time (or a
// run killed during one) makes the connector's steps smaller from the next
// run (config.retention.split): page steps of a month go in 4, 16, then 64
// parts by page, and a day goes one breakdown per step; done parts are kept.
// A step that can't be made smaller and still runs out of time pauses saving
// for the connector (config.retention.paused, PAUSE_DAYS) instead of trying
// it again every run: the run's line, `pnpm cli status` and project settings
// say so, and `pnpm cli retention resume` goes on at once. For a GA4
// connector the saved days leave `bigQuery.rawDays`, and only days copied
// whole from the export are saved (other days are already the Data API's
// totals); GA4 keeps its own visitors.
//
// Then the rows before raw_kept_from are removed, a batch at a time, each
// batch in its own transaction with the counting copy's parts marked changed
// in the same transaction (so the copy drops them too). Safe to stop at any
// line: a stopped run leaves whole steps and batches done, and the next run
// goes on. A month's raw rows stay until all of it is saved. A late import
// into the first days of the next month, after a month was saved, still
// leaves the week that runs across the two months as it was saved. Visitors
// are kept: they are small, and new visitors are worked out from their
// first-seen time. Last, monthly raw partitions left empty give their disk
// space back (reclaimPartitions): removed rows alone leave it in the files.
//
// What the saved months lose: hourly charts, filters that no one stored
// breakdown has together (also the top lists of exit pages, referrers,
// titles, hostnames, screens, languages, utm_content and utm_term, and page
// lists filtered by entry page or event), event properties, visit paths,
// exact visits for several pages together (a page group, a page prefix: a
// visit that saw two of them is in both rows, so they are at least and at
// most), exact visitors of ranges that are not one day, week or month (those
// are given as at least and at most), new visitors of pages, entry pages and
// traffic sources for those ranges (null: a visitor first seen on one day
// who comes back by another page or source later is new only in the week
// and month saved), a page outside a day's most viewed in
// day and week steps and in ranges that are not whole months (its numbers
// are at least: the rest is in the day's (other) row), and later page rule
// changes that split a page (saved rows keep the paths they were saved with;
// the re-count only joins paths that become one key, page-rules.ts: their
// numbers add up, their week and month visitors are at least and at most). A visit across midnight counts
// once on each of its days, as totals days count it.

import { statfs } from "node:fs/promises";
import { filtersBots } from "@pragnatics/core";
import {
  addDays,
  addMonths,
  startOfWeek,
  today,
  WEEK_STARTS,
  type WeekStart,
} from "@pragnatics/core/range";
import {
  ANALYTICS_TYPES,
  analyticsBlock,
  analyticsDay,
  analyticsMonths,
  type createDb,
  markAnalytics,
} from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { ga4ZoneOn, ga4ZonesOn } from "./ga4-zones.ts";

type Conn = Pick<ReturnType<typeof createDb>, "db">;
type Db = Conn["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Exec = Pick<Db, "execute">;

/** Rows removed per transaction: small enough to keep locks short on a busy site. */
export const RETENTION_BATCH = 5000;
/** Pages (and entry pages) kept one by one per saved day; the rest is one (other) row. */
export const PAGE_DAY_ROWS = 1000;
/** Page split combinations kept per saved day; the rest is kept as (other) pages. */
export const SPLIT_DAY_ROWS = 5000;
/** Pages (and entry pages) whose week visitors are kept, per week. */
export const WEEK_PAGE_ROWS = 5000;
/** The row limits in use (tests make them small). */
export const RETENTION_CAPS = {
  pageDay: PAGE_DAY_ROWS,
  splitDay: SPLIT_DAY_ROWS,
  weekPages: WEEK_PAGE_ROWS,
};
/** The longest one step may take (its statement timeout), within the run's time. */
export const STEP_LIMIT_MS = 30_000;
/** The smallest steps: page steps of a month in 4^3 = 64 parts. */
export const MAX_SPLIT = 3;
/** The value of a day's row that holds the pages not kept one by one. */
export const OTHER = "(other)";

/** The first day kept: the 1st of the month `months` back from now's month, in a time zone. */
export function retentionCutDay(months: number, now: Date, tz = "UTC"): string {
  return addMonths(`${today(tz, now).slice(0, 7)}-01`, -months);
}

/** The first instant kept, in UTC days (a UTC connector's cut). */
export function retentionCut(months: number, now: Date): Date {
  return new Date(`${retentionCutDay(months, now)}T00:00:00Z`);
}

/**
 * The first raw instant a connector keeps, or null when retention removed
 * nothing: imports, checks and repairs never bring rows before it back.
 */
export async function rawFloor(
  db: Exec,
  connectorId: string,
): Promise<{ day: string; at: Date } | null> {
  const [row] = await db.execute<{
    day: string | null;
    tz: string;
    config: Record<string, unknown>;
  }>(sql`
    select raw_kept_from::text as day, coalesce(nullif(config ->> 'timeZone', ''), 'UTC') as tz,
      config
    from connectors where id = ${connectorId}`);
  if (!row?.day) return null;
  // A GA4 day before a change of the property's time zone is a day in the
  // zone before it (ga4-zones.ts): the day starts there.
  const tz = ga4ZoneOn(row.config ?? {}, row.day, row.tz);
  const [at] = await db.execute<{ at: string }>(
    sql`select (${row.day}::timestamp at time zone ${tz})::text as at`,
  );
  return at ? { day: row.day, at: new Date(at.at) } : null;
}

/** A website analytics connector, as retention reads it. */
const CONNECTOR_COLUMNS = sql.raw(
  "c.id, c.name, c.type, c.config, c.salt_period, c.raw_kept_from::text as raw_kept_from",
);
type ConnectorRow = {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  salt_period: string | null;
  raw_kept_from: string | null;
};

/** Each website analytics connector with a limit, and the months it keeps. */
export async function retentionLimits(db: Db) {
  return db.execute<ConnectorRow & { months: number }>(sql`
    select ${CONNECTOR_COLUMNS}, max(p.raw_keep_months)::int as months
    from connectors c
    join project_connectors pc on pc.connector_id = c.id
    join projects p on p.id = pc.project_id
    where c.type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )})
    group by c.id, c.name
    having bool_and(p.raw_keep_months is not null)
    order by c.name, c.id`);
}

type Limit = ConnectorRow;

/**
 * The months a connector keeps now (null: it keeps every raw row: no
 * project, or a project that keeps everything), read under row locks that
 * hold it until the transaction ends: the connector's row (`lock`; a link
 * takes it "for no key update" in linkConnector, and a new link's foreign
 * key check "for key share", which "update" also stops) and each linked
 * project's row "for share" (a change of a project's setting takes it "for
 * update"). So a link or a change of the setting made after this waits for
 * the step, and one made before it is seen here.
 */
async function monthsNow(tx: Exec, connectorId: string, lock: "update" | "share") {
  await tx.execute(
    sql`select 1 from connectors where id = ${connectorId} ${lock === "update" ? sql`for update` : sql`for share`}`,
  );
  await tx.execute(sql`
    select p.id from projects p join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${connectorId} for share of p`);
  const [row] = await tx.execute<{ months: number | null }>(sql`
    select case when count(*) > 0 and bool_and(p.raw_keep_months is not null)
      then max(p.raw_keep_months)::int end as months
    from projects p join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${connectorId}`);
  return row?.months ?? null;
}

/** Whether a connector still keeps `months` months such that `day` is before its cut (null: keeps everything). */
type StillDue = (months: number | null, day: string) => boolean;

export interface RetentionResult {
  id: string;
  name: string;
  /** Months saved as totals days in this run (`YYYY-MM`). */
  saved: string[];
  /** Rows removed in this run, per table. */
  removed: { pageviews: number; events: number; visits: number };
  /** Work is left for the next run (out of time, or the connector's sync was running). */
  more: boolean;
  /** Saving is paused (a step too large to save in time), in words with how to go on. */
  paused?: string;
}

// ---------------------------------------------------------------------------
// Saving a month as totals days
// ---------------------------------------------------------------------------

/** What the saved days can have, from the connector. */
interface Has {
  /** Visitor IDs never reset, so a visitor's first day is known. */
  newVisitors: boolean;
  /** The raw days have key events and revenue (an export: GA4's BigQuery copy). */
  keyEvents: boolean;
  revenue: boolean;
}

const exportedOf = (c: Pick<Limit, "config">) =>
  c.config.bigQuery !== undefined && c.config.bigQuery !== null;

function hasOf(c: Limit): Has {
  const exported = exportedOf(c);
  const currency = c.config.currency;
  return {
    newVisitors: c.salt_period === null || c.salt_period === "fixed",
    keyEvents: exported,
    // The export's revenue is in USD; the totals tables hold the connector's currency.
    revenue: exported && (currency === undefined || currency === null || currency === "USD"),
  };
}

/** A key column of a breakdown: its totals_breakdowns column and its raw value (`x` the row). */
interface Key {
  col: string;
  raw: string;
}

/**
 * A stored breakdown, as the raw answers count it. `visit`: visit time runs
 * to the visit's last event (whole-visit breakdowns); otherwise only the
 * matching pageviews count. `cap`: rows kept one by one per day (the first
 * key of the rest is (other)). `month`: the kind of its rows per month.
 */
interface KindDef {
  kind: string;
  keys: Key[];
  visit: boolean;
  cap?: "pageDay" | "splitDay";
  month?: string;
}

const PATH = { col: "path", raw: "x.page_key" };
const KINDS: KindDef[] = [
  { kind: "page", keys: [PATH], visit: false, cap: "pageDay", month: "page_month" },
  {
    kind: "entry_page",
    keys: [{ col: "path", raw: "vi.entry_page_key" }],
    visit: true,
    cap: "pageDay",
    month: "entry_page_month",
  },
  {
    kind: "traffic",
    keys: [
      { col: "channel", raw: "vi.channel" },
      { col: "utm_source", raw: "vi.utm_source" },
      { col: "utm_medium", raw: "vi.utm_medium" },
      { col: "utm_campaign", raw: "vi.utm_campaign" },
    ],
    visit: true,
  },
  {
    kind: "place",
    keys: [
      { col: "country", raw: "vr.country" },
      { col: "region", raw: "vr.region" },
      { col: "city", raw: "vr.city" },
    ],
    visit: true,
  },
  {
    kind: "tech",
    keys: [
      { col: "device", raw: "vr.device" },
      { col: "browser", raw: "vr.browser" },
      { col: "os", raw: "vr.os" },
    ],
    visit: true,
  },
  {
    kind: "page_split",
    keys: [
      PATH,
      { col: "channel", raw: "vi.channel" },
      { col: "country", raw: "vr.country" },
      { col: "device", raw: "vr.device" },
    ],
    visit: false,
    cap: "splitDay",
  },
];
const MONTH_KINDS = KINDS.filter((k) => k.month);

/** The exact week and month visitors stored, each with its raw value (and a second for utm_source_medium). */
const PERIOD_KINDS: { kind: string; value?: string; value2?: string; page?: boolean }[] = [
  { kind: "site" },
  { kind: "page", value: "x.page_key", page: true },
  { kind: "entry_page", value: "vi.entry_page_key", page: true },
  { kind: "channel", value: "vi.channel" },
  { kind: "utm_source", value: "vi.utm_source" },
  { kind: "utm_medium", value: "vi.utm_medium" },
  { kind: "utm_campaign", value: "vi.utm_campaign" },
  { kind: "utm_source_medium", value: "vi.utm_source", value2: "vi.utm_medium" },
  { kind: "country", value: "vr.country" },
  { kind: "region", value: "vr.region" },
  { kind: "city", value: "vr.city" },
  { kind: "device", value: "vr.device" },
  { kind: "browser", value: "vr.browser" },
  { kind: "os", value: "vr.os" },
];

interface Window {
  connectorId: string;
  tz: string;
  /** The connector's days [start, end). */
  start: string;
  end: string;
  /** Exclude bot rows when compacting Pragnatics' tag raw rows. */
  filterBots?: boolean;
}

/** One part of the values: those whose text hashes to `i` of `n`. */
interface Part {
  i: number;
  n: number;
}

const at = (day: string, tz: string) => sql`(${day}::timestamp at time zone ${tz})`;
const dayOf = (col: string, tz: string) => sql`((${sql.raw(col)} at time zone ${tz})::date)`;
const joins = sql.raw(
  " left join visits vi on vi.id = x.visit_id left join visitors vr on vr.id = x.visitor_id",
);
/** A value text's part (0 to n - 1), the same in every query. */
const partOf = (value: string, n: number) => `mod(hashtext(${value})::bigint + 2147483648, ${n})`;
const inPart = (value: string, part?: Part) =>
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
function daySql(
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

const NUMBERS = sql.raw(
  "visitors, visits, engaged_visits, pageviews, events, visit_seconds, new_visitors, key_events, revenue",
);

/** One day's rows of a breakdown (the most viewed one by one, with `cap`). */
function kindDaySql(w: Window, has: Has, kd: KindDef, exported: boolean) {
  // A GA4 export saves no month rows (its months mix copied and Data API
  // days): its days keep every page.
  const capped = kd.cap && !(exported && kd.month);
  return daySql(w, has, kd.keys, kd.visit, kd.kind === "page", {
    cap: capped && kd.cap ? RETENTION_CAPS[kd.cap] : undefined,
  });
}

/** Events by name, from the custom events alone (columns d, event, visitors, visits, events, key_events, revenue). */
function eventDaySql(w: Window, has: Has) {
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

/**
 * The fields whose one value's exact visitors are saved per day too: their
 * breakdowns (traffic sources, places, technology) keep several fields per
 * row, so a day's visitors of one value would otherwise be at least and at
 * most. A page, entry page and event are one row per day already.
 */
const DAY_KINDS = [
  "channel",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "country",
  "region",
  "device",
  "browser",
  "os",
];

/**
 * The parts of a saved day, each saved alone (and in its own step once a
 * connector's steps are split): the site's numbers, each breakdown, events
 * by name, and one value's visitors of each DAY_KINDS field.
 */
const DAY_PARTS = [
  "site",
  ...KINDS.map((k) => k.kind),
  "event",
  ...DAY_KINDS.map((k) => `day:${k}`),
];

/**
 * Saves one part of a day (rows the day had before are replaced). The site's
 * day is final: the raw rows were complete. A capped breakdown's day with an
 * (other) row says so in its day state.
 */
async function saveDayPart(tx: Tx, w: Window, has: Has, part: string, exported: boolean) {
  const { connectorId: c, start: day } = w;
  const state = (kind: string) =>
    tx.execute(sql`delete from totals_day_state where connector_id = ${c} and period = 'day'
      and start = ${day}::date and kind = ${kind}`);
  if (part === "site") {
    await tx.execute(
      sql`delete from totals_days where connector_id = ${c} and date = ${day}::date`,
    );
    await state("site");
    await tx.execute(sql`
      with s as (${daySql(w, has, [], true, false)})
      insert into totals_days (connector_id, date, ${NUMBERS})
      select ${c}, d::date, ${NUMBERS} from s`);
    await tx.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, final)
      select connector_id, 'day', date, 'site', true from totals_days
      where connector_id = ${c} and date = ${day}::date`);
    return;
  }
  if (part.startsWith("day:")) {
    const kind = part.slice(4);
    await tx.execute(sql`delete from totals_period_visitors where connector_id = ${c}
      and period = 'day' and start = ${day}::date and kind = ${kind}`);
    await state(kind);
    const p: Period = { period: "day", start: day, end: w.end };
    await savePeriodKind(tx, c, w.tz, p, kind, has.newVisitors, undefined, undefined, w.filterBots);
    await visitorsDone(c, p, kind)(tx, tagOf(w.tz));
    return;
  }
  await tx.execute(sql`delete from totals_breakdowns where connector_id = ${c}
    and date = ${day}::date and kind = ${part}`);
  await state(part);
  if (part === "event") {
    await tx.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, event, visitors, visits, events, key_events, revenue)
      select ${c}, d, 'event', event, visitors, visits, events, key_events, revenue
      from (${eventDaySql(w, has)}) e`);
    return;
  }
  const kd = KINDS.find((k) => k.kind === part);
  if (!kd) throw new Error(`Unknown day part ${part}`);
  const cols = sql.raw(kd.keys.map((k) => `, ${k.col}`).join(""));
  const vals = sql.raw(kd.keys.map((_, i) => `, k${i}`).join(""));
  const page = kd.keys[0]?.col === "path";
  await tx.execute(sql`
    with s as (${kindDaySql(w, has, kd, exported)})
    insert into totals_breakdowns (connector_id, date, kind ${cols}, page_key, title, ${NUMBERS})
    select ${c}, d::date, ${kd.kind} ${vals},
      ${page ? sql`nullif(k0, '')` : sql`null`}, title, ${NUMBERS}
    from s`);
  if (kd.cap)
    await tx.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, other_rows)
      select ${c}, 'day', ${day}::date, ${kd.kind}, true
      where exists (select 1 from totals_breakdowns where connector_id = ${c} and date = ${day}::date
        and kind = ${kd.kind} and path = ${OTHER})`);
}

/** Exact visitors of a day, a week or a month: the connector's days [start, end). */
interface Period {
  period: "day" | "week" | "month";
  start: string;
  end: string;
}

/**
 * One kind's exact visitors of a period, from every raw row of it, and its
 * new visitors (first seen in the period, as the raw answers count them; null
 * without `news` or for events): columns k, v, v2, pk, n, nn.
 */
function periodKindSql(
  c: string,
  tz: string,
  p: Period,
  kind: string,
  part?: Part,
  news = false,
  filterBots = false,
): SQL {
  const bot = filterBots ? sql` and not x.is_bot` : sql``;
  if (kind === "event")
    return sql`select 'event', coalesce(x.name, ''), '', null::text, count(distinct x.visitor_id)::int,
        null::int
      from events x
      where x.connector_id = ${c} and x.occurred_at >= ${at(p.start, tz)} and x.occurred_at < ${at(p.end, tz)}
        and not x.engagement_only${bot}
      group by 2`;
  const k = PERIOD_KINDS.find((x) => x.kind === kind);
  if (!k) throw new Error(`Unknown period kind ${kind}`);
  const value = k.value ? `coalesce(${k.value}, '')` : "''";
  const value2 = k.value2 ? sql.raw(`coalesce(${k.value2}, '')`) : sql`''`;
  const groups = [k.value ? 2 : 0, k.value2 ? 3 : 0].filter(Boolean);
  return sql`select ${k.kind}::text, ${sql.raw(value)}::text, ${value2}::text,
      ${k.page ? sql.raw(`nullif(${value}, '')`) : sql`null::text`},
      count(distinct x.visitor_id)::int,
      ${
        news
          ? sql`(count(distinct x.visitor_id) filter (where vr.first_seen_at >= ${at(p.start, tz)}
              and vr.first_seen_at < ${at(p.end, tz)}))::int`
          : sql`null::int`
      }
    from pageviews x ${joins}
    where x.connector_id = ${c} and x.viewed_at >= ${at(p.start, tz)} and x.viewed_at < ${at(p.end, tz)}${bot}
      ${k.value ? inPart(value, part) : sql``}
    ${groups.length ? sql.raw(`group by ${groups.join(", ")}`) : sql``}`;
}

/**
 * Saves one kind's exact visitors (and new visitors) of a period (`cap`: only
 * that many values, those with the most visitors). The caller writes the
 * state row.
 */
async function savePeriodKind(
  tx: Tx,
  c: string,
  tz: string,
  p: Period,
  kind: string,
  news: boolean,
  part?: Part,
  cap?: number,
  filterBots = false,
) {
  await tx.execute(sql`
    insert into totals_period_visitors (connector_id, kind, period, start, value, value2, page_key, visitors, new_visitors)
    select ${c}, k, ${p.period}, ${p.start}::date, v, v2, pk, n, nn
    from (${periodKindSql(c, tz, p, kind, part, news, filterBots)}) as u(k, v, v2, pk, n, nn)
    ${cap ? sql`order by n desc, v, v2 limit ${cap}` : sql``}
    on conflict do nothing`);
}

/** The week starts the connector's projects use (Monday when none says). */
async function weekStartsOf(db: Exec, connectorId: string): Promise<WeekStart[]> {
  const rows = await db.execute<{ ws: number }>(sql`
    select distinct p.week_start::int as ws from projects p
    join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${connectorId} order by 1`);
  const starts = rows
    .map((r) => r.ws)
    .filter((ws): ws is WeekStart => (WEEK_STARTS as readonly number[]).includes(ws));
  return starts.length ? starts : [1];
}

/** The calendar month and every week (of the given starts) that overlaps it. */
function monthPeriods(month: string, starts: readonly WeekStart[]): Period[] {
  const end = addMonths(month, 1);
  const out: Period[] = [{ period: "month", start: month, end }];
  for (const ws of starts)
    for (let w = startOfWeek(month, ws); w < end; w = addDays(w, 7))
      out.push({ period: "week", start: w, end: addDays(w, 7) });
  return out;
}

/** Every kind of exact week and month visitors a saved month keeps. */
const PERIOD_KIND_NAMES = [...PERIOD_KINDS.map((k) => k.kind), "event"];
const PAGE_PERIOD_KINDS = new Set(["page", "entry_page"]);

const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);

/** Runs of days [first, last] without the days before `day`. */
const daysFrom = (runs: [string, string][], day: string): [string, string][] =>
  runs.flatMap(([a, b]): [string, string][] => (b < day ? [] : [[later(a, day), b]]));

/** What a step saves, in words, and whether it is as small as steps get. */
interface Step {
  what: string;
  smallest: boolean;
}

/**
 * A step ran out of its time (`ms`): the next run makes steps smaller, or
 * retention pauses for the connector when this step can't be made smaller.
 */
class StepTimeout extends Error {
  constructor(
    message: string,
    readonly step: Step,
    readonly ms: number,
  ) {
    super(message);
  }
}

const codeOf = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
};
const timedOut = (error: unknown) => codeOf(error) === "57014";
/** A lock not free within lock_timeout. */
const lockWaited = (error: unknown) => codeOf(error) === "55P03";

/** For tests: runs at the start of every step, inside its transaction. */
export const retentionTestHooks: {
  beforeStep?: (tx: Tx, step: Step) => Promise<unknown>;
  /** For tests: runs in a month's last step once its limit is read again (its locks held). */
  afterLimit?: () => Promise<unknown>;
  /** For tests: runs after an emptied partition is vacuumed, before its indexes are built again. */
  beforeReindex?: (partition: string) => Promise<unknown>;
} = {};

/** How long the next step may take: STEP_LIMIT_MS, or less near the deadline (0: no time). */
type Budget = () => number;

/**
 * Runs `work` in one transaction while holding the connector's sync lock (so
 * no import writes meanwhile), the whole transaction limited to `budget` ms:
 * before each statement the statement timeout is set to the step's time
 * left, so many statements together can't run past it either. False when the
 * sync is running: nothing done. Throws StepTimeout when the step ran out of
 * time (the transaction is rolled back).
 */
async function locked(
  conn: Conn,
  connectorId: string,
  budget: number,
  step: Step,
  work: (tx: Tx) => Promise<void>,
) {
  const until = Date.now() + budget;
  const outOfTime = (message: string) => new StepTimeout(message, step, budget);
  try {
    return await conn.db.transaction(async (raw) => {
      let lastSetMs = Number.POSITIVE_INFINITY;
      const limit = async () => {
        const ms = Math.floor(until - Date.now());
        if (ms <= 0) throw outOfTime(`${step.what}: out of its ${budget} ms`);
        // Avoid sending an extra SET LOCAL roundtrip before every fast statement:
        // update only on the first query or once remaining budget shrinks noticeably.
        if (
          lastSetMs === Number.POSITIVE_INFINITY ||
          lastSetMs - ms >= 100 ||
          ms < lastSetMs * 0.8
        ) {
          lastSetMs = ms;
          await raw.execute(sql.raw(`set local statement_timeout = ${ms}`));
        }
      };
      // Every statement of the step goes through `limit` first.
      const tx = new Proxy(raw, {
        get(target, prop) {
          if (prop === "execute")
            return async (query: SQL) => {
              await limit();
              return target.execute(query);
            };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Tx;
      const [lock] = await tx.execute<{ ok: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0)) as ok`,
      );
      if (!lock?.ok) return false;
      await retentionTestHooks.beforeStep?.(tx, step);
      await work(tx);
      return true;
    });
  } catch (error) {
    if (error instanceof StepTimeout) throw error;
    if (timedOut(error)) throw outOfTime((error as Error).message);
    // The raw-write lock was not free within RAW_LOCK_MS: busy, as with the sync lock.
    if (lockWaited(error)) return false;
    throw error;
  }
}

/**
 * A connector without a time zone of its own keeps the one its days are
 * saved in, from the first day saved: from then on its days are days there.
 */
async function pinZone(tx: Tx, connectorId: string, tz: string) {
  await tx.execute(sql`
    update connectors set config = jsonb_set(config, '{timeZone}', to_jsonb(${tz}::text))
    where id = ${connectorId} and coalesce(config ->> 'timeZone', '') = ''`);
}

/** How a step or a month's saving ended: whole, out of time, or the connector's sync was running. */
type Saved = "done" | "time" | "busy";

/** What saved work is marked with: the time zone it was worked out in. */
const tagOf = (tz: string) => `retention:${tz}`;

/**
 * One piece of a month's saving done before its days: one kind of exact
 * visitors of a week or the month, or the month's rows of a page breakdown.
 * `split`: done in parts by page once steps are split.
 */
interface MonthItem {
  period: "week" | "month";
  start: string;
  /** Its totals_day_state kind (the done mark). */
  kind: string;
  split: boolean;
  /** Removes what an unfinished earlier try saved. */
  clear: (tx: Tx) => Promise<void>;
  save: (tx: Tx, part: Part) => Promise<void>;
  /** Marks it done (a state row the answers read, for visitors). */
  done: (tx: Tx, tag: string) => Promise<void>;
}

const visitorsDone = (c: string, p: Period, kind: string) => async (tx: Tx, tag: string) => {
  await tx.execute(sql`
    insert into totals_day_state (connector_id, period, start, kind, through, complete, read_id)
    values (${c}, ${p.period}, ${p.start}::date, ${kind}, ${addDays(p.end, -1)}::date, true, ${tag})
    on conflict do nothing`);
};

/** The pieces of a month to save before its days, in order. */
function monthItems(c: Limit, tz: string, month: string, starts: readonly WeekStart[]) {
  const has = hasOf(c);
  const items: MonthItem[] = [];
  for (const p of monthPeriods(month, starts))
    for (const kind of PERIOD_KIND_NAMES) {
      // A month's page and entry page visitors come with its page rows (below).
      if (p.period === "month" && PAGE_PERIOD_KINDS.has(kind)) continue;
      const page = PAGE_PERIOD_KINDS.has(kind);
      items.push({
        period: p.period as "week" | "month",
        start: p.start,
        kind,
        split: page,
        clear: async (tx) => {
          await tx.execute(sql`delete from totals_period_visitors where connector_id = ${c.id}
            and kind = ${kind} and period = ${p.period} and start = ${p.start}::date`);
        },
        save: (tx, part) =>
          savePeriodKind(
            tx,
            c.id,
            tz,
            p,
            kind,
            has.newVisitors,
            part,
            page && p.period === "week" ? Math.ceil(RETENTION_CAPS.weekPages / part.n) : undefined,
            filtersBots(c),
          ),
        done: visitorsDone(c.id, p, kind),
      });
    }
  const p: Period = { period: "month", start: month, end: addMonths(month, 1) };
  for (const kd of MONTH_KINDS) {
    const kind = kd.month as string;
    items.push({
      period: "month",
      start: month,
      kind,
      split: true,
      clear: async (tx) => {
        await tx.execute(sql`delete from totals_breakdowns where connector_id = ${c.id}
          and kind = ${kind} and date = ${month}::date`);
        await tx.execute(sql`delete from totals_period_visitors where connector_id = ${c.id}
          and kind = ${kd.kind} and period = 'month' and start = ${month}::date`);
        await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
          and kind = ${kd.kind} and period = 'month' and start = ${month}::date`);
      },
      save: async (tx, part) => {
        const w: Window = {
          connectorId: c.id,
          tz,
          start: month,
          end: p.end,
          filterBots: filtersBots(c),
        };
        await tx.execute(sql`
          with s as (${daySql(w, has, kd.keys, kd.visit, kd.kind === "page", { month: true, part })})
          insert into totals_breakdowns (connector_id, date, kind, path, page_key, title, ${NUMBERS})
          select ${c.id}, d::date, ${kind}, k0, nullif(k0, ''), title, ${NUMBERS} from s`);
        // Each page's month visitors: the month rows' own.
        await tx.execute(sql`
          insert into totals_period_visitors (connector_id, kind, period, start, value, value2, page_key, visitors, new_visitors)
          select connector_id, ${kd.kind}, 'month', date, path, '', page_key, visitors, new_visitors
          from totals_breakdowns where connector_id = ${c.id} and kind = ${kind} and date = ${month}::date
            ${inPart("path", part)}
          on conflict do nothing`);
      },
      done: async (tx, tag) => {
        await visitorsDone(c.id, p, kd.kind)(tx, tag);
        await tx.execute(sql`
          insert into totals_day_state (connector_id, period, start, kind, read_id)
          values (${c.id}, 'month', ${month}::date, ${kind}, ${tag}) on conflict do nothing`);
      },
    });
  }
  return items;
}

/** The connector's step size: 0 (whole) to MAX_SPLIT (smallest). */
interface Steps {
  split: number;
}

const markMonth = async (tx: Tx, c: string, start: string, period = true) => {
  const months = analyticsMonths(start, start);
  await markAnalytics(tx, c, "totals_period_visitors", months);
  await markAnalytics(tx, c, "totals_day_state", months);
  if (period) await markAnalytics(tx, c, "totals_breakdowns", months);
};

/**
 * Saves one month item: whole, or in parts (each its own step, with a mark,
 * so a stopped run keeps the parts done). A piece saved before in another
 * time zone or another number of parts is cleared and saved again. A period
 * that starts before `kept` (the first raw day) is left as it is, saved or
 * not: some of its raw rows may be gone (a week of a week start the projects
 * took up later then gives at least and at most).
 */
async function saveItem(
  conn: Conn,
  c: Limit,
  tz: string,
  item: MonthItem,
  steps: Steps,
  budget: Budget,
  kept: string | null,
): Promise<Saved> {
  if (kept && item.start < kept) return "done";
  const tag = tagOf(tz);
  const n = item.split ? 4 ** steps.split : 1;
  const marks = await conn.db.execute<{ kind: string; read_id: string | null }>(sql`
    select kind, read_id from totals_day_state
    where connector_id = ${c.id} and period = ${item.period} and start = ${item.start}::date
      and (kind = ${item.kind} or kind like ${`${item.kind}#%`})`);
  const whole = marks.find((m) => m.kind === item.kind);
  if (whole?.read_id === tag) return "done";
  const partKind = (i: number) => `${item.kind}#${i}/${n}`;
  const stale =
    !!whole || marks.some((m) => m.read_id !== tag || !m.kind.endsWith(`/${n}`)) || n === 1;
  const doneParts = new Set(stale ? [] : marks.map((m) => m.kind));
  const clear = async (tx: Tx) => {
    await item.clear(tx);
    await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
      and period = ${item.period} and start = ${item.start}::date
      and (kind = ${item.kind} or kind like ${`${item.kind}#%`})`);
  };
  const name = `${item.period === "month" ? `${item.start.slice(0, 7)}'s` : `the week from ${item.start}: its`} ${item.kind.replace("_month", "").replaceAll("_", " ")} ${item.kind.endsWith("_month") ? "rows" : "visitors"}`;
  for (let i = 0; i < n; i++) {
    if (doneParts.has(partKind(i))) continue;
    const ms = budget();
    if (ms <= 0) return "time";
    const step = {
      what: n > 1 ? `${name} (part ${i + 1} of ${n})` : name,
      smallest: !item.split || steps.split >= MAX_SPLIT,
    };
    const ok = await locked(conn, c.id, ms, step, async (tx) => {
      if (stale && i === 0) await clear(tx);
      await item.save(tx, { i, n });
      if (n === 1) await item.done(tx, tag);
      else
        await tx.execute(sql`
          insert into totals_day_state (connector_id, period, start, kind, read_id)
          values (${c.id}, ${item.period}, ${item.start}::date, ${partKind(i)}, ${tag})`);
      await markMonth(tx, c.id, item.start);
    });
    if (!ok) return "busy";
  }
  if (n === 1) return "done";
  const ms = budget();
  if (ms <= 0) return "time";
  const ok = await locked(conn, c.id, ms, { what: name, smallest: true }, async (tx) => {
    await item.done(tx, tag);
    await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
      and period = ${item.period} and start = ${item.start}::date and kind like ${`${item.kind}#%`}`);
    await markMonth(tx, c.id, item.start);
  });
  return ok ? "done" : "busy";
}

/** The connector row, locked, and whether `day` is a raw day to save (else only moved past). */
async function dayOfConnector(tx: Tx, c: Limit, day: string) {
  const [row] = await tx.execute<{ config: Record<string, unknown>; kept: string | null }>(
    sql`select config, raw_kept_from::text as kept from connectors where id = ${c.id} for update`,
  );
  // A connector with an export: only the days copied whole are raw days.
  const bigQuery = row?.config.bigQuery as { rawDays?: [string, string][] } | null | undefined;
  const exported = bigQuery !== undefined && bigQuery !== null;
  const runs = bigQuery?.rawDays ?? [];
  return {
    passed: !!row?.kept && row.kept >= addDays(day, 1),
    exported,
    runs,
    raw: !exported || runs.some(([a, b]) => day >= a && day <= b),
  };
}

/** The parts a day saves: none for an exported day not copied whole; GA4 keeps its own visitors. */
const partsOf = (raw: boolean, exported: boolean) =>
  raw ? DAY_PARTS.filter((p) => !(exported && p.startsWith("day:"))) : [];

/**
 * Moves raw_kept_from past a saved day (its parts saved: the caller holds
 * the sync lock), keeps the connector's time zone, and drops the day checks
 * and repairs that no longer have rows to compare.
 */
async function finishDay(tx: Tx, c: Limit, day: string, tz: string) {
  const next = addDays(day, 1);
  const d = await dayOfConnector(tx, c, day);
  if (!d.exported) await pinZone(tx, c.id, tz);
  if (d.exported)
    await tx.execute(sql`
      update connectors set config = jsonb_set(config, '{bigQuery,rawDays}',
        ${JSON.stringify(daysFrom(d.runs, next))}::jsonb)
      where id = ${c.id}`);
  await tx.execute(sql`update connectors set raw_kept_from = ${next}::date where id = ${c.id}`);
  await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
    and period = 'day' and start = ${day}::date and kind like 'retention#%'`);
  // Day checks and repairs compare raw rows with the service, per UTC day:
  // none are left for a UTC day that has lost any of its rows.
  const [utc] = await tx.execute<{ d: string }>(sql`
    select (((${next}::timestamp at time zone ${tz}) at time zone 'UTC')
      + interval '1 day' - interval '1 microsecond')::date::text as d`);
  const kept = utc?.d ?? next;
  await tx.execute(sql`
    delete from sync_check_values where connector_id = ${c.id} and day < ${kept}::text`);
  await tx.execute(
    sql`delete from sync_checks where connector_id = ${c.id} and day < ${kept}::text`,
  );
  await tx.execute(sql`
    delete from sync_window_work where connector_id = ${c.id} and scope like 'repair:%'
      and substr(scope, 8) < ${kept}::text`);
  await tx.execute(sql`
    update sync_state set cursor = (${kept}::timestamp at time zone 'UTC')
    where connector_id = ${c.id} and stream = 'checks' and cursor < (${kept}::timestamp at time zone 'UTC')`);
  const months = analyticsMonths(day, day);
  await markAnalytics(tx, c.id, "totals_days", months);
  await markAnalytics(tx, c.id, "totals_breakdowns", months);
  await markAnalytics(tx, c.id, "totals_day_state", months);
  if (!d.exported) await markAnalytics(tx, c.id, "totals_period_visitors", months);
}

/**
 * Saves one day of a connector's raw rows as a totals day, and marks it saved
 * (`retention#day`): one step, or (split steps) one step per part, each
 * marked done, then the mark ("before": saved by an earlier run). raw_kept_from
 * moves past it only once its whole month is saved (saveMonth). A day already
 * passed is left as it is.
 */
async function saveDay(
  conn: Conn,
  c: Limit,
  day: string,
  tz: string,
  steps: Steps,
  budget: Budget,
): Promise<Saved | "before"> {
  const has = hasOf(c);
  const w: Window = {
    connectorId: c.id,
    tz,
    start: day,
    end: addDays(day, 1),
    filterBots: filtersBots(c),
  };
  const tag = tagOf(tz);
  const marks = new Set(
    (
      await conn.db.execute<{ kind: string }>(sql`
        select kind from totals_day_state where connector_id = ${c.id} and period = 'day'
          and start = ${day}::date and kind like 'retention#%' and read_id = ${tag}`)
    ).map((m) => m.kind),
  );
  if (marks.has(DAY_SAVED)) return "before";
  const mark = (tx: Tx, kind: string) =>
    tx.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, read_id)
      values (${c.id}, 'day', ${day}::date, ${kind}, ${tag})
      on conflict (connector_id, period, start, kind) do update set read_id = excluded.read_id`);
  // Whole days in one step; split steps save one part per step.
  const groups = steps.split === 0 ? [DAY_PARTS] : DAY_PARTS.map((p) => [p]);
  for (const parts of groups) {
    if (parts.length === 1 && marks.has(`retention#${parts[0]}`)) continue;
    const ms = budget();
    if (ms <= 0) return "time";
    let passed = false;
    // A day's parts can't be cut smaller than one part per step.
    const step = {
      what: parts.length === 1 ? `day ${day} (${parts[0]})` : `day ${day}`,
      smallest: parts.length === 1,
    };
    const ok = await locked(conn, c.id, ms, step, async (tx) => {
      const d = await dayOfConnector(tx, c, day);
      passed = d.passed;
      if (passed) return;
      for (const part of parts) {
        if (partsOf(d.raw, d.exported).includes(part))
          await saveDayPart(tx, w, has, part, d.exported);
        if (parts.length === 1) await mark(tx, `retention#${part}`);
      }
      if (groups.length === 1) await mark(tx, DAY_SAVED);
    });
    if (!ok) return "busy";
    if (passed) return "done";
  }
  if (groups.length === 1) return "done";
  const ms = budget();
  if (ms <= 0) return "time";
  const ok = await locked(conn, c.id, ms, { what: `day ${day}`, smallest: true }, async (tx) => {
    if (!(await dayOfConnector(tx, c, day)).passed) await mark(tx, DAY_SAVED);
  });
  return ok ? "done" : "busy";
}

/** The mark of a day whose parts are all saved (its month not finished yet). */
const DAY_SAVED = "retention#day";

/**
 * How many times a month is saved again because its raw rows changed while
 * it was being saved (counted over runs) before saving pauses for the
 * connector (PAUSE_DAYS), instead of saving it again every run.
 */
export const CHANGE_TRIES = 5;

/** The longest a step waits for the raw-write lock, so imports never wait behind it longer. */
export const RAW_LOCK_MS = 1000;

/**
 * Takes the connector's raw-write lock (`pragnatics-raw:<id>`) for the rest of
 * the step. Every statement that writes raw rows takes it shared, in its
 * transaction (migration 0040's triggers), so once this has it no write is
 * still running: each one is either seen by every later step or counted in
 * raw_changes. Waits at most RAW_LOCK_MS (then the step is "busy").
 */
async function rawLock(tx: Tx, connectorId: string) {
  await tx.execute(sql.raw(`set local lock_timeout = ${RAW_LOCK_MS}`));
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`pragnatics-raw:${connectorId}`}, 0))`,
  );
}

/** A month's change counter (raw_changes), and whether its window is still `from` to `to` in `tz`. */
async function changesOf(
  tx: Exec,
  c: string,
  month: string,
  tz: string,
  from: string,
  to: string,
  forUpdate = false,
) {
  const [row] = await tx.execute<{ changes: number; seen: number; tries: number; same: boolean }>(
    sql`select changes::float8 as changes, seen::float8 as seen, tries,
      (time_zone = ${tz} and from_at = ${at(from, tz)} and to_at = ${at(to, tz)}) as same
    from raw_changes where connector_id = ${c} and month = ${month}::date
    ${forUpdate ? sql`for update` : sql``}`,
  );
  return row ?? null;
}

/**
 * Starts a try of saving a month: its window of raw rows (`from` to `to`,
 * the connector's days in `tz`) and the change count it starts from. The
 * caller holds the raw-write lock.
 */
async function startTry(
  tx: Tx,
  c: string,
  month: string,
  tz: string,
  from: string,
  to: string,
  tries: number,
) {
  await tx.execute(sql`
    insert into raw_changes (connector_id, month, time_zone, from_at, to_at, tries)
    values (${c}, ${month}::date, ${tz}, ${at(from, tz)}, ${at(to, tz)}, ${tries})
    on conflict (connector_id, month) do update set time_zone = excluded.time_zone,
      from_at = excluded.from_at, to_at = excluded.to_at, seen = raw_changes.changes,
      tries = excluded.tries`);
}

/**
 * Marks everything saved of a month as out of date, so it is saved again:
 * its week and month pieces (`periods`, also a week that starts in the month
 * before) and its days' marks.
 */
async function staleMonth(tx: Tx, c: string, month: string, end: string, periods: Period[]) {
  const pieces = periods.length
    ? sql`(period, start) in (${sql.join(
        periods.map((p) => sql`(${p.period}, ${p.start}::date)`),
        sql`, `,
      )})`
    : sql`false`;
  await tx.execute(sql`
    update totals_day_state set read_id = 'retention:stale'
    where connector_id = ${c} and read_id like 'retention:%' and (${pieces}
      or (period = 'day' and start >= ${month}::date and start < ${end}::date
        and kind like 'retention#%'))`);
}

/**
 * Saves one month of a connector's raw rows as totals days, a step at a
 * time: first it starts counting the changes to the raw rows its totals
 * read (raw_changes: the month's days and those of the weeks saved with it),
 * then its week and month visitors and its month page rows, then each day.
 * Steps run apart, and an import can write between them, so a last step
 * checks that no change was counted since the try started: then it moves
 * raw_kept_from past every day of the month at once; otherwise everything
 * saved of the month is saved again ("again"). A change undone before the
 * check (a visitor's country changed and changed back) still counts.
 */
async function saveMonth(
  conn: Conn,
  c: Limit,
  month: string,
  tz: string,
  starts: readonly WeekStart[],
  steps: Steps,
  budget: Budget,
  due: StillDue,
  onDay?: (day: string) => void,
): Promise<Saved | "again" | "kept"> {
  const end = addMonths(month, 1);
  const [row] = await conn.db.execute<{ kept: string | null }>(
    sql`select raw_kept_from::text as kept from connectors where id = ${c.id}`,
  );
  const kept = row?.kept ?? null;
  const first = later(kept ?? month, month);
  const exported = exportedOf(c);
  // The week and month pieces saved with the month (saveItem leaves those
  // that start before the first raw day): its weeks can start in the month
  // before and run into the next, so the window covers their days too.
  const periods = exported
    ? []
    : monthPeriods(month, starts).filter((p) => !kept || p.start >= kept);
  const from = periods.reduce((s, p) => earlier(s, p.start), first);
  const to = periods.reduce((e, p) => later(e, p.end), end);
  // Pieces of any week start: one saved for a week start the projects no
  // longer use is out of date too.
  const pieces = exported
    ? []
    : monthPeriods(month, WEEK_STARTS).filter((p) => !kept || p.start >= kept);
  const counted = await changesOf(conn.db, c.id, month, tz, from, to);
  // The first and last steps read no raw rows: they can't be cut.
  const what = month.slice(0, 7);
  if (!counted?.same) {
    const ms = budget();
    if (ms <= 0) return "time";
    const ok = await locked(
      conn,
      c.id,
      ms,
      { what: `the start of saving ${what}`, smallest: true },
      async (tx) => {
        await rawLock(tx, c.id);
        // Changes to its rows were not counted before: anything saved of it
        // (an earlier try in another time zone or window) is saved again.
        await staleMonth(tx, c.id, month, end, pieces);
        await startTry(tx, c.id, month, tz, from, to, counted?.tries ?? 0);
        await markAnalytics(tx, c.id, "totals_day_state", analyticsMonths(month, month));
      },
    );
    if (!ok) return "busy";
  }
  if (!exported)
    for (const item of monthItems(c, tz, month, starts)) {
      const ended = await saveItem(conn, c, tz, item, steps, budget, kept);
      if (ended !== "done") return ended;
    }
  for (let day = first; day < end; day = addDays(day, 1)) {
    const ended = await saveDay(conn, c, day, tz, steps, budget);
    if (ended === "before") continue;
    if (ended !== "done") return ended;
    onDay?.(day);
  }
  const ms = budget();
  if (ms <= 0) return "time";
  let changed = false;
  let keeps = false;
  const check = { what: `the check of ${what}'s raw rows`, smallest: true };
  const ok = await locked(conn, c.id, ms, check, async (tx) => {
    await rawLock(tx, c.id);
    // The connector's limit may have changed while the month was being saved
    // (a project that keeps every raw row linked, or a setting changed to
    // keep more): read again under locks a link or a setting change waits
    // for, the month is passed only if it is still before the cut.
    if (!due(await monthsNow(tx, c.id, "update"), month)) {
      keeps = true;
      return;
    }
    await retentionTestHooks.afterLimit?.();
    const now = await changesOf(tx, c.id, month, tz, from, to, true);
    changed = !now?.same || now.changes !== now.seen;
    if (changed) {
      // Rows came in or changed (or the window moved) while the month was being saved.
      await staleMonth(tx, c.id, month, end, pieces);
      await startTry(tx, c.id, month, tz, from, to, (now?.tries ?? 0) + 1);
      await markAnalytics(tx, c.id, "totals_day_state", analyticsMonths(month, month));
      return;
    }
    for (let day = first; day < end; day = addDays(day, 1)) {
      const d = await dayOfConnector(tx, c, day);
      if (!d.passed) await finishDay(tx, c, day, tz);
    }
    await tx.execute(
      sql`delete from raw_changes where connector_id = ${c.id} and month = ${month}::date`,
    );
    await markAnalytics(tx, c.id, "totals_day_state", analyticsMonths(month, month));
  });
  if (!ok) return "busy";
  if (keeps) return "kept";
  return changed ? "again" : "done";
}

/** The first month with raw rows (the connector's days), or null with none. */
async function firstRawMonth(db: Db, connectorId: string, tz: string) {
  const [row] = await db.execute<{ d: string | null }>(sql`
    select (least(
      (select min(viewed_at) from pageviews where connector_id = ${connectorId}),
      (select min(occurred_at) from events where connector_id = ${connectorId})
    ) at time zone ${tz})::date::text as d`);
  return row?.d ? `${row.d.slice(0, 7)}-01` : null;
}

/**
 * The first day (the connector's) the import has not finished: its data
 * cursor's day. Pragnatics' own script has no cursor (its rows arrive as they
 * happen): its newest stored day. Null when nothing was imported.
 */
async function importedUntil(db: Db, c: Pick<Limit, "id" | "type">, tz: string) {
  const [row] = await db.execute<{ d: string | null }>(
    c.type === "pragnatics"
      ? sql`select (greatest(
          (select max(viewed_at) from pageviews where connector_id = ${c.id}),
          (select max(occurred_at) from events where connector_id = ${c.id})
        ) at time zone ${tz})::date::text as d`
      : sql`select (cursor at time zone ${tz})::date::text as d from sync_state
          where connector_id = ${c.id} and stream = 'data'`,
  );
  return row?.d ?? null;
}

/**
 * Whether the import has finished a month and every week that overlaps it
 * (a week can run up to 6 days into the next month; `weeks` false for a
 * connector that keeps its own week visitors), so its saved numbers are whole.
 */
export const monthImported = (month: string, until: string | null, weeks = true) =>
  until !== null && addDays(addMonths(month, 1), weeks ? 6 : 0) <= until;

/**
 * The one time zone every day of a GA4 export's month is in (ga4-zones.ts:
 * days before a change of the property's time zone are in the zone before
 * it), or null when its days are not all surely in one zone.
 */
export function propertyZone(
  config: Record<string, unknown>,
  month: string,
  current: string,
): string | null {
  const zone = ga4ZoneOn(config, month, current);
  for (let day = month; day < addMonths(month, 1); day = addDays(day, 1)) {
    const zones = ga4ZonesOn(config, day, current);
    if (zones.length !== 1 || zones[0] !== zone) return null;
  }
  return zone;
}

/**
 * The time zone a connector's days are saved in: its own, else (before its
 * first saved day) its projects' when they all have the same, else UTC.
 */
async function zoneOf(db: Exec, c: Pick<Limit, "id" | "config" | "raw_kept_from">) {
  if (typeof c.config.timeZone === "string" && c.config.timeZone) return c.config.timeZone;
  if (c.raw_kept_from) return "UTC";
  const zones = await db.execute<{ tz: string }>(sql`
    select distinct p.time_zone as tz from projects p
    join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${c.id}`);
  return zones.length === 1 ? (zones[0]?.tz ?? "UTC") : "UTC";
}

/** The connector's saved step size, and whether a run was stopped during a step. */
async function stepsOf(db: Db, c: Limit, log?: (m: string) => void): Promise<Steps> {
  const saved = (c.config.retention ?? {}) as { split?: number; running?: boolean };
  let split = Math.min(Math.max(Math.trunc(Number(saved.split ?? 0)) || 0, 0), MAX_SPLIT);
  if (saved.running && split < MAX_SPLIT) {
    split++;
    log?.(
      `${c.name}: the last run was stopped while saving raw rows as totals; steps are smaller from now on (level ${split} of ${MAX_SPLIT}).`,
    );
  }
  await setSteps(db, c.id, { split, running: true });
  return { split };
}

/** Keeps the step size (other retention settings, such as a pause, stay). */
const setSteps = (db: Exec, id: string, steps: { split: number; running: boolean }) =>
  db.execute(sql`
    update connectors set config = jsonb_set(config, '{retention}',
      coalesce(config -> 'retention', '{}'::jsonb) || ${JSON.stringify(steps)}::jsonb)
    where id = ${id}`);

/** How long saving waits after a pause before it tries again by itself. */
export const PAUSE_DAYS = 7;

/**
 * Saving raw rows as totals paused for a connector: one step was too large
 * to save within the step's time limit even at the smallest steps. `until`:
 * when it is tried again by itself (or sooner: resumeRetention).
 */
export interface RetentionPause {
  reason: string;
  at: string;
  until: string;
}

/** The connector's pause, or null (none, or not well formed). */
export function retentionPause(config: Record<string, unknown>): RetentionPause | null {
  const p = (config.retention as { paused?: Partial<RetentionPause> } | null | undefined)?.paused;
  return p && typeof p.reason === "string" && typeof p.until === "string"
    ? { reason: p.reason, at: String(p.at ?? ""), until: p.until }
    : null;
}

/** The pause in words, with how to go on. */
export const pauseText = (p: RetentionPause, connectorId: string) =>
  `retention paused: ${p.reason}. Tried again by itself from ${p.until.slice(0, 10)}, or now with: pnpm cli retention resume --connector ${connectorId}`;

const setPause = (db: Exec, id: string, pause: RetentionPause | null) =>
  db.execute(
    pause
      ? sql`update connectors set config = jsonb_set(config, '{retention}',
          coalesce(config -> 'retention', '{}'::jsonb) || jsonb_build_object('paused', ${JSON.stringify(pause)}::jsonb))
        where id = ${id}`
      : sql`update connectors set config = config #- '{retention,paused}' where id = ${id}`,
  );

/**
 * Takes away a connector's pause, so the worker's next run tries saving its
 * raw rows as totals again. False when it was not paused.
 */
export async function resumeRetention(db: Exec, connectorId: string): Promise<boolean> {
  const [row] = await db.execute<{ config: Record<string, unknown> }>(
    sql`select config from connectors where id = ${connectorId}`,
  );
  if (!row) throw new Error(`No connector ${connectorId}`);
  if (!retentionPause(row.config)) return false;
  await setPause(db, connectorId, null);
  return true;
}

// ---------------------------------------------------------------------------
// Removing rows
// ---------------------------------------------------------------------------

/**
 * Removes one batch of a connector's raw rows before `floor` (its first raw
 * day kept). Returns the rows removed, or null (nothing removed) when its
 * projects keep more now than `due` allows.
 */
async function batch(
  conn: Conn,
  connectorId: string,
  floor: { day: string; at: Date },
  due: StillDue,
) {
  return conn.db.transaction(async (tx) => {
    // Its projects may keep more now (a project linked that keeps every raw
    // row, or a setting changed to keep more months): then nothing is removed.
    // Waits at most RAW_LOCK_MS for a link or a setting change being made.
    await tx.execute(sql.raw(`set local lock_timeout = ${RAW_LOCK_MS}`));
    if (!due(await monthsNow(tx, connectorId, "share"), floor.day)) return null;
    await tx.execute(sql`set local lock_timeout to default`);
    const at = floor.at.toISOString();
    // Events first, with their properties (no connector column of their own).
    // Keyed by the stored times themselves (never through a JavaScript date,
    // which drops microseconds and would miss the row).
    const events = await tx.execute<{ t: string }>(sql`
      with gone as (
        select id, occurred_at from events
        where connector_id = ${connectorId} and occurred_at < ${at}::timestamptz
        order by occurred_at limit ${RETENTION_BATCH}
      ), props as (
        delete from event_properties p using gone
        where p.event_id = gone.id and p.occurred_at = gone.occurred_at
      )
      delete from events e using gone where e.id = gone.id and e.occurred_at = gone.occurred_at
      returning e.occurred_at as t`);
    if (events.length) {
      const days = events.map((e) => analyticsDay(new Date(e.t)));
      await markAnalytics(tx, connectorId, "events", days);
      await markAnalytics(tx, connectorId, "event_properties", days);
    }
    const views = await tx.execute<{ t: string }>(sql`
      with gone as (
        select id, viewed_at from pageviews
        where connector_id = ${connectorId} and viewed_at < ${at}::timestamptz
        order by viewed_at limit ${RETENTION_BATCH})
      delete from pageviews p using gone where p.id = gone.id and p.viewed_at = gone.viewed_at
      returning p.viewed_at as t`);
    if (views.length)
      await markAnalytics(
        tx,
        connectorId,
        "pageviews",
        views.map((v) => analyticsDay(new Date(v.t))),
      );
    // Visits that ended before the cut have no rows left after it.
    const visits = await tx.execute<{ id: string }>(sql`
      with gone as (
        select id from visits
        where connector_id = ${connectorId} and ended_at < ${at}::timestamptz
          and not exists (select 1 from pageviews p where p.visit_id = visits.id)
          and not exists (select 1 from events e where e.visit_id = visits.id)
        order by id limit ${RETENTION_BATCH})
      delete from visits v using gone where v.id = gone.id
      returning v.id::text as id`);
    if (visits.length)
      await markAnalytics(
        tx,
        connectorId,
        "visits",
        visits.map((v) => analyticsBlock(Number(v.id))),
      );
    return { pageviews: views.length, events: events.length, visits: visits.length };
  });
}

/** Emptied partitions smaller than this are left as they are (nothing much to give back). */
export const RECLAIM_MIN_BYTES = 1024 * 1024;

/** The longest giving disk space back takes in one run. */
export const RECLAIM_LIMIT_MS = 120_000;

/**
 * The index build of an emptied partition: the longest it waits for the
 * partition's share lock, and the longest the whole build holds or waits for
 * it. An import writing to that partition waits behind it at most this long.
 */
export const REINDEX_LOCK_MS = 250;
export const REINDEX_MS = 1000;

/**
 * Gives back the disk space of monthly raw partitions (pageviews, events,
 * event_properties; one per UTC month, shared by every connector) that no
 * longer hold any row: removing rows leaves their space in the partition's
 * files (a month of 2,000,000 pageviews kept about 270 MB). An empty
 * partition is vacuumed (its table file shrinks to nothing; vacuum gives up
 * shrinking rather than make a write wait) and its indexes built again (a few
 * KB). Only past months, and only partitions Postgres counts no live rows in
 * (its statistics, so a partition still in use is not read); each is checked
 * empty first. Another connector's import can write to the partition at any
 * moment (a history copy of an old month), so the index build first takes the
 * partition's share lock (waiting REINDEX_LOCK_MS at most), checks again
 * under it that the partition is still empty, and has REINDEX_MS in all: an
 * import never waits behind it longer, and a partition written to meanwhile is
 * left as it is. Vacuum and reindex never remove a row. At most
 * RECLAIM_LIMIT_MS (or the run's time left) in all. A month in which another
 * connector still keeps raw rows gives nothing back until those go too. Never
 * throws: a partition that fails is logged and left.
 */
export async function reclaimPartitions(
  conn: Conn,
  options: { timeLeft?: () => boolean; log?: (m: string) => void } = {},
): Promise<{ partitions: string[]; bytes: number }> {
  const out = { partitions: [] as string[], bytes: 0 };
  const until = Date.now() + RECLAIM_LIMIT_MS;
  const size = async (name: string) =>
    Number(
      (
        await conn.db.execute<{ n: string }>(
          sql`select pg_total_relation_size(to_regclass(${name}))::text as n`,
        )
      )[0]?.n ?? 0,
    );
  let rows: { name: string; bytes: string }[];
  try {
    rows = await conn.db.execute<{ name: string; bytes: string }>(sql`
      select c.relname::text as name, pg_total_relation_size(c.oid)::text as bytes
      from pg_inherits i join pg_class c on c.oid = i.inhrelid
      where i.inhparent in ('pageviews'::regclass, 'events'::regclass, 'event_properties'::regclass)
        and c.relname ~ '_y[0-9]{4}m[0-9]{2}$'
        and to_date(right(c.relname, 8), '"y"YYYY"m"MM') < date_trunc('month', now() at time zone 'UTC')
        and pg_total_relation_size(c.oid) >= ${RECLAIM_MIN_BYTES}
        and coalesce(pg_stat_get_live_tuples(c.oid), 0) = 0
      order by 1`);
  } catch (error) {
    options.log?.(`Emptied raw partitions were not checked (${(error as Error).message})`);
    return out;
  }
  for (const r of rows) {
    if (options.timeLeft && !options.timeLeft()) break;
    if (Date.now() >= until) break;
    // A partition's name from pg_class, matched above: quoted as an identifier.
    const table = `"${r.name.replaceAll('"', '""')}"`;
    // One connection for the partition: vacuum can't run in a transaction,
    // and its time limit is a setting of the connection.
    const db = await conn.db.$client.reserve();
    const empty = async () =>
      (await db.unsafe<{ any: boolean }[]>(`select exists (select 1 from ${table}) as any`))[0]
        ?.any === false;
    try {
      await db.unsafe("set statement_timeout = 5000");
      if (!(await empty())) continue;
      // Never longer than what is left of the run's share (canceling it is safe).
      await db.unsafe(
        `set statement_timeout = ${Math.max(1000, Math.min(until - Date.now(), 60_000))}`,
      );
      await db.unsafe(`vacuum ${table}`);
      await retentionTestHooks.beforeReindex?.(r.name);
      const by = Date.now() + REINDEX_MS;
      const limit = async (lockMs?: number) => {
        const ms = Math.max(1, by - Date.now());
        await db.unsafe(`set local statement_timeout = ${ms}`);
        if (lockMs !== undefined)
          await db.unsafe(`set local lock_timeout = ${Math.min(lockMs, ms)}`);
      };
      let rebuilt = false;
      await db.unsafe("begin");
      try {
        await limit(REINDEX_LOCK_MS);
        // Imports wait from here until the commit: REINDEX_MS at most.
        await db.unsafe(`lock table ${table} in share mode`);
        await limit();
        if (await empty()) {
          await limit(REINDEX_MS);
          await db.unsafe(`reindex table ${table}`);
          rebuilt = true;
        }
        await db.unsafe("commit");
      } catch (error) {
        await db.unsafe("rollback").catch(() => {});
        throw error;
      }
      if (!rebuilt) {
        options.log?.(
          `${r.name}: rows were written to it meanwhile; its indexes are left as they are.`,
        );
        continue;
      }
      const freed = Number(r.bytes) - (await size(r.name));
      out.partitions.push(r.name);
      out.bytes += Math.max(0, freed);
    } catch (error) {
      const cause = (error as Error & { cause?: Error }).cause?.message;
      options.log?.(
        `${r.name}: its space was not given back (${cause ?? (error as Error).message})`,
      );
    } finally {
      await db.unsafe("reset statement_timeout").catch(() => {});
      db.release();
    }
  }
  if (out.partitions.length)
    options.log?.(
      `Gave back ${(out.bytes / 1024 ** 2).toFixed(1)} MB of disk space from ${out.partitions.length} emptied raw partition(s): ${out.partitions.join(", ")}`,
    );
  return out;
}

/**
 * Saves each connector's months older than its limit as totals days, then
 * removes their raw rows, until `deadline`. Never throws for one connector: a
 * failure is logged and the next goes on.
 */
export async function runRawRetention(
  conn: Conn,
  options: {
    deadline: Date;
    now?: Date;
    log?: (m: string) => void;
    /** Called after each day is saved in this run (raw_kept_from moves past the month once all of it is). */
    onDay?: (connectorId: string, day: string) => void;
    /** Whether there is time for the next step; by default, before the deadline. */
    timeLeft?: () => boolean;
    /** The longest one step may take (its statement timeout); STEP_LIMIT_MS by default. */
    stepLimitMs?: number;
  },
): Promise<RetentionResult[]> {
  const now = options.now ?? new Date();
  const out: RetentionResult[] = [];
  const timeLeft = options.timeLeft ?? (() => Date.now() < options.deadline.getTime());
  const stepLimit = options.stepLimitMs ?? STEP_LIMIT_MS;
  // A step gets STEP_LIMIT_MS, or what is left before the deadline (a second
  // kept for the step's own commit); none once out of time.
  const budget: Budget = () => {
    if (!timeLeft()) return 0;
    const left = options.deadline.getTime() - Date.now() - 1000;
    return left < 1000 ? 0 : Math.min(stepLimit, left);
  };
  const limits = await retentionLimits(conn.db);
  // Change counters of connectors that keep every raw row again (or are gone).
  await conn.db.execute(
    limits.length
      ? sql`delete from raw_changes where connector_id not in (${sql.join(
          limits.map((c) => sql`${c.id}::uuid`),
          sql`, `,
        )})`
      : sql`delete from raw_changes`,
  );
  for (const c of limits) {
    const tz = await zoneOf(conn.db, c);
    const cutDay = retentionCutDay(c.months, now, tz);
    // Read again under locks where a month is passed and where rows are
    // removed: still a limit, and `day` still before its cut.
    const due: StillDue = (months, day) =>
      months !== null && day < retentionCutDay(months, now, tz);
    let keeps = false;
    const result: RetentionResult = {
      id: c.id,
      name: c.name,
      saved: [],
      removed: { pageviews: 0, events: 0, visits: 0 },
      more: false,
    };
    let steps: Steps | null = null;
    let again = 0;
    // A pause stops saving (not removing what is saved) until it ends.
    const pause = retentionPause(c.config);
    const paused = pause !== null && now.getTime() < new Date(pause.until).getTime();
    if (pause && !paused) await setPause(conn.db, c.id, null);
    if (pause && paused) {
      result.paused = pauseText(pause, c.id);
      options.log?.(`${c.name}: ${result.paused}`);
    }
    try {
      // 1. Save each month before the cut as totals days, oldest first, but
      // only months the import has finished (never one it has not read yet).
      const until = paused ? null : await importedUntil(conn.db, c, tz);
      let month = c.raw_kept_from
        ? `${c.raw_kept_from.slice(0, 7)}-01`
        : await firstRawMonth(conn.db, c.id, tz);
      if (month && month < cutDay && !until && !paused)
        options.log?.(
          c.type === "pragnatics"
            ? `${c.name}: no raw rows stored yet; nothing to save.`
            : `${c.name}: its import has not finished ${month.slice(0, 7)} yet (nothing imported); older raw rows are saved and removed once it has.`,
        );
      while (month && month < cutDay && until) {
        if (!monthImported(month, until, !exportedOf(c))) {
          options.log?.(
            `${c.name}: its import has not finished ${month.slice(0, 7)} yet (done up to ${until}); older raw rows are saved and removed once it has.`,
          );
          break;
        }
        // A GA4 export's days are in the zone the property had on them
        // (ga4-zones.ts): a month is saved in it, and only when all its days
        // are surely in one zone. A month with a change of the property's
        // time zone (or days that may be in either zone) is not saved:
        // saving pauses, with the reason, as for a step too large.
        const monthTz = exportedOf(c) ? propertyZone(c.config, month, tz) : tz;
        if (monthTz === null) {
          result.more = true;
          const p: RetentionPause = {
            reason: `the GA4 property's time zone changed during ${month.slice(0, 7)}, so its days are not all in one time zone and it is not saved as totals (its raw rows, and newer ones, are kept)`,
            at: now.toISOString(),
            until: new Date(now.getTime() + PAUSE_DAYS * 86_400_000).toISOString(),
          };
          await setPause(conn.db, c.id, p);
          result.paused = pauseText(p, c.id);
          options.log?.(`${c.name}: ${result.paused}`);
          break;
        }
        steps ??= await stepsOf(conn.db, c, options.log);
        const starts = await weekStartsOf(conn.db, c.id);
        const ended = await saveMonth(conn, c, month, monthTz, starts, steps, budget, due, (day) =>
          options.onDay?.(c.id, day),
        );
        if (ended === "kept") {
          keeps = true;
          break;
        }
        if (ended === "again") {
          // Rows came in or changed while it was being saved: saved again
          // from the start, a few times, then paused (they keep changing).
          const [row] = await conn.db.execute<{ tries: number }>(sql`
            select tries from raw_changes where connector_id = ${c.id} and month = ${month}::date`);
          const tries = row?.tries ?? 0;
          if (tries >= CHANGE_TRIES) {
            result.more = true;
            const p: RetentionPause = {
              reason: `the raw rows of ${month.slice(0, 7)} changed while it was being saved, ${tries} times in a row`,
              at: now.toISOString(),
              until: new Date(now.getTime() + PAUSE_DAYS * 86_400_000).toISOString(),
            };
            await setPause(conn.db, c.id, p);
            await conn.db.execute(sql`
              update raw_changes set tries = 0 where connector_id = ${c.id} and month = ${month}::date`);
            result.paused = pauseText(p, c.id);
            options.log?.(`${c.name}: ${result.paused}`);
            break;
          }
          options.log?.(
            `${c.name}: ${month.slice(0, 7)}'s raw rows changed while it was being saved; it is saved again.`,
          );
          if (++again < 3) continue;
          result.more = true;
          break;
        }
        if (ended === "busy")
          options.log?.(
            `${c.name}: its sync is running (or raw rows are being written); months are saved on the next run.`,
          );
        if (ended !== "done") {
          result.more = true;
          break;
        }
        result.saved.push(month.slice(0, 7));
        month = addMonths(month, 1);
      }
    } catch (error) {
      result.more = true;
      if (error instanceof StepTimeout && steps) {
        const { what, smallest } = error.step;
        if (error.ms < stepLimit)
          // Cut short by the run's own deadline, not too large: goes on next run.
          options.log?.(
            `${c.name}: saving ${what} as totals ran out of this run's time; it goes on next run.`,
          );
        else if (!smallest && steps.split < MAX_SPLIT) {
          steps.split++;
          options.log?.(
            `${c.name}: a step of saving raw rows as totals (${what}) ran out of time; steps are smaller from the next run (level ${steps.split} of ${MAX_SPLIT}).`,
          );
        } else {
          // As small as it gets and still too large: retrying every run
          // would only load the database again. Paused, and said where seen.
          const p: RetentionPause = {
            reason: `${what} is too large to save within the time limit (${stepLimit >= 1000 ? `${Math.round(stepLimit / 1000)} s` : `${stepLimit} ms`})`,
            at: now.toISOString(),
            until: new Date(now.getTime() + PAUSE_DAYS * 86_400_000).toISOString(),
          };
          await setPause(conn.db, c.id, p);
          result.paused = pauseText(p, c.id);
          options.log?.(`${c.name}: ${result.paused}`);
        }
      } else {
        const cause = (error as Error & { cause?: Error }).cause?.message;
        options.log?.(`${c.name}: months were not saved (${cause ?? (error as Error).message})`);
      }
    }
    // Saving stopped between steps (a kill during one leaves `running` set).
    if (steps)
      await setSteps(conn.db, c.id, { split: steps.split, running: false }).catch(() => {});
    try {
      // 2. Remove the raw rows of the saved days.
      const floor = keeps ? null : await rawFloor(conn.db, c.id);
      for (;;) {
        if (!floor) break;
        if (!timeLeft()) {
          result.more = true;
          break;
        }
        // Rows before the first day kept (raw_kept_from): the floor itself
        // is the first day of a month, so it is "before the cut" when the
        // cut is at it or later.
        const n = await batch(conn, c.id, floor, (m, day) => due(m, addDays(day, -1)));
        if (!n) {
          keeps = true;
          break;
        }
        result.removed.pageviews += n.pageviews;
        result.removed.events += n.events;
        result.removed.visits += n.visits;
        if (!n.pageviews && !n.events && !n.visits) break;
      }
    } catch (error) {
      result.more = true;
      const cause = (error as Error & { cause?: Error }).cause?.message;
      if (lockWaited(error))
        options.log?.(
          `${c.name}: the connector or its projects were being changed; raw rows are removed on the next run.`,
        );
      else
        options.log?.(
          `${c.name}: raw rows were not removed (${cause ?? (error as Error).message})`,
        );
    }
    if (keeps)
      options.log?.(
        `${c.name}: its projects keep more raw rows now (a project keeps every raw row, or more months), so no more months are saved and no raw rows removed in this run.`,
      );
    const { pageviews, events, visits } = result.removed;
    if (result.saved.length)
      options.log?.(
        `${c.name}: saved ${result.saved.join(", ")} as daily totals (keeps ${c.months} months of raw rows)`,
      );
    if (pageviews || events || visits)
      options.log?.(
        `${c.name}: removed raw rows before ${cutDay} (keeps ${c.months} months): ${pageviews} pageviews, ${events} events, ${visits} visits${result.more ? "; more next run" : ""}`,
      );
    out.push(result);
  }
  // 3. Months whose raw partitions are now empty give their disk space back.
  if (out.length && timeLeft()) await reclaimPartitions(conn, { timeLeft, log: options.log });
  return out;
}

// ---------------------------------------------------------------------------
// How much space a month saves
// ---------------------------------------------------------------------------

/** Bytes per row (indexes included) when a table has too few rows to measure. */
export const ROW_BYTES: Record<string, number> = {
  // Measured on a synthetic month of 2,000,000 pageviews, 500,000 visits and
  // 100,000 pages (PostgreSQL 17), each table's whole size (indexes, TOAST
  // and free space in its pages) over its rows: the month saved as 344,728
  // totals_breakdowns rows took 134 MB, 176,582 totals_period_visitors rows
  // 40 MB, and 495 totals_day_state rows 160 KB.
  pageviews: 292,
  events: 345,
  event_properties: 150,
  visits: 315,
  totals_days: 790,
  totals_breakdowns: 390,
  totals_period_visitors: 230,
  totals_day_state: 330,
};

/** Each table's bytes per row (indexes and partitions included), from Postgres's own counts. */
async function rowBytes(db: Exec): Promise<Record<string, number>> {
  const out = { ...ROW_BYTES };
  const rows = await db.execute<{ t: string; bytes: string; n: string }>(sql`
    select t, sum(pg_total_relation_size(c.oid))::text as bytes, sum(case when c.relkind = 'p' then 0 else greatest(c.reltuples, 0) end)::text as n
    from unnest(${`{${Object.keys(ROW_BYTES).join(",")}}`}::text[]) t
    join pg_class c on c.oid = t::regclass
      or c.oid in (select inhrelid from pg_inherits where inhparent = t::regclass)
    group by t`);
  for (const r of rows) {
    const n = Number(r.n);
    // Only from enough rows: a small table's pages are mostly empty. A
    // partitioned table's own count is its partitions' again: left out.
    if (n >= 10_000) out[r.t] = Math.max(Number(r.bytes) / n, 40);
  }
  return out;
}

export interface RetentionEstimate {
  connectorId: string;
  name: string;
  /** The month it is worked out from (`YYYY-MM`, the newest whole month with raw rows), or null. */
  month: string | null;
  /** Raw rows of that month, and their bytes on disk. */
  rawRows: number;
  rawBytes: number;
  /** Rows its saved totals would add, and their bytes. */
  totalsRows: number;
  totalsBytes: number;
  /** Saving it as totals takes less space than its raw rows. */
  saves: boolean;
  /**
   * Another connector keeps raw rows in the same month: its partitions
   * (shared, one per UTC month) give the space back only once those go too.
   */
  shared: boolean;
  /** Saving is paused for the connector (a step too large to save in time), in words. */
  paused: string | null;
  /** Why there is no estimate (no raw rows, or counting took too long). */
  note?: string;
}

/**
 * How much space raw retention would free per month on a connector: the raw
 * rows of its newest whole month with raw rows, against the totals rows that
 * month would be saved as (one middle day counted with the same queries that
 * save it, times the month's days with rows, plus the month's page rows and
 * week and month visitors). Bytes per row are the tables' own (or ROW_BYTES).
 * Read only; each query is limited to `timeoutMs`.
 */
export async function estimateRetention(
  db: Db,
  connectorId: string,
  timeoutMs = 10_000,
): Promise<RetentionEstimate> {
  const [c] = await db.execute<ConnectorRow>(
    sql`select ${CONNECTOR_COLUMNS} from connectors c where c.id = ${connectorId}`,
  );
  if (!c) throw new Error(`No connector ${connectorId}`);
  const out: RetentionEstimate = {
    connectorId,
    name: c.name,
    month: null,
    rawRows: 0,
    rawBytes: 0,
    totalsRows: 0,
    totalsBytes: 0,
    saves: false,
    shared: false,
    paused: null,
  };
  const pause = retentionPause(c.config);
  if (pause) out.paused = pauseText(pause, c.id);
  const tz = await zoneOf(db, c);
  const has = hasOf(c);
  const starts = await weekStartsOf(db, c.id);
  const bytes = await rowBytes(db);
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set transaction read only`));
      await tx.execute(sql.raw(`set local statement_timeout = ${Math.max(1, timeoutMs)}`));
      const [newest] = await tx.execute<{ d: string | null; first: string | null }>(sql`
        select (max(viewed_at) at time zone ${tz})::date::text as d,
          (min(viewed_at) at time zone ${tz})::date::text as first
        from pageviews where connector_id = ${c.id}`);
      if (!newest?.d || !newest.first) {
        out.note = "No raw rows stored yet.";
        return;
      }
      // The newest whole month, else the newest month.
      const last = `${newest.d.slice(0, 7)}-01`;
      const month =
        addMonths(last, -1) >= `${newest.first.slice(0, 7)}-01` ? addMonths(last, -1) : last;
      out.month = month.slice(0, 7);
      const w: Window = {
        connectorId: c.id,
        tz,
        start: month,
        end: addMonths(month, 1),
        filterBots: filtersBots(c),
      };
      const days = await tx.execute<{ d: string; n: number }>(sql`
        select ${dayOf("viewed_at", tz)}::text as d, count(*)::int as n from pageviews
        where connector_id = ${c.id} and viewed_at >= ${at(w.start, tz)} and viewed_at < ${at(w.end, tz)}
        group by 1 order by 2, 1`);
      const [raw] = await tx.execute<{
        events: number;
        props: number;
        visits: number;
        pages: number;
        entries: number;
        shared: boolean;
      }>(sql`
        select
          (select count(*)::int from events where connector_id = ${c.id}
            and occurred_at >= ${at(w.start, tz)} and occurred_at < ${at(w.end, tz)}) as events,
          (select count(*)::int from event_properties p join events e on e.id = p.event_id and e.occurred_at = p.occurred_at
            where e.connector_id = ${c.id} and e.occurred_at >= ${at(w.start, tz)} and e.occurred_at < ${at(w.end, tz)}) as props,
          (select count(*)::int from visits where connector_id = ${c.id}
            and started_at >= ${at(w.start, tz)} and started_at < ${at(w.end, tz)}) as visits,
          (select count(distinct page_key)::int from pageviews where connector_id = ${c.id}
            and viewed_at >= ${at(w.start, tz)} and viewed_at < ${at(w.end, tz)}) as pages,
          (select count(distinct entry_page_key)::int from visits where connector_id = ${c.id}
            and started_at >= ${at(w.start, tz)} and started_at < ${at(w.end, tz)}) as entries,
          exists (select 1 from pageviews where connector_id <> ${c.id}
            and viewed_at >= ${at(w.start, tz)} and viewed_at < ${at(w.end, tz)}) as shared`);
      const pageviews = days.reduce((n, d) => n + d.n, 0);
      out.shared = raw?.shared ?? false;
      out.rawRows = pageviews + (raw?.events ?? 0) + (raw?.props ?? 0) + (raw?.visits ?? 0);
      out.rawBytes =
        pageviews * (bytes.pageviews ?? 0) +
        (raw?.events ?? 0) * (bytes.events ?? 0) +
        (raw?.props ?? 0) * (bytes.event_properties ?? 0) +
        (raw?.visits ?? 0) * (bytes.visits ?? 0);
      // One middle day, counted as it would be saved.
      const middle = days[Math.floor(days.length / 2)]?.d;
      let dayRows = 0;
      let dayVisitors = 0;
      if (middle) {
        const d: Window = { ...w, start: middle, end: addDays(middle, 1) };
        for (const kd of KINDS) {
          const [r] = await tx.execute<{ n: number }>(
            sql`select count(*)::int as n from (${kindDaySql(d, has, kd, exportedOf(c))}) s`,
          );
          dayRows += r?.n ?? 0;
        }
        const [e] = await tx.execute<{ n: number }>(
          sql`select count(*)::int as n from (${eventDaySql(d, has)}) s`,
        );
        dayRows += e?.n ?? 0;
        if (!exportedOf(c))
          for (const kind of DAY_KINDS) {
            const [r] = await tx.execute<{ n: number }>(sql`
              select count(*)::int as n from (${periodKindSql(c.id, tz, { period: "day", start: middle, end: d.end }, kind)}) s`);
            dayVisitors += r?.n ?? 0;
          }
      }
      const pages = raw?.pages ?? 0;
      const entries = raw?.entries ?? 0;
      const weeks = monthPeriods(month, starts).filter((p) => p.period === "week").length;
      // Week and month visitors of the other fields: about a day's, per period.
      const periodRows = exportedOf(c)
        ? 0
        : pages +
          entries +
          (weeks + 1) * (dayVisitors + 1) +
          weeks *
            (Math.min(pages, RETENTION_CAPS.weekPages) +
              Math.min(entries, RETENTION_CAPS.weekPages));
      const breakdownRows = days.length * dayRows + (exportedOf(c) ? 0 : pages + entries);
      const visitorRows = periodRows + days.length * dayVisitors;
      const stateRows =
        days.length * 4 + (exportedOf(c) ? 0 : (weeks + 1) * PERIOD_KIND_NAMES.length);
      out.totalsRows = days.length + breakdownRows + visitorRows + stateRows;
      out.totalsBytes =
        days.length * (bytes.totals_days ?? 0) +
        breakdownRows * (bytes.totals_breakdowns ?? 0) +
        visitorRows * (bytes.totals_period_visitors ?? 0) +
        stateRows * (bytes.totals_day_state ?? 0);
    });
  } catch (error) {
    if (!timedOut(error)) throw error;
    out.note = `Counting this connector's rows took longer than ${Math.round(timeoutMs / 1000)} seconds, so there is no estimate.`;
    out.month = null;
  }
  out.rawBytes = Math.round(out.rawBytes);
  out.totalsBytes = Math.round(out.totalsBytes);
  // Worth it only when the totals take clearly less: at most 80% of the raw rows.
  out.saves = out.month !== null && out.totalsBytes <= out.rawBytes * 0.8;
  return out;
}

/** The estimate of each website analytics connector of a project. */
export async function projectRetentionEstimate(db: Db, projectId: string) {
  const linked = await db.execute<{ id: string }>(sql`
    select c.id from connectors c join project_connectors pc on pc.connector_id = c.id
    where pc.project_id = ${projectId} and c.type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )}) order by c.name, c.id`);
  const connectors: RetentionEstimate[] = [];
  for (const { id } of linked) connectors.push(await estimateRetention(db, id));
  const known = connectors.filter((c) => c.month !== null);
  const rawBytes = known.reduce((n, c) => n + c.rawBytes, 0);
  const totalsBytes = known.reduce((n, c) => n + c.totalsBytes, 0);
  return {
    connectors,
    rawBytes,
    totalsBytes,
    saves: known.length > 0 ? totalsBytes <= rawBytes * 0.8 : null,
  };
}

/**
 * Whether keeping less raw data would free space on this server: some
 * website analytics connector's saved totals take clearly less than its raw
 * rows. Null when no connector can say. Kept for an hour.
 */
let helpsCache: { at: number; helps: boolean | null } | null = null;
export async function retentionHelps(db: Db, now = Date.now()): Promise<boolean | null> {
  if (helpsCache && now - helpsCache.at < 3600_000) return helpsCache.helps;
  const all = await db.execute<{ id: string }>(sql`
    select id from connectors where type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )})`);
  let helps: boolean | null = null;
  for (const { id } of all) {
    const e = await estimateRetention(db, id, 5_000);
    if (e.month === null) continue;
    helps = helps || e.saves;
    if (helps) break;
  }
  helpsCache = { at: now, helps };
  return helps;
}

// ---------------------------------------------------------------------------
// Disk space
// ---------------------------------------------------------------------------

/** Free space under this share of the disk, or under LOW_DISK_BYTES, is low. */
export const LOW_DISK_SHARE = 0.1;
export const LOW_DISK_BYTES = 5 * 1024 ** 3;

export interface StorageStatus {
  /** The folder checked: the counting copy's (it shares the machine with Postgres in most installs). */
  path: string;
  freeBytes: number | null;
  totalBytes: number | null;
  /** Postgres's own size of this database. */
  databaseBytes: number | null;
  /** Free space is low: a warning to show, with what to do. */
  low: boolean;
  warning: string | null;
}

const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

/**
 * Whether free space is low, and the warning to show. It points to keeping
 * less raw data only when that would free space (`retentionHelps` not false):
 * on a site whose saved totals take about as much as its raw rows, it would not.
 */
export function diskWarning(
  freeBytes: number,
  totalBytes: number,
  retentionHelps: boolean | null = null,
): string | null {
  if (freeBytes >= LOW_DISK_BYTES && freeBytes >= totalBytes * LOW_DISK_SHARE) return null;
  return retentionHelps === false
    ? `Low disk space: ${gb(freeBytes)} free of ${gb(totalBytes)}. Raw data keeps growing: free some space or add disk. Keeping less raw data would not help here: its saved totals would take about as much space as the raw rows.`
    : `Low disk space: ${gb(freeBytes)} free of ${gb(totalBytes)}. Raw data keeps growing: free some space, or set how long projects keep raw data (project settings).`;
}

/**
 * Free space on the disk of `path`, and the database's size. Never throws.
 * With `db`, a low-disk warning checks whether keeping less raw data would help.
 */
export async function storageStatus(
  db: Conn["db"] | null,
  path: string,
  stat: (p: string) => Promise<{ bavail: number; blocks: number; bsize: number }> = statfs,
): Promise<StorageStatus> {
  let freeBytes: number | null = null;
  let totalBytes: number | null = null;
  try {
    const s = await stat(path);
    freeBytes = Number(s.bavail) * Number(s.bsize);
    totalBytes = Number(s.blocks) * Number(s.bsize);
  } catch {
    // The folder isn't there yet: no number.
  }
  let databaseBytes: number | null = null;
  try {
    if (db) {
      const [row] = await db.execute<{ n: string }>(
        sql`select pg_database_size(current_database())::text as n`,
      );
      databaseBytes = row ? Number(row.n) : null;
    }
  } catch {
    // No permission to ask: no number.
  }
  let warning: string | null = null;
  if (freeBytes !== null && totalBytes !== null && diskWarning(freeBytes, totalBytes)) {
    let helps: boolean | null = null;
    try {
      helps = db ? await retentionHelps(db) : null;
    } catch {
      // No estimate: the warning names both ways.
    }
    warning = diskWarning(freeBytes, totalBytes, helps);
  }
  return { path, freeBytes, totalBytes, databaseBytes, low: warning !== null, warning };
}
