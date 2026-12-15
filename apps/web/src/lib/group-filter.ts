// The page group filter on the Search Console, Bing and ad network pages: a
// group's pages, by the group's ID (`?group=ID`, as the analytics page and the
// group dashboard's links send it). Its values are the project's groups by
// name (GET …/groups?numbers=false), with no number: the services count no
// group of their own.

import type { ReactNode } from "react";
import type { ValuePage, ValueSource } from "../components/dashboard/Filters.tsx";
import type { FilterKey, PageFilter } from "./analytics.ts";
import { groupId, groupName, type PageGroup, unknownGroupsNote } from "./page-groups.ts";

const PAGE = 50;

/** The filter pop-up's Page group list: the project's groups by name, searched by name. */
export function groupValues(projectId: string, groups: PageGroup[] | undefined): ValueSource {
  if (!groups) return { numberLabel: "", wait: true };
  const sorted = [...groups].sort((a, b) => a.name.localeCompare(b.name));
  return {
    numberLabel: "",
    key: ["groups", projectId, "filter", sorted.map((g) => `${g.id}:${g.name}`).join("\n")],
    load: async ({ search, offset }): Promise<ValuePage> => {
      const q = search.trim().toLowerCase();
      const found = q ? sorted.filter((g) => g.name.toLowerCase().includes(q)) : sorted;
      return {
        rows: found
          .slice(offset, offset + PAGE)
          .map((g) => ({ value: g.id, name: g.name, number: null })),
        more: offset + PAGE < found.length,
        empty: sorted.length ? undefined : "This project has no page groups yet.",
      };
    },
  };
}

/** Why the Page group field can't be picked (no groups), else null. */
export const groupFieldOff = (groups: PageGroup[] | undefined) =>
  groups && !groups.length ? "No page groups in this project" : null;

/**
 * The filters as the picker ticks them: a group named in an old link
 * (`group=Blog`) as its ID, the value the list gives, so it shows ticked.
 */
export const withGroupIds = (filters: PageFilter[], groups: PageGroup[] | undefined) =>
  filters.map((f) =>
    f.field === "group" ? { ...f, values: f.values.map((v) => groupId(groups, v)) } : f,
  );

/** A chip's or row's name for a value: a group by its name, others by `other`. */
export const groupDescriber =
  (
    groups: PageGroup[] | undefined,
    other: (field: FilterKey, value: string) => { name: string; icon?: ReactNode },
  ) =>
  (field: FilterKey, value: string): { name: string; icon?: ReactNode } =>
    field === "group" ? { name: groupName(groups, value) } : other(field, value);

/** A note for group filter values no group has (renamed or deleted since), or null. */
export const unknownGroups = (filters: PageFilter[], groups: PageGroup[] | undefined) =>
  filters
    .filter((f) => f.field === "group")
    .map((f) => unknownGroupsNote(groups, f.values))
    .filter(Boolean)
    .join(" ") || null;
