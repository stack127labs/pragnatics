// Filters: every question takes any number of them. Different filters must
// all match; several values in one filter mean any of them; `not` inverts it.
// The SQL here runs on the counting copy (DuckDB, packages/analytics).

import { canonicalPath } from "@pragnatics/core";
import {
  type Database,
  EXCLUDE_RULE_KINDS,
  groupMembersSql,
  groupRefSql,
  INCLUDE_RULE_KINDS,
  inGroupSql,
  ruleValueMatchSql,
} from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";

export const PAGE_FIELDS = ["page", "title", "hostname", "group"] as const;
export const VISIT_FIELDS = [
  "entry_page",
  "exit_page",
  "channel",
  "referrer",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
] as const;
export const VISITOR_FIELDS = [
  "country",
  "region",
  "city",
  "device",
  "browser",
  "os",
  "screen",
  "language",
] as const;
export const EVENT_FIELDS = ["event", "property"] as const;
export const FILTER_FIELDS = [
  ...PAGE_FIELDS,
  ...VISIT_FIELDS,
  ...VISITOR_FIELDS,
  ...EVENT_FIELDS,
] as const;
export type FilterField = (typeof FILTER_FIELDS)[number];
export const FILTER_OPS = ["is", "starts_with", "ends_with", "contains"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

export interface Filter {
  field: FilterField;
  /** Default `is`. Page groups support only `is`. */
  op?: FilterOp;
  values: string[];
  /** Everything except the matches. */
  not?: boolean;
  /** The property name, for `property` filters. */
  key?: string;
}

/** Fields whose values are page keys: `starts_with` matches whole path segments. */
const PATH_FIELDS = new Set<FilterField>(["page", "entry_page", "exit_page"]);

/** Where the rows being counted come from: pageviews (`p`) or events (`e`). */
export type RowKind = "pageview" | "event";

export interface FilterContext {
  projectId: string;
  /** The connector's hostnames, lowercased without `www.`, for self-referrals. */
  hosts: string[];
  /** Rows of a time column inside the asked range or the compared one. */
  inRanges: (col: string) => SQL;
  /** Which of the two periods a time is in. */
  period: (col: string) => SQL;
  /** Optional bot exclusion condition on an alias (`e2` in eventExists). */
  notBot?: (alias: string) => SQL;
}

const RAW_COLUMNS: Record<string, string> = {
  entry_page: "vi.entry_page_key",
  exit_page: "vi.exit_page_key",
  channel: "vi.channel",
  utm_source: "vi.utm_source",
  utm_medium: "vi.utm_medium",
  utm_campaign: "vi.utm_campaign",
  utm_content: "vi.utm_content",
  utm_term: "vi.utm_term",
  country: "vr.country",
  region: "vr.region",
  city: "vr.city",
  device: "vr.device",
  browser: "vr.browser",
  os: "vr.os",
  screen: "vr.screen",
  language: "vr.language",
};

/** `col in (values)`, false for no values. */
export const inList = (col: SQL, values: string[]) =>
  values.length
    ? sql`${col} in (${sql.join(
        values.map((v) => sql`${v}`),
        sql`, `,
      )})`
    : sql`false`;

/** The visit's referrer, empty for links from the site itself. */
export const referrerColumn = (hosts: string[]) =>
  sql`(case when ${inList(sql`regexp_replace(lower(vi.referrer_domain), '^www\\.', '')`, hosts)}
    then null else nullif(vi.referrer_domain, '') end)`;

/** The SQL expression for a field on the counted rows. */
export function column(field: FilterField, rows: RowKind, ctx: FilterContext): SQL {
  const alias = rows === "pageview" ? "p" : "e";
  switch (field) {
    case "page":
      return sql.raw(`${alias}.page_key`);
    case "hostname":
      return sql.raw(`${alias}.hostname`);
    case "title":
      return rows === "pageview" ? sql.raw("p.page_title") : sql`null::text`;
    case "referrer":
      return referrerColumn(ctx.hosts);
    case "event":
      return sql.raw("e.name");
    case "group":
    case "property":
      throw new Error(`${field} has no single column`);
    default: {
      const raw = RAW_COLUMNS[field];
      if (!raw) throw new Error(`Unknown filter field: ${field}`);
      return sql.raw(raw);
    }
  }
}

/**
 * The filter value for "no value": the rows a list shows as "(none)" or
 * "Unknown" (no referrer, no country). No real value is empty text, so it
 * can't be mistaken for one. It means "no value" for every test (`is`,
 * `starts_with`, …), and goes with other values: `referrer=example.com,`
 * is example.com or no referrer.
 */
export const EMPTY_VALUE = "";

/**
 * SQL: the column has no value, null or empty text, exactly the rows a
 * list counts in its "(none)" or "Unknown" row (a raw column's null, a
 * stored totals day's '').
 */
export const isEmptySql = (col: SQL) => sql`(${col} is null or ${col} = '')`;

/**
 * One value test. Path fields match whole segments for `starts_with`, and
 * every test also as page keys write paths (canonicalPath): a page key keeps
 * `/99%20nights`, so `is /99 nights` finds it too. The empty value
 * (EMPTY_VALUE) is the rows with no value.
 */
export function matchValue(col: SQL, op: FilterOp, value: string, path: boolean): SQL {
  if (value === EMPTY_VALUE) return isEmptySql(col);
  const keyed = path ? canonicalPath(value) : value;
  if (keyed !== value)
    return sql`(${oneTest(col, op, value, path)} or ${oneTest(col, op, keyed, path)})`;
  return oneTest(col, op, value, path);
}

/** matchValue for one spelling of the value. */
function oneTest(col: SQL, op: FilterOp, value: string, path: boolean): SQL {
  switch (op) {
    case "is":
      return sql`${col} = ${value}`;
    case "starts_with":
      if (!path) return sql`starts_with(${col}, ${value})`;
      return sql`(${col} = ${value} or starts_with(${col}, ${`${value.replace(/\/+$/, "")}/`}))`;
    case "ends_with":
      return sql`right(${col}, ${value.length}) = ${value}`;
    case "contains":
      return sql`strpos(${col}, ${value}) > 0`;
  }
}

const anyOf = (parts: SQL[]) => sql`(${sql.join(parts, sql` or `)})`;

/** A property's value as text, for any value type. */
export const propertyValue = (alias: string) =>
  sql.raw(`(case ${alias}.value_type
    when 'number' then ${alias}.number_value
    when 'boolean' then ${alias}.boolean_value::text
    when 'date' then strftime(${alias}.date_value, '%Y-%m-%dT%H:%M:%SZ')
    else ${alias}.text_value end)`);

/**
 * The page key of a totals day's (other) row: the pages a day did not keep
 * one by one (raw data retention keeps only a saved day's most viewed pages,
 * and a connector can group its rarest values). It is many pages, some in a
 * group and some not, so it is in no group: a group filter leaves it out
 * (and a "not in group" filter keeps it), whatever a rule like `contains`
 * would say of its text.
 */
export const OTHER_PAGE_KEY = "(other)";

/** SQL: the page key is not an (other) row's. */
export const notOtherRow = (pageKey: SQL) => sql`(${pageKey}) is distinct from ${OTHER_PAGE_KEY}`;

/**
 * Whether a page key is in one of the page groups (by ID or exact name):
 * listed in the group or matched by one of its include rules, and matched by
 * none of its exclude rules (@pragnatics/db page-groups.ts). Rules are checked
 * when counting, so a changed rule applies to all history. An (other) row is
 * in no group (OTHER_PAGE_KEY).
 */
export function inGroups(pageKey: SQL, projectId: string, refs: string[]): SQL {
  return sql`(${notOtherRow(pageKey)} and exists (
    select 1 from page_groups g
    where g.project_id = ${projectId} and ${groupRefSql("g", refs)}
      and ${inGroupSql(pageKey, sql.raw("g.id"))}
  ))`;
}

/**
 * The groups a group filter's values name (by ID or exact name, as
 * inGroups), read once before the answer's queries: their IDs, whether any
 * has an include rule, and the path rules of those that do. For inGroupSet.
 */
export interface GroupSet {
  ids: string[];
  include: boolean;
  /** Include and exclude path rules of the groups with an include rule. */
  rules?: { groupId: string; kind: string; value: string }[];
}

export async function groupSet(
  db: Pick<Database, "execute">,
  projectId: string,
  refs: string[],
): Promise<GroupSet> {
  const kinds = sql.join(
    [...INCLUDE_RULE_KINDS, ...EXCLUDE_RULE_KINDS].map((k) => sql`${k}`),
    sql`, `,
  );
  const rows = await db.execute<{
    id: string;
    rules: { groupId: string; kind: string; value: string }[] | null;
  }>(sql`
    select g.id::text as id, (select json_agg(json_build_object('groupId', g.id::text,
        'kind', r.kind, 'value', r.value) order by r.kind, r.value)
      from page_group_rules r where r.group_id = g.id and r.kind in (${kinds})) as rules
    from page_groups g where g.project_id = ${projectId} and ${groupRefSql("g", refs)}`);
  const included = rows.filter((r) =>
    r.rules?.some((x) => (INCLUDE_RULE_KINDS as readonly string[]).includes(x.kind)),
  );
  return {
    ids: rows.map((r) => r.id),
    include: included.length > 0,
    rules: included.flatMap((r) => r.rules ?? []),
  };
}

/**
 * inGroups for large Postgres tables (search, Bing and ad rows; millions on
 * a large site), as one hash join Postgres can run in parallel, instead of
 * testing the groups' pages and rules on every row. A row is in the groups
 * when its page key is listed in one (groupMembersSql: less that group's
 * exclude rules' pages), or a group's include rule matches the key and none
 * of that group's exclude rules does: those rules, read with the groups
 * (groupSet), are tested on the row's key as values. The same pages as
 * inGroups.
 *
 * Both ways of being in a group are one semi join (an `or` of a join and a
 * test can't be one, and would run on one core): the set's keys are 'L' and
 * a listed page key, and one 'R' for the rules; a row taken by a rule asks
 * for 'R', any other row for 'L' and its key.
 */
export function inGroupSet(pageKey: SQL, set: GroupSet): SQL {
  // `|| ''` (and 'L' || below) keeps the planner from probing the table's page
  // key index once per member (a group of 50,000 pages: millions of random
  // reads); one scan of the days asked is what an answer without the filter
  // reads anyway.
  const listed = groupMembersSql(set.ids);
  const rules = set.include ? (set.rules ?? []) : [];
  const ruled = [...new Set(rules.map((r) => r.groupId))].flatMap((id) => {
    const own = rules.filter((r) => r.groupId === id);
    const any = (kinds: readonly string[]) => {
      const tests = own
        .filter((r) => kinds.includes(r.kind))
        .map((r) => ruleValueMatchSql(pageKey, r));
      return tests.length ? sql`(${sql.join(tests, sql` or `)})` : null;
    };
    const include = any(INCLUDE_RULE_KINDS);
    const exclude = any(EXCLUDE_RULE_KINDS);
    if (!include) return [];
    return [exclude ? sql`(${include} and not ${exclude})` : include];
  });
  if (!ruled.length)
    return sql`(${notOtherRow(pageKey)} and exists (select 1 from (${listed}) gm where gm.page_key = (${pageKey} || '')))`;
  // A null key is taken by no rule, and asks for null: listed nowhere.
  return sql`(${notOtherRow(pageKey)} and exists (select 1 from (
      select 'L' || gm_l.page_key as page_key from (${listed}) gm_l
      union all select 'R'
    ) gm
    where gm.page_key = (case when ${sql.join(ruled, sql` or `)} then 'R' else 'L' || ${pageKey} end)))`;
}

/**
 * A custom event in the counted pageview's visit, in the same period as the
 * pageview, matching all the given filters.
 */
function eventExists(filters: Filter[], ctx: FilterContext): SQL {
  const parts = filters.map((f) => eventCondition(f, "e2"));
  return sql`exists (select 1 from events e2
    where e2.visit_id = p.visit_id and ${ctx.inRanges("e2.occurred_at")}
      and ${ctx.period("e2.occurred_at")} = ${ctx.period("p.viewed_at")}
      and not e2.engagement_only${ctx.notBot ? sql` and ${ctx.notBot("e2")}` : sql``} and ${sql.join(parts, sql` and `)})`;
}

/** An event name or property test on the event alias. */
function eventCondition(f: Filter, alias: string): SQL {
  const op = f.op ?? "is";
  if (f.field === "event") {
    const test = anyOf(f.values.map((v) => matchValue(sql.raw(`${alias}.name`), op, v, false)));
    return f.not ? sql`not ${test}` : test;
  }
  if (!f.key) throw new Error("A property filter needs a property name (key)");
  const value = propertyValue("ep");
  const test = sql`exists (select 1 from event_properties ep
    where ep.event_id = ${sql.raw(`${alias}.id`)} and ep.occurred_at = ${sql.raw(`${alias}.occurred_at`)}
      and ep.key = ${f.key} and ${anyOf(f.values.map((v) => matchValue(value, op, v, false)))})`;
  return f.not ? sql`not ${test}` : test;
}

/** Checks filters before they reach SQL, with messages people can act on. */
export function checkFilters(filters: Filter[]) {
  for (const f of filters) {
    if (!FILTER_FIELDS.includes(f.field)) throw new Error(`Unknown filter: ${f.field}`);
    if (f.op && !FILTER_OPS.includes(f.op)) throw new Error(`Unknown filter test: ${f.op}`);
    if (
      !Array.isArray(f.values) ||
      f.values.length === 0 ||
      f.values.some((v) => typeof v !== "string")
    )
      throw new Error(`The ${f.field} filter needs at least one text value`);
    if (f.field === "group" && (f.op ?? "is") !== "is")
      throw new Error("Page group filters only support `is`");
    if (f.field === "property" && !f.key)
      throw new Error("A property filter needs a property name (key)");
  }
}

/**
 * All filters as one SQL condition on the counted rows. Pageview rows (`p`)
 * and event rows (`e`) are joined to their visit (`vi`) and visitor (`vr`).
 * For pageviews, event filters keep the visits that had a matching event in
 * the range (one event matching all the positive event filters, and no event
 * matching a `not` one). For events, they test the event itself.
 */
export function whereFilters(filters: Filter[], rows: RowKind, ctx: FilterContext): SQL {
  checkFilters(filters);
  const parts: SQL[] = [];
  const eventFilters: Filter[] = [];
  for (const f of filters) {
    if (f.field === "event" || f.field === "property") {
      if (rows === "event") parts.push(eventCondition(f, "e"));
      else if (f.not) parts.push(sql`not ${eventExists([{ ...f, not: false }], ctx)}`);
      else eventFilters.push(f);
      continue;
    }
    let test: SQL;
    if (f.field === "group") {
      const key = rows === "pageview" ? sql.raw("p.page_key") : sql.raw("e.page_key");
      test = inGroups(key, ctx.projectId, f.values);
    } else if (f.field === "title" && rows === "event") {
      // An event has no title of its own: unknown for every value, the empty
      // one too (as `null = value` is), so "is" leaves events out and "is
      // not" keeps them.
      test = sql`null`;
    } else {
      const col = column(f.field, rows, ctx);
      test = anyOf(f.values.map((v) => matchValue(col, f.op ?? "is", v, PATH_FIELDS.has(f.field))));
    }
    parts.push(f.not ? sql`not coalesce(${test}, false)` : test);
  }
  if (eventFilters.length) parts.push(eventExists(eventFilters, ctx));
  return parts.length ? sql.join(parts, sql` and `) : sql`true`;
}

const FILTER_TESTS = {
  "=": "is",
  "^=": "starts_with",
  "$=": "ends_with",
  "*=": "contains",
} as const;

/**
 * A filter written as text: `country=US,IN`, `page^=/blog` (starts with),
 * `page$=` (ends with), `page*=` (contains), `property.plan=pro`, and a
 * leading `!` for "is not": `!group=Blog`.
 */
export function parseFilter(text: string): Filter {
  const match = /^(!?)([a-z_]+)(?:\.([^=^$*]+))?(\^=|\$=|\*=|=)(.*)$/.exec(text);
  if (!match) throw new Error(`Write filters like country=US or page^=/blog (got "${text}")`);
  const [, not, field = "", key, test = "=", values = ""] = match;
  return {
    field: field as FilterField,
    op: FILTER_TESTS[test as keyof typeof FILTER_TESTS],
    values: values.split(",").map((v) => v.trim()),
    ...(not ? { not: true } : {}),
    ...(key ? { key } : {}),
  };
}
