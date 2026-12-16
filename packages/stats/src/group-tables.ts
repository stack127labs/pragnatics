// The project's page groups, passed to the counting copy (DuckDB) as small
// tables, so group filters and breakdowns match pages there with the shared
// definition (@pragnatics/db page-groups.ts). A preview group (groups.ts,
// previewGroup) replaces them: one unsaved group, for counting its traffic
// before it is saved.

import type { ExtraTable } from "@pragnatics/analytics";
import type { Database } from "@pragnatics/db";
import { sql } from "drizzle-orm";

/**
 * An unsaved group: its listed page keys (a table of page_key and way, as
 * groups.ts passes listed pages: often one joined value per way) and rules.
 * Filter it with group=PREVIEW_GROUP_ID.
 */
export interface PreviewGroup {
  listed: ExtraTable;
  rules: { kind: string; value: string }[];
}

/** The ID (and name) of the preview group in the counting copy's tables. */
export const PREVIEW_GROUP_ID = "00000000-0000-0000-0000-00000000beef";

const COLUMNS = {
  page_groups: { id: "VARCHAR", project_id: "VARCHAR", name: "VARCHAR" },
  page_group_pages: { group_id: "VARCHAR", page_key: "VARCHAR" },
  page_group_rules: { group_id: "VARCHAR", kind: "VARCHAR", value: "VARCHAR" },
} as const;

export async function groupTables(
  db: Pick<Database, "execute">,
  projectId: string,
  preview?: PreviewGroup,
  /**
   * Only the groups these values (IDs or names) can name, for a question
   * that only filters by group: a project with many big groups has millions
   * of listed pages, and the filter needs only its own groups'. Every group
   * whose ID or name is one of the values is passed, so the filter's test
   * (an ID first, groupRefSql) is the same as with all groups. All groups
   * when left out (a breakdown by group).
   */
  refs?: string[],
): Promise<Record<string, ExtraTable>> {
  if (preview) {
    const id = PREVIEW_GROUP_ID;
    return {
      page_groups: {
        columns: COLUMNS.page_groups,
        rows: [{ id, project_id: projectId, name: id }],
      },
      // A page listed more than one way is there more than once, which the
      // shared test (exists) doesn't mind.
      page_group_pages: {
        columns: COLUMNS.page_group_pages,
        rows: preview.listed.rows.map((r) => ({ group_id: id, page_key: r.page_key ?? null })),
        ...(preview.listed.split === "page_key" ? { split: "page_key" } : {}),
      },
      page_group_rules: {
        columns: COLUMNS.page_group_rules,
        rows: preview.rules.map((r) => ({ group_id: id, kind: r.kind, value: r.value })),
      },
    };
  }
  const only = refs
    ? sql`and (id::text in (select jsonb_array_elements_text(${JSON.stringify(refs)}::jsonb))
        or name in (select jsonb_array_elements_text(${JSON.stringify(refs)}::jsonb)))`
    : sql``;
  const ids = sql`select id from page_groups where project_id = ${projectId} ${only}`;
  const [groups, joined, rules] = await Promise.all([
    db.execute<{ id: string; project_id: string; name: string }>(sql`
      select id::text, project_id::text, name from page_groups where project_id = ${projectId} ${only}`),
    // Each group's listed pages as one value, joined by line breaks (split
    // into rows in the counting copy): a project with many big groups has
    // millions, which take a quarter of a second this way and several seconds
    // as rows. A page listed more than one way is there more than once, which
    // the shared test (exists) doesn't mind. A page key with a line break
    // (never seen, but possible) sends that project's pages as rows.
    db.execute<{ group_id: string; page_key: string; breaks: number }>(sql`
      select group_id::text as group_id, string_agg(page_key, E'\n') as page_key,
        count(*) filter (where strpos(page_key, E'\n') > 0)::int as breaks
      from page_group_pages where group_id in (${ids}) group by group_id`),
    db.execute<{ group_id: string; kind: string; value: string }>(sql`
      select r.group_id::text, r.kind, r.value from page_group_rules r
      where r.group_id in (${ids})`),
  ]);
  const asRows = joined.some((j) => j.breaks > 0);
  const pages = asRows
    ? await db.execute<{ group_id: string; page_key: string }>(sql`
      select distinct group_id::text as group_id, page_key from page_group_pages
      where group_id in (${ids})`)
    : joined.map(({ group_id, page_key }) => ({ group_id, page_key }));
  return {
    page_groups: { columns: COLUMNS.page_groups, rows: groups },
    page_group_pages: {
      columns: COLUMNS.page_group_pages,
      rows: pages,
      ...(asRows ? {} : { split: "page_key" }),
    },
    page_group_rules: { columns: COLUMNS.page_group_rules, rows: rules },
  };
}

/**
 * The groups a question needs in the counting copy: `true` for every group
 * (a breakdown by group), the values of its group filters when it only
 * filters by group (groupTables loads just those), or false for none.
 */
export type GroupsNeeded = boolean | string[];

/** The group filters' values, or false when no filter is by group. */
export function filterGroupRefs(filters: { field: string; values: string[] }[]): GroupsNeeded {
  const byGroup = filters.filter((f) => f.field === "group");
  return byGroup.length ? [...new Set(byGroup.flatMap((f) => f.values))] : false;
}

/** A set of page keys matched by performance filters, as a DuckDB ExtraTable (`metric_pages`). */
export function metricPagesTable(pages: readonly string[] | undefined): ExtraTable | undefined {
  if (!pages) return undefined;
  const hasBreak = pages.some((p) => p.includes("\n"));
  return {
    columns: { page_key: "VARCHAR" },
    rows: hasBreak
      ? pages.map((page_key) => ({ page_key }))
      : pages.length
        ? [{ page_key: pages.join("\n") }]
        : [],
    ...(hasBreak || !pages.length ? {} : { split: "page_key" }),
  };
}

/**
 * The group tables a question needs (GroupsNeeded), or undefined for none.
 * `shared`: every group's tables, fetched once for several questions of one
 * answer (groupNumbers), used when a question needs every group.
 * `metricPages`: optional resolved page keys from performance filters (`metric_pages`).
 */
export async function tablesFor(
  s: { db: Pick<Database, "execute">; sharedGroups?: Promise<Record<string, ExtraTable>> },
  projectId: string,
  preview: PreviewGroup | undefined,
  groups: GroupsNeeded,
  metricPages?: readonly string[],
): Promise<Record<string, ExtraTable> | undefined> {
  const base = !groups
    ? undefined
    : groups === true && !preview && s.sharedGroups
      ? await s.sharedGroups
      : await groupTables(s.db, projectId, preview, groups === true ? undefined : groups);
  const pages = metricPagesTable(metricPages);
  if (!pages) return base;
  return { ...(base ?? {}), metric_pages: pages };
}
