// The Bing page's Pages card and the Full list its View all opens, from the
// shared search Pages lists (routes/search/pages.tsx). Both are Bing's top
// 100 pages per week, summed over the range's whole weeks (`GET bing/pages`),
// with "≥" on the counts of a page that was outside the top 100 in some of
// those weeks (its real numbers are higher).

import { useMemo } from "react";
import { type BingMeta, NO_WEEK_PAGES, pagesNote } from "../../lib/bing-page.ts";
import { forConnector, useSearchConnector } from "../../lib/search-connector.ts";
import { type PagesSource, SearchPagesCard, SearchPagesFullList } from "../search/pages.tsx";

type Params = (extra: Record<string, string>) => URLSearchParams | null;

function useSource(projectId: string): PagesSource<BingMeta> {
  const connector = useSearchConnector();
  return useMemo(
    () => ({
      key: ["bing", projectId, connector],
      url: (p) =>
        forConnector(`/projects/${encodeURIComponent(projectId)}/bing/pages?${p}`, connector),
      note: (a) => pagesNote(a?.meta, a?.atLeastTotal ?? 0),
      emptyText: (a) =>
        a?.meta.weeks.count === 0 ? NO_WEEK_PAGES : "No pages in Bing's top 100 in these weeks.",
      filteredEmptyText: (a) =>
        a?.meta.weeks.count === 0
          ? NO_WEEK_PAGES
          : "No matching page was in Bing's top 100 pages in these weeks.",
    }),
    [projectId, connector],
  );
}

export function PagesCard({
  projectId,
  ...props
}: {
  projectId: string;
  params: Params;
  filtered: boolean;
  onFilter: (page: string) => void;
  onViewAll: () => void;
}) {
  return <SearchPagesCard source={useSource(projectId)} {...props} />;
}

export function PagesFullList({
  projectId,
  ...props
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  params: Params;
  onFilter: (page: string) => void;
}) {
  return <SearchPagesFullList source={useSource(projectId)} {...props} />;
}
