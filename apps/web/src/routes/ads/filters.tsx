// The ad network page's Filter row: the shared Filters component
// (components/dashboard/Filters.tsx) with one group, Pages, of one field,
// Page group (so its pop-up has no tabs). Ad answers can be filtered only by
// page group: the revenue of the group's pages (`filter=group=ID`, as the
// group dashboard's links send it). The values are the project's groups by
// name (lib/group-filter.ts).

import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { useMemo } from "react";
import { type FilterGroup, Filters } from "../../components/dashboard/Filters.tsx";
import type { AnalyticsSearch, FilterKey, PageFilter } from "../../lib/analytics.ts";
import { applyFilterChanges, pickerScope } from "../../lib/analytics-page.ts";
import {
  groupDescriber,
  groupFieldOff,
  groupValues,
  withGroupIds,
} from "../../lib/group-filter.ts";
import { groupsQuery } from "../../lib/page-groups.ts";

const GROUPS: FilterGroup<FilterKey>[] = [
  {
    id: "pages",
    title: "Pages",
    icon: FileText,
    fields: [{ id: "group", label: "Page group", what: "page groups" }],
  },
];

export function AdsFilters({
  projectId,
  search: address,
  filters,
  onApply,
  onRemove,
  onClearAll,
  hint = "by page group",
}: {
  projectId: string;
  search: AnalyticsSearch;
  filters: PageFilter[];
  /** Apply: every filter at once, from the filters now. */
  onApply: (next: (now: PageFilter[]) => PageFilter[]) => void;
  onRemove: (field: FilterKey) => void;
  onClearAll: () => void;
  /** Muted words beside "+ Filter" with no filters; null: none (the page view, its chip there). */
  hint?: string | null;
}) {
  const groups = useQuery(groupsQuery(projectId)).data?.groups;
  const describe = useMemo(
    () => groupDescriber(groups, (_f, value) => ({ name: value })),
    [groups],
  );
  const ticked = useMemo(() => withGroupIds(filters, groups), [filters, groups]);
  return (
    <Filters
      groups={GROUPS}
      filters={ticked}
      describe={describe}
      values={() => groupValues(projectId, groups)}
      fieldState={(f, active) => ({
        off: f === "group" && !active.includes(f) ? groupFieldOff(groups) : null,
        note: null,
      })}
      hint={hint ?? undefined}
      // Back or Forward to other filters or another range closes an open pop-up.
      scope={pickerScope(address, filters)}
      onApply={(changes) => onApply((now) => applyFilterChanges(now, changes))}
      onRemove={onRemove}
      onClearAll={onClearAll}
    />
  );
}
