// The Search Console page's Filter row: the shared Filters component
// (components/dashboard/Filters.tsx) with three groups, Pages (Page and Page
// group), Locations (Country) and Devices (Device), and the search type
// button before the chips (`lead`, a fixed width, so "+ Filter" never
// moves). Search Console's stored rows have no pages by country or device,
// so one group at a time (page and page group go together): the others grey
// out with the reason, and Device greys out for search types Google gives
// no device for (gscFieldState, with the API's own words from
// `meta.filterFields`).
//
// Page group values are the project's groups by name (lib/group-filter.ts);
// a group filter is the group's ID, as the group dashboard's links send it.
//
// The values: `GET gsc/pages`, `gsc/countries`, `gsc/devices` for the range
// and type, not under any filter (the field's own filter would hide the
// values to tick; another field's can't be asked), by clicks, 50 at a time.
// A country's value is its two-letter code, shown by name with its flag.

import { useQuery } from "@tanstack/react-query";
import { FileText, Globe, Monitor } from "lucide-react";
import { useMemo } from "react";
import { DropdownButton } from "../../components/dashboard/DropdownButton.tsx";
import {
  type FilterGroup,
  Filters,
  type ValuePage,
  type ValueSource,
} from "../../components/dashboard/Filters.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import type { AnalyticsSearch, FilterKey, PageFilter } from "../../lib/analytics.ts";
import { applyFilterChanges, pickerScope } from "../../lib/analytics-page.ts";
import type { SearchTypeKey } from "../../lib/analytics-search.ts";
import { api } from "../../lib/api.ts";
import {
  groupDescriber,
  groupFieldOff,
  groupValues,
  withGroupIds,
} from "../../lib/group-filter.ts";
import {
  type GscCountriesAnswer,
  type GscDevicesAnswer,
  type GscField,
  type GscFilterFieldInfo,
  type GscPagesAnswer,
  gscFieldState,
  gscParams,
  gscValue,
  typeOf,
  typeOptions,
} from "../../lib/gsc-page.ts";
import { groupsQuery } from "../../lib/page-groups.ts";
import { forConnector, useSearchConnector } from "../../lib/search-connector.ts";

const PAGE = 50;

const GROUPS: FilterGroup<FilterKey>[] = [
  {
    id: "pages",
    title: "Pages",
    icon: FileText,
    fields: [
      { id: "page", label: "Page", what: "pages" },
      { id: "group", label: "Page group", what: "page groups" },
    ],
  },
  {
    id: "locations",
    title: "Locations",
    icon: Globe,
    fields: [{ id: "country", label: "Country", what: "countries" }],
  },
  {
    id: "devices",
    title: "Devices",
    icon: Monitor,
    fields: [{ id: "device", label: "Device", what: "devices" }],
  },
];

export function GscFilters({
  projectId,
  search: address,
  filters,
  types,
  fieldInfo,
  onType,
  onApply,
  onRemove,
  onClearAll,
  period,
  periodTip,
}: {
  projectId: string;
  search: AnalyticsSearch;
  filters: PageFilter[];
  /** The search types with data (`meta.types`). */
  types: SearchTypeKey[] | undefined;
  /** What each field takes and can't go with (`meta.filterFields`). */
  fieldInfo: Record<GscField, GscFilterFieldInfo> | undefined;
  onType: (type: SearchTypeKey) => void;
  /** A group's Apply: every filter at once, from the filters now. */
  onApply: (next: (now: PageFilter[]) => PageFilter[]) => void;
  onRemove: (field: FilterKey) => void;
  onClearAll: () => void;
  /** On the row's right: the period line (null: none, the box stays). */
  period: string | null;
  /** The period line's ⓘ: what the days are (Google's time zone). */
  periodTip?: string | null;
}) {
  const connector = useSearchConnector();
  const type = typeOf(address);
  const base = `/projects/${encodeURIComponent(projectId)}/gsc`;
  const groups = useQuery(groupsQuery(projectId)).data?.groups;
  const describe = useMemo(() => groupDescriber(groups, gscValue), [groups]);
  const ticked = useMemo(() => withGroupIds(filters, groups), [filters, groups]);

  const values = (field: FilterKey): ValueSource => {
    if (field === "group") return groupValues(projectId, groups);
    const route = field === "page" ? "pages" : field === "country" ? "countries" : "devices";
    // No filter: the field's own would hide values, another's can't be asked.
    const params = (search: string) =>
      gscParams(address, [], { limit: String(PAGE), ...(search ? { search } : {}) });
    return {
      numberLabel: "Clicks",
      key: ["gsc", projectId, connector, "filter", route, params("")?.toString()],
      load: async ({ search, offset, signal }): Promise<ValuePage> => {
        const p = params(search);
        if (!p) return { rows: [], more: false };
        p.set("offset", String(offset));
        if (field === "page") {
          const a = await api<GscPagesAnswer>(forConnector(`${base}/pages?${p}`, connector), {
            signal,
          });
          return {
            rows: a.pages.map((r) => ({ value: r.pageKey, number: r.clicks, atLeast: r.atLeast })),
            more: a.more,
          };
        }
        const { rows, more } =
          field === "country"
            ? await api<GscCountriesAnswer>(forConnector(`${base}/countries?${p}`, connector), {
                signal,
              }).then((a) => ({
                rows: a.country,
                more: a.more,
              }))
            : await api<GscDevicesAnswer>(forConnector(`${base}/devices?${p}`, connector), {
                signal,
              }).then((a) => ({
                rows: a.device,
                more: a.more,
              }));
        return {
          rows: rows.map((r) => {
            const shown = gscValue(field, r.value);
            return { value: r.value, name: shown.name, icon: shown.icon, number: r.clicks };
          }),
          more,
        };
      },
    };
  };

  return (
    <Filters
      groups={GROUPS}
      filters={ticked}
      values={values}
      fieldState={(f, active) => {
        const none = f === "group" && !active.includes(f) ? groupFieldOff(groups) : null;
        return none
          ? { off: none, note: null }
          : gscFieldState(f as GscField, active, type, fieldInfo);
      }}
      describe={describe}
      hint="or click a row"
      // Back or Forward to other filters, another range or type closes an open pop-up.
      scope={`${type}|${pickerScope(address, filters)}`}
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
      lead={
        <DropdownButton
          label="Search type"
          menuTitle="Search type"
          options={typeOptions(types, type)}
          value={type}
          onChange={onType}
          // A chip's height and a fixed width (room for "Web multimodal"),
          // so a type never moves "+ Filter".
          className="h-[26px] w-[12.5rem] px-2 text-xs [&>svg]:ml-auto"
        />
      }
    />
  );
}
