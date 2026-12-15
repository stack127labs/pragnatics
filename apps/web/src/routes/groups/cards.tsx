// The group dashboard's own cards and answers (dashboard.tsx), next to the
// report cards it shares with the Page report (components/report/):
//   ReachCard       How visits reach the group: one Stacked bar, visits that
//                   started on a page of the group and visits that came from
//                   other pages (`GET …/groups/GROUP/reach`)
//   HealthCards     one Stacked bar per connected search engine, "Google" and
//                   "Bing": what it knows of the group's pages
//                   (`GET …/groups/GROUP/health`, useGroupHealth), with the
//                   API's own labels (Bing has no index status per page);
//                   then "Site check", what each page answered Pragnatics'
//                   own site reader when last read
//   useGroupSearch  both engines' numbers and terms with `group=ID`
//                   (`gsc/totals`, `gsc/queries`, `bing/totals`, `bing/terms`),
//                   for the Search cards and Quick glance's search tiles
//   GroupRevenue    the Revenue section's block (tiles, a bar by network),
//                   then the group's top earning pages and View all
//                   (`ads/totals`, `ads/pages` with `group=ID`); never adds
//                   revenue across currencies
// Each card has its place before its numbers come (skeletons of the same
// size), so nothing under it moves.

import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Component, type ReactNode, useMemo, useState } from "react";
import { Failed } from "../../components/dashboard/Failed.tsx";
import { FullList, type FullListSort } from "../../components/dashboard/FullList.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { StackedBar } from "../../components/dashboard/StackedBar.tsx";
import { TopList, type TopListColumn } from "../../components/dashboard/TopList.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { RevenueBlocks } from "../../components/report/RevenueBlocks.tsx";
import type { SearchData } from "../../components/report/SearchCards.tsx";
import { SourceLabel } from "../../components/report/SourceLabel.tsx";
import { reloading } from "../../hooks/use-delayed-busy.ts";
import { useSettled } from "../../hooks/use-settled.ts";
import {
  type AdsPagesAnswer,
  type AdsTotalsAnswer,
  AT_LEAST_PAGES,
  noDataText as adsNoData,
  adsParams,
  currencyMixedText,
  money,
  perDayOnlyText,
} from "../../lib/ads-page.ts";
import { type AnalyticsSearch, fullNumber } from "../../lib/analytics.ts";
import { pageHref } from "../../lib/analytics-page.ts";
import { api } from "../../lib/api.ts";
import { type BingTotalsAnswer, bingParams } from "../../lib/bing-page.ts";
import { OWN_SOURCE } from "../../lib/cards.ts";
import { spanLabel } from "../../lib/date-range.ts";
import {
  bingParts,
  currenciesNote,
  type Engine,
  googleParts,
  type HealthAnswer,
  type ReachAnswer,
  rangeParams,
  reachEmpty,
  reachNote,
  reachParts,
  rpmOf,
  siteParts,
  visitsText,
  withGroup,
} from "../../lib/group-dashboard.ts";
import { type GscTotalsAnswer, gscParams } from "../../lib/gsc-page.ts";
import type { PageGroup } from "../../lib/page-groups.ts";
import { groupRevenueBlock } from "../../lib/report-cards.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

/**
 * Keeps one service's section to itself: an answer it can't show (a service
 * changed what it sends) fails that section with Retry, not the whole page.
 */
export class SectionBoundary extends Component<
  { what: string; children: ReactNode },
  { error: unknown }
> {
  override state = { error: null as unknown };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    if (this.state.error === null) return this.props.children;
    return (
      <Card className="px-4 py-6">
        <Failed
          what={this.props.what}
          error={this.state.error}
          onRetry={() => this.setState({ error: null })}
        />
      </Card>
    );
  }
}

const shortDay = (day: string) => spanLabel(day, day, { year: false });

const groupPath = (projectId: string, groupId: string, route: string) =>
  `/projects/${encodeURIComponent(projectId)}/groups/${encodeURIComponent(groupId)}/${route}`;

// ---------------------------------------------------------------------------
// How visits reach the group
// ---------------------------------------------------------------------------

export function ReachCard({
  projectId,
  group,
  params,
}: {
  projectId: string;
  group: PageGroup;
  /** The page's stats query: its range and connector. */
  params: URLSearchParams | null;
  service: string;
}) {
  const p = rangeParams(params);
  const answer = useQuery({
    queryKey: ["group-reach", projectId, group.id, p?.toString()],
    queryFn: () => api<ReachAnswer>(`${groupPath(projectId, group.id, "reach")}?${p}`),
    enabled: !!p,
    placeholderData: keepPreviousData,
  });
  const data = answer.data;
  const parts = reachParts(data, group.name);
  const reachLine = reachNote(data, parts.length);
  const empty = reachEmpty(data);
  const visits = visitsText(data?.visits);
  return (
    <StackedBar
      title={`How visits reach ${group.name}`}
      // The visits counted, and why only these (reachNote) in an ⓘ beside them.
      aside={
        (visits || reachLine) && (
          <span className="inline-flex items-center gap-1.5">
            {visits}
            {reachLine && (
              <InfoTip label="About these visits" tone="warning">
                {reachLine}
              </InfoTip>
            )}
          </span>
        )
      }
      parts={parts}
      loading={answer.isPending && !!p}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      busy={reloading(answer)}
      emptyText={
        <>
          {empty.text}
          {empty.why && (
            <InfoTip label="Why only these visits?" className="ml-1.5 align-middle">
              {empty.why}
            </InfoTip>
          )}
        </>
      }
      // At least its loading height (the bar and four lines), so the cards
      // under it don't move up when its two rows come. Not the answer's
      // notes: they are written for scripts (field names); the empty line
      // and the aside's ⓘ say in plain words when the days can't tell
      // (reachEmpty, reachNote).
      className="min-h-[186px]"
    />
  );
}

// ---------------------------------------------------------------------------
// Search engines' view of the group's pages
// ---------------------------------------------------------------------------

const HEALTH: Record<
  Engine,
  { title: string; parts: (h: HealthAnswer | undefined) => ReturnType<typeof googleParts> }
> = {
  google: { title: "Google", parts: googleParts },
  bing: { title: "Bing", parts: bingParts },
};

/** What the connected search engines know of the group's pages (the cards and the chips). */
export function useGroupHealth(projectId: string, groupId: string, range: URLSearchParams | null) {
  return useQuery({
    queryKey: ["group-health", projectId, groupId, range?.toString()],
    queryFn: () => api<HealthAnswer>(`${groupPath(projectId, groupId, "health")}?${range}`),
    // Always: the site check (Pragnatics' own reads) needs no search engine.
    enabled: !!range,
    placeholderData: keepPreviousData,
  });
}

export function HealthCards({
  projectId,
  groupId,
  engines,
  range,
}: {
  projectId: string;
  groupId: string;
  /** The connected engines: only these get a card. */
  engines: Engine[];
  /** The page's range (and analytics connector). */
  range: URLSearchParams | null;
}) {
  const answer = useGroupHealth(projectId, groupId, range);
  const data = answer.data;
  const common = {
    loading: answer.isPending && !!range,
    error: answer.isError && !data ? answer.error : undefined,
    onRetry: () => void answer.refetch(),
    busy: reloading(answer),
    subTips: true,
    // The loaded card's height (three parts), kept while
    // loading, so the sections under them don't move. No notes: the
    // answer's are written for scripts (field names), and the parts'
    // second lines say the same for people.
    // Alone (no search engine), the site check keeps a smaller place.
    className: engines.length ? "min-h-[200px]" : "min-h-[160px]",
  };
  const count = engines.length + 1;
  return (
    <div
      className={cn(
        "grid grid-cols-1 gap-4",
        count > 1 && "@min-[680px]:grid-cols-2",
        count > 2 && "@min-[1000px]:grid-cols-3",
      )}
    >
      {engines.map((engine) => (
        <StackedBar
          key={engine}
          title={HEALTH[engine].title}
          aside={
            data
              ? engine === "google" && data.google?.asOf
                ? `Google's answers to ${shortDay(data.google.asOf)}`
                : `${fullNumber(data.pages.total)} ${data.pages.total === 1 ? "page" : "pages"}`
              : undefined
          }
          parts={HEALTH[engine].parts(data)}
          emptyText="No pages in this group."
          {...common}
        />
      ))}
      {/* Pragnatics' own site reader: what each page answered when last read. */}
      <StackedBar
        title="Site check"
        aside={<SourceLabel source={OWN_SOURCE} className="text-xs" />}
        parts={siteParts(data)}
        emptyText={
          data?.pages.total === 0
            ? "No pages in this group."
            : "Pragnatics hasn't read this group's pages yet."
        }
        {...common}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Both engines' numbers for the group (with the period before) and their top
 * 50 terms, asked only for the connected engines: the Search cards and Quick
 * glance's Search clicks and Avg position tiles read the same answers.
 */
export function useGroupSearch(
  projectId: string,
  groupId: string,
  engines: Engine[],
  search: AnalyticsSearch,
): SearchData {
  const google = engines.includes("google");
  const bing = engines.includes("bing");
  const enc = encodeURIComponent(projectId);
  const gTotalsP = google ? withGroup(gscParams(search, [], {}, { compare: true }), groupId) : null;
  const gQueriesP = google ? withGroup(gscParams(search, [], { limit: "50" }), groupId) : null;
  const bTotalsP = bing ? withGroup(bingParams(search, [], {}, { compare: true }), groupId) : null;
  const bTermsP = bing ? withGroup(bingParams(search, [], { limit: "50" }), groupId) : null;
  const gTotals = useQuery({
    queryKey: ["gsc", projectId, "group-totals", gTotalsP?.toString()],
    queryFn: () => api<GscTotalsAnswer>(`/projects/${enc}/gsc/totals?${gTotalsP}`),
    enabled: !!gTotalsP,
    placeholderData: keepPreviousData,
  });
  const gQueries = useQuery({
    queryKey: ["gsc", projectId, "group-queries", gQueriesP?.toString()],
    queryFn: () => api<Record<string, unknown>>(`/projects/${enc}/gsc/queries?${gQueriesP}`),
    enabled: !!gQueriesP,
    placeholderData: keepPreviousData,
  });
  const bTotals = useQuery({
    queryKey: ["bing", projectId, "group-totals", bTotalsP?.toString()],
    queryFn: () => api<BingTotalsAnswer>(`/projects/${enc}/bing/totals?${bTotalsP}`),
    enabled: !!bTotalsP,
    placeholderData: keepPreviousData,
  });
  const bTerms = useQuery({
    queryKey: ["bing", projectId, "group-terms", bTermsP?.toString()],
    queryFn: () => api<Record<string, unknown>>(`/projects/${enc}/bing/terms?${bTermsP}`),
    enabled: !!bTermsP,
    placeholderData: keepPreviousData,
  });
  return { google, bing, gTotals, gQueries, bTotals, bTerms };
}

// ---------------------------------------------------------------------------
// Revenue
// ---------------------------------------------------------------------------

const ALL_ADS = { all: true } as const;
const PAGE = 50;

const revenueColumns = (currency: string | null): TopListColumn[] => {
  const fmt = (v: number) => money(v, currency) ?? "—";
  return [
    { id: "revenue", label: "Revenue", format: fmt, atLeast: true, width: 88 },
    { id: "rpm", label: "RPM", spokenLabel: "Revenue per 1,000 views", format: fmt, width: 72 },
  ];
};

/** The group's revenue totals (`ads/totals` with `group=ID`): the Revenue section and Quick glance's tiles. */
export function useGroupAdsTotals(
  projectId: string,
  groupId: string,
  search: AnalyticsSearch,
  on: boolean,
) {
  const totalsP = on ? withGroup(adsParams(search, ALL_ADS), groupId) : null;
  return useQuery({
    queryKey: ["ads", projectId, "group-totals", totalsP?.toString()],
    queryFn: () =>
      api<AdsTotalsAnswer>(`/projects/${encodeURIComponent(projectId)}/ads/totals?${totalsP}`),
    enabled: !!totalsP,
    placeholderData: keepPreviousData,
  });
}

export function GroupRevenue({
  projectId,
  groupId,
  search,
  hostname,
  names,
}: {
  projectId: string;
  groupId: string;
  search: AnalyticsSearch;
  hostname?: string;
  /** The project's ad connectors' names by ID, for the bar's legend. */
  names: ReadonlyMap<string, string>;
}) {
  const pagesP = withGroup(adsParams(search, ALL_ADS, { limit: "10", sort: "revenue" }), groupId);
  const totals = useGroupAdsTotals(projectId, groupId, search, true);
  const pages = useQuery({
    queryKey: ["ads", projectId, "group-pages", pagesP?.toString()],
    queryFn: () =>
      api<AdsPagesAnswer>(`/projects/${encodeURIComponent(projectId)}/ads/pages?${pagesP}`),
    enabled: !!pagesP,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const [open, setOpen] = useState(false);

  const t = totals.data;
  const mixed =
    currenciesNote(t?.connectors.map((c) => c.currency) ?? []) ??
    currencyMixedText(pages.error) ??
    null;
  const currency = t?.currency ?? pages.data?.currency ?? null;
  const block = useMemo(() => (mixed ? null : groupRevenueBlock(t, names)), [mixed, t, names]);
  const noData = adsNoData(t?.meta);
  const rows = useMemo(
    () =>
      (pages.data?.pages ?? []).map((r) => ({
        id: r.pageKey,
        name: r.pageKey,
        href: pageHref("page", r.pageKey, hostname),
        value: r.revenue === null ? null : Number(r.revenue),
        values: { rpm: rpmOf(r) },
        atLeast: r.atLeast,
      })),
    [pages.data, hostname],
  );
  const empty =
    mixed ??
    noData ??
    // Networks that give revenue per day only have no pages to list.
    perDayOnlyText(t?.meta.connectors.map((c) => c.type) ?? []) ??
    "No ad revenue from this group's pages in this range.";

  return (
    <>
      <RevenueBlocks
        blocks={block ? [block] : []}
        days={revenueDaysOf(t?.meta)}
        emptyText={mixed ?? noData ?? "No ad revenue from this group's pages in this range."}
        loading={totals.isPending}
        error={totals.isError && !totals.data && !mixed ? totals.error : undefined}
        what="the group's revenue"
        onRetry={() => void totals.refetch()}
        busy={reloading(totals)}
        after={
          !mixed &&
          !noData && (
            <TopList
              title="Top earning pages"
              nameLabel="Page"
              rows={rows}
              ordered
              columns={revenueColumns(currency)}
              loading={pages.isPending}
              error={pages.isError && !pages.data ? pages.error : undefined}
              onRetry={() => void pages.refetch()}
              busy={reloading(pages)}
              keepHeight
              emptyText={empty}
              onViewAll={() => setOpen(true)}
              // "≥" on a row: why, in a tip (the block above says it when its numbers have it).
              aside={
                rows.some((r) => r.atLeast) && !block?.atLeast ? (
                  <InfoTip label="About ≥">{AT_LEAST_PAGES}</InfoTip>
                ) : undefined
              }
            />
          )
        }
      />
      <RevenueFullList
        open={open}
        onOpenChange={setOpen}
        projectId={projectId}
        groupId={groupId}
        search={search}
        hostname={hostname}
        currency={currency}
      />
    </>
  );
}

/**
 * The days the networks' revenue covers, by the bar ("7 Nov – 6 Dec"; they
 * report days late, so the newest days can be missing: its tooltip says so).
 * Null before the answer and on a range without ad data.
 */
function revenueDaysOf(meta: AdsTotalsAnswer["meta"] | undefined): string | null {
  if (!meta || meta.range.noData) return null;
  const end = meta.newestDay && meta.newestDay < meta.to ? meta.newestDay : meta.to;
  return spanLabel(meta.from, end, { year: false });
}

const ADS_SORT: Record<string, string> = { revenue: "revenue", rpm: "rpm", name: "page" };

function RevenueFullList({
  open,
  onOpenChange,
  projectId,
  groupId,
  search,
  hostname,
  currency,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  groupId: string;
  search: AnalyticsSearch;
  hostname?: string;
  currency: string | null;
}) {
  const [text, setText] = useState("");
  const [sort, setSort] = useState<FullListSort>({ by: "revenue", dir: "desc" });
  const query = useSettled(text.trim());
  const base = withGroup(
    adsParams(search, ALL_ADS, {
      limit: String(PAGE),
      sort: ADS_SORT[sort.by] ?? "revenue",
      dir: sort.dir,
      ...(query ? { search: query } : {}),
    }),
    groupId,
  );
  const list = useInfiniteQuery({
    queryKey: ["ads", projectId, "group-pages-all", base?.toString()],
    queryFn: ({ pageParam }) => {
      const p = new URLSearchParams(base ?? undefined);
      p.set("offset", String(pageParam));
      return api<AdsPagesAnswer>(`/projects/${encodeURIComponent(projectId)}/ads/pages?${p}`);
    },
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.more ? all.length * PAGE : undefined),
    enabled: open && !!base,
    placeholderData: keepPreviousData,
  });
  const answers = list.data?.pages;
  const rows = useMemo(
    () =>
      (answers ?? []).flatMap((a) =>
        a.pages.map((r) => ({
          id: r.pageKey,
          name: r.pageKey,
          href: pageHref("page", r.pageKey, hostname),
          values: {
            revenue: r.revenue === null ? null : Number(r.revenue),
            rpm: rpmOf(r),
            pageviews: r.pageviews,
          },
          atLeast: r.atLeast,
        })),
      ),
    [answers, hostname],
  );
  const fmt = (v: number) => money(v, currency) ?? "—";
  return (
    <FullList
      open={open}
      onOpenChange={onOpenChange}
      title="Revenue"
      nameLabel="Page"
      columns={[
        { id: "revenue", label: "Revenue", format: fmt, atLeast: true },
        { id: "rpm", label: "RPM", format: fmt },
        { id: "pageviews", label: "Views" },
      ]}
      rows={rows}
      sort={sort}
      onSortChange={setSort}
      search={text}
      onSearchChange={setText}
      total={answers?.[0]?.total ?? null}
      hasMore={list.hasNextPage && !list.isFetchNextPageError}
      loadingMore={list.isFetchingNextPage}
      onLoadMore={() => void list.fetchNextPage()}
      moreError={list.isFetchNextPageError ? list.error : undefined}
      onRetryMore={() => void list.fetchNextPage()}
      loading={list.isPending}
      error={list.isError && !list.data ? (currencyMixedText(list.error) ?? list.error) : undefined}
      onRetry={() => void list.refetch()}
      emptyText="No ad revenue from this group's pages in this range."
      note={
        <Note look="plain" className={cn("text-xs")}>
          RPM is revenue per 1,000 of the site's own pageviews when known, else the network's.
        </Note>
      }
    />
  );
}
