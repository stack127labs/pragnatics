// Lists, creates, renames and deletes groups, and sets the breadcrumb levels that make groups.
import { UUID_LIKE } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import type { GroupSummary } from "./kinds.ts";
import {
  type Db,
  group,
  NO_HOSTNAMES,
  pageGroups,
  pageRules,
  project,
  projects,
} from "./lookup.ts";

function checkName(name: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 200) throw new Error("A group name needs 1 to 200 characters");
  // Filters take a group's ID or name: a name that looks like an ID could be read as another group.
  if (UUID_LIKE.test(trimmed))
    throw new Error("A group name can't look like a group ID; pick another name");
  return trimmed;
}

export async function listGroups(db: Db, projectId: string): Promise<GroupSummary[]> {
  await project(db, projectId);
  const rows = await db.execute<{
    id: string;
    name: string;
    breadcrumb_level: number | null;
    rules: { kind: string; value: string; refreshHours?: number }[];
    pages: Record<string, number>;
  }>(sql`
    select g.id::text as id, g.name, g.breadcrumb_level,
      coalesce((select jsonb_agg(
        case when r.refresh_hours is not null
          then jsonb_build_object('kind', r.kind, 'value', r.value, 'refreshHours', r.refresh_hours)
          else jsonb_build_object('kind', r.kind, 'value', r.value) end
        order by r.kind, r.value)
        from (${shownRulesSql(sql.raw("g.id"))}) r), '[]'::jsonb) as rules,
      coalesce((select jsonb_object_agg(source, n) from (
        select source, count(*)::int as n from page_group_pages p where p.group_id = g.id group by source) s),
        '{}'::jsonb) as pages
    from page_groups g where g.project_id = ${projectId} order by g.name`);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    rules: r.rules,
    pages: r.pages,
    breadcrumbLevel: r.breadcrumb_level,
  }));
}

export async function createGroup(db: Db, projectId: string, name: string) {
  await project(db, projectId);
  const clean = checkName(name);
  const [row] = await db
    .insert(pageGroups)
    .values({ projectId, name: clean })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new Error(`A page group named "${clean}" already exists`);
  return { id: row.id, name: row.name };
}

export async function deleteGroup(db: Db, projectId: string, name: string) {
  const g = await group(db, projectId, name);
  await db.delete(pageGroups).where(eq(pageGroups.id, g.id));
}

export async function renameGroup(db: Db, projectId: string, name: string, newName: string) {
  const g = await group(db, projectId, name);
  const clean = checkName(newName);
  const taken = await db
    .select({ id: pageGroups.id })
    .from(pageGroups)
    .where(and(eq(pageGroups.projectId, projectId), eq(pageGroups.name, clean)));
  if (taken.some((t) => t.id !== g.id))
    throw new Error(`A page group named "${clean}" already exists`);
  await db.update(pageGroups).set({ name: clean }).where(eq(pageGroups.id, g.id));
}

/**
 * SQL: a group's rules as people see them, once each. An `exclude_exact`
 * rule is stored as one row per spelling of its page key (cleanRule), all
 * with the same `page`, which is the rule as shown; preview and remove take
 * it back (previewGroup, removeRule).
 */
const shownRulesSql = (groupId: ReturnType<typeof sql.raw>) => sql`
  select distinct kind, coalesce(page, value) as value, refresh_hours from page_group_rules
  where group_id = ${groupId}`;

/**
 * Breadcrumb levels the site reader turns into groups: with `Home > Docs > Setup`,
 * level 2 makes the group "Docs" and level 3 "Setup". An empty list turns it off.
 */
export async function setBreadcrumbLevels(db: Db, projectId: string, levels: number[]) {
  const p = await pageRules(db, projectId);
  const clean = [...new Set(levels)].sort((a, b) => a - b);
  if (clean.some((l) => !Number.isInteger(l) || l < 1 || l > 10))
    throw new Error("Breadcrumb levels are whole numbers from 1 to 10");
  if (clean.length && !p.hostnames.length) throw new Error(NO_HOSTNAMES);
  await db.update(projects).set({ breadcrumbLevels: clean }).where(eq(projects.id, projectId));
  return clean;
}
