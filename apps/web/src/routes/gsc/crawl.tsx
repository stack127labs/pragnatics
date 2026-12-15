// The Search Console page's Crawl tab (`?view=crawl`). Search Console's API
// has no crawl stats and no page indexing report, so this tab shows Google's
// URL inspection of the pages Pragnatics checks each week and the sitemaps
// Google has: Google's newest answers, not a range (the page greys the date
// picker, its arrows and Compare in place). Top to bottom: Index status (one
// stacked bar and a checklist in plain words) beside Pages needing attention
// (four count tiles; a tile lists its pages under them), Last crawled (oldest
// first, never crawled first), Sitemaps, the sitemap card with Bing beside
// Google, and quiet foot notes.
//
// A checklist row with pages lists that status's pages in the card beside it
// (`inspection?status=`), with a chip over the list that goes back to the
// tiles' pages; the picked row again does too, and so does a tile. The tiles
// keep their place, so nothing moves.
//
// A URL can be in several attention groups, and URL inspection is per
// address as Google lists it (http, www and a trailing slash are separate).
// Contract: docs/api.md, "The Crawl tab" (Search Console). Rules:
// lib/crawl.ts.

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { Failed } from "../../components/dashboard/Failed.tsx";
import { StackedBar } from "../../components/dashboard/StackedBar.tsx";
import { TableCard } from "../../components/dashboard/TableCard.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { fullNumber } from "../../lib/analytics.ts";
import { api } from "../../lib/api.ts";
import {
  ATTENTION_LOOK,
  checkedText,
  daysAgoText,
  firstAttention,
  type GscAttention,
  type GscIndexStatus,
  type GscInspectionAnswer,
  type GscInspectionSummary,
  type GscSitemapsAnswer,
  gscSitemapRows,
  inspectedName,
  isoDay,
  lastCrawledRows,
  NO_INSPECTION,
  nextInspectionOffset,
  pagesCount,
  SITELINK_NOTE,
  shortDay,
  sitemapsLine,
  sitemapsNote,
  statusParts,
} from "../../lib/crawl.ts";
import { forConnector, useSearchConnector } from "../../lib/search-connector.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { BothSitemapsCard, CardRow, FootNotes } from "../search/crawl.tsx";

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/gsc`;

/**
 * `GET inspection` page by page (`offset`, until no `more`): Google's newest
 * answers for every URL, not only the first page.
 */
function useInspection(
  projectId: string,
  key: string,
  query: string,
  limit: number,
  enabled = true,
) {
  const connector = useSearchConnector();
  return useInfiniteQuery({
    enabled,
    queryKey: ["gsc", projectId, connector, "inspection", key],
    queryFn: ({ pageParam, signal }) =>
      api<GscInspectionAnswer>(
        forConnector(
          `${base(projectId)}/inspection?${query}&limit=${limit}&offset=${pageParam}`,
          connector,
        ),
        { signal },
      ),
    initialPageParam: 0,
    getNextPageParam: (last: GscInspectionAnswer, all: GscInspectionAnswer[]) =>
      nextInspectionOffset(last, all),
  });
}

/** The foot note: what this tab shows (one line). */
export function gscCrawlLine(total: number | undefined) {
  return `Google's URL inspection of the top pages by Google impressions, checked weekly${total !== undefined ? ` (${fullNumber(total)} now)` : ""}, and your sitemaps. Addresses with http, www or trailing slashes are checked separately.`;
}

export function useInspectionSummary(projectId: string) {
  const connector = useSearchConnector();
  return useQuery({
    queryKey: ["gsc", projectId, connector, "inspection-summary"],
    queryFn: () =>
      api<GscInspectionSummary>(forConnector(`${base(projectId)}/inspection/summary`, connector)),
  });
}

export function GscCrawl({ projectId, today }: { projectId: string; today: string }) {
  const year = today.slice(0, 4);
  const summary = useInspectionSummary(projectId);
  const s = summary.data;
  const checked = checkedText(s);
  const unknown = s?.statuses.find((x) => x.status === "unknown")?.count ?? 0;
  const site = s?.meta?.connector.site;
  const parts = statusParts(s);
  // The checklist row whose pages the card beside it lists (null: the tiles' pages).
  const [status, setStatus] = useState<GscIndexStatus | null>(null);
  const picked = status ? parts.find((p) => p.id === status) : undefined;

  return (
    <>
      <CardRow>
        <StackedBar
          title="Index status"
          aside={
            s ? (
              <span className="inline-flex items-center gap-1.5">
                {`${fullNumber(s.total)} ${s.total === 1 ? "page" : "pages"} checked`}
                {s.total > 0 && (
                  <InfoTip label="About index status">
                    {`From Google's URL inspection${checked ? `, checked ${checked}` : ""}. Search Console's own Pages report isn't in its API.${unknown > 0 ? ` ${SITELINK_NOTE}` : ""}`}
                  </InfoTip>
                )}
              </span>
            ) : undefined
          }
          parts={parts}
          shares={false}
          subBelow
          activeIds={picked && status ? [status] : null}
          onSelect={(id) => {
            // A row of 0 has no pages to list.
            if (!parts.find((p) => p.id === id)?.count) return;
            setStatus((cur) => (cur === id ? null : (id as GscIndexStatus)));
          }}
          loading={summary.isPending}
          error={summary.isError && !s ? summary.error : undefined}
          onRetry={() => void summary.refetch()}
          emptyText={NO_INSPECTION}
        />
        <AttentionCard
          projectId={projectId}
          summary={summary}
          site={site}
          year={year}
          status={picked ? { id: status as GscIndexStatus, label: picked.label } : null}
          onStatus={setStatus}
        />
      </CardRow>
      <LastCrawledCard projectId={projectId} site={site} year={year} />
      <GscSitemapsCard projectId={projectId} year={year} />
      <BothSitemapsCard projectId={projectId} year={year} />
      <FootNotes notes={[gscCrawlLine(s?.total)]} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Pages needing attention: four count tiles; a tile lists its pages
// ---------------------------------------------------------------------------

const tile =
  "relative flex min-w-0 flex-col gap-1 bg-surface-100 p-3 text-left transition-colors focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand";

function AttentionCard({
  projectId,
  summary,
  site,
  year,
  status,
  onStatus,
}: {
  projectId: string;
  summary: ReturnType<typeof useInspectionSummary>;
  site: string | undefined;
  year: string;
  /** A checklist row picked in Index status: its pages instead of a tile's. */
  status: { id: GscIndexStatus; label: string } | null;
  /** Picks a status, or (null) goes back to the tiles' pages. */
  onStatus: (status: GscIndexStatus | null) => void;
}) {
  const s = summary.data;
  const [picked, setPicked] = useState<GscAttention | null>(null);
  const group = status ? null : (picked ?? firstAttention(s));
  // A status's pages, or a group's; neither (the summary hasn't come, or no
  // page needs attention): nothing to ask for.
  const list = useInspection(
    projectId,
    status ? `status-${status.id}` : `group-${group}`,
    status ? `status=${status.id}&sort=last_crawl` : `group=${group}&sort=last_crawl`,
    100,
    status !== null || group !== null,
  );
  const listName = status ? status.label : group ? ATTENTION_LOOK[group].label : "";
  const listed = list.data?.pages.flatMap((a) => a.pages) ?? [];
  const none = s?.total === 0;

  if (summary.isError && !s)
    return (
      <Card className="px-3.5 py-3.5">
        <Failed
          what="the pages needing attention"
          error={summary.error}
          onRetry={() => void summary.refetch()}
        />
      </Card>
    );

  return (
    <Card role="region" aria-label="Pages needing attention" className="flex min-w-0 flex-col">
      <div className="flex items-center gap-1.5 px-3.5 pb-2.5 pt-3.5">
        <h2 className="text-[15px] font-medium leading-6 text-foreground">
          Pages needing attention
        </h2>
        {s && !none && (
          <InfoTip label="About these groups">
            {`Of the ${fullNumber(s.total)} pages Google checked. A page can be in more than one group.`}
          </InfoTip>
        )}
      </div>
      <div className="grid grid-cols-2 gap-px border-y bg-border">
        {(
          s?.attention ??
          (["not_indexed", "unknown", "canonical", "fetch"] as const).map((g) => ({
            group: g,
            count: null,
          }))
        ).map((a) => {
          const look = ATTENTION_LOOK[a.group];
          const n = a.count;
          const on = a.group === group && !!n;
          const zero = n === 0;
          return (
            <button
              key={a.group}
              type="button"
              aria-pressed={on}
              disabled={!n}
              onClick={() => {
                setPicked(a.group);
                onStatus(null);
              }}
              className={cn(
                tile,
                n ? "cursor-pointer hover:bg-surface-200" : "cursor-default",
                on &&
                  "bg-surface-200 after:absolute after:inset-x-0 after:top-0 after:h-0.5 after:bg-brand",
              )}
            >
              <span className="truncate text-xs leading-4 text-foreground-light">{look.label}</span>
              {n === null ? (
                <Skeleton className="my-1 h-5 w-8 rounded-sm" />
              ) : (
                <span
                  className={cn(
                    "tabular text-[22px] leading-7 tracking-tight",
                    zero ? "text-foreground-lighter" : "text-foreground",
                  )}
                >
                  {fullNumber(n)}
                </span>
              )}
              <span className="text-xs leading-4 text-foreground-lighter">
                {n === null ? " " : zero ? look.empty : pagesCount(n)}
              </span>
            </button>
          );
        })}
      </div>
      <div className="flex flex-col px-3.5 pb-3 pt-2">
        {!s ? null : none ? (
          <p className="py-2 text-sm text-foreground-lighter">{NO_INSPECTION}</p>
        ) : !group && !status ? (
          <p className="py-2 text-sm text-foreground-lighter">
            Nothing needs attention in Google's newest answers.
          </p>
        ) : (
          <>
            {status && (
              // The picked status, over its pages: a click goes back to the tiles' pages.
              <button
                type="button"
                onClick={() => onStatus(null)}
                aria-label={`Showing pages with index status ${status.label}. Show the tiles' pages instead`}
                title="Show the tiles' pages"
                className="mb-1.5 inline-flex h-[26px] min-w-0 max-w-full cursor-pointer items-center gap-1.5 self-start rounded-md border border-default bg-surface-200 pl-2 pr-1.5 text-xs text-foreground transition-colors hover:bg-surface-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
              >
                <span className="tabular min-w-0 truncate">
                  {`Index status: ${status.label}${list.data ? ` · ${fullNumber(list.data.pages[0]?.total ?? 0)}` : ""}`}
                </span>
                <X aria-hidden className="size-3.5 shrink-0 text-foreground-lighter" />
              </button>
            )}
            {list.isPending ? (
              <div aria-busy className="flex flex-col gap-2 py-1">
                <Skeleton className="h-4 w-2/3 rounded-sm" />
                <Skeleton className="h-4 w-1/2 rounded-sm" />
              </div>
            ) : list.isError && !list.data ? (
              <Failed what="the pages" error={list.error} onRetry={() => void list.refetch()} />
            ) : (
              <PageList list={list} listed={listed} name={listName} site={site} year={year} />
            )}
          </>
        )}
      </div>
    </Card>
  );
}

/** A tile's or a status's pages: newest crawl last, with Show more. */
function PageList({
  list,
  listed,
  name,
  site,
  year,
}: {
  list: ReturnType<typeof useInspection>;
  listed: GscInspectionAnswer["pages"];
  name: string;
  site: string | undefined;
  year: string;
}) {
  return (
    <>
      <ul aria-label={`${name}: pages`} className="flex flex-col">
        {listed.map((p) => (
          <li key={p.page} className="flex h-[30px] items-center gap-3 px-2 text-[13px] leading-5">
            <a
              href={p.page}
              target="_blank"
              rel="noopener noreferrer"
              title={p.page}
              className="min-w-0 flex-1 truncate text-foreground underline-offset-2 hover:underline focus-visible:underline focus-visible:outline-none"
            >
              {inspectedName(p.page, p.pageKey, site)}
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
            <span className="tabular shrink-0 text-xs text-foreground-lighter">
              <span className="sr-only">Last crawled: </span>
              {p.lastCrawlAt ? shortDay(isoDay(p.lastCrawlAt), year) : "never crawled"}
            </span>
          </li>
        ))}
      </ul>
      {list.isFetchNextPageError ? (
        <Failed what="more pages" error={list.error} onRetry={() => void list.fetchNextPage()} />
      ) : list.hasNextPage ? (
        <button
          type="button"
          disabled={list.isFetchingNextPage}
          onClick={() => void list.fetchNextPage()}
          className="mt-1 self-start rounded-md px-2 py-1 text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-wait disabled:opacity-60"
        >
          {list.isFetchingNextPage
            ? "Loading…"
            : `Show more (${fullNumber(listed.length)} of ${fullNumber(list.data?.pages[0]?.total ?? listed.length)})`}
        </button>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Last crawled: never crawled first, then oldest first
// ---------------------------------------------------------------------------

function LastCrawledCard({
  projectId,
  site,
  year,
}: {
  projectId: string;
  site: string | undefined;
  year: string;
}) {
  // Every URL (connectors check up to 2,000), so the never crawled count is whole.
  const answer = useInspection(projectId, "last-crawl", "sort=last_crawl", 1000);
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = answer;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
  const data = answer.data;
  const { never, crawled } = lastCrawledRows(data?.pages.flatMap((a) => a.pages) ?? []);
  const rows = [
    ...(never
      ? [
          {
            id: "never",
            name: `${fullNumber(never)} ${never === 1 ? "page" : "pages"} Google has never crawled`,
            muted: true,
            cells: { crawl: { text: "never", quiet: true }, ago: { text: "—", quiet: true } },
          },
        ]
      : []),
    ...crawled.map((p) => ({
      id: p.page,
      name: inspectedName(p.page, p.pageKey, site),
      cells: {
        crawl: { text: shortDay(isoDay(p.lastCrawlAt as string), year) },
        ago:
          p.daysSinceCrawl === null
            ? { text: "—", quiet: true }
            : { text: daysAgoText(p.daysSinceCrawl) },
      },
    })),
  ];
  return (
    <TableCard
      title="Last crawled by Google"
      aside="oldest first"
      nameLabel="Page"
      columns={[
        { id: "crawl", label: "Last crawl" },
        { id: "ago", label: "Days ago" },
      ]}
      rows={rows}
      limit={10}
      // Counts only from the whole list: never a part of it.
      loading={answer.isPending || (hasNextPage && !isFetchNextPageError)}
      error={answer.isError ? answer.error : undefined}
      onRetry={() => void (data ? fetchNextPage() : answer.refetch())}
      emptyText={NO_INSPECTION}
      titleTip={
        never > 0 ? (
          <InfoTip label="About last crawl">Pages marked “never” are unknown to Google.</InfoTip>
        ) : undefined
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Sitemaps (Google's own)
// ---------------------------------------------------------------------------

function GscSitemapsCard({ projectId, year }: { projectId: string; year: string }) {
  const connector = useSearchConnector();
  const answer = useQuery({
    queryKey: ["gsc", projectId, connector, "sitemaps"],
    queryFn: () => api<GscSitemapsAnswer>(forConnector(`${base(projectId)}/sitemaps`, connector)),
  });
  const data = answer.data;
  return (
    <TableCard
      title="Sitemaps"
      aside={data ? `Google · ${sitemapsLine(data.totals.sitemaps, data.totals.urls)}` : undefined}
      nameLabel="Sitemap"
      columns={[
        { id: "urls", label: "URLs" },
        { id: "submitted", label: "Submitted", hide: "narrow" },
        { id: "read", label: "Last read" },
        { id: "errors", label: "Errors", hide: "small" },
        { id: "warnings", label: "Warnings", hide: "small" },
      ]}
      rows={data ? gscSitemapRows(data.sitemaps, year) : []}
      loading={answer.isPending}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      emptyText="Google lists no sitemaps for this site."
      titleTip={
        data && (
          <InfoTip label="About these sitemaps">
            {[
              "URLs are what Google counted when it last read the sitemap. Google's “indexed” count is always 0 in its API, so it isn't shown.",
              ...sitemapsNote(
                "Google",
                data.totals.indexUrls,
                data.sitemaps.filter((x) => x.gone),
              ),
            ].join(" ")}
          </InfoTip>
        )
      }
    />
  );
}
