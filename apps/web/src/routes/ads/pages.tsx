// The ad revenue page's Pages table (`GET ads/pages`): pages by revenue, 20
// at a time. A Table card (components/dashboard/TableCard.tsx), so money is
// written from the API's exact text. A row click opens that page's own
// numbers (the page view, `?page=KEY`).
//
// Columns: Revenue always, then the ones the viewer picks in Columns (right
// after the title, where nothing moves it): RPM, Pragnatics RPM, the site's
// own pageviews, network pageviews, impressions, clicks, and every page
// number the networks in view give (meta.metrics of ads/pages: CPM,
// viewability, fill rate, …). Each network starts with its own useful set
// (defaultPageColumns); the pick is kept in this browser per set of networks.
// Columns keep the chooser's order and a fixed width, so headings never move.
// A heading sorts by it when the API can (`sort`, `dir`); Pragnatics RPM and
// the site's pageviews can't be sorted by. A wide table scrolls in its card.
//
// The pager (Previous, Next and "1–20 of 214") sits on the right of the
// card's title, above the rows: it never moves when a page has fewer rows,
// and Previous and Next stay at the right edge whatever the count's length.
// A new range or connector starts again at the first rows. Networks that give
// revenue per day only (Ad Manager, MGID, Sovrn) have no page rows: with only
// those in view, one plain sentence stands in the rows' place and the pager
// stays where it is, off; with others too, a quiet note says their revenue
// isn't in the rows.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Columns3 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import {
  TABLE_NAME_SORT,
  TableCard,
  type TableColumn,
  type TableSort,
} from "../../components/dashboard/TableCard.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import {
  type AdsMetricMeta,
  type AdsPagesAnswer,
  columnsKeyOf,
  currencyMixedText,
  defaultPageColumns,
  FIXED_COLUMN,
  incompleteNote,
  mergeMetrics,
  PAGE_SIZE,
  type PageColumn,
  pageColumnOptions,
  pageRowCells,
  pagerText,
  pagesNote,
  perDayOnlyNote,
  perDayOnlyText,
  savedPageColumns,
  savePageColumns,
  shownPageColumns,
  togglePageColumn,
} from "../../lib/ads-page.ts";
import { api } from "../../lib/api.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

const REVENUE_SORT: TableSort = { by: "revenue", dir: "desc" };

/** A Pages column as the table takes it. */
const tableColumn = (c: PageColumn): TableColumn => ({
  id: c.id,
  label: c.label,
  title: c.title,
  width: c.width,
  sortable: c.sort !== null,
});

export function AdsPagesTable({
  projectId,
  types,
  params,
  onOpen,
}: {
  projectId: string;
  /** The connector types in view: a network that gives no pages (Ad Manager, MGID, Sovrn) has none to ask. */
  types: readonly string[];
  /** The query with this extra; null while it can't be asked. */
  params: (extra: Record<string, string>) => URLSearchParams | null;
  /** A row click: show that page (its page key). */
  onOpen: (pageKey: string) => void;
}) {
  // Only networks without page rows: one plain sentence in the rows' place
  // (no columns, so no Pragnatics RPM per page); the pager stays, off.
  const perDayOnly = perDayOnlyText(types);

  // The viewer's columns for these networks (kept in this browser); null:
  // never picked, so the networks' own set from the columns the answer offers.
  const typesKey = columnsKeyOf(types);
  const [pickedAt, setPickedAt] = useState<{ key: string; picked: string[] | null }>(() => ({
    key: typesKey,
    picked: savedPageColumns(types),
  }));
  const saved = pickedAt.key === typesKey ? pickedAt.picked : savedPageColumns(types);
  const pick = (next: string[]) => {
    setPickedAt({ key: typesKey, picked: next });
    savePageColumns(types, next);
  };
  // The page numbers seen for these networks: one a range lacks keeps its
  // column (with "—") instead of the table changing shape.
  const seen = useRef(new Map<string, AdsMetricMeta[]>());

  const [sortAt, setSortAt] = useState({ key: typesKey, sort: REVENUE_SORT });
  const asked = sortAt.key === typesKey ? sortAt.sort : REVENUE_SORT;

  const base = params({})?.toString() ?? null;
  // The answer's page numbers, with the ones seen before for these networks
  // (the last answer's while the next one loads).
  const [last, setLast] = useState<{ key: string; list: AdsMetricMeta[] } | null>(null);
  const lastMetrics = last?.key === typesKey ? last.list : null;
  const metrics = useMemo(() => {
    const merged = mergeMetrics(seen.current.get(typesKey) ?? [], lastMetrics ?? []);
    seen.current.set(typesKey, merged);
    return merged;
  }, [typesKey, lastMetrics]);
  const options = useMemo(() => pageColumnOptions(metrics, types), [metrics, types]);
  const picked = useMemo(
    () => saved ?? defaultPageColumns(types, options),
    [saved, types, options],
  );
  const shown = useMemo(() => shownPageColumns(picked, options), [picked, options]);
  // The sort shown: the one asked while its column shows, else revenue.
  const sort =
    asked.by === TABLE_NAME_SORT || shown.some((c) => c.id === asked.by && c.sort)
      ? asked
      : REVENUE_SORT;
  const sortKey = sort.by === TABLE_NAME_SORT ? "page" : sort.by;
  const sortParams = { sort: sortKey, dir: sort.dir };

  const listBase = `${base}|${sortKey}|${sort.dir}`;
  const [at, setAt] = useState({ base: listBase, offset: 0 });
  // Another range, connector or order: back to the first rows.
  const offset = at.base === listBase ? at.offset : 0;
  const p = params({ ...sortParams, limit: String(PAGE_SIZE), offset: String(offset) });
  const answer = useQuery({
    queryKey: ["ads", projectId, "pages", p?.toString()],
    queryFn: () => api<AdsPagesAnswer>(`/projects/${encodeURIComponent(projectId)}/ads/pages?${p}`),
    enabled: !!p && !perDayOnly,
    placeholderData: keepPreviousData,
  });
  // A per-day-only view asks nothing: never keep an earlier view's answer.
  const data = perDayOnly ? undefined : answer.data;
  // A new answer's page numbers (set while rendering: React renders again at once).
  const fromAnswer = answer.isPlaceholderData ? undefined : data?.meta.metrics;
  if (fromAnswer && fromAnswer !== lastMetrics) setLast({ key: typesKey, list: fromAnswer });
  const rows = (data?.pages ?? []).map((r) => ({
    id: r.pageKey,
    name: r.pageKey,
    cells: pageRowCells(r, data?.currency ?? null, shown),
    onClick: () => onOpen(r.pageKey),
    actionLabel: `Open ${r.pageKey}`,
  }));
  // The first row's place of the rows shown (an older answer stays while the next comes).
  const shownAt = useRef(0);
  if (data && !answer.isPlaceholderData) shownAt.current = offset;
  const shownOffset = shownAt.current;
  const go = (next: number) => setAt({ base: listBase, offset: Math.max(0, next) });
  const busy = answer.isFetching;
  const incomplete = incompleteNote(data?.meta);
  const note = [data ? pagesNote(data.pages) : null, perDayOnlyNote(types), incomplete].filter(
    (n): n is string => !!n,
  );
  // Rows in two currencies (one connector whose network changed the currency
  // in the range): the API's own words in the rows' place, the pager stays.
  const mixed = data || perDayOnly ? null : currencyMixedText(answer.error);

  return (
    <TableCard
      title="Pages"
      nameLabel="Page"
      tools={
        <ColumnsMenu
          options={options}
          picked={picked}
          disabled={!!perDayOnly}
          onPick={pick}
          onDefaults={() => pick(defaultPageColumns(types, options))}
        />
      }
      sort={sort}
      onSortChange={(next) => setSortAt({ key: typesKey, sort: next })}
      nameSortable
      scroll
      // The pager's words are the older answer's: they go while the placeholder
      // shows; its buttons stay where they are.
      aside={(late: boolean) => (
        <span className="flex items-center gap-2">
          <span aria-live="polite" className={cn("text-right", late && "invisible")}>
            {data ? pagerText(shownOffset, data.pages.length, data.total) : " "}
          </span>
          <span className="flex items-center gap-1">
            <Button
              type="button"
              variant="default"
              size="tiny"
              className="size-[26px] px-0"
              icon={<ChevronLeft />}
              aria-label="Previous pages"
              title="Previous pages"
              disabled={offset === 0 || busy || !!perDayOnly}
              onClick={() => go(offset - PAGE_SIZE)}
            />
            <Button
              type="button"
              variant="default"
              size="tiny"
              className="size-[26px] px-0"
              icon={<ChevronRight />}
              aria-label="Next pages"
              title="Next pages"
              disabled={!data?.more || busy || answer.isPlaceholderData || !!perDayOnly}
              onClick={() => go(offset + PAGE_SIZE)}
            />
          </span>
        </span>
      )}
      columns={shown.map(tableColumn)}
      rows={perDayOnly ? [] : rows}
      loading={answer.isPending && !mixed && !perDayOnly}
      loadingCount={10}
      error={answer.isError && !data && !mixed && !perDayOnly ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      busy={reloading(answer)}
      emptyText={perDayOnly ?? mixed ?? "No page had ad revenue in this range."}
      titleTip={
        note.length > 0 ? (
          <InfoTip label="About these pages" tone={incomplete ? "warning" : "default"}>
            {note.join(" ")}
          </InfoTip>
        ) : undefined
      }
    />
  );
}

/**
 * The Columns menu: every column for the networks in view, ticked when it
 * shows (Revenue always). The main numbers first, then the networks' other
 * page numbers; last, back to the networks' own set.
 */
function ColumnsMenu({
  options,
  picked,
  disabled,
  onPick,
  onDefaults,
}: {
  options: PageColumn[];
  picked: string[];
  disabled: boolean;
  onPick: (next: string[]) => void;
  onDefaults: () => void;
}) {
  const on = new Set([FIXED_COLUMN, ...picked]);
  const main = options.filter((c) => !c.metric);
  const more = options.filter((c) => c.metric);
  const item = (c: PageColumn) => (
    <DropdownMenuCheckboxItem
      key={c.id}
      checked={on.has(c.id)}
      disabled={c.id === FIXED_COLUMN}
      title={c.title}
      onSelect={(e) => e.preventDefault()}
      onCheckedChange={(next) => onPick(togglePageColumn(picked, c.id, next === true))}
    >
      <span className="truncate">{c.menuLabel}</span>
    </DropdownMenuCheckboxItem>
  );
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          className="flex h-[26px] shrink-0 items-center gap-1.5 self-center rounded-md border bg-surface-100 px-2 text-xs text-foreground-light transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand disabled:opacity-50 data-[state=open]:text-foreground"
        >
          <Columns3 aria-hidden className="size-3.5" />
          Columns
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>Show columns</DropdownMenuLabel>
        {main.map(item)}
        {more.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>More numbers</DropdownMenuLabel>
            {more.map(item)}
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onDefaults}>Back to the usual columns</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
