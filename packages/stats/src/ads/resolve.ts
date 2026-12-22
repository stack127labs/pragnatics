// Turns an ads question into its connectors, date range, group filter and meta, and adds notes to that meta.
import { type SQL, sql } from "drizzle-orm";
import { type Filter, type GroupSet, groupSet, inGroupSet, inGroups } from "../filters.ts";
import { unknownGroupNote } from "../group-note.ts";
import {
  addDays,
  type DateRange,
  delayedRange,
  noEarlierDataNote,
  PRESETS,
  type Preset,
  today as todayIn,
  type WeekStart,
} from "../range.ts";
import type { StatsStores } from "../stats.ts";
import { type RowFacts, rowFacts } from "./catalog-metrics.ts";
import { adConnectors, currencies, type Db, gives, NETWORKS, siteOf, zoneOf } from "./networks.ts";
import {
  ADS_NOTES,
  type AdsConnectorMeta,
  type AdsMeta,
  type AdsQuery,
  PRAGNATICS_RPM_PAGE_NOTE,
  RPM_PAGE_NOTE,
} from "./question.ts";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
/**
 * An ad_daily row with any number (revenue, impressions, clicks or
 * pageviews not 0 or none). A connector's history starts at its first such
 * row; the all-zero rows a network sends before it (Mediavine, for every day
 * before the site joined) are stored but not shown.
 */
const HAS_NUMBER = sql`(coalesce(revenue, 0) <> 0 or coalesce(impressions, 0) <> 0
  or coalesce(clicks, 0) <> 0 or coalesce(pageviews, 0) <> 0)`;
const ids = (list: { id: string }[]) =>
  sql.join(
    list.map((c) => sql`${c.id}::uuid`),
    sql`, `,
  );

/** The connectors, the range and the meta every ads answer carries. */
/**
 * A group filter's test on a page key. With `set` (ad_pages, in Postgres,
 * millions of rows on a large site: each filter's groups, read once, and the
 * table's keys) set-based (inGroupSet). Without (the counting copy for
 * pageviews) the plain group test.
 */
export function groupTest(
  filters: Filter[],
  projectId: string,
  pageKey: SQL,
  groups?: GroupSet[],
): SQL {
  if (!filters.length) return sql`true`;
  return sql.join(
    filters.map((f, i) => {
      const test = groups
        ? inGroupSet(pageKey, groups[i] ?? { ids: [], include: false })
        : inGroups(pageKey, projectId, f.values);
      return f.not ? sql`not ${test}` : test;
    }),
    sql` and `,
  );
}

/** Ads filters: only `group`, `is` or not. */
function checkAdsFilters(filters: Filter[] | undefined): Filter[] {
  return (filters ?? []).map((f) => {
    if (f?.field !== "group")
      throw new Error(`Ad answers can be filtered only by group, not by ${f?.field}`);
    if ((f.op ?? "is") !== "is") throw new Error("Group filters take only is or is not");
    const values = Array.isArray(f.values)
      ? f.values.filter((v): v is string => typeof v === "string" && v.trim() !== "")
      : [];
    if (!values.length) throw new Error("A group filter needs at least one group");
    return { field: "group", op: "is", values, ...(f.not ? { not: true } : {}) };
  });
}

export async function resolve(s: StatsStores, q: AdsQuery, can: { compare?: boolean } = {}) {
  const db = s.db;
  const filters = checkAdsFilters(q.filters);
  const grouped = filters.length > 0;
  const list = await adConnectors(db, q.projectId, q.connector);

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
  const states = await db.execute<{
    id: string;
    first: string | null;
    newest: string | null;
    copied: string | null;
    left: number | null;
    synced: string | null;
    error: string | null;
  }>(sql`
    select c.id,
      -- The first real day: the first row with any number. The network's all-zero
      -- rows before it (Mediavine sends them for every day before the site
      -- joined) are stored but not shown.
      (select min(date)::text from ad_daily where connector_id = c.id and ${HAS_NUMBER}) as first,
      (select max(date)::text from ad_day_state where connector_id = c.id) as newest,
      (select cursor::text from sync_state where connector_id = c.id and stream = 'ads_history') as copied,
      (select (stats->'ads'->>'historyLeft')::int from sync_runs where connector_id = c.id
        and stats->'ads' ? 'historyLeft' order by started_at desc limit 1) as left,
      (select max(finished_at)::text from sync_runs where connector_id = c.id
        and status in ('success', 'partial')) as synced,
      (select error from sync_runs where connector_id = c.id and status <> 'running'
        order by started_at desc limit 1) as error
    from connectors c where c.id in (${ids(list)})`);
  const state = new Map(states.map((r) => [r.id, r]));
  const [project] = await db.execute<{ tz: string; week: WeekStart }>(
    sql`select time_zone as tz, week_start as week from projects where id = ${q.projectId}`,
  );
  const projectZone = project?.tz ?? "UTC";
  // Connectors with only all-zero days (or none) have no data yet.
  const started = states.filter((r): r is typeof r & { first: string } => !!r.first);
  const newests = started.map((r) => r.newest).filter((d): d is string => !!d);
  const firsts = started.map((r) => r.first);
  const newestDay = newests.sort().at(-1) ?? null;
  const firstDay = firsts.sort()[0] ?? null;
  const today = todayIn(projectZone, q.now);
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
    firstDay ?? undefined,
    project?.week ?? 1,
  );
  const empty = (p: DateRange) =>
    !newestDay || !firstDay || p.start > newestDay || addDays(p.end, -1) < firstDay;
  /** The days of a period the networks have data for. */
  const dataDays = (p: DateRange) => {
    if (empty(p) || !newestDay || !firstDay) return 0;
    const lo = Math.max(Date.parse(p.start), Date.parse(firstDay));
    const hi = Math.min(Date.parse(addDays(p.end, -1)), Date.parse(newestDay));
    return Math.round((hi - lo) / 86_400_000) + 1;
  };
  const partial = !!prev && !empty(prev) && !empty(range) && dataDays(prev) !== dataDays(range);
  /**
   * The stored days of from..to that answers count: each connector's days
   * from its first real day on (none for a connector without one). `t`: the
   * table's alias in the query.
   */
  const within = (from: string, to: string, t?: string) => {
    const col = (name: string) => sql.raw(t ? `${t}.${name}` : name);
    return started.length
      ? sql`(${sql.join(
          started.map(
            (c) =>
              sql`(${col("connector_id")} = ${c.id}::uuid and ${col("date")} between ${c.first > from ? c.first : from}::date and ${to}::date)`,
          ),
          sql` or `,
        )})`
      : sql`false`;
  };
  const from = range.start;
  const to = addDays(range.end, -1);
  const [days] = await db.execute<{
    fresh: string[] | null;
    capped: string[] | null;
    partial: string[] | null;
    incomplete: string[] | null;
  }>(sql`
    select array_agg(distinct date::text) filter (where state = 'fresh') as fresh,
      array_agg(distinct date::text) filter (where pages_capped) as capped,
      array_agg(distinct date::text) filter (where pages_partial) as partial,
      array_agg(distinct date::text) filter (where pages_incomplete) as incomplete
    from ad_day_state where ${within(from, to)}`);
  // Per connector with partial page days: how much of the revenue its pages
  // cover, both over the same days: the days whose pages are read.
  const covered = days?.partial?.length
    ? await db.execute<{
        id: string;
        currency: string;
        partial: number;
        pages: string;
        revenue: string;
      }>(sql`
    select s.connector_id as id, d.currency, count(*) filter (where s.pages_partial)::int as partial,
      coalesce(sum((select sum(p.revenue) from ad_pages p
        where p.connector_id = s.connector_id and p.date = s.date)), 0)::text as pages,
      coalesce(sum(d.revenue), 0)::text as revenue
    from ad_day_state s
    join ad_daily d on d.connector_id = s.connector_id and d.date = s.date
    where ${within(from, to, "s")} and s.pages and s.pages_cursor is null
      -- Only connectors with a partial day (the others' groups are left out
      -- by having): their page rows are millions of rows to add up.
      and s.connector_id in (select x.connector_id from ad_day_state x
        where ${within(from, to, "x")} and x.pages and x.pages_cursor is null and x.pages_partial)
    group by s.connector_id, d.currency having bool_or(s.pages_partial)`)
    : [];
  /**
   * The group filter on ad_pages rows (true without one). Qualified: inside
   * the group test's subqueries a bare page_key is the group's own.
   */
  const groups = await Promise.all(filters.map((f) => groupSet(db, q.projectId, f.values)));
  const pagesWhere = groupTest(filters, q.projectId, sql`ad_pages.page_key`, groups);
  /** The rows an answer adds up over from..to: site totals, or with a group filter the group's page rows. */
  const rowsOf = (from: string, to: string) =>
    grouped
      ? { table: "ad_pages" as const, where: sql`${within(from, to)} and ${pagesWhere}` }
      : { table: "ad_daily" as const, where: within(from, to) };
  /** `table`'s rows from..to an answer adds up: ad_daily's, or ad_pages' (the group's, with a group filter). */
  const tableRows = (table: "ad_daily" | "ad_pages", from: string, to: string) =>
    table === "ad_pages" ? sql`${within(from, to)} and ${pagesWhere}` : within(from, to);
  const factsRead = new Map<string, Promise<RowFacts>>();
  /** Those rows' currencies and stored metric keys (rowFacts), read once per answer. */
  const facts = (table: "ad_daily" | "ad_pages", from: string, to: string) => {
    const id = `${table} ${from} ${to}`;
    let read = factsRead.get(id);
    if (!read) {
      read = rowFacts(db, table, tableRows(table, from, to));
      factsRead.set(id, read);
    }
    return read;
  };
  /** The catalog metrics those rows store (rowFacts). */
  const stored = async (table: "ad_daily" | "ad_pages", from: string, to: string) =>
    (await facts(table, from, to)).stored;
  const picked = async (table: "ad_daily" | "ad_pages", from: string, to: string) => {
    const read = await facts(table, from, to);
    return { where: tableRows(table, from, to), stored: read.stored, storedBy: read.storedBy };
  };
  const { currency, currencyOf, all } = currencies(
    list,
    (await facts(rowsOf(from, to).table, from, to)).currencies,
  );
  // RPM counts only revenue of days with network pageviews (shape): which
  // connectors' revenue it leaves out, whole or some days.
  const revenueDays = await db.execute<{ id: string; days: number; without: number }>(sql`
    select connector_id as id, count(*)::int as days,
      count(*) filter (where coalesce(pageviews, 0) <= 0)::int as without
    from ad_daily where ${within(from, to)} and revenue is not null
    group by connector_id`);
  const zones = [...new Set(list.map(zoneOf))];
  const pageviewsTimeZone = zones.length === 1 && zones[0] ? zones[0] : projectZone;
  const connectorsMeta: AdsConnectorMeta[] = list.map((c) => {
    const st = state.get(c.id);
    return {
      id: c.id,
      name: c.name,
      type: c.type,
      network: NETWORKS[c.type]?.title ?? c.type,
      site: siteOf(c),
      currency: currencyOf(c.id),
      timeZone: zoneOf(c),
      firstDay: st?.first ?? null,
      newestDay: st?.newest ?? null,
      firstCopyDone: st?.copied != null,
      lastSyncAt: st?.synced ? new Date(st.synced).toISOString() : null,
      lastError: st?.error ?? null,
    };
  });
  const copying = connectorsMeta.filter((c) => !c.firstCopyDone);

  const said: string[] = [];
  const plain: string[] = [];
  const both = (api: string, people = api) => {
    said.push(api);
    plain.push(people);
  };
  if (empty(range))
    both(
      newestDay && firstDay
        ? `The ad networks have no data for this range (their days run from ${firstDay} to ${newestDay}). Numbers are null, not 0.`
        : "The ad networks have no data yet. Numbers are null, not 0.",
      newestDay && firstDay
        ? `No ad revenue for this range: the days run from ${firstDay} to ${newestDay}.`
        : "No ad revenue yet.",
    );
  else if (!custom && to === newestDay) both(`This range ends at the newest day, ${newestDay}.`);
  if (prev && empty(prev))
    both(
      "The ad networks have no data for the compared period, so previous numbers are null.",
      firstDay && addDays(prev.end, -1) < firstDay
        ? noEarlierDataNote(firstDay)
        : "No ad revenue for the compared period.",
    );
  if (partial && prev) {
    const n = dataDays(range);
    both(
      `Revenue and counts are not compared (previous.partial): this range has data for ${n} day(s), the compared period for ${dataDays(prev)}.`,
      `Revenue isn't compared: this range has data for ${n} ${n === 1 ? "day" : "days"}, the compared period for ${dataDays(prev)}.`,
    );
  }
  if (days?.fresh?.length) {
    const fresh = days.fresh.sort();
    // Many days not final yet (a month not closed): the first and last only.
    const which =
      fresh.length > 7 ? `${fresh.length} days (${fresh[0]} to ${fresh.at(-1)})` : fresh.join(", ");
    both(
      `${which} can still change: networks change revenue until it is final, and Pragnatics reads those days again every day.`,
      `Revenue for ${which} can still change.`,
    );
  }
  if (days?.capped?.length)
    both(
      `On ${days.capped.length} day(s) the page rows reached a row limit (the connector's page limit, or the most rows the network gives for one day), so the smallest pages of those days are missing.`,
      `On ${days.capped.sort().join(", ")} the network listed more pages than Pragnatics could read, so the smallest pages of ${days.capped.length === 1 ? "that day" : "those days"} may be missing.`,
    );
  if (days?.incomplete?.length)
    both(
      `On ${days.incomplete.length} day(s) the network's page list kept changing while Pragnatics read it, so page revenue for those days may be wrong or incomplete: pages may be missing, and a page's row may be over or under (it can come from a read whose rows were taken at different times). Pragnatics reads them again later. Day totals are not affected.`,
      `On ${days.incomplete.sort().join(", ")} the network's page list kept changing while Pragnatics read it, so page revenue for ${days.incomplete.length === 1 ? "that day" : "those days"} may be wrong or incomplete. Pragnatics reads ${days.incomplete.length === 1 ? "it" : "them"} again later.`,
    );
  for (const x of covered) {
    const c = list.find((l) => l.id === x.id);
    if (!c) continue;
    // Per currency: a network that changed currency gets one line for each.
    const cur = x.currency;
    const net = NETWORKS[c.type];
    const pages = money(x.pages, cur);
    const revenue = money(x.revenue, cur);
    both(
      `"${c.name}": on ${x.partial} day(s) the network listed only part of its pages (its page rows add up to less than the day's revenue). On the days in this range whose pages are read, its pages cover ${pages} of ${revenue} revenue. Pragnatics adds no row for the rest. atLeast is true for pages without a row on those days.`,
      `${net?.partialPages ?? `${net?.title ?? c.name} lists only some of its pages on some days`}: on the days whose pages are read, ${grouped ? "the whole site's pages" : "the pages here"} cover ${pages} of ${revenue} revenue.`,
    );
  }
  if (copying.length)
    both(
      `Pragnatics is still copying the history of ${copying.map((c) => `"${c.name}"`).join(", ")}, so older days may be missing: do not read missing days as no revenue.`,
      `Still copying the history of ${copying.map((c) => c.name).join(", ")}: older days may be missing.`,
    );
  if (list.length > 1 && !currency && all.length > 1)
    both(
      `The ad connectors use different currencies (${all.join(", ")}): totals and days are not added up; each connector's numbers are in connectors.`,
      `The ad connectors use different currencies (${all.join(", ")}), so they are shown separately.`,
    );
  const hasRpm = gives(list, "pageviews");
  const leftOut = hasRpm
    ? list.flatMap((c) => {
        const d = revenueDays.find((x) => x.id === c.id);
        if (!d?.without) return [];
        // A whole connector is left out only of a combined RPM.
        if (d.without === d.days)
          return list.length > 1 && currency
            ? [{ api: `"${c.name}" (no network pageviews)`, plain: c.name }]
            : [];
        return [
          {
            api: `"${c.name}" on ${d.without} day(s) without network pageviews`,
            plain: `${c.name} on ${d.without} ${d.without === 1 ? "day" : "days"} without its pageviews`,
          },
        ];
      })
    : [];
  const rpmLeftOut = leftOut.length
    ? {
        api: `rpm counts only the revenue of connectors and days that report network pageviews, so it leaves out the revenue of ${leftOut.map((x) => x.api).join(", ")}. revenue and pragnaticsRpm count all revenue.`,
        plain: `RPM counts only networks and days that report pageviews, so it leaves out the revenue of ${leftOut.map((x) => x.plain).join(", ")}.`,
      }
    : null;
  if (grouped) {
    both(
      ADS_NOTES.group,
      "Filtered by page group: the numbers are the ad networks' page rows of the group's pages, and pageviews are the group's.",
    );
    const unknown = await unknownGroupNote({ db }, q.projectId, filters);
    if (unknown) both(unknown);
  }
  const zoneNote = list.some((c) => zoneOf(c) === null)
    ? `Some networks do not say which time zone their days are in; Pragnatics RPM cuts the site's pageviews in ${pageviewsTimeZone}.`
    : `Pragnatics RPM cuts the site's pageviews in ${pageviewsTimeZone}, the networks' time zone${zones.length > 1 ? "s differ, so the project's is used" : ""}.`;
  const meta: AdsMeta = {
    connectorType: "ads",
    connectors: connectorsMeta,
    currency,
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
    firstDay,
    newestDay,
    freshDays: (days?.fresh ?? []).sort(),
    cappedDays: (days?.capped ?? []).sort(),
    partialDays: (days?.partial ?? []).sort(),
    incompleteDays: (days?.incomplete ?? []).sort(),
    pageviewsTimeZone,
    primary: null,
    copy: { firstCopyDone: copying.length === 0, copying: copying.map((c) => c.name) },
    notes: [
      ADS_NOTES.days,
      ADS_NOTES.revenue,
      ...said,
      ...(hasRpm ? [ADS_NOTES.rpm] : []),
      ...(rpmLeftOut ? [rpmLeftOut.api] : []),
      ADS_NOTES.pragnaticsRpm,
      zoneNote,
      ADS_NOTES.fresh,
      ...(list.length > 1 ? [ADS_NOTES.combined] : []),
      ...[...new Set(list.flatMap((c) => NETWORKS[c.type]?.notes ?? []))],
      ADS_NOTES.untrusted,
    ],
    pageNotes: [
      ...plain,
      hasRpm ? RPM_PAGE_NOTE : PRAGNATICS_RPM_PAGE_NOTE,
      ...(rpmLeftOut ? [rpmLeftOut.plain] : []),
      ...[...new Set(list.flatMap((c) => NETWORKS[c.type]?.pageNotes ?? []))],
    ],
  };
  const limit = Math.min(Math.max(1, Math.floor(q.limit ?? 50)), 1000);
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  return {
    projectId: q.projectId,
    list,
    from,
    to,
    range,
    prev,
    empty,
    within,
    rowsOf,
    facts,
    stored,
    picked,
    filters,
    grouped,
    pagesWhere,
    meta,
    limit,
    offset,
    currency,
  };
}
export type Resolved = Awaited<ReturnType<typeof resolve>>;

/**
 * The connectors' days from..to whose page rows may miss pages: the page row
 * limit was reached, the network listed only part of its pages, or the list
 * kept changing while it was read.
 */
export async function shortPageDays(db: Db, r: Pick<Resolved, "within">, from: string, to: string) {
  return db.execute<{ id: string; date: string }>(sql`
    select connector_id::text as id, date::text as date from ad_day_state
    where ${r.within(from, to)} and (pages_capped or pages_partial or pages_incomplete)`);
}

/** A note before the last one (the untrusted-data note), once. */
export function addNote(r: Pick<Resolved, "meta">, text: string) {
  if (!r.meta.notes.includes(text)) r.meta.notes.splice(-1, 0, text);
}

/** A note for scripts and one for people, each once, before the last note. */
export function both(r: Pick<Resolved, "meta">, api: string, people: string) {
  addNote(r, api);
  if (!r.meta.pageNotes.includes(people)) r.meta.pageNotes.push(people);
}

/** Revenue for a note: "$12.41" in USD, else "12.41 EUR" (two decimals). */
const money = (v: string, currency: string | null) => {
  const n = Number(v).toFixed(2);
  return currency === "USD" ? `$${n}` : currency ? `${n} ${currency}` : n;
};
