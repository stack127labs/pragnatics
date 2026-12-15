// The group's pages with no views in the range (`GET …/groups/GROUP/pages?noViews=1`),
// for the group dashboard's Pages card (dashboard.tsx): one line at the
// card's bottom, "36 of 398 pages had no views in this period · Show them",
// and the Full list's "No views" tab it opens, 50 pages at a time as you
// scroll, searched by the API. Pages are added and taken off in the setup
// pop-up (setup.tsx), never here.
//
// The line's place is one line tall in every state (loading, none, an
// error), so the cards under the Pages card never move when it fills in.
// The count has no filters (pages without views in any traffic): with
// filters on, the line says so.

import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { NoteAction } from "../../components/dashboard/Note.tsx";
import { reloading, useDelayedBusy } from "../../hooks/use-delayed-busy.ts";
import { useSettled } from "../../hooks/use-settled.ts";
import { filterFieldsOf, pageHref } from "../../lib/analytics-page.ts";
import { api } from "../../lib/api.ts";
import { NAME_SORT } from "../../lib/full-list.ts";
import { type NoViewsAnswer, noViewsText, rangeParams } from "../../lib/group-dashboard.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import type { ExtraTab } from "../analytics/cards.tsx";

const PAGE = 50;
export const NO_VIEWS = "no_views";

const noViewsUrl = (projectId: string, groupId: string, p: URLSearchParams) =>
  `/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}/pages?${p}`;

export function useNoViews({
  projectId,
  groupId,
  params,
  pages,
  hostname,
  open,
}: {
  projectId: string;
  groupId: string;
  /** The page's stats query: its range and connector are used, not its filters. */
  params: URLSearchParams | null;
  /** Pages in the group, when the answer doesn't say. */
  pages: number | null;
  hostname?: string;
  /** The Full list is on its "No views" tab. */
  open: boolean;
}) {
  const range = rangeParams(params);
  const countParams = range ? new URLSearchParams(range) : null;
  countParams?.set("noViews", "1");
  countParams?.set("limit", "1");
  const count = useQuery({
    queryKey: ["group-no-views", projectId, groupId, countParams?.toString()],
    queryFn: () =>
      api<NoViewsAnswer>(noViewsUrl(projectId, groupId, countParams as URLSearchParams)),
    enabled: !!countParams,
    placeholderData: keepPreviousData,
  });

  const [search, setSearch] = useState("");
  const query = useSettled(search.trim());
  const listBase = range ? new URLSearchParams(range) : null;
  listBase?.set("noViews", "1");
  listBase?.set("limit", String(PAGE));
  if (query) listBase?.set("search", query);
  const list = useInfiniteQuery({
    queryKey: ["group-no-views-list", projectId, groupId, listBase?.toString()],
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams(listBase ?? undefined);
      p.set("offset", String(pageParam));
      return api<NoViewsAnswer>(noViewsUrl(projectId, groupId, p));
    },
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.more ? all.length * PAGE : undefined),
    enabled: open && !!listBase,
    placeholderData: keepPreviousData,
  });

  const answers = list.data?.pages;
  const rows = useMemo(
    () =>
      (answers ?? []).flatMap((a) =>
        a.pages.map((p) => ({
          id: p.page,
          name: p.page,
          href: pageHref("page", p.page, hostname),
          values: { pageviews: p.pageviews ?? 0 },
        })),
      ),
    [answers, hostname],
  );
  const more = list.hasNextPage && !list.isFetchNextPageError;

  const all = count.data?.groupPages ?? pages;
  // The count is of all traffic (its question has no filters): said when the page has some.
  const filtered = filterFieldsOf(params).some((f) => f !== "group");
  const base = noViewsText(count.data?.total, all);
  const text = base && filtered ? `${base} (filters not applied)` : base;
  const showable = !!count.data && count.data.total > 0;
  // A slow reload: the first load's placeholder, never the older range's count.
  const countLate = useDelayedBusy(reloading(count));

  const footer = (onShow: () => void) => (
    // One line on a wide card, two on a narrow one (a phone), whatever the
    // numbers: the card keeps its height, so the cards under it never move.
    <div className="mt-2 flex h-6 min-w-0 items-center justify-center px-2 text-xs text-foreground-lighter @max-[420px]:h-10">
      {(count.isPending && countParams) || countLate ? (
        <Skeleton className="h-3 w-56 max-w-full rounded-sm" />
      ) : text ? (
        <p title={text} className="m-0 line-clamp-1 text-center @max-[420px]:line-clamp-2">
          {text}
          {showable && (
            <>
              {" · "}
              <NoteAction onClick={onShow}>Show them</NoteAction>
            </>
          )}
        </p>
      ) : null}
    </div>
  );

  const extra: ExtraTab = {
    card: "pages",
    tab: { id: NO_VIEWS, label: "No views", nameLabel: "Page" },
    view: {
      nameLabel: "Page",
      columns: [{ id: "pageviews", label: "Views" }],
      rows,
      // The API lists them by page; the views are all 0.
      sort: { by: NAME_SORT, dir: "asc" },
      onSortChange: () => {},
      search,
      onSearchChange: setSearch,
      total: answers?.[0]?.total ?? null,
      hasMore: more,
      loadingMore: list.isFetchingNextPage,
      onLoadMore: () => void list.fetchNextPage(),
      moreError: list.isFetchNextPageError ? list.error : undefined,
      onRetryMore: () => void list.fetchNextPage(),
      loading: list.isPending,
      error: list.isError && !list.data ? list.error : undefined,
      onRetry: () => void list.refetch(),
      emptyText: "Every page in this group had views in this period.",
    },
  };

  return { footer, extra };
}
