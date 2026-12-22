// Works out a group's pages from its listed pages and rules in the counting copy, and how each page got in.

import { CountingCopyNotReady, type ExtraTable } from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import {
  type AnalyticsConnectorRow,
  isIncludeRule,
  ruleMatches,
  ruleMatchSql,
  ruleTest,
} from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { OTHER_PAGE_KEY } from "../filters.ts";
import type { StatsStores } from "../stats.ts";
import { holdsSearch, lowerText, textKey } from "../top-order.ts";
import type { ReadDb } from "./lookup.ts";

/** A page in a group: how it got in (`manual`… or `rule: starts_with /blog`). */
export interface GroupPage {
  page: string;
  how: string[];
  /** In the last 30 days, from the counted connector; null without one. */
  pageviews?: number | null;
}

const ruleHow = (r: { kind: string; value: string }) => `rule: ${r.kind} ${r.value}`;

/** The ways a page got in, as shown: its ways sorted, exclude rules last. */
function howOf(ways: string[]) {
  const out = ways.filter((w) => w.startsWith("rule: exclude_")).sort();
  const kept = ways.filter((w) => !w.startsWith("rule: exclude_")).sort();
  return [...kept, ...out];
}

/**
 * How a page with traffic got into a group, from its listed ways and the
 * group's rules, as members counts it: null when the group doesn't take it
 * (neither listed nor matched by an include rule, or matched by an exclude rule).
 */
export function seenHow(
  listed: string[] | undefined,
  rules: { kind: string; value: string }[],
  key: string,
): string[] | null {
  const matching = rules.filter((r) => ruleMatches(r, key));
  if (!listed && !matching.some((r) => ruleTest(r.kind)?.exclude === false)) return null;
  const ways = [...new Set([...(listed ?? []), ...matching.map(ruleHow)])];
  return ways.some((w) => w.startsWith("rule: exclude_")) ? null : howOf(ways);
}

const LISTED_COLUMNS = { page_key: "VARCHAR", way: "VARCHAR" } as const;

/**
 * Listed pages (`select page_key, way`, Postgres) for the counting copy: each
 * way's page keys as one value joined by line breaks (groupTables does the
 * same), so 500,000 listed pages never become 500,000 rows here.
 */
export async function listedTable(db: ReadDb, rows: SQL): Promise<ExtraTable> {
  const joined = await db.execute<{ way: string; page_key: string; breaks: number }>(sql`
    select way, string_agg(page_key, E'\n') as page_key,
      count(*) filter (where strpos(page_key, E'\n') > 0)::int as breaks
    from (select distinct page_key, way from (${rows}) r) l group by way`);
  if (!joined.some((j) => j.breaks > 0))
    return {
      columns: LISTED_COLUMNS,
      rows: joined.map(({ way, page_key }) => ({ way, page_key })),
      split: "page_key",
    };
  const all = await db.execute<{ way: string; page_key: string }>(sql`
    select distinct page_key, way from (${rows}) r`);
  return { columns: LISTED_COLUMNS, rows: all };
}

/** A saved group's listed pages, for the counting copy (listedTable). */
export const savedListed = (db: ReadDb, groupId: string) =>
  listedTable(
    db,
    sql`select page_key, source as way from page_group_pages where group_id = ${groupId}`,
  );

/** A group's pages, counted and paged in the counting copy. */
interface Members {
  /** Pages the group takes that match the ask's source and search. */
  total: number;
  /** Those pages, sorted by page key and paged. */
  pages: { page: string; how: string[] }[];
  /** Pages exclude rules remove: how many, and the first few by page key. */
  excluded: { count: number; sample: { page: string; how: string[] }[] };
}

/**
 * The CTEs every count of a group's pages starts with (members, groupHealth):
 * `member` holds each page the group's listed pages or include rules take,
 * with its ways (`ways`), whether a way keeps it (`kept`) and whether an
 * exclude rule removes it (`removed`). Run with memberTables.
 */
export function memberCtes(
  rules: { kind: string; value: string }[],
  from: AnalyticsConnectorRow | null,
): SQL {
  const hideBots = filtersBots(from);
  const seen =
    from && rules.some((r) => ruleTest(r.kind)?.exclude === false)
      ? sql`select distinct page_key from pageviews${hideBots ? sql` where not coalesce(is_bot, false)` : sql``}
        union select distinct page_key from totals_breakdowns where kind in ('page', 'page_month') and page_key is not null and page_key <> ${OTHER_PAGE_KEY}`
      : sql`select null::varchar as page_key where false`;
  return sql`
    with listed as (select distinct page_key, way from group_listed),
    seen as (${seen}),
    inc as (select distinct s.page_key from seen s join group_rules r
      on ${isIncludeRule("r")} and ${ruleMatchSql(sql.raw("s.page_key"), "r")}),
    ways as (
      select page_key, way from listed
      union
      select k.page_key, 'rule: ' || r.kind || ' ' || r.value as way
      from (select page_key from listed union select page_key from inc) k
      join group_rules r on ${ruleMatchSql(sql.raw("k.page_key"), "r")}),
    member as materialized (
      select page_key, list(way) as ways,
        bool_or(not starts_with(way, 'rule: exclude_')) as kept,
        bool_or(starts_with(way, 'rule: exclude_')) as removed
      from ways group by page_key)`;
}

/** The tables memberCtes reads: the listed pages and the rules that test page keys. */
export const memberTables = (listed: ExtraTable, rules: { kind: string; value: string }[]) =>
  ({
    group_listed: listed,
    group_rules: { columns: { kind: "VARCHAR", value: "VARCHAR" }, rows: rules },
  }) as const;

/**
 * Every page a group takes, with how each got in, and the pages its exclude
 * rules remove (with the rule that removed them): counted, filtered, sorted
 * and paged in the counting copy, so only the shown pages are read. Rule-
 * matched pages are those with traffic, from the connector's counting copy
 * (pageviews and stored pages); listed pages are always there. Matching is
 * the shared definition (@pragnatics/db page-groups.ts). Pages sort by page key in
 * JavaScript's order (textKey), as they always have.
 */
async function members(
  s: Pick<StatsStores, "analytics">,
  listed: ExtraTable,
  allRules: { kind: string; value: string }[],
  from: AnalyticsConnectorRow | null,
  ask: {
    limit: number;
    offset: number;
    source?: string | null;
    search?: string;
    /** Only pages with no pageview in these days (needs `from`): viewedPagesSql. */
    noViews?: SQL;
  },
): Promise<Members> {
  const rules = allRules.filter((r) => ruleTest(r.kind));
  const keep = [
    ...(ask.source ? [sql`list_contains(ways, ${ask.source})`] : []),
    ...(ask.search ? [holdsSearch(lowerText(sql.raw("page_key")), ask.search)] : []),
    ...(ask.noViews && from ? [sql`page_key not in (select page_key from viewed)`] : []),
  ];
  const sortKey = textKey(sql.raw("page_key"));
  const query = sql`
    ${memberCtes(rules, from)},
    ${ask.noViews && from ? sql`viewed as materialized (${ask.noViews}),` : sql``}
    shown as materialized (
      select page_key, ways from member where kept and not removed
      ${keep.length ? sql`and ${sql.join(keep, sql` and `)}` : sql``}),
    excluded as materialized (select page_key, ways from member where kept and removed)
    select 'total' as part, null::varchar as page_key, null::varchar as ways,
      (select count(*) from shown) as n
    union all
    select 'excluded', null, null, (select count(*) from excluded)
    union all
    select * from (select 'page', page_key, to_json(ways)::varchar, 0 from shown
      order by ${sortKey} limit ${ask.limit} offset ${ask.offset})
    union all
    select * from (select 'example', page_key, to_json(ways)::varchar, 0 from excluded
      order by ${sortKey} limit ${EXCLUDED_EXAMPLES})`;
  const tables = memberTables(listed, rules);
  const rows = await (from
    ? s.analytics.query<MemberRow>(from.id, query, { tables })
    : s.analytics.queryTables<MemberRow>(query, tables));
  const count = (part: string) => Number(rows.find((r) => r.part === part)?.n ?? 0);
  const list = (part: string) =>
    sortRows(
      rows
        .filter((r) => r.part === part)
        .map((r) => ({ page: r.page_key as string, how: howOf(JSON.parse(r.ways as string)) })),
    );
  return {
    total: count("total"),
    pages: list("page"),
    excluded: { count: count("excluded"), sample: list("example") },
  };
}

type MemberRow = { part: string; page_key: string | null; ways: string | null; n: number };

/** Rows by page key, in JavaScript's order. */
const sortRows = <T extends { page: string }>(rows: T[]) =>
  rows.sort((a, b) => (a.page < b.page ? -1 : a.page > b.page ? 1 : 0));

/**
 * members, or, while the connector's counting copy is still being built,
 * the listed pages only, with no connector to count in and a note saying why.
 */
export async function membersOrListed(
  s: Pick<StatsStores, "analytics">,
  listed: ExtraTable,
  rules: { kind: string; value: string }[],
  from: AnalyticsConnectorRow | null,
  ask: Parameters<typeof members>[4],
) {
  try {
    // Fails at once while the copy is being built, even with no rules to match.
    return { ...(await members(s, listed, rules, from, ask)), from, note: null };
  } catch (error) {
    if (!(error instanceof CountingCopyNotReady)) throw error;
    return { ...(await members(s, listed, rules, null, ask)), from: null, note: error.message };
  }
}

/** The saved group's rules. */
export const savedRules = (db: ReadDb, groupId: string) =>
  db.execute<{ kind: string; value: string }>(sql`
    select distinct kind, value from page_group_rules where group_id = ${groupId} order by kind, value`);

/** At most this many excluded pages are shown. */
const EXCLUDED_EXAMPLES = 20;
