// The Search page's Pages card for one engine: its top 10 pages by clicks
// (`gsc/pages`, `bing/pages`, the site's, every connector of the type), with
// impressions, CTR and position. The days the list covers and what to know
// about it are on the title's right (the days, then an ⓘ), never a line in
// the card. A row opens the page's Page report; "Open in Search Console →"
// ("Open in Bing →") under the rows opens the engine's own page, which lists,
// searches and filters every page.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { answerOf, reloading } from "../../../hooks/use-delayed-busy.ts";
import { api } from "../../../lib/api.ts";
import {
  type BingPagesAnswer,
  pagesNote as bingPagesNote,
  weeksText,
} from "../../../lib/bing-page.ts";
import { spanLabel } from "../../../lib/date-range.ts";
import { type GscPagesAnswer, pagesNote as gscPagesNote } from "../../../lib/gsc-page.ts";
import { lastOf, PAGE_COLUMNS } from "../../../lib/search-numbers.ts";
import { TopList } from "../../dashboard/TopList.tsx";
import { InfoTip } from "../../report/InfoTip.tsx";
import type { EngineKey } from "./search-page.ts";

export function EnginePagesCard({
  projectId,
  engine,
  params,
  onPage,
  onViewAll,
}: {
  projectId: string;
  engine: EngineKey;
  /** The range's query (gscParams or bingParams), null while custom days aren't picked. */
  params: URLSearchParams | null;
  /** A row's click: the page's key. */
  onPage: (pageKey: string) => void;
  onViewAll?: () => void;
}) {
  const route = engine === "google" ? "gsc" : "bing";
  const p = params ? new URLSearchParams({ ...Object.fromEntries(params), limit: "10" }) : null;
  const answer = useQuery({
    queryKey: [route, projectId, "site-pages", p?.toString()],
    queryFn: () =>
      api<GscPagesAnswer | BingPagesAnswer>(
        `/projects/${encodeURIComponent(projectId)}/${route}/pages?${p}`,
      ),
    enabled: !!p,
    placeholderData: keepPreviousData,
  });
  // Custom days not picked ask nothing: never an older range's pages as if current.
  const data = answerOf(answer);
  const rows = useMemo(
    () =>
      (data?.pages ?? []).map((r) => ({
        id: r.pageKey,
        name: r.pageKey,
        href: r.page,
        onClick: () => onPage(r.pageKey),
        actionLabel: `Open the page report for ${r.pageKey}`,
        atLeast: r.atLeast,
        value: r.clicks,
        values: { impressions: r.impressions, ctr: r.ctr, position: r.position },
      })),
    [data, onPage],
  );

  const meta = data?.meta;
  const bing = engine === "bing" ? (meta as BingPagesAnswer["meta"] | undefined) : undefined;
  // Google's pages are its days; Bing's are its whole weeks inside the range.
  const days =
    !meta || meta.range.noData
      ? null
      : bing
        ? weeksText(bing.weeks, false)
        : spanLabel(meta.range.start, lastOf(meta.range), { year: false });
  const tip = !data
    ? null
    : engine === "google"
      ? gscPagesNote(data.atLeastTotal)
      : bingPagesNote(bing, data.atLeastTotal);
  const emptyText =
    engine === "google"
      ? "No pages had impressions in this range."
      : bing && bing.weeks.count === 0
        ? "Bing lists pages by whole weeks (Friday to Thursday), and this range holds none."
        : "No pages in Bing's top 100 in these weeks.";

  return (
    <TopList
      title="Pages"
      aside={
        <span className="flex min-w-0 items-center gap-1.5">
          {days && <span className="truncate">{days}</span>}
          <InfoTip label={`About ${engine === "google" ? "Google" : "Bing"}'s pages`}>
            {tip}
          </InfoTip>
        </span>
      }
      nameLabel="Page"
      columns={PAGE_COLUMNS}
      rows={rows}
      ordered
      loading={answer.isPending && !!p}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      busy={reloading(answer)}
      // As tall as while loading, so nothing under it moves.
      keepHeight
      emptyText={emptyText}
      onViewAll={rows.length ? onViewAll : undefined}
      // It leaves this page, so it says where to: "View all" is for lists that open here.
      viewAllLabel={engine === "google" ? "Open in Search Console →" : "Open in Bing →"}
    />
  );
}
