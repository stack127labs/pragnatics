// The analytics page's Filter row: the shared Filters component
// (components/dashboard/Filters.tsx) fed from the page's address and
// Pragnatics' API.
//
// The groups are the cards' (FIELD_GROUPS). A tab lists the same rows as the
// Full list (`GET stats/top?by=FIELD&search=&limit=50&offset=`, more as you
// scroll), under the page's other filters but not its own field, so every
// value can be ticked, ranked by the list's number (which waits for the
// overview on a connector with daily totals). The menu and the tabs grey
// what the connector can't filter for these days (lib/analytics-page.ts,
// fieldState) and say why.

import { FileText, Globe, Monitor, SlidersHorizontal, Split, Zap } from "lucide-react";
import { type ReactNode, useMemo } from "react";
import {
  type CustomFilterGroup,
  type FilterGroup,
  Filters,
  type ValuePage,
  type ValueSource,
} from "../../components/dashboard/Filters.tsx";
import { MetricFilterPopover } from "../../components/dashboard/MetricFilterPicker.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { RowIcon } from "../../components/dashboard/RowIcon.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import {
  type AnalyticsSearch,
  type ConnectorCapabilities,
  type FilterKey,
  leftOutNote,
  type PageFilter,
  type StatsMeta,
  statsParams,
  type TopAnswer,
} from "../../lib/analytics.ts";
import {
  applyFilterChanges,
  FIELD_GROUPS,
  FIELD_LABEL,
  FIELD_WHAT,
  type FieldGroupId,
  fieldState,
  fieldsNote,
  filterFieldsOf,
  filterValueName,
  filterValueOf,
  inKeyOrder,
  type ListBasis,
  listMetric,
  listName,
  metricOrder,
  pickerScope,
  VALUE_LABEL,
} from "../../lib/analytics-page.ts";
import { api } from "../../lib/api.ts";
import {
  type MetricFilter,
  metricChip,
  metricChipId,
  metricFiltersOf,
  metricOptionsFor,
} from "../../lib/metric-filters.ts";
import { groupId, groupName, type PageGroup, unknownGroupsNote } from "../../lib/page-groups.ts";
import { filterCountry, PLACE_FIELDS, rowMark, SPACE } from "../../lib/source-icons.ts";
import { cannotAnswer } from "./parts.tsx";

const PAGE = 50;

const GROUP_ICON: Record<FieldGroupId, FilterGroup["icon"]> = {
  pages: FileText,
  sources: Split,
  locations: Globe,
  devices: Monitor,
  events: Zap,
};

/** The menu's groups and their tabs. */
const GROUPS: FilterGroup<FilterKey>[] = FIELD_GROUPS.map((g) => ({
  id: g.id,
  title: g.title,
  icon: GROUP_ICON[g.id],
  fields: g.fields.map((f) => ({ id: f, label: FIELD_LABEL[f], what: FIELD_WHAT[f] })),
}));

/**
 * A value's mark in a field's pop-up (lib/source-icons.ts). The pop-up lists
 * values under the other fields' filters, so a region or city takes its flag
 * from those. Places without a known country keep the flag's place empty,
 * so names line up however many pages have loaded.
 */
const markNode = (field: FilterKey, value: string | null, filters: PageFilter[]): ReactNode => {
  const others = filters.filter((f) => f.field !== field);
  const mark = rowMark(field, value, filterCountry(others));
  if (mark) return <RowIcon mark={mark} />;
  return PLACE_FIELDS.has(field) ? <RowIcon mark={SPACE} /> : undefined;
};

/** A value's name and mark: a group by its name (the address has its ID, or an old link's name). */
const describer =
  (groups: PageGroup[] | undefined, filters: PageFilter[]) =>
  (field: FilterKey, value: string): { name: string; icon?: ReactNode } => ({
    name: field === "group" ? groupName(groups, value) : filterValueName(field, value),
    icon: markNode(field, value, filters),
  });

/**
 * The filters as the picker ticks them: a group named in an old link
 * (`group=Blog`) as its ID, the value the Groups list gives, so it shows
 * ticked. The address keeps what it has until the filter is changed.
 */
const withGroupIds = (filters: PageFilter[], groups: PageGroup[] | undefined) =>
  filters.map((f) =>
    f.field === "group" ? { ...f, values: f.values.map((v) => groupId(groups, v)) } : f,
  );

export interface PageFiltersProps {
  projectId: string;
  connectorId: string;
  search: AnalyticsSearch;
  filters: PageFilter[];
  caps: ConnectorCapabilities | undefined;
  /** The overview of this range: which days answer, and its parts. */
  meta: StatsMeta | undefined;
  basis: ListBasis | undefined;
  /**
   * Why the overview failed (it says which days answer, so which number the
   * lists rank by): a GA4 field's pop-up shows this with Retry instead of
   * waiting for it.
   */
  overviewError: unknown;
  onOverviewRetry: () => void;
  rawOnly: boolean;
  /** "GA4". */
  service: string;
  /** "Last month", for the fields menu's note. */
  rangeName: string;
  groups: boolean;
  /** The project's page groups, for their names (filters and the Groups list use IDs). */
  groupList?: PageGroup[];
  /** A group's Apply: every filter at once, from the filters now. */
  onApply: (next: (now: PageFilter[]) => PageFilter[]) => void;
  onRemove: (field: FilterKey) => void;
  onClearAll: () => void;
  /** Whole-dashboard performance filters (when supported on this page). */
  onMetricFiltersChange?: (next: MetricFilter[]) => void;
  /** Resolved range fallback when overview meta hasn't loaded or failed. */
  resolvedRange?: { start: string; end: string };
  /** On the row's right: Quick glance's period line (null: none, the box stays). */
  period: string | null;
  /**
   * Whose days these are ("Days in the project's time zone, …"), in an ⓘ
   * after the period line instead of a line at the page's foot.
   */
  periodTip?: string | null;
}

export function PageFilters(props: PageFiltersProps) {
  const { search: address, connectorId, projectId, caps, basis, meta, service } = props;
  const ctx = useMemo(
    () => ({ caps, days: meta?.days, parts: meta?.parts, service, groups: props.groups }),
    [caps, meta?.days, meta?.parts, service, props.groups],
  );
  const { filters: shown, groupList } = props;
  const filters = useMemo(() => withGroupIds(shown, groupList), [shown, groupList]);
  const metricFilters = useMemo(() => metricFiltersOf(address), [address]);
  const describe = useMemo(() => describer(groupList, shown), [groupList, shown]);
  const perfDays =
    meta?.days ??
    (caps && !caps.raw && caps.totals ? "totals" : caps?.raw && !caps.totals ? "raw" : undefined);
  const perfRange = meta?.range ?? props.resolvedRange;
  const perfOptions = useMemo(
    () =>
      metricOptionsFor({
        by: "page",
        caps,
        days: perfDays,
        range: perfRange,
        service,
      }),
    [caps, perfDays, perfRange, service],
  );
  const perfDisabled = useMemo(() => {
    if (metricFilters.length > 0) return null;
    if (perfDays !== "totals") return null;
    const state = fieldState("page", { ...ctx, active: inKeyOrder(filters.map((f) => f.field)) });
    if (state.off) return state.off;
    if (perfOptions.every((o) => o.disabled)) return `Not in ${service}'s daily totals`;
    return null;
  }, [metricFilters.length, perfDays, filters, perfOptions, service, ctx]);
  const customGroups: CustomFilterGroup[] = props.onMetricFiltersChange
    ? [
        {
          id: "performance",
          title: "Performance",
          icon: SlidersHorizontal,
          fields: "Views, Visitors, Visits, Bounce rate, Duration",
          off: perfDisabled,
          chips: metricFilters.map((f) => metricChip(f)),
          onRemove: (chipId) =>
            props.onMetricFiltersChange?.(metricFilters.filter((f) => metricChipId(f) !== chipId)),
          render: ({ close, back, sheet }) => (
            <MetricFilterPopover
              filters={metricFilters}
              options={perfOptions}
              onApply={(next) => {
                close();
                props.onMetricFiltersChange?.(next);
              }}
              onCancel={close}
              sheet={sheet}
              onBack={back}
            />
          ),
        },
      ]
    : [];
  // A link to a group renamed or deleted since: its chip says "Unknown group".
  // Each group filter on its own: one with some known groups still shows their pages.
  const unknown =
    shown
      .filter((f) => f.field === "group")
      .map((f) => unknownGroupsNote(groupList, f.values))
      .filter(Boolean)
      .join(" ") || null;

  const values = (field: FilterKey): ValueSource => {
    // The other filters decide which daily totals answer, so which number every row has.
    const others = filterFieldsOf(statsParams(address, connectorId, {}, field));
    const metric = listMetric(field, caps, basis, props.rawOnly, others);
    const numberLabel = VALUE_LABEL[metric ?? "visitors"];
    // The number depends on the overview: wait for it, or say why it failed.
    if (metric === null)
      return props.overviewError != null
        ? { numberLabel, error: props.overviewError, onRetry: props.onOverviewRetry }
        : { numberLabel, wait: true };
    // Under the other filters only, so every value of this field can be ticked.
    const params = (search: string) =>
      statsParams(
        address,
        connectorId,
        {
          by: field,
          limit: String(PAGE),
          ...(search ? { search } : {}),
          ...metricOrder(metric),
        },
        field,
      );
    return {
      numberLabel,
      key: ["stats", projectId, params("")?.toString()],
      load: async ({ search, offset, signal }): Promise<ValuePage> => {
        const p = params(search);
        if (!p) return { rows: [], more: false };
        p.set("offset", String(offset));
        try {
          const a = await api<TopAnswer>(
            `/projects/${encodeURIComponent(projectId)}/stats/top?${p}`,
            { signal },
          );
          return {
            rows: a.rows.map((r) => ({
              // Unknown and (none) rows are the empty value: they can be ticked.
              value: filterValueOf(r.value),
              // A group row's value is its ID; its name is the label.
              name: r.label ?? (r.value ? undefined : listName(field, r.value)),
              // Unknown and (none) rows too, which describe never sees.
              icon: markNode(field, r.value || null, shown),
              number: (r[metric] as number | null | undefined) ?? null,
            })),
            more: a.more,
            // Mixed days: the days this list leaves out, and why.
            note: leftOutNote(a.meta, false),
          };
        } catch (e) {
          // The daily totals can't list this field with these filters.
          if (offset === 0 && cannotAnswer(e))
            return {
              rows: [],
              more: false,
              empty: `${service}'s daily totals for these days can't list ${FIELD_WHAT[field]} with these filters.`,
            };
          throw e;
        }
      },
    };
  };

  const row = (
    <Filters
      groups={GROUPS}
      customGroups={customGroups}
      filters={filters}
      values={values}
      // Reasons name the other fields in the chips' order (performance filters use pages).
      fieldState={(f, active) =>
        fieldState(f, {
          ...ctx,
          active: inKeyOrder(metricFilters.length ? [...active, "page"] : active),
        })
      }
      describe={describe}
      note={fieldsNote(props.rangeName, meta?.days, service)}
      hint="or click a row in any card"
      // Back or Forward to other filters or another range closes an open pop-up.
      scope={pickerScope(address, props.filters)}
      onApply={(changes) => props.onApply((now) => applyFilterChanges(now, changes))}
      onRemove={props.onRemove}
      onClearAll={props.onClearAll}
      aside={
        props.period !== null && props.periodTip ? (
          <p
            title={props.period}
            className="m-0 flex min-w-0 items-center justify-end gap-1.5 text-xs leading-[26px] text-foreground-lighter"
          >
            <span className="min-w-0 truncate">{props.period}</span>
            <InfoTip label="About the time zone">{props.periodTip}</InfoTip>
          </p>
        ) : (
          props.period
        )
      }
    />
  );
  if (!unknown) return row;
  return (
    <div className="flex flex-col gap-1.5">
      {row}
      <Note look="quiet">{unknown}</Note>
    </div>
  );
}
