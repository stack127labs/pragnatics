// Turns a Search Console question into its connector, date range, filters and meta, with the SQL that applies the filters.
import {
  SEARCH_PAGE_FILTER_NOTE,
  SEARCH_READ_SCOPE,
  type SearchCoverage,
  type schema,
  searchBehind,
  searchCombinedNote,
  searchCommonNewest,
  searchConnectorNote,
  searchConnectorOf,
  searchCoverageNote,
  searchNewestRead,
} from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { groupSet, inGroupSet, matchValue } from "../filters.ts";
import { unknownGroupNote } from "../group-note.ts";
import {
  addDays,
  type DateRange,
  delayedRange,
  noEarlierDataNote,
  PRESETS,
  type Preset,
  projectWeekStartOf,
  today as todayIn,
} from "../range.ts";
import {
  checkGscFilters,
  DIMENSION,
  type Dimension,
  type GscFilterField,
} from "./filter-fields.ts";
import {
  type Db,
  GSC_NOTES,
  GSC_PAGE_NOTES,
  GSC_SEARCH_TYPES,
  type GscMeta,
  type GscQuery,
} from "./question.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PACIFIC = "America/Los_Angeles";
export const later = (a: string, b: string) => (a > b ? a : b);
export const earlier = (a: string, b: string) => (a < b ? a : b);

/**
 * The project's Search Console connector the answer reads: `connector` (its
 * ID), else the first one added. A project can have several (one per site,
 * properties never overlapping); answers are per connector, never added up.
 */
async function gscConnector(db: Db, projectId: string, wanted?: string) {
  return searchConnectorOf(db, projectId, "gsc", wanted);
}

/**
 * Filters as SQL on the filtered field's table. Page: `is` matches the page
 * key or the URL, the other tests the page key (starts_with by whole path
 * segments). Group: the page key is in one of the groups (by ID or exact
 * name, as website analytics filters match it). Several values: any of
 * them; several filters: all; not: none.
 */
export function filterSql(
  r: Pick<Resolved, "filters" | "groupSets" | "where">,
  table: string,
): SQL {
  const parts = r.filters.map((f, i) => {
    const op = f.op ?? "is";
    const test =
      f.field === "group"
        ? // Set-based (a large site has millions of rows): the groups' listed
          // pages are one set, joined, and their path rules are tested on the
          // row's key (inGroupSet). Qualified: inside the group test's
          // subqueries a bare page_key is the group's own.
          inGroupSet(sql.raw(`${table}.page_key`), r.groupSets[i] ?? { ids: [], include: false })
        : f.field === "page"
          ? sql`(${sql.join(
              f.values.map((v) =>
                op === "is"
                  ? sql`(${matchValue(sql`page_key`, op, v, true)} or page = ${v})`
                  : matchValue(sql`page_key`, op, v, true),
              ),
              sql` or `,
            )})`
          : sql`${sql.raw(f.field)} in (${sql.join(
              f.values.map((v) => sql`${v}`),
              sql`, `,
            )})`;
    return f.not ? sql`not ${test}` : test;
  });
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

export const TABLES: Record<Dimension, string> = {
  page: "gsc_pages",
  country: "gsc_countries",
  device: "gsc_devices",
};

interface Can {
  compare?: boolean;
  /** The answer adds up every connector when none is sent (search numbers). */
  combine?: boolean;
  /** The fields this answer can be filtered by. */
  filters?: readonly GscFilterField[];
  /** The answer's name in filter errors: "Pages", "Countries". */
  what?: string;
}

/**
 * A day Google is still processing and has given no impressions for yet:
 * its numbers haven't arrived, so it is not a day with data (not a day of
 * 0). Search Console's newest day is the newest day before it.
 */
const waitingDay = (connector: SQL, date: SQL, type: schema.GscSearchType) => sql`exists (
  select 1 from gsc_day_state w left join gsc_daily wd on wd.connector_id = w.connector_id
    and wd.search_type = w.search_type and wd.date = w.date
  where w.connector_id = ${connector} and w.search_type = ${type} and w.date = ${date}
    and w.state = 'fresh' and coalesce(wd.impressions, 0) = 0)`;

/** The connector, the range and the meta every Search Console answer carries. */
export async function resolve(db: Db, q: GscQuery, notes: string[], can: Can = {}) {
  const { connector, all } = await gscConnector(db, q.projectId, q.connector);
  const type = (q.type ?? "web") as schema.GscSearchType;
  if (!GSC_SEARCH_TYPES.includes(type))
    throw new Error(`type must be one of ${GSC_SEARCH_TYPES.join(", ")}`);
  for (const [name, value] of [
    ["from", q.from],
    ["to", q.to],
  ] as const)
    if (value !== undefined && (!DAY.test(value) || Number.isNaN(Date.parse(value))))
      throw new Error(`${name} must be a day like 2026-11-20`);
  if (q.compare !== undefined && !["none", "previous", "year"].includes(q.compare))
    throw new Error('compare must be "none", "previous" or "year"');
  if (q.range !== undefined && !PRESETS.includes(q.range))
    throw new Error(`Unknown time range: ${q.range}`);
  const filters = checkGscFilters(
    q.filters ?? [],
    type,
    can.filters ?? [],
    can.what ?? "These answers",
  );
  const combined = Boolean(can.combine) && !q.connector && all.length > 1;
  const used = combined ? all : [connector];
  const ids = sql.join(
    used.map((c) => sql`${c.id}::uuid`),
    sql`, `,
  );
  /** The connectors this answer reads. */
  const own = (alias = "") => sql`${sql.raw(alias)}connector_id in (${ids})`;
  const each = await db.execute<{
    id: string;
    first: string | null;
    newest: string | null;
    read: string | null;
    daily: string | null;
    lent: string | null;
    lentAt: string | null;
    final: string | null;
    copied: string | null;
    left: number | null;
    synced: string | null;
    error: string | null;
  }>(sql`
    select c.id::text as id,
      (select min(date)::text from gsc_daily
        where connector_id = c.id and search_type = ${type}) as first,
      (select max(d.date)::text from gsc_daily d
        where d.connector_id = c.id and d.search_type = ${type}
          and not ${waitingDay(sql`d.connector_id`, sql`d.date`, type)}) as newest,
      (select max(s.date)::text from gsc_day_state s
        where s.connector_id = c.id and s.search_type = ${type}
          and not ${waitingDay(sql`s.connector_id`, sql`s.date`, type)}) as read,
      (select cursor::text from sync_state
        where connector_id = c.id and stream = 'gsc_daily') as daily,
      lent.day as lent, lent.at as "lentAt",
      (select max(date)::text from gsc_day_state
        where connector_id = c.id and search_type = ${type} and state = 'final') as final,
      (select cursor::text from sync_state
        where connector_id = c.id and stream = 'gsc_history') as copied,
      (select (stats->'gsc'->>'historyLeft')::int from sync_runs
        where connector_id = c.id and stats->'gsc' ? 'historyLeft'
        order by started_at desc limit 1) as left,
      (select max(finished_at)::text from sync_runs where connector_id = c.id
        and status in ('success', 'partial')) as synced,
      (select error from sync_runs where connector_id = c.id and status <> 'running'
        order by started_at desc limit 1) as error
    from unnest(array[${ids}]) as c(id)
    left join lateral (select value->>'encoded' as day, value->>'at' as at from sync_window_work
      where connector_id = c.id and scope = ${SEARCH_READ_SCOPE} and key = ${`gsc:${type}`})
      lent on true`);
  const [typeRow] = await db.execute<{ types: string[] | null }>(sql`
    select array_agg(search_type) as types from (select search_type from gsc_daily
      where ${own()} group by search_type having sum(impressions) > 0) t`);
  const known = <T>(list: (T | null)[]) => list.filter((v): v is T => v !== null);
  const least = (list: (string | null)[]) => known(list).sort()[0] ?? null;
  const most = (list: (string | null)[]) => known(list).sort().at(-1) ?? null;
  // Combined: the days every connector has end at the earliest newest day
  // read (not the newest day with data: a quiet site has no rows for days
  // without impressions, and would cut every other site's days), leaving
  // out connectors whose daily read is days behind the others'.
  const reads = each.map((e) => ({
    read: most([e.newest, e.read]),
    cursor: e.daily,
    lent: e.lent,
    lentAt: e.lentAt,
  }));
  const read = searchNewestRead(reads);
  const behind = searchBehind(reads);
  const state = {
    first: least(each.map((e) => e.first)),
    newest: combined ? searchCommonNewest(read, behind) : (each[0]?.newest ?? null),
    final: least(each.map((e) => e.final)),
    types: typeRow?.types ?? null,
    copied: each.every((e) => e.copied !== null) ? least(each.map((e) => e.copied)) : null,
    left: each.some((e) => e.left !== null)
      ? each.reduce((n, e) => n + (e.copied === null ? (e.left ?? 0) : 0), 0)
      : null,
    synced: least(each.map((e) => e.synced)),
    error: known(each.map((e) => e.error))[0] ?? null,
  };
  const coverage: SearchCoverage[] = used.map((c) => {
    const i = each.findIndex((x) => x.id === c.id);
    const first = each[i]?.first ?? null;
    return {
      ...c,
      firstDay: first,
      newestDay: first === null ? null : (read[i] ?? null),
      ...(behind[i] ? { behind: true as const } : {}),
    };
  });
  const newestDay = state.newest;
  const firstDay = state.first ?? undefined;
  const today = todayIn(PACIFIC, q.now);
  const custom = q.from !== undefined || q.to !== undefined || q.range === undefined;
  let input: Preset | { from: string; to: string };
  if (custom) {
    const to = q.to ?? newestDay ?? today;
    const from = q.from ?? addDays(to, -27);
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
  /** The days of a period Search Console has data for. */
  const dataDays = (p: DateRange) =>
    empty(p) || !newestDay
      ? 0
      : Math.round(
          (Date.parse(earlier(addDays(p.end, -1), newestDay)) -
            Date.parse(firstDay ? later(p.start, firstDay) : p.start)) /
            86_400_000,
        ) + 1;
  const partial = !!prev && !empty(prev) && !empty(range) && dataDays(prev) !== dataDays(range);
  const from = range.start;
  const to = addDays(range.end, -1);
  // Combined: no day after the common newest day is read (only some connectors have it).
  const readTo = combined && newestDay ? earlier(to, newestDay) : to;
  const [days] = await db.execute<{ fresh: string[] | null; capped: string[] | null }>(sql`
    select array_agg(distinct date::text) filter (where state = 'fresh') as fresh,
      array_agg(distinct date::text) filter (where cardinality(row_cap) > 0) as capped
    from gsc_day_state
    where ${own()} and search_type = ${type} and date between ${from} and ${to}`);
  const freshDays = (days?.fresh ?? []).sort();
  const rowCapDays = (days?.capped ?? []).sort();
  const firstCopyDone = state.copied != null;
  // Notes about this range, for scripts and AI apps (said) and for people (plain).
  const said: string[] = [];
  const plain: string[] = [];
  const both = (api: string, people = api) => {
    said.push(api);
    plain.push(people);
  };
  if (empty(range))
    both(
      newestDay
        ? `Search Console has no data for this range (its days run from ${firstDay} to ${newestDay}). Numbers are null, not 0.`
        : "Search Console has no data yet. Numbers are null, not 0.",
      newestDay
        ? `Search Console has no data for this range: its days run from ${firstDay} to ${newestDay}.`
        : "Search Console has no data yet.",
    );
  else if (!custom && to === newestDay)
    both(`This range ends at Search Console's newest day, ${newestDay}.`);
  else if (newestDay && to > newestDay)
    both(`Search Console's newest day is ${newestDay}: later days in this range have no data yet.`);
  if (!empty(range) && firstDay && from < firstDay)
    both(`Search Console's days start on ${firstDay}: this range has data only from then.`);
  if (prev && empty(prev))
    both(
      "Search Console has no data for the compared period, so previous numbers are null.",
      firstDay && addDays(prev.end, -1) < firstDay
        ? noEarlierDataNote(firstDay)
        : "Search Console has no data for the compared period.",
    );
  else if (prev && firstDay && prev.start < firstDay && !partial)
    both(
      `Search Console's days start on ${firstDay}: the compared period has data only from then.`,
    );
  if (partial && prev) {
    const n = dataDays(range);
    const why =
      firstDay && prev.start < firstDay ? `Search Console's days start on ${firstDay}, so ` : "";
    const days = `this range has data for ${n} day${n === 1 ? "" : "s"}, the compared period for ${dataDays(prev)}.`;
    const what = `${why ? `${why}clicks` : "Clicks"} and impressions`;
    both(
      `${what} are not compared (previous.partial): ${days}`,
      `${what} aren't compared: ${days}`,
    );
  }
  if (combined) {
    both(searchCombinedNote("gsc", all));
    const spread = searchCoverageNote("gsc", coverage, newestDay);
    if (spread) both(spread);
    if (filters.some((f) => DIMENSION[f.field as GscFilterField] === "page"))
      both(SEARCH_PAGE_FILTER_NOTE);
  } else {
    const several = searchConnectorNote("gsc", connector, all, can.combine);
    if (several) both(several);
  }
  if (freshDays.length)
    both(
      `Google is still processing ${freshDays.join(", ")}: those numbers may change. Pragnatics reads them again until they are final.`,
      `Google is still processing ${freshDays.join(", ")}: its numbers may still change.`,
    );
  if (rowCapDays.length)
    both(
      `On ${rowCapDays.length} day(s) Google's row limit was reached, so the rarest queries or pages of those days are missing.`,
    );
  if (!firstCopyDone)
    both(
      `Pragnatics is still copying Search Console's last 16 months${state?.left ? ` (${state.left} days left)` : ""}, so older days may be missing: do not read missing days as no search traffic.`,
      `Pragnatics is still copying Search Console's last 16 months${state?.left ? ` (${state.left} days left)` : ""}, so older days may be missing.`,
    );
  if (filters.some((f) => f.field === "group")) said.push(GSC_NOTES.groupFilter);
  const unknownGroups = await unknownGroupNote({ db }, q.projectId, filters);
  if (unknownGroups) said.push(unknownGroups);
  const types = GSC_SEARCH_TYPES.filter((t) => state.types?.includes(t));
  const meta: GscMeta = {
    connectorType: "gsc",
    connector,
    connectors: all,
    combined,
    ...(combined ? { coverage } : {}),
    searchType: type,
    types,
    from,
    to,
    preset: custom ? null : (q.range as Preset),
    range: { ...range, noData: empty(range), days: dataDays(range) },
    ...(prev
      ? {
          previous: {
            ...prev,
            noData: empty(prev),
            days: dataDays(prev),
            ...(partial ? { partial: true as const } : {}),
          },
        }
      : {}),
    firstDay: firstDay ?? null,
    newestDay,
    newestFinalDay: state.final,
    freshDays,
    rowCapDays,
    filters,
    copy: { firstCopyDone, daysLeft: firstCopyDone ? 0 : state.left },
    lastSyncAt: state.synced ? new Date(state.synced).toISOString() : null,
    lastError: state.error,
    notes: [GSC_NOTES.pacific, ...said, ...notes, GSC_NOTES.untrusted],
    pageNotes: [...plain, GSC_PAGE_NOTES.pacific],
  };
  const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 50)), 1000);
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  const where = (alias = "") => sql`${own(alias)} and ${sql.raw(alias)}search_type = ${type}`;
  const first = filters[0]?.field as GscFilterField | undefined;
  /** The filtered dimension (a group filter is the page dimension), or null. */
  const field: Dimension | null = first ? DIMENSION[first] : null;
  // Each group filter's groups, read once (set-based group tests, filterSql).
  const groupSets = await Promise.all(
    filters.map((f) => (f.field === "group" ? groupSet(db, q.projectId, f.values) : null)),
  );
  return {
    projectId: q.projectId,
    connector,
    combined,
    type,
    groupSets,
    from,
    /** The last day read: the range's, or in a combined answer the common newest day. */
    to: readTo,
    range,
    prev,
    empty,
    firstDay: firstDay ?? null,
    newestDay,
    freshDays,
    filters,
    field,
    meta,
    limit,
    offset,
    where,
  };
}
export type Resolved = Awaited<ReturnType<typeof resolve>>;

/** A page given as a URL or a Pragnatics page key (/blog). */
export const pageMatch = (page: string) => sql`(page = ${page} or page_key = ${page})`;

export const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);
