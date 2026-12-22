// A card's scope (a group, a page or the whole website) as stats filters and as SQL.

import { inGroupSql } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { Filter } from "../filters.ts";
import { groupIdOf } from "../groups.ts";
import type { CardScope, Db } from "./values.ts";

/** The scope as a stats filter; null for the whole website (no filter). */
export const scopeFilter = (scope: CardScope, groupId?: string): Filter | null =>
  "group" in scope
    ? { field: "group", values: [groupId ?? scope.group] }
    : "page" in scope
      ? { field: "page", op: "is", values: [scope.page] }
      : null;

/** The scope's filter as the stats routes take them: none for the whole website. */
export const filtersOf = (filter: Filter | null): Filter[] => (filter ? [filter] : []);

/** The group's ID and name (by ID or exact name). */
export async function groupOf(db: Db, projectId: string, ref: string) {
  const id = await groupIdOf(db, projectId, ref);
  const [g] = await db.execute<{ id: string; name: string }>(sql`
    select id::text as id, name from page_groups where id = ${id}::uuid`);
  if (!g) throw new Error(`No page group "${ref}" in this project`);
  return g;
}

/** Whether a page key is in a group, in Postgres: the same test as every group answer (inGroupSql). */
export const inGroupPg = (key: ReturnType<typeof sql.raw>, groupId: string) =>
  inGroupSql(key, sql`${groupId}::uuid`);
