// Turns a Bing question into its connector, date range, counted weeks, page filter and meta.

import {
  SEARCH_PAGE_FILTER_NOTE,
  SEARCH_READ_SCOPE,
  type SearchCoverage,
  searchBehind,
  searchCombinedNote,
  searchCommonNewest,
  searchConnectorNote,
  searchConnectorOf,
  searchCoverageNote,
  searchNewestRead,
} from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import {
  FILTER_OPS,
  type Filter,
  type GroupSet,
  groupSet,
  inGroupSet,
  matchValue,
} from "../filters.ts";
import { unknownGroupNote } from "../group-note.ts";
import {
  addDays,
  type DateRange,
  delayedRange,
  noEarlierDataNote,
  type Preset,
  projectWeekStartOf,
} from "../range.ts";
import { BING_NOTES, type BingMeta, type BingQuery, type BingWeeks, type Db } from "./question.ts";
import { coveredWeeks, sameWeekCount, type Weeks } from "./weeks.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A page URL's host, lowercase, www. left out. */
export const HOST = sql.raw(
  "regexp_replace(lower(substring(page from '^[A-Za-z][A-Za-z0-9+.-]*://([^/?#:]+)')), '^www\\.', '')",
);
/** A page in an answer: its page key; in a combined answer its host too (two sites' /about). */
export const pageGroup = (combined: boolean) => (combined ? sql`${HOST}, page_key` : sql`page_key`);

/**
 * The project's Bing connector the answer reads: `connector` (its ID), else
 * the first one added. A project can have several (one per site, sites never
 * overlapping); answers are per connector, never added up.
 */
async function bingConnector(db: Db, projectId: string, wanted?: string) {
  return searchConnectorOf(db, projectId, "bing", wanted);
}

/**
 * Page filters as SQL on bing_pages (or other tables with page and
 * page_key): `is` matches the page key or the URL, the other tests the page
 * key (starts_with by whole path segments). A group filter: the page key is
 * in one of the groups (by ID or exact name). Several values: any of them;
 * several filters: all of them; not: none.
 */
function pageFilter(filters: Filter[], sets: (GroupSet | null)[], col: SQL): SQL {
  const parts = filters.map((f, i) => {
    if (f?.field !== "page" && f?.field !== "group")
      throw new Error(`Bing answers can be filtered only by page or group, not by ${f?.field}`);
    const op = f.op ?? "is";
    if (!FILTER_OPS.includes(op)) throw new Error(`Unknown filter test: ${op}`);
    const values = Array.isArray(f.values)
      ? f.values.filter((v): v is string => typeof v === "string" && v !== "")
      : [];
    if (!values.length) throw new Error(`A ${f.field} filter needs at least one value`);
    if (f.field === "group") {
      if (op !== "is") throw new Error("Group filters take only is or is not");
      // Set-based: the groups' members as one set, joined (inGroupSet).
      const test = inGroupSet(col, sets[i] ?? { ids: [], include: false });
      return f.not ? sql`not ${test}` : test;
    }
    const any = sql.join(
      values.map((v) =>
        op === "is"
          ? sql`(${matchValue(col, op, v, true)} or page = ${v})`
          : matchValue(col, op, v, true),
      ),
      sql` or `,
    );
    return f.not ? sql`not (${any})` : sql`(${any})`;
  });
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

/** The connector, the range, its weeks and the meta every Bing answer carries. */
export async function resolve(
  db: Db,
  q: BingQuery,
  notes: string[],
  can: { compare?: boolean; filters?: boolean; crawl?: boolean; combine?: boolean } = {},
) {
  const { connector, all } = await bingConnector(db, q.projectId, q.connector);
  const combined = Boolean(can.combine) && !q.connector && all.length > 1;
  const used = combined ? all : [connector];
  const ids = sql.join(
    used.map((c) => sql`${c.id}::uuid`),
    sql`, `,
  );
  /** The connectors this answer reads. */
  const own = (alias = "") => sql`${sql.raw(alias)}connector_id in (${ids})`;
  // Crawl answers count from Bing's crawl days (bing_crawl_daily), one day
  // fresher than its site totals.
  const daily = sql.raw(can.crawl ? "bing_crawl_daily" : "bing_daily");
  const newestName = can.crawl ? "Bing's newest crawl day" : "Bing's newest day";
  const daysName = can.crawl ? "Bing's crawl days" : "Bing's days";
  for (const [name, value] of [
    ["from", q.from],
    ["to", q.to],
  ] as const)
    if (value !== undefined && (!DAY.test(value) || Number.isNaN(Date.parse(value))))
      throw new Error(`${name} must be a day like 2026-11-20`);
  if (q.compare !== undefined && !["none", "previous", "year"].includes(q.compare))
    throw new Error('compare must be "none", "previous" or "year"');
  const filters = q.filters ?? [];
  if (filters.length && !can.filters)
    throw new Error("Only bing/totals, bing/pages, bing/crawl/pages and bing/terms take filters");
  /**
   * The filters on a table's rows: `col` is its page key, qualified (inside a
   * group test's subqueries a bare page_key is the group's own). A group
   * filter finds its members among the table's page keys once.
   */
  // Each group filter's groups, read once (set-based group tests).
  const sets = await Promise.all(
    filters.map((f) =>
      f?.field === "group" && Array.isArray(f.values)
        ? groupSet(
            db,
            q.projectId,
            f.values.filter((v): v is string => typeof v === "string" && v !== ""),
          )
        : null,
    ),
  );
  const whereOn = (col: SQL) => pageFilter(filters, sets, col);
  const where = whereOn(sql`bing_pages.page_key`);
  const each = await db.execute<{
    id: string;
    first: string | null;
    day: string | null;
    firstWeek: string | null;
    week: string | null;
    daily: string | null;
    lentDay: string | null;
    lentAt: string | null;
    lentWeek: string | null;
    lentWeekAt: string | null;
    synced: string | null;
    error: string | null;
  }>(sql`
    select c.id::text as id,
      (select min(day)::text from ${daily} where connector_id = c.id) as first,
      (select max(day)::text from ${daily} where connector_id = c.id) as day,
      least((select min(week) from bing_pages where connector_id = c.id),
        (select min(week) from bing_terms where connector_id = c.id))::text
        as "firstWeek",
      greatest((select max(week) from bing_pages where connector_id = c.id),
        (select max(week) from bing_terms where connector_id = c.id))::text as week,
      (select cursor::text from sync_state
        where connector_id = c.id and stream = 'bing_daily') as daily,
      lent.day as "lentDay", lent.at as "lentAt", lent_week.day as "lentWeek",
      lent_week.at as "lentWeekAt",
      (select max(finished_at)::text from sync_runs where connector_id = c.id
        and status in ('success', 'partial')) as synced,
      (select error from sync_runs where connector_id = c.id and status <> 'running'
        order by started_at desc limit 1) as error
    from unnest(array[${ids}]) as c(id)
    left join lateral (select value->>'encoded' as day, value->>'at' as at from sync_window_work
      where connector_id = c.id and scope = ${SEARCH_READ_SCOPE}
        and key = ${can.crawl ? "bing:crawl" : "bing:day"}) lent on true
    left join lateral (select value->>'encoded' as day, value->>'at' as at from sync_window_work
      where connector_id = c.id and scope = ${SEARCH_READ_SCOPE} and key = 'bing:week')
      lent_week on true`);
  const least = (list: (string | null)[]) =>
    list.filter((v): v is string => v !== null).sort()[0] ?? null;
  // Combined: the days and weeks every connector has end at the earliest
  // newest ones read (not the newest with data: Bing gives no row for a day
  // or week without data, and a quiet site would cut every other site's
  // days), leaving out connectors whose daily read is days behind the others'.
  const readDays = searchNewestRead(
    each.map((e) => ({ read: e.day, cursor: e.daily, lent: e.lentDay, lentAt: e.lentAt })),
  );
  const readWeeks = searchNewestRead(
    each.map((e) => ({ read: e.week, cursor: e.daily, lent: e.lentWeek, lentAt: e.lentWeekAt })),
  );
  const behind = searchBehind(each.map((e) => ({ cursor: e.daily })));
  const newest = {
    first: least(each.map((e) => e.first)),
    day: combined ? searchCommonNewest(readDays, behind) : (each[0]?.day ?? null),
    firstWeek: least(each.map((e) => e.firstWeek)),
    week: combined ? searchCommonNewest(readWeeks, behind) : (each[0]?.week ?? null),
    synced: least(each.map((e) => e.synced)),
    error: each.map((e) => e.error).find((e) => e !== null) ?? null,
  };
  const coverage: SearchCoverage[] = used.map((c) => {
    const i = each.findIndex((x) => x.id === c.id);
    const first = each[i]?.first ?? null;
    return {
      ...c,
      firstDay: first,
      newestDay: first === null ? null : (readDays[i] ?? null),
      ...(behind[i] ? { behind: true as const } : {}),
    };
  });
  const newestDay = newest.day;
  const newestWeek = newest.week;
  const firstDay = newest.first ?? undefined;
  const today = (q.now ?? new Date()).toISOString().slice(0, 10);
  const custom = q.from !== undefined || q.to !== undefined || q.range === undefined;
  let input: Preset | { from: string; to: string };
  if (custom) {
    const to = q.to ?? newestDay ?? today;
    const from = q.from ?? addDays(to, -83);
    if (from > to) throw new Error("from is after to");
    input = { from, to };
  } else input = q.range as Preset;
  const { range, prev } = delayedRange(
    input,
    can.compare ? (q.compare ?? "none") : "none",
    newestDay,
    today,
    firstDay,
    await projectWeekStartOf(db, q.projectId),
  );
  const empty = (p: DateRange) =>
    !newestDay || p.start > newestDay || (!!firstDay && addDays(p.end, -1) < firstDay);
  /** The days of a period Bing has data for. */
  const dataDays = (p: DateRange) => {
    if (empty(p) || !newestDay) return 0;
    const lo = Date.parse(firstDay && firstDay > p.start ? firstDay : p.start);
    const hi = Math.min(Date.parse(addDays(p.end, -1)), Date.parse(newestDay));
    return Math.round((hi - lo) / 86_400_000) + 1;
  };
  const weeks = coveredWeeks(range, newestWeek, newest.firstWeek);
  const prevWeeks = prev
    ? sameWeekCount(
        coveredWeeks(prev, newestWeek, newest.firstWeek),
        weeks,
        range.start,
        prev.start,
      )
    : null;
  const last = addDays(range.end, -1);
  // Combined: no day after the common newest day is read (only some connectors have it).
  const readTo = combined && newestDay && newestDay < last ? newestDay : last;
  const said: string[] = [];
  if (empty(range))
    said.push(
      newestDay
        ? `Bing has no data for this range (its ${can.crawl ? "crawl days" : "days"} run from ${firstDay} to ${newestDay}). Numbers are null, not 0.`
        : "Bing has no data yet. Numbers are null, not 0.",
    );
  else if (!custom && last === newestDay)
    said.push(`This range ends at ${newestName}, ${newestDay}.`);
  else if (newestDay && last > newestDay)
    said.push(`${newestName} is ${newestDay}: later days in this range have no data yet.`);
  if (!empty(range) && firstDay && range.start < firstDay)
    said.push(`${daysName} start on ${firstDay}: this range has data only from then.`);
  if (prev && empty(prev))
    said.push(
      firstDay && addDays(prev.end, -1) < firstDay
        ? `${noEarlierDataNote(firstDay)} Bing has no data for the compared period, so previous numbers are null.`
        : "Bing has no data for the compared period, so previous numbers are null.",
    );
  else if (prev && firstDay && prev.start < firstDay)
    said.push(`${daysName} start on ${firstDay}: the compared period has data only from then.`);
  if (filters.some((f) => f.field === "group")) said.push(BING_NOTES.groupFilter);
  const unknownGroups = await unknownGroupNote({ db }, q.projectId, filters);
  if (unknownGroups) said.push(unknownGroups);
  const out = ({ first: _f, last: _l, ...w }: Weeks): BingWeeks => w;
  if (combined) {
    const spread = searchCoverageNote("bing", coverage, newestDay);
    if (spread) said.unshift(spread);
    said.unshift(searchCombinedNote("bing", all));
    if (filters.length) said.push(SEARCH_PAGE_FILTER_NOTE);
  } else {
    const several = searchConnectorNote("bing", connector, all, can.combine);
    if (several) said.unshift(several);
  }
  const meta: BingMeta = {
    connectorType: "bing",
    connector,
    connectors: all,
    combined,
    ...(combined ? { coverage } : {}),
    from: range.start,
    to: last,
    preset: custom ? null : (q.range as Preset),
    range: { ...range, noData: empty(range), days: dataDays(range) },
    weeks: out(weeks),
    ...(prev && prevWeeks
      ? {
          previous: {
            ...prev,
            noData: empty(prev),
            days: dataDays(prev),
            ...(!empty(prev) && !empty(range) && dataDays(prev) !== dataDays(range)
              ? { partial: true as const }
              : {}),
            weeks: out(prevWeeks),
          },
        }
      : {}),
    firstDay: firstDay ?? null,
    newestDay,
    newestWeek,
    lastSyncAt: newest.synced ? new Date(newest.synced).toISOString() : null,
    lastError: newest.error,
    notes: [...said, ...notes, BING_NOTES.untrusted],
  };
  const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 50)), 1000);
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  return {
    connector,
    combined,
    own,
    from: range.start,
    /** The last day read: the range's, or in a combined answer the common newest day. */
    to: readTo,
    range,
    prev,
    weeks,
    prevWeeks,
    empty,
    where,
    whereOn,
    filtered: filters.length > 0,
    named: namedPages(filters),
    meta,
    limit,
    offset,
  };
}

/**
 * The pages a filter names one by one: the values of `is` filters without
 * `not`. Each must be in every counted week's top 100 for exact totals.
 */
function namedPages(filters: Filter[]) {
  return [
    ...new Set(
      filters
        .filter((f) => f.field === "page" && (f.op ?? "is") === "is" && !f.not)
        .flatMap((f) => f.values.filter((v) => typeof v === "string" && v !== "")),
    ),
  ];
}

/**
 * The days a range covers on Bing's search days and the weeks counted in it,
 * as bing/totals resolves them (every Bing connector of the project): presets
 * end at Bing's newest day, "All time" starts at its first, and the weeks end
 * at the newest week every connector has read. So weekly top pages counted
 * over the range (the Crawling and index page's "in results") read the weeks
 * Bing's own pages read.
 */
export async function bingSearchRange(
  db: Db,
  q: Pick<BingQuery, "projectId" | "range" | "from" | "to" | "now">,
): Promise<{ range: DateRange; weeks: Weeks }> {
  const r = await resolve(db, q, [], { combine: true });
  return { range: r.range, weeks: r.weeks };
}
