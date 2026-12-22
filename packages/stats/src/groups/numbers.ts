// Every group's page count and pageviews in the last 30 days.

import { filtersBots } from "@pragnatics/core";
import { excludedSql, inGroupSql } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { OTHER_PAGE_KEY } from "../filters.ts";
import { groupTables } from "../group-tables.ts";
import { type StatsStores, top } from "../stats.ts";
import { countedConnector, counting, NO_ANALYTICS, pagesMeta } from "./counted.ts";

/**
 * Each group's page count (listed pages and pages with traffic its rules
 * match, without excluded ones) and pageviews in the last 30 days: one
 * counting copy query for each number, for all groups at once.
 */
export async function groupNumbers(
  s: StatsStores,
  projectId: string,
  connector?: string,
  now?: Date,
  options: { skipPageviews?: boolean } = {},
) {
  const numbers = new Map<string, { pages: number; pageviews30d: number | null }>();
  const from = await countedConnector(s.db, projectId, connector);
  if (!from) return { numbers, meta: pagesMeta(null, null, [NO_ANALYTICS]) };
  // Every group's tables, read once for both questions (millions of listed
  // pages in a project with many big groups).
  const tables = groupTables(s.db, projectId);
  tables.catch(() => {});
  const hideBots = filtersBots(from);
  const [counts, byGroup, resolvedTables] = await Promise.all([
    tables.then((t) =>
      s.analytics.query<{ id: string; pages: number }>(
        from.id,
        sql`
        with seen as (select distinct page_key from pageviews${hideBots ? sql` where not coalesce(is_bot, false)` : sql``}
          union select distinct page_key from totals_breakdowns where kind in ('page', 'page_month') and page_key is not null and page_key <> ${OTHER_PAGE_KEY}),
        -- As groupPages counts: pages with traffic the group takes, and its own
        -- listed pages (never another group's) that no exclude rule removes.
        taken as (
          select g.id, s.page_key from page_groups g
          join seen s on ${inGroupSql(sql.raw("s.page_key"), sql.raw("g.id"))}
          union
          select gp.group_id as id, gp.page_key from page_group_pages gp
          where not ${excludedSql(sql.raw("gp.page_key"), sql.raw("gp.group_id"))})
        select id, count(*)::int as pages from taken group by id`,
        { tables: t },
      ),
    ),
    options.skipPageviews
      ? Promise.resolve(null)
      : groupPageviews({ ...counting(s), sharedGroups: tables }, projectId, from.id, now),
    tables,
  ]);
  const pages = new Map(counts.map((c) => [c.id, c.pages]));
  const views = new Map((byGroup?.rows ?? []).map((r) => [r.value as string, r.pageviews]));
  for (const row of resolvedTables.page_groups?.rows ?? []) {
    const id = String(row.id);
    numbers.set(id, {
      pages: pages.get(id) ?? 0,
      pageviews30d: byGroup ? (views.get(id) ?? 0) : null,
    });
  }
  return { numbers, meta: pagesMeta(from, byGroup?.meta ?? null, []) };
}

/**
 * Every group's pageviews in the last 30 days, as the top list by group
 * answers them, paged through, so a project with more groups than one page
 * of the list (1,000) still gets each group's own number.
 */
export async function groupPageviews(
  s: StatsStores,
  projectId: string,
  connector: string,
  now?: Date,
  pageSize = 1000,
) {
  const ask = {
    projectId,
    now,
    connector,
    range: "last_30_days" as const,
    by: "group" as const,
    limit: pageSize,
    sort: "value",
    dir: "asc" as const,
  };
  const first = await top(s, ask);
  const rows = [...first.rows];
  for (let offset = pageSize; rows.length === offset; offset += pageSize)
    rows.push(...(await top(s, { ...ask, offset })).rows);
  return { rows, meta: first.meta };
}
