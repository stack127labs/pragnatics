// The Bing page's Crawl tab (`?view=crawl`), under the same header, controls
// and tab row as Overview, with the period line where Overview's Filter row
// puts it (no page filter: every number here is the whole site's). Top to
// bottom: Crawl overview (Quick glance: pages crawled, crawl errors and
// timeouts per day, blocked by robots.txt on the newest day, with a bar
// chart), HTTP responses (newest day's codes, read-only, then a daily
// stacked bar chart with a menu of which codes it shows, and a link to the
// Indexing page's broken pages), Index (in index or links in, a line), Pages
// Bing knows (a Top list with tabs and View all; a row opens its Page
// report), Sitemaps, the sitemap card
// with Google beside Bing, cards for Bing's site issues and backlinks only
// when Bing lists some, then quiet foot notes (including the lists Bing
// gives empty: empty means Bing's API lists none, not "no problems").
//
// Day counts are compared as averages per day (Bing leaves out some days);
// snapshots (index, links in, HTTP codes, blocked by robots.txt) are one
// day's value, never added up.
// Contract: docs/api.md, "The Crawl tab". Rules: lib/crawl.ts.

import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Chart } from "../../components/chart/Chart.tsx";
import { DropdownButton } from "../../components/dashboard/DropdownButton.tsx";
import { FullList, type FullListSort } from "../../components/dashboard/FullList.tsx";
import { OptionSelector } from "../../components/dashboard/OptionSelector.tsx";
import { QuickGlance } from "../../components/dashboard/QuickGlance.tsx";
import { StackedBar } from "../../components/dashboard/StackedBar.tsx";
import { TableCard, type TableColumn } from "../../components/dashboard/TableCard.tsx";
import { TopList, type TopListColumn } from "../../components/dashboard/TopList.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { reloading, useDelayedBusy, useHeldHeight } from "../../hooks/use-delayed-busy.ts";
import { useSettled } from "../../hooks/use-settled.ts";
import {
  type AnalyticsSearch,
  axisLabel,
  type CompareKey,
  compactNumber,
} from "../../lib/analytics.ts";
import { api } from "../../lib/api.ts";
import {
  type BingBacklinksAnswer,
  type BingCrawlAnswer,
  type BingCrawlPagesAnswer,
  type BingIssuesAnswer,
  type BingSitemapsAnswer,
  bingSitemapRows,
  bingSitemapsPath,
  CRAWL_PAGE_TABS,
  type CrawlPageTab,
  crawlFootNotes,
  crawlMetrics,
  crawlNote,
  crawlPagesNote,
  crawlSettingsNote,
  emptyListNotes,
  growthStart,
  type HttpChoice,
  type HttpFilter,
  httpDailySeries,
  httpEmptyText,
  httpFilterLabel,
  httpFilterOf,
  httpParts,
  type IndexMeasure,
  ISSUE_LISTS,
  indexView,
  isoDay,
  issueName,
  noCrawlText,
  shortDay,
  sitemapsLine,
  sitemapsNote,
  sizeText,
  timeDay,
  timeValue,
} from "../../lib/crawl.ts";
import { dayLabel } from "../../lib/date-range.ts";
import { nextPageState } from "../../lib/full-list.ts";
import { LOCALE } from "../../lib/locale.ts";
import { labelIndexes } from "../../lib/quick-glance.ts";
import { forConnector, useSearchConnector } from "../../lib/search-connector.ts";
import { legendLabels } from "../../lib/search-numbers.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { BothSitemapsCard, CardRow, FootNotes, QuietNotes } from "../search/crawl.tsx";

type Params = (extra: Record<string, string>) => URLSearchParams | null;
type CrawlQuery = {
  data?: BingCrawlAnswer;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isPlaceholderData: boolean;
  refetch: () => unknown;
};

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/bing`;

export function BingCrawl({
  projectId,
  crawl,
  compare,
  period,
  empty,
  listParams,
  rangeParams,
  slug,
  search,
  today,
}: {
  projectId: string;
  /** `GET bing/crawl` for the range and compare (the page asks: its header needs the answer). */
  crawl: CrawlQuery;
  compare: CompareKey;
  /** The period line ("Last 30 days, 31 Oct – 29 Nov 2026 vs 1 – 30 Oct"). */
  period: string;
  /** The line instead of the range's numbers when Bing has no crawl day in it. */
  empty: string | null;
  /** Bing calls with the range (never a page filter), plus the route's keys. */
  listParams: Params;
  /** The range alone (`range=…` or `from`/`to`): for sitemap growth. */
  rangeParams: string | null;
  /** The project's slug: page rows open their Page report, the HTTP card links to Indexing. */
  slug: string;
  /** The page's address: its range goes with a page row to its Page report. */
  search: AnalyticsSearch;
  /** Today (UTC): which year dates leave out. */
  today: string;
}) {
  const connector = useSearchConnector();
  const year = today.slice(0, 4);
  const a = crawl.data;
  const meta = crawl.isPlaceholderData ? undefined : a?.meta;
  const [selected, setSelected] = useState("crawled");
  const metrics = useMemo(() => (a ? crawlMetrics(a, compare) : []), [a, compare]);
  const legend = a?.meta ? legendLabels(a.meta.range, a.meta.previous) : null;
  // A range with days but no crawl numbers in any of them: one line, never dashes.
  const nothing = empty ?? (crawl.isPlaceholderData ? null : noCrawlText(a));
  const note = crawlNote(a, compare, selected);
  const navigate = useNavigate();
  // A page row opens its Page report for the same days.
  const onOpen = useCallback(
    (page: string) =>
      void navigate({
        to: "/p/$slug/page-report",
        params: { slug },
        search: { ...timeOnly(search), page },
      }),
    [navigate, slug, search],
  );

  const issues = useQuery({
    queryKey: ["bing", projectId, connector, "issues"],
    queryFn: () => api<BingIssuesAnswer>(forConnector(`${base(projectId)}/issues`, connector)),
  });
  const backlinks = useQuery({
    queryKey: ["bing", projectId, connector, "backlinks"],
    queryFn: () =>
      api<BingBacklinksAnswer>(forConnector(`${base(projectId)}/backlinks?limit=50`, connector)),
  });

  const [listOpen, setListOpen] = useState(false);

  return (
    <>
      {nothing ? (
        // Never zeros: a range with no Bing crawl day says so, plainly.
        <p className="py-10 text-center text-sm text-foreground-light">{nothing}</p>
      ) : (
        <>
          <QuickGlance
            hideTitle
            hidePeriod
            title="Crawl overview"
            metrics={metrics}
            selected={selected}
            onSelect={setSelected}
            periodLabel={period}
            currentLabel={legend?.current ?? "This period"}
            earlierLabel={legend?.earlier ?? "The period before"}
            defaultChartType="bar"
            loading={crawl.isPending}
            loadingCount={4}
            error={crawl.isError && !a ? crawl.error : undefined}
            onRetry={() => void crawl.refetch()}
            busy={reloading(crawl)}
            emptyText="Nothing in this range."
            chartControls={(late) =>
              note && !late ? <InfoTip label="About crawl numbers">{note}</InfoTip> : null
            }
          />
          <HttpResponsesCard crawl={crawl} year={year} slug={slug} />
          <IndexCard crawl={crawl} />
        </>
      )}

      <CrawlPagesCard
        projectId={projectId}
        params={listParams}
        onOpen={onOpen}
        onViewAll={() => setListOpen(true)}
        year={year}
      />
      <CrawlPagesFullList
        open={listOpen}
        onOpenChange={setListOpen}
        projectId={projectId}
        params={listParams}
        onOpen={onOpen}
        year={year}
      />

      <BingSitemapsCard projectId={projectId} range={rangeParams} year={year} />
      <BothSitemapsCard projectId={projectId} year={year} />
      <IssueCards issues={issues.data} backlinks={backlinks.data} year={year} />

      <FootNotes
        notes={crawlFootNotes(meta?.notes, [
          ...emptyListNotes(issues.data, backlinks.data, a),
          crawlSettingsNote(issues.data?.crawlSettings) ?? "",
        ])}
      />
    </>
  );
}

/** The range alone, for a page row's Page report (its filters and tabs start fresh). */
const timeOnly = (s: AnalyticsSearch): AnalyticsSearch => ({
  ...(s.range ? { range: s.range } : {}),
  ...(s.from ? { from: s.from } : {}),
  ...(s.to ? { to: s.to } : {}),
  ...(s.per ? { per: s.per } : {}),
  ...(s.compare ? { compare: s.compare } : {}),
});

// ---------------------------------------------------------------------------
// HTTP responses: newest-day breakdown (read-only) + daily stacked bar chart
// with a menu of which codes it shows
// ---------------------------------------------------------------------------

/** The chart menu's choices: every code, the errors together, or one code. */
const HTTP_OPTIONS: { value: HttpChoice; label: string }[] = (
  ["all", "errors", "5xx", "4xx", "301", "302", "2xx", "other"] as const
).map((value) => ({ value, label: httpFilterLabel(httpFilterOf(value)) }));

function HttpResponsesCard({
  crawl,
  year,
  slug,
}: {
  crawl: CrawlQuery;
  year: string;
  slug: string;
}) {
  const a = crawl.data;
  const [choice, setChoice] = useState<HttpChoice>("all");
  const filter: HttpFilter = httpFilterOf(choice);
  const daily = useMemo(() => httpDailySeries(a?.days ?? [], filter), [a?.days, filter]);
  const option = useMemo(() => {
    const stacked = daily.series.length > 1;
    const labels = daily.days.map((d) => axisLabel(d, "day", true));
    const shown = new Set(labelIndexes(daily.days.length, 640));
    return {
      grid: { left: 0, right: 4, top: 8, bottom: 0 },
      xAxis: {
        data: labels,
        axisLabel: {
          interval: (i: number) => shown.has(i),
          alignMinLabel: "left",
          alignMaxLabel: "right",
        },
      },
      yAxis: {
        splitNumber: 4,
        minInterval: 1,
        axisLabel: { formatter: compactNumber },
      },
      series: daily.series.map((s) => ({
        name: s.label,
        type: "bar",
        ...(stacked ? { stack: "http" } : {}),
        data: s.values,
        itemStyle: {
          color: s.color,
          borderRadius: stacked ? 0 : [2, 2, 0, 0],
        },
      })),
    };
  }, [daily]);

  return (
    <StackedBar
      title="HTTP responses"
      aside={
        a?.http ? (
          <span className="inline-flex items-center gap-1.5">
            {`Bing holds on ${shortDay(a.http.day, year)}`}
            <InfoTip label="About HTTP responses">
              {`Counts Bing holds on each day, not pages crawled that day and never added up. The rows show ${dayLabel(a.http.day)} (${a.http.total.toLocaleString(LOCALE)} in all).`}
            </InfoTip>
          </span>
        ) : undefined
      }
      parts={httpParts(a?.http ?? null)}
      loading={crawl.isPending}
      error={crawl.isError && !a ? crawl.error : undefined}
      onRetry={() => void crawl.refetch()}
      busy={reloading(crawl)}
      emptyText="Bing gave no HTTP codes for this range."
    >
      {daily.days.length > 0 && (
        <div className="mt-3 border-t border-border-muted pt-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-foreground-lighter">
              {filter === null
                ? "Each day's snapshot"
                : `${httpFilterLabel(filter)} · each day's snapshot`}
            </span>
            {/* Fixed width so changing the option or caption never moves the trigger. */}
            <DropdownButton
              variant="quiet"
              label="Responses shown"
              menuTitle="Responses shown"
              options={HTTP_OPTIONS}
              value={choice}
              onChange={setChoice}
              align="end"
              className="w-[13rem] max-w-[55%] shrink-0 justify-between"
            />
          </div>
          {daily.allZero ? (
            <div className="flex h-[190px] items-center justify-center px-4 text-center text-sm text-foreground-lighter">
              {httpEmptyText(filter)}
            </div>
          ) : (
            <figure aria-label={`${httpFilterLabel(filter)} on each day`} className="m-0">
              <Chart option={option} height={190} />
            </figure>
          )}
        </div>
      )}
      {/* Bing's codes are the whole site's: which pages are broken is on the Indexing page. */}
      {a?.http && (
        <div className="mt-3 flex min-h-6 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border-muted pt-2.5 text-xs">
          <span className="text-foreground-lighter">Site-wide totals</span>
          <Link
            to="/p/$slug/$section"
            params={{ slug, section: "indexing" }}
            hash="indexing-attention"
            className="rounded-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
          >
            Check broken pages in Indexing →
          </Link>
        </div>
      )}
    </StackedBar>
  );
}

// ---------------------------------------------------------------------------
// Index: pages in Bing's index or links in, one line, axis fitted to the data
// ---------------------------------------------------------------------------

const INDEX_OPTIONS: { value: IndexMeasure; label: string }[] = [
  { value: "inIndex", label: "In index" },
  { value: "linksIn", label: "Links in" },
];

function IndexCard({ crawl }: { crawl: CrawlQuery }) {
  const [measure, setMeasure] = useState<IndexMeasure>("inIndex");
  const view = indexView(crawl.data, measure);
  const label = INDEX_OPTIONS.find((o) => o.value === measure)?.label ?? "";
  const option = useMemo(() => {
    const points = view?.points ?? [];
    const labels = points.map((p) => axisLabel(p.time, "day", true));
    const shown = new Set(labelIndexes(points.length, 420));
    return {
      grid: { left: 0, right: 4, top: 8, bottom: 0 },
      xAxis: {
        data: labels,
        axisLabel: {
          interval: (i: number) => shown.has(i),
          alignMinLabel: "left",
          alignMaxLabel: "right",
        },
      },
      // Fitted to the data: the line's moves show, not a flat line near the top.
      yAxis: { scale: true, splitNumber: 4, axisLabel: { formatter: compactNumber } },
      series: [
        {
          name: label,
          type: "line",
          data: points.map((p) => p.value),
          areaStyle: { opacity: 0.08 },
        },
      ],
    };
  }, [view?.points, label]);
  const tone = !view ? null : view.change > 0 ? "good" : view.change < 0 ? "bad" : "flat";
  // A slow reload: after a moment the placeholder, at the height shown before.
  const body = useRef<HTMLDivElement>(null);
  const late = useDelayedBusy(reloading(crawl));
  const held = useHeldHeight(body, late);

  return (
    <Card role="region" aria-label="Index" className="flex min-w-0 flex-col px-3.5 pb-3 pt-3.5">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex items-center gap-1.5">
          <h2 className="text-[15px] font-medium leading-6 text-foreground">Index</h2>
          <InfoTip label="About index counts">What Bing holds on each day, not added up.</InfoTip>
        </div>
        <OptionSelector
          label="Index measure"
          options={INDEX_OPTIONS}
          value={measure}
          onChange={setMeasure}
          align="end"
          className="min-w-0"
        />
      </div>
      {crawl.isPending || late ? (
        <div ref={body} aria-busy className="flex flex-col gap-3" style={held}>
          <Skeleton className="h-7 w-40 rounded-sm" />
          <Skeleton className="h-[180px] w-full rounded-md" />
        </div>
      ) : !view ? (
        <div ref={body} className="py-6 text-sm text-foreground-lighter">
          Bing gave no index numbers for this range.
        </div>
      ) : (
        <div ref={body} aria-busy={reloading(crawl) || undefined} className="flex flex-col">
          <p className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-foreground-light">
            <span className="tabular text-[22px] leading-7 tracking-tight text-foreground">
              {view.value}
            </span>
            <span>on {view.on}</span>
            <span
              className={cn(
                "tabular rounded px-1.5 py-px text-xs",
                tone === "good" && "bg-brand-200 dark:bg-brand-default/10 text-brand-600",
                tone === "bad" && "bg-destructive/10 text-destructive",
                tone === "flat" && "bg-surface-300 text-foreground-light",
              )}
            >
              {view.changeText}
            </span>
            <span>since {view.since}</span>
          </p>
          <figure aria-label={`${label} on each day`} className="m-0">
            <Chart option={option} height={180} />
          </figure>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Pages Bing knows: tabs Most linked, Biggest, Newest found; View all
// ---------------------------------------------------------------------------

const crawledColumn = (year: string): TopListColumn => ({
  id: "crawled",
  label: "Last crawled",
  format: timeDay(year),
  width: 84,
  hide: "narrow",
});

function pageColumns(tab: CrawlPageTab, year: string): TopListColumn[] {
  const links: TopListColumn = { id: "links", label: "Links in", width: 64 };
  if (tab === "size")
    return [
      { id: "size", label: "Size", format: sizeText, width: 72 },
      { ...links, hide: "narrow" },
      crawledColumn(year),
    ];
  if (tab === "found")
    return [
      { id: "found", label: "Found", format: timeDay(year), width: 84 },
      { ...links, hide: "narrow" },
      crawledColumn(year),
    ];
  return [links, crawledColumn(year)];
}

const pageValues = (r: BingCrawlPagesAnswer["pages"][number]) => ({
  links: r.linksIn,
  size: r.documentSize,
  found: timeValue(r.discoveredAt),
  crawled: timeValue(r.lastCrawledAt),
});

function CrawlPagesCard({
  projectId,
  params,
  onOpen,
  onViewAll,
  year,
}: {
  projectId: string;
  params: Params;
  /** Opens a page's Page report. */
  onOpen: (page: string) => void;
  onViewAll: () => void;
  year: string;
}) {
  const connector = useSearchConnector();
  const [tab, setTab] = useState<CrawlPageTab>("links");
  const p = params({ limit: "10", sort: tab });
  const answer = useQuery({
    queryKey: ["bing", projectId, connector, "crawl-pages", p?.toString()],
    queryFn: () =>
      api<BingCrawlPagesAnswer>(forConnector(`${base(projectId)}/crawl/pages?${p}`, connector)),
    enabled: !!p,
    placeholderData: keepPreviousData,
  });
  const data = answer.data;
  const rows = useMemo(
    () =>
      (data?.pages ?? []).map((r) => {
        const values = pageValues(r);
        return {
          id: r.pageKey,
          name: r.pageKey,
          href: r.page,
          onClick: () => onOpen(r.pageKey),
          actionLabel: `Open the Page report for ${r.pageKey}`,
          value: values[tab === "links" ? "links" : tab],
          values,
        };
      }),
    [data, tab, onOpen],
  );
  const pagesTip = crawlPagesNote(data);
  return (
    <TopList
      title="Pages Bing knows"
      reserveTitleTip
      titleTip={pagesTip ? <InfoTip label="About these pages">{pagesTip}</InfoTip> : undefined}
      tabs={CRAWL_PAGE_TABS.map((t) => ({ id: t.id, label: t.label }))}
      selected={tab}
      onSelect={(id) => setTab(id as CrawlPageTab)}
      nameLabel="Page"
      columns={pageColumns(tab, year)}
      rows={rows}
      ordered
      // A date isn't an amount: no bars on Newest found.
      bars={tab !== "found"}
      loading={answer.isPending}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      busy={reloading(answer)}
      emptyText="Bing has given no page info yet. It is read once a week."
      onViewAll={onViewAll}
    />
  );
}

const PAGE = 50;

function CrawlPagesFullList({
  open,
  onOpenChange,
  projectId,
  params,
  onOpen,
  year,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  params: Params;
  /** Opens a page's Page report. */
  onOpen: (page: string) => void;
  year: string;
}) {
  const connector = useSearchConnector();
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<FullListSort>({ by: "links", dir: "desc" });
  const query = useSettled(search.trim());
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setSort({ by: "links", dir: "desc" });
  }, [open]);

  const p = open
    ? params({
        limit: String(PAGE),
        ...(query ? { search: query } : {}),
        sort: sort.by === "name" ? "page" : sort.by,
        dir: sort.dir,
      })
    : null;
  const list = useInfiniteQuery({
    queryKey: ["bing", projectId, connector, "crawl-pages-all", p?.toString()],
    queryFn: ({ pageParam, signal }) => {
      const q = new URLSearchParams(p ?? undefined);
      q.set("offset", String(pageParam));
      return api<BingCrawlPagesAnswer>(
        forConnector(`${base(projectId)}/crawl/pages?${q}`, connector),
        {
          signal,
        },
      );
    },
    initialPageParam: 0,
    getNextPageParam: (last, all) => (last.more ? all.length * PAGE : undefined),
    enabled: !!p,
    placeholderData: keepPreviousData,
  });
  const answers = list.data?.pages;
  const more = nextPageState(list);
  const rows = useMemo(
    () =>
      (answers ?? []).flatMap((a) =>
        a.pages.map((r) => ({
          id: r.pageKey,
          name: r.pageKey,
          href: r.page,
          onClick: () => {
            onOpenChange(false);
            onOpen(r.pageKey);
          },
          actionLabel: `Open the Page report for ${r.pageKey}`,
          values: pageValues(r),
        })),
      ),
    [answers, onOpen, onOpenChange],
  );
  const first = answers?.[0];
  return (
    <FullList
      open={open}
      onOpenChange={onOpenChange}
      title="Pages Bing knows"
      nameLabel="Page"
      columns={[
        { id: "links", label: "Links in", main: true },
        { id: "size", label: "Size", format: sizeText },
        { id: "found", label: "Found", format: timeDay(year) },
        { id: "crawled", label: "Last crawled", shortLabel: "Crawled", format: timeDay(year) },
      ]}
      rows={rows}
      sort={sort}
      onSortChange={setSort}
      search={search}
      onSearchChange={setSearch}
      total={first?.total}
      mainTotal={0}
      hasMore={more.hasMore}
      loadingMore={more.loadingMore}
      onLoadMore={() => void list.fetchNextPage()}
      moreError={more.moreError}
      onRetryMore={() => void list.fetchNextPage()}
      loading={list.isPending}
      error={list.isError && !list.data ? list.error : undefined}
      onRetry={() => void list.refetch()}
      emptyText="Bing has given no page info yet."
      note={<QuietNotes notes={[crawlPagesNote(first)]} />}
    />
  );
}

// ---------------------------------------------------------------------------
// Sitemaps (Bing's own), site issues and backlinks
// ---------------------------------------------------------------------------

function BingSitemapsCard({
  projectId,
  range,
  year,
}: {
  projectId: string;
  /** Growth counts from the range's start. */
  range: string | null;
  year: string;
}) {
  const connector = useSearchConnector();
  const answer = useQuery({
    queryKey: ["bing", projectId, connector, "sitemaps", range],
    queryFn: () =>
      api<BingSitemapsAnswer>(forConnector(bingSitemapsPath(projectId, range), connector)),
    enabled: range !== null,
    placeholderData: keepPreviousData,
  });
  const data = answer.data;
  const start = data ? growthStart(data.sitemaps) : null;
  const columns: TableColumn[] = [
    { id: "status", label: "Status" },
    { id: "urls", label: "URLs" },
    {
      id: "growth",
      label: start ? `Since ${shortDay(start, year)}` : "Change",
      spokenLabel: start ? `Change since ${dayLabel(start)}` : "Change",
      hide: "narrow",
      fromAnswer: true,
    },
    { id: "submitted", label: "Submitted", hide: "narrow" },
    { id: "read", label: "Last read", hide: "small" },
  ];
  // The newest snapshot of Bing's list (sitemaps are read daily, not by crawl day).
  const day = data?.sitemaps.reduce<string | null>((d, x) => (d && d > x.day ? d : x.day), null);
  return (
    <TableCard
      title="Sitemaps"
      aside={
        data
          ? `Bing${day ? `, ${shortDay(day, year)}` : ""} · ${sitemapsLine(data.totals.sitemaps, data.totals.urls)}`
          : undefined
      }
      nameLabel="Sitemap"
      columns={columns}
      rows={data ? bingSitemapRows(data.sitemaps, year) : []}
      loading={answer.isPending}
      busy={reloading(answer)}
      error={answer.isError && !data ? answer.error : undefined}
      onRetry={() => void answer.refetch()}
      emptyText="Bing lists no sitemaps for this site."
      titleTip={
        data && (
          <InfoTip label="About these sitemaps">
            {[
              ...sitemapsNote(
                "Bing",
                data.totals.indexUrls,
                data.sitemaps.filter((s) => s.gone),
              ),
              "Last read times are UTC.",
            ].join(" ")}
          </InfoTip>
        )
      }
    />
  );
}

/** A card per list Bing gives rows in; empty lists are quiet foot notes instead. */
function IssueCards({
  issues,
  backlinks,
  year,
}: {
  issues?: BingIssuesAnswer;
  backlinks?: BingBacklinksAnswer;
  year: string;
}) {
  const lists = ISSUE_LISTS.filter((l) => (issues?.counts[l.kind] ?? 0) > 0);
  const cards = [
    ...lists.map((l) => (
      <TableCard
        key={l.kind}
        title={l.title}
        aside={`${(issues?.counts[l.kind] ?? 0).toLocaleString(LOCALE)} listed by Bing`}
        nameLabel="URL"
        columns={[{ id: "since", label: "Since" }]}
        rows={(issues?.issues ?? [])
          .filter((i) => i.kind === l.kind)
          .map((i) => ({
            id: `${i.kind}\u0000${i.item}`,
            name: issueName(i.item),
            cells: { since: { text: shortDay(i.day, year) } },
          }))}
        limit={10}
      />
    )),
    ...(backlinks && !backlinks.empty
      ? [
          <TableCard
            key="backlinks"
            title="Backlinks"
            aside={`${backlinks.total.toLocaleString(LOCALE)} listed by Bing`}
            nameLabel="Linking page"
            columns={[
              { id: "page", label: "To", align: "left", hide: "small" },
              { id: "since", label: "Since" },
            ]}
            rows={backlinks.backlinks.map((b) => ({
              id: `${b.page}\u0000${b.sourceUrl}`,
              name: b.sourceUrl,
              cells: {
                page: { text: b.pageKey, title: b.page },
                since: { text: shortDay(isoDay(b.since), year) },
              },
            }))}
            limit={10}
          />,
        ]
      : []),
  ];
  if (!cards.length) return null;
  return <CardRow>{cards}</CardRow>;
}
