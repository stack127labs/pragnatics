// The Bing page's Filter row: the shared Filters component
// (components/dashboard/Filters.tsx) with one group, Pages, of two fields
// (Page and Page group). Bing answers can be filtered only by pages. Page
// group values are the project's groups by name (lib/group-filter.ts); a
// group filter is the group's ID. The page values are Bing's top 100 pages over the range's whole weeks
// (`GET bing/pages?search=&limit=50&offset=`, more as you scroll), by clicks,
// with "≥" on pages that were outside the top 100 in some weeks; a filter's
// value is the page key.

import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { useMemo } from "react";
import { type FilterGroup, Filters, type ValuePage } from "../../components/dashboard/Filters.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import type { AnalyticsSearch, FilterKey, PageFilter } from "../../lib/analytics.ts";
import { applyFilterChanges, pickerScope } from "../../lib/analytics-page.ts";
import { api } from "../../lib/api.ts";
import { type BingPagesAnswer, bingParams } from "../../lib/bing-page.ts";
import {
  groupDescriber,
  groupFieldOff,
  groupValues,
  withGroupIds,
} from "../../lib/group-filter.ts";
import { groupsQuery } from "../../lib/page-groups.ts";
import { forConnector, useSearchConnector } from "../../lib/search-connector.ts";

const PAGE = 50;

const GROUPS: FilterGroup<FilterKey>[] = [
  {
    id: "page",
    title: "Pages",
    icon: FileText,
    fields: [
      { id: "page", label: "Page", what: "pages" },
      { id: "group", label: "Page group", what: "page groups" },
    ],
  },
];

export function BingFilters({
  projectId,
  search: address,
  filters,
  onApply,
  onRemove,
  onClearAll,
  period,
  periodTip,
}: {
  projectId: string;
  search: AnalyticsSearch;
  filters: PageFilter[];
  /** A group's Apply: every filter at once, from the filters now. */
  onApply: (next: (now: PageFilter[]) => PageFilter[]) => void;
  onRemove: (field: FilterKey) => void;
  onClearAll: () => void;
  /** On the row's right: the period line (null: none, the box stays). */
  period: string | null;
  /** The period line's ⓘ: what the days are (Bing's UTC days, its weeks). */
  periodTip?: string | null;
}) {
  const connector = useSearchConnector();
  const groups = useQuery(groupsQuery(projectId)).data?.groups;
  const describe = useMemo(
    () => groupDescriber(groups, (_f, value) => ({ name: value })),
    [groups],
  );
  const ticked = useMemo(() => withGroupIds(filters, groups), [filters, groups]);
  // Not under the page filter itself, so every page can be ticked.
  const params = (search: string) =>
    bingParams(
      address,
      filters,
      { limit: String(PAGE), ...(search ? { search } : {}) },
      { skipFilter: true },
    );
  return (
    <Filters
      groups={GROUPS}
      filters={ticked}
      describe={describe}
      fieldState={(f, active) => ({
        off: f === "group" && !active.includes(f) ? groupFieldOff(groups) : null,
        note: null,
      })}
      values={(field) =>
        field === "group"
          ? groupValues(projectId, groups)
          : {
              numberLabel: "Clicks",
              key: ["bing", projectId, connector, "filter-pages", params("")?.toString()],
              load: async ({ search, offset, signal }): Promise<ValuePage> => {
                const p = params(search);
                if (!p) return { rows: [], more: false };
                p.set("offset", String(offset));
                const a = await api<BingPagesAnswer>(
                  forConnector(
                    `/projects/${encodeURIComponent(projectId)}/bing/pages?${p}`,
                    connector,
                  ),
                  { signal },
                );
                return {
                  rows: a.pages.map((r) => ({
                    value: r.pageKey,
                    number: r.clicks,
                    atLeast: r.atLeast,
                  })),
                  more: a.more,
                  empty: a.meta.weeks.count
                    ? undefined
                    : "This range holds no whole Bing week, so Bing lists no pages for it.",
                };
              },
            }
      }
      hint="or click a row in Pages"
      // Back or Forward to other filters or another range closes an open pop-up.
      scope={pickerScope(address, filters)}
      onApply={(changes) => onApply((now) => applyFilterChanges(now, changes))}
      onRemove={onRemove}
      onClearAll={onClearAll}
      aside={
        period !== null && periodTip ? (
          <p
            title={period}
            className="m-0 flex min-w-0 items-center justify-end gap-1.5 text-xs leading-[26px] text-foreground-lighter"
          >
            <span className="min-w-0 truncate">{period}</span>
            <InfoTip label="About these days">{periodTip}</InfoTip>
          </p>
        ) : (
          period
        )
      }
    />
  );
}
