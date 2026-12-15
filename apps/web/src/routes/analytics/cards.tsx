// The list cards (Pages, Sources, Locations, Devices, Events), each a Top
// list with tabs and the top 10 rows of `GET stats/top?by=…`, and the Full
// list that View all opens: every row of that card's lists, 50 at a time as
// you scroll, searched and sorted by the API (`search`, `sort`, `dir`).
//
// Each list asks for its number's order (`sort`: visitors on raw days, views
// on totals days, or visits where the daily totals have no views, events for
// events: listMetric), so the top 10 are the top 10 of the number shown, and
// the Full list starts in that same order with that header marked. A next
// page that fails keeps the loaded rows and waits for Retry under them.
//
// Each row's share is of the range's whole total of that number (the page's
// overview, the same as its tile: listShareTotal), never of the rows shown.
// Lists ask without the compared period: they show no earlier numbers.
//
// A row is a button: it adds its value to its field's filter (`page=/blog`,
// or one more value on that field's chip) and the whole page follows. A page row's link is a small open icon after the name.
// A tab the connector never gives says so instead of rows; a list its daily
// totals can't give for these days (with these filters) says so too in one
// plain line, without asking when every day is a daily total (totalsCantList;
// else the API's 400), never with the API's text or Retry.
//
// Days a card's answer leaves out: said once by the page (overviewLeftOut);
// a card whose answer leaves out other days says so in an amber ⓘ after its
// title, never in a box over its rows.

import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  FullList,
  type FullListProps,
  type FullListSort,
  type FullListTab,
} from "../../components/dashboard/FullList.tsx";
import { RowIcon } from "../../components/dashboard/RowIcon.tsx";
import { TopList, type TopListRow } from "../../components/dashboard/TopList.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import { useSettled } from "../../hooks/use-settled.ts";
import {
  type ConnectorCapabilities,
  type FilterKey,
  leftOutDetail,
  leftOutNote,
  type OverviewAnswer,
  type TopAnswer,
  type TopRow,
} from "../../lib/analytics.ts";
import { isNoValue, rowLabel, totalsCantList } from "../../lib/analytics-glance.ts";
import {
  apiSort,
  type CardDef,
  type CardId,
  defaultHidden,
  filterFieldsOf,
  filterLabel,
  fullColumns,
  type ListBasis,
  type ListTab,
  listMetric,
  listName,
  listParams,
  listShareTotal,
  metricOrder,
  nextPageState,
  openingTab,
  pageHref,
  type RowFilter,
  rowFilter,
  rowValues,
  tabUnavailable,
  VALUE_LABEL,
} from "../../lib/analytics-page.ts";
import { ApiError, api } from "../../lib/api.ts";
import {
  formatMetricFilter,
  type MetricFilter,
  metricOptionsFor,
} from "../../lib/metric-filters.ts";
import { lineUp, type RowMark, rowMark } from "../../lib/source-icons.ts";
import { cannotAnswer, useStats, WhyNote } from "./parts.tsx";

type Params = (extra: Record<string, string>) => URLSearchParams | null;

interface Shared {
  projectId: string;
  params: Params;
  caps: ConnectorCapabilities | undefined;
  /** The overview of this range, for which number the lists rank by. */
  basis: ListBasis | undefined;
  /** A connector with only raw days (Umami): lists needn't wait for the overview. */
  rawOnly: boolean;
  service: string;
  /** The site's hostname, for page rows' open links. */
  hostname?: string;
  /** Whether the page is filtered: a list the totals can't give says "with this filter". */
  filtered: boolean;
  /**
   * The days the page's overview leaves out (leftOutNote), already said by
   * the page: a card whose answer leaves out the same days doesn't repeat it.
   */
  overviewLeftOut?: string | null;
  /** The one country the filters allow (filterCountry): flags for regions and cities named without one. */
  country?: string;
  onFilter: (filter: RowFilter) => void;
}

/** What the list shows when its tab has no rows to ask for or the API can't give them. */
function noRows(t: ListTab, caps: ConnectorCapabilities | undefined, service: string) {
  return tabUnavailable(caps, t, service);
}

const totalsText = (service: string, t: ListTab, filtered = false) =>
  `${service}'s daily totals for these days don't include ${t.what}${filtered ? " with this filter" : ""}.`;

/**
 * The API's own plain refusal on a 400 (packages/stats/src/totals.ts
 * `cannotPlain`: exact cutoff day, retention totals vs connector totals).
 * Null for any other error, so filtered non-totals 400s (bad search length, etc.) keep Failed/Retry.
 */
const plainRefusal = (error: unknown): string | null =>
  error instanceof ApiError && error.status === 400 && error.plain ? error.plain : null;

/**
 * Rows a list shows: none when every row has no value in a list whose
 * missing value says nothing (screen sizes a connector doesn't give: one
 * "Unknown" row of everyone).
 */
const shownRows = (by: string, rows: TopRow[]) =>
  by === "screen" && rows.length > 0 && rows.every((r) => isNoValue(r.value)) ? [] : rows;

/**
 * The page's overview of this range (the same query as the page's own, so it
 * is the one answer, not a second request): the lists' shares are of its total.
 */
const useOverview = (projectId: string, params: Params) =>
  useStats<OverviewAnswer>(projectId, "overview", params({}));

/** Each row's mark (flag, logo or glyph), lined up so every name starts at the same x. */
const marksOf = (by: FilterKey, rows: TopRow[], country: string | undefined) =>
  lineUp(rows.map((r) => rowMark(by, r.value, country)));

/** A row's look in either list: name, mark, open link and the click that filters. */
function rowBase(
  by: FilterKey,
  row: TopRow,
  mark: RowMark | null | undefined,
  hostname: string | undefined,
  onFilter: (f: RowFilter) => void,
) {
  // A group row's value is its ID (the filter); its name is the label. Rows
  // without a value, and lower-case names, read the same on every connector.
  const name = row.label ?? rowLabel(by, row.value) ?? listName(by, row.value);
  const filter = rowFilter(by, row.value);
  return {
    id: row.value ?? "\u0000none",
    name,
    icon: mark ? <RowIcon mark={mark} /> : undefined,
    href: pageHref(by, row.value, hostname),
    onClick: () => onFilter(filter),
    actionLabel: filterLabel(by, name),
  };
}

export function ListCard({
  card,
  onViewAll,
  projectId,
  params,
  caps,
  basis,
  rawOnly,
  service,
  hostname,
  filtered,
  onFilter,
  country,
  overviewLeftOut,
  footer,
  keepHeight,
}: Shared & {
  card: CardDef;
  onViewAll: (card: CardId, by: FilterKey) => void;
  /** A line at the card's bottom (the group page's "no views" line). */
  footer?: ReactNode;
  /** Never shorter than while loading (TopList keepHeight): the group page. */
  keepHeight?: boolean;
}) {
  // The card opens on its first tab, or on Channels when referrers are
  // missing for most of the range (openingTab); a tab picked stays.
  const [picked, setBy] = useState<FilterKey | null>(null);
  const by = picked ?? openingTab(card, caps, basis);
  const t = card.tabs.find((x) => x.by === by) ?? (card.tabs[0] as ListTab);
  const unavailable = noRows(t, caps, service);
  // Null until the overview says which days these are.
  const fields = filterFieldsOf(params({}));
  const metric = listMetric(t.by, caps, basis, rawOnly, fields);
  // Every day is a daily total that can't give this list (with these
  // filters): said without asking, as the API would only answer 400.
  const cantList = totalsCantList(caps, basis?.days, t.by, fields);
  const answer = useStats<TopAnswer>(
    projectId,
    "top",
    listParams(params, { by: t.by, limit: "10", ...metricOrder(metric ?? "visitors") }),
    { enabled: !unavailable && !cantList && metric !== null },
  );
  const overview = useOverview(projectId, params);
  // The last answer stays while a new range loads, but not another tab's rows.
  const stale =
    answer.isPlaceholderData && answer.data?.by !== undefined && answer.data.by !== t.by;
  const data = stale ? undefined : answer.data;
  const plainError = answer.isError && !data ? plainRefusal(answer.error) : null;
  const refused =
    cantList ||
    plainError !== null ||
    (answer.isError && !data && cannotAnswer(answer.error) && !filtered);

  const value = metric ?? "visitors";
  const rows: TopListRow[] = useMemo(() => {
    const list = shownRows(t.by, data?.rows ?? []);
    const marks = marksOf(t.by, list, country);
    return list.map((row, i) => ({
      ...rowBase(t.by, row, marks[i], hostname, onFilter),
      value: (row[value] as number | null | undefined) ?? null,
    }));
  }, [data, t.by, value, hostname, onFilter, country]);
  const leftOut = leftOutNote(data?.meta, false);
  // Only days the page hasn't said already (this card's own answer).
  const cardLeftOut = leftOut && leftOut !== overviewLeftOut ? leftOut : null;
  // No shares until the whole total is known (0: none), never the shown rows' sum.
  const total = listShareTotal(value, overview.data, data?.meta) ?? 0;

  return (
    <TopList
      title={card.title}
      tabs={card.tabs.map((x) => ({ id: x.by, label: x.label, nameLabel: x.head }))}
      selected={t.by}
      onSelect={(id) => setBy(id as FilterKey)}
      nameLabel={t.head}
      valueLabel={VALUE_LABEL[value]}
      rows={unavailable || refused ? [] : rows}
      ordered
      total={total}
      emptyText={
        unavailable ??
        (refused
          ? (plainError ?? totalsText(service, t, cantList && filtered))
          : `No ${t.what} in this range.`)
      }
      loading={!unavailable && !cantList && (answer.isPending || stale)}
      error={!unavailable && !refused && answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      busy={reloading(answer) && !stale}
      onViewAll={() => onViewAll(card.id, t.by)}
      footer={footer}
      keepHeight={keepHeight}
      reserveTitleTip
      titleTip={
        cardLeftOut && (
          <InfoTip label="About these days" tone="warning">
            {cardLeftOut}
          </InfoTip>
        )
      }
    />
  );
}

const PAGE = 50;

export interface Opened {
  card: CardId;
  /** A breakdown, or an extra tab's id (ExtraTab). */
  by: FilterKey | string;
}

/**
 * A tab of a card's Full list that isn't a stats breakdown (the group page's
 * "No views" pages): its tab after the card's, and when open, the list's
 * rows, columns, search and paging from the page.
 */
export interface ExtraTab {
  card: CardId;
  tab: FullListTab;
  view: Omit<FullListProps, "open" | "onOpenChange" | "title" | "tabs" | "selected" | "onSelect">;
}

export function FullListDialog({
  opened,
  onOpenChange,
  cards,
  projectId,
  params,
  caps,
  basis,
  rawOnly,
  service,
  hostname,
  filtered,
  onFilter,
  country,
  extra,
}: Shared & {
  opened: Opened | null;
  onOpenChange: (opened: Opened | null) => void;
  cards: CardDef[];
  extra?: ExtraTab;
}) {
  const card = cards.find((c) => c.id === opened?.card);
  const extraTab = extra && extra.card === card?.id ? extra : undefined;
  const onExtra = !!extraTab && opened?.by === extraTab.tab.id;
  const t = card?.fullTabs.find((x) => x.by === opened?.by) ?? card?.fullTabs[0];
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<FullListSort | null>(null);
  // Null: the default, the first four columns.
  const [hidden, setHidden] = useState<string[] | null>(null);
  const [having, setHaving] = useState<MetricFilter[]>([]);
  const query = useSettled(search.trim());

  // A new list starts with no search, no list-level metric filters, its own order and its first four columns.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these are the triggers.
  useEffect(() => {
    setSearch("");
    setSort(null);
    setHidden(null);
    setHaving([]);
  }, [opened?.card, opened?.by]);

  const unavailable = t ? noRows(t, caps, service) : null;
  const by = t?.by ?? "page";
  // The card's number, biggest first, until the person picks a header.
  const fields = filterFieldsOf(params({}));
  const metric = listMetric(by, caps, basis, rawOnly, fields);
  const cantList = totalsCantList(caps, basis?.days, by, fields);
  const main = metric ?? "visitors";
  const shownSort: FullListSort = sort ?? { by: main, dir: "desc" };
  const metricOptions = useMemo(
    () =>
      metricOptionsFor({
        by,
        caps,
        days: basis?.days,
        range: basis?.range,
        service,
      }),
    [by, caps, basis?.days, basis?.range, service],
  );
  const base = useMemo(() => {
    if (!t || !opened) return null;
    const p = listParams(params, {
      by: t.by,
      limit: String(PAGE),
      ...(query ? { search: query } : {}),
      ...apiSort(shownSort),
    });
    if (!p) return null;
    for (const f of having) p.append("having", formatMetricFilter(f));
    return p;
  }, [t, opened, params, query, shownSort, having]);
  const overview = useOverview(projectId, params);

  const list = useInfiniteQuery({
    queryKey: ["stats", projectId, "top-all", t?.by, base?.toString()],
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams(base ?? undefined);
      p.set("offset", String(pageParam));
      return api<TopAnswer>(`/projects/${encodeURIComponent(projectId)}/stats/top?${p}`);
    },
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.more ? all.length * PAGE : undefined),
    enabled: !!base && !unavailable && !cantList && metric !== null && !onExtra,
    // A new search or sort keeps the rows until the new ones come; another tab doesn't.
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[3] === t?.by ? keepPreviousData(prev) : undefined,
  });

  const answers = list.data?.pages;
  const loaded = useMemo(
    () =>
      shownRows(
        by,
        (answers ?? []).flatMap((a) => a.rows),
      ),
    [answers, by],
  );
  const more = nextPageState(list);
  const columns = useMemo(() => fullColumns(by, main, loaded), [by, main, loaded]);
  const plainError = list.isError && !list.data ? plainRefusal(list.error) : null;
  const refused =
    cantList ||
    plainError !== null ||
    (list.isError && !list.data && cannotAnswer(list.error) && !filtered);
  const rows = useMemo(() => {
    const marks = marksOf(by, loaded, country);
    return loaded.map((row, i) => {
      // A filter closes the list, so the page that follows shows.
      const base = rowBase(by, row, marks[i], hostname, (f) => {
        onOpenChange(null);
        onFilter(f);
      });
      return { ...base, values: rowValues(row, columns) };
    });
  }, [loaded, by, hostname, columns, onFilter, onOpenChange, country]);
  const leftOut = leftOutNote(answers?.[0]?.meta, false);
  const why = leftOutDetail(answers?.[0]?.meta);
  // The main column's shares: of the range's whole total (0: none), never the loaded rows'.
  const mainTotal = listShareTotal(main, overview.data, answers?.[0]?.meta) ?? 0;

  if (!card || !t) return null;
  const tabs = [
    ...card.fullTabs.map((x) => ({ id: x.by, label: x.label, nameLabel: x.head })),
    ...(extraTab ? [extraTab.tab] : []),
  ];
  if (onExtra && extraTab)
    return (
      <FullList
        open={!!opened}
        onOpenChange={(open) => !open && onOpenChange(null)}
        title={card.title}
        tabs={tabs}
        selected={extraTab.tab.id}
        onSelect={(id) => onOpenChange({ card: card.id, by: id })}
        {...extraTab.view}
      />
    );
  return (
    <FullList
      open={!!opened}
      onOpenChange={(open) => !open && onOpenChange(null)}
      title={card.title}
      tabs={tabs}
      selected={t.by}
      onSelect={(id) => onOpenChange({ card: card.id, by: id })}
      nameLabel={t.head}
      columns={columns}
      rows={unavailable || refused ? [] : rows}
      mainTotal={mainTotal}
      sort={shownSort}
      onSortChange={setSort}
      search={search}
      onSearchChange={setSearch}
      hasMore={more.hasMore}
      loadingMore={more.loadingMore}
      onLoadMore={() => void list.fetchNextPage()}
      moreError={more.moreError}
      onRetryMore={() => void list.fetchNextPage()}
      loading={!unavailable && !cantList && list.isPending}
      error={!unavailable && !refused && list.isError && !list.data ? list.error : undefined}
      onRetry={() => void list.refetch()}
      emptyText={
        unavailable ??
        (refused
          ? (plainError ?? totalsText(service, t, cantList && filtered))
          : `No ${t.what} in this range.`)
      }
      hiddenColumns={hidden ?? defaultHidden(columns)}
      onHiddenColumnsChange={setHidden}
      metricFilters={having}
      metricOptions={
        unavailable || cantList || metricOptions.every((o) => o.disabled) ? [] : metricOptions
      }
      onMetricFiltersChange={setHaving}
      note={leftOut && <WhyNote text={leftOut} why={why} />}
    />
  );
}
