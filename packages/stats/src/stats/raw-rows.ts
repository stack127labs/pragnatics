// The shared SQL pieces for reading raw rows: date ranges, periods, bot rows, joins, and running a counting query.
import { type SQL, sql } from "drizzle-orm";
import {
  type Filter,
  type FilterContext,
  inList,
  VISIT_FIELDS,
  VISITOR_FIELDS,
} from "../filters.ts";
import { filterGroupRefs, type GroupsNeeded, tablesFor } from "../group-tables.ts";
import type { StatsStores } from "./question.ts";
import type { Resolved } from "./resolve.ts";

export const ts = (d: Date) => sql`${d.toISOString()}::timestamptz`;

/** The UTC ranges a question reads, so the counting copy opens only those days. */
export const ranges = (r: Resolved): [Date, Date][] =>
  r.prevFrom && r.prevTo
    ? [
        [r.from, r.to],
        [r.prevFrom, r.prevTo],
      ]
    : [[r.from, r.to]];

/** Runs a counting query for a question. */
export async function counted<T>(s: StatsStores, r: Resolved, query: SQL, groups: GroupsNeeded) {
  return s.analytics.query<T>(r.connector.id, query, {
    ranges: ranges(r),
    tables: await tablesFor(s, r.projectId, r.preview, groups, r.metricPages),
  });
}

/** The groups the filters need in the counting copy (only theirs). */
export const usesGroups = (filters: Filter[]) => filterGroupRefs(filters);

/** SQL condition excluding bot rows when the connector's bot filter is enabled. */
export const notBot = (r: Resolved, alias: string) =>
  r.filterBots ? sql`not coalesce(${sql.raw(`${alias}.is_bot`)}, false)` : sql`true`;

export function context(r: Resolved): FilterContext {
  return {
    projectId: r.projectId,
    hosts: r.hosts,
    inRanges: (col) => inRanges(col, r),
    period: (col) => period(col, r),
    notBot: (alias) => notBot(r, alias),
  };
}

/** Rows in the range, or in either range when comparing. */
export function inRanges(col: string, r: Resolved) {
  const c = sql.raw(col);
  const current = sql`(${c} >= ${ts(r.from)} and ${c} < ${ts(r.to)})`;
  if (!r.prevFrom || !r.prevTo) return current;
  return sql`(${current} or (${c} >= ${ts(r.prevFrom)} and ${c} < ${ts(r.prevTo)}))`;
}

/** 0 for the asked period, 1 for the compared one (always earlier). */
export const period = (col: string, r: Resolved) =>
  r.prev ? sql`(case when ${sql.raw(col)} >= ${ts(r.from)} then 0 else 1 end)` : sql`0`;

const VISIT_SET = new Set<string>(VISIT_FIELDS);
const VISITOR_SET = new Set<string>(VISITOR_FIELDS);

/** Joins to the visit (`vi`) and visitor (`vr`), only when a filter or breakdown uses them. */
export function joins(alias: "p" | "e", filters: Filter[], uses: string[] = []) {
  const fields = [...filters.map((f) => f.field), ...uses];
  const parts: SQL[] = [];
  if (fields.some((f) => VISIT_SET.has(f)))
    parts.push(sql.raw(` join visits vi on vi.id = ${alias}.visit_id`));
  if (fields.some((f) => VISITOR_SET.has(f)))
    parts.push(sql.raw(` join visitors vr on vr.id = ${alias}.visitor_id`));
  return sql.join(parts, sql``);
}

/** ` and` the key is one of these (null too, when listed): appended to views(). */
export function onlyKeys(col: SQL, keys: (string | null)[]) {
  const named = keys.filter((k): k is string => k !== null);
  return sql` and (${inList(col, named)}${keys.includes(null) ? sql` or ${col} is null` : sql``})`;
}

/**
 * A new visitor: first seen in the same period as the pageview (and, with
 * `more`, the same chart step). Only for a connector whose visitor IDs never reset.
 */
export function newVisitorParts(r: Resolved, more: SQL = sql``) {
  if (!r.has.newVisitors) return { join: sql``, col: sql`` };
  return {
    join: sql` left join (select id as new_visitor, first_seen_at from visitors) vn on vn.new_visitor = p.visitor_id`,
    col: sql`, coalesce(${inRanges("vn.first_seen_at", r)} and ${period("vn.first_seen_at", r)} = ${period("p.viewed_at", r)}${more}, false) as is_new`,
  };
}
