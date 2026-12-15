// The search engine pages' Pages card and the Full list its View all opens
// (Bing: routes/bing/pages.tsx, Search Console: routes/gsc/lists.tsx): pages
// with clicks, impressions, CTR and average position, "≥" on the counts of a
// page marked at least. The card is a multi-column Top list of the first 10
// by clicks; the Full list searches, sorts and pages on the server, 50 at a
// time (`?search=&sort=page|clicks|impressions|ctr|position&dir=&limit=&offset=`).
// A row click filters the page by that page (one more value on the Page chip)
// and the whole page follows; the page's link is a small open icon after its
// name. What differs between the services comes in `source`.

import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  FullList,
  type FullListColumn,
  type FullListSort,
} from "../../components/dashboard/FullList.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { TopList } from "../../components/dashboard/TopList.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import { useSettled } from "../../hooks/use-settled.ts";
import { api } from "../../lib/api.ts";
import { nextPageState } from "../../lib/full-list.ts";
import { ctrList, PAGE_COLUMNS, positionText } from "../../lib/search-numbers.ts";

const PAGE = 50;

const FULL_COLUMNS: FullListColumn[] = [
  { id: "clicks", label: "Clicks", main: true, atLeast: true },
  { id: "impressions", label: "Impressions", shortLabel: "Impr.", atLeast: true },
  { id: "ctr", label: "CTR", format: ctrList },
  { id: "position", label: "Position", shortLabel: "Pos.", format: positionText },
];

/** One page row, as both services give it. */
export interface SearchPageRow {
  /** The page's URL (its link). */
  page: string;
  /** Pragnatics' page key (a path): the name and the filter's value. */
  pageKey: string;
  clicks: number;
  impressions: number;
  ctr: number | null;
  position: number | null;
  atLeast: boolean;
}

export interface SearchPagesAnswer<M> {
  meta: M;
  total: number;
  atLeastTotal: number;
  more: boolean;
  pages: SearchPageRow[];
}

/** What a service's Pages lists differ in. */
export interface PagesSource<M> {
  /** The cache key's start: ["bing", projectId]. */
  key: readonly unknown[];
  /** The route's address with this query. */
  url: (p: URLSearchParams) => string;
  /** The quiet note under the title, from the first answer. */
  note: (answer: SearchPagesAnswer<M> | undefined) => string | null;
  /** With no rows: the text, or from the answer (Bing: a range without a whole week). */
  emptyText: string | ((answer: SearchPagesAnswer<M> | undefined) => string);
  /** With a page filter. */
  filteredEmptyText: string | ((answer: SearchPagesAnswer<M> | undefined) => string);
}

const textOf = <M,>(
  text: string | ((answer: SearchPagesAnswer<M> | undefined) => string),
  answer: SearchPagesAnswer<M> | undefined,
) => (typeof text === "string" ? text : text(answer));

type Params = (extra: Record<string, string>) => URLSearchParams | null;

/** A row's look in either list: the page key, its link and the click that filters. */
const rowBase = (r: SearchPageRow, onFilter: (page: string) => void) => ({
  id: r.pageKey,
  name: r.pageKey,
  href: r.page,
  onClick: () => onFilter(r.pageKey),
  actionLabel: `Filter by Page: ${r.pageKey}`,
  atLeast: r.atLeast,
});

const quiet = (text: string | null): ReactNode => text && <Note look="quiet">{text}</Note>;

export function SearchPagesCard<M>({
  source,
  params,
  filtered,
  onFilter,
  onViewAll,
}: {
  source: PagesSource<M>;
  params: Params;
  filtered: boolean;
  onFilter: (page: string) => void;
  onViewAll: () => void;
}) {
  const p = params({ limit: "10" });
  const answer = useQuery({
    queryKey: [...source.key, "pages", p?.toString()],
    queryFn: () => api<SearchPagesAnswer<M>>(source.url(p as URLSearchParams)),
    enabled: !!p,
    placeholderData: keepPreviousData,
  });
  const data = answer.data;
  const noteText = source.note(data);
  const rows = useMemo(
    () =>
      (data?.pages ?? []).map((r) => ({
        ...rowBase(r, onFilter),
        value: r.clicks,
        values: { impressions: r.impressions, ctr: r.ctr, position: r.position },
      })),
    [data, onFilter],
  );

  return (
    <TopList
      title="Pages"
      nameLabel="Page"
      columns={PAGE_COLUMNS}
      rows={rows}
      ordered
      loading={answer.isPending}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      busy={reloading(answer)}
      emptyText={textOf(filtered ? source.filteredEmptyText : source.emptyText, data)}
      // With a page filter the card already shows the filtered pages.
      onViewAll={filtered && (data?.total ?? 0) <= rows.length ? undefined : onViewAll}
      aside={noteText ? <InfoTip label="About these pages">{noteText}</InfoTip> : undefined}
    />
  );
}

export function SearchPagesFullList<M>({
  open,
  onOpenChange,
  source,
  params,
  onFilter,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: PagesSource<M>;
  params: Params;
  onFilter: (page: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<FullListSort>({ by: "clicks", dir: "desc" });
  const query = useSettled(search.trim());

  // Each opening starts with no search, by clicks.
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setSort({ by: "clicks", dir: "desc" });
  }, [open]);

  const base = open
    ? params({
        limit: String(PAGE),
        ...(query ? { search: query } : {}),
        sort: sort.by === "name" ? "page" : sort.by,
        dir: sort.dir,
      })
    : null;
  const list = useInfiniteQuery({
    queryKey: [...source.key, "pages-all", base?.toString()],
    queryFn: ({ pageParam, signal }) => {
      const p = new URLSearchParams(base ?? undefined);
      p.set("offset", String(pageParam));
      return api<SearchPagesAnswer<M>>(source.url(p), { signal });
    },
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.more ? all.length * PAGE : undefined),
    enabled: !!base,
    // A new search or sort keeps the rows until the new ones come.
    placeholderData: keepPreviousData,
  });

  const answers = list.data?.pages;
  const more = nextPageState(list);
  const rows = useMemo(
    () =>
      (answers ?? []).flatMap((a) =>
        a.pages.map((r) => ({
          // A filter closes the list, so the page that follows shows.
          ...rowBase(r, (page) => {
            onOpenChange(false);
            onFilter(page);
          }),
          values: {
            clicks: r.clicks,
            impressions: r.impressions,
            ctr: r.ctr,
            position: r.position,
          },
        })),
      ),
    [answers, onFilter, onOpenChange],
  );
  const first = answers?.[0];

  return (
    <FullList
      open={open}
      onOpenChange={onOpenChange}
      title="Pages"
      nameLabel="Page"
      columns={FULL_COLUMNS}
      rows={rows}
      sort={sort}
      onSortChange={setSort}
      search={search}
      onSearchChange={setSearch}
      total={first?.total}
      // Page rows count a search once per page shown, so shares would mislead: none.
      mainTotal={0}
      hasMore={more.hasMore}
      loadingMore={more.loadingMore}
      onLoadMore={() => void list.fetchNextPage()}
      moreError={more.moreError}
      onRetryMore={() => void list.fetchNextPage()}
      loading={list.isPending}
      error={list.isError && !list.data ? list.error : undefined}
      onRetry={() => void list.refetch()}
      emptyText={textOf(source.emptyText, first)}
      note={quiet(source.note(first))}
    />
  );
}
