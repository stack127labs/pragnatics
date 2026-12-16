// /p/SLUG/page-report?page=PAGE: one page of the website, every source at
// once. Top to bottom: the search box with the range and Compare on its
// right (no page header: the box is the top of the page), then for a page
// its address, its title and the chips (read-only status pills: status,
// Google's index, what Bing has, sitemap; amber and red for problems; then
// link chips to the page's groups), the jump links (sticky), and one long page of the report cards
// (components/report/), in the order a page group's page has them too: Quick
// glance, Traffic, Search, Indexing, Links, Revenue; then this
// page's own Technical and SEO details. Every block of numbers names its
// source. A section whose source isn't connected says what to connect in one
// line. Before any search: a short hint and the recent searches (kept in this
// browser).
//
// The page lives in the address (`?page=`, as typed or picked: a path or a
// full address), so a report can be shared and reloaded. The server reads it
// (`GET …/page-report?url=`) and answers the page's key, which every number
// is filtered by. The live check (`POST …/page-report/check`) runs when the
// report opens and on Check again.
//
// Controls never move: the box, the range and Compare are first and keep
// their heights; the address, title and chips are one line each (the chips
// scroll sideways), so the jump links under them sit at one height for every
// page and while loading; "Check again" is the last thing on the Technical
// heading's row, a button of a fixed width.

import { getRouteApi, Link, useParams } from "@tanstack/react-router";
import { FileSearch, Globe } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Failed } from "../../components/dashboard/Failed.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { ChipRow } from "../../components/report/Chips.tsx";
import { LinksSection } from "../../components/report/Links.tsx";
import { InternalLinksCard } from "../../components/report/LinksCards.tsx";
import { RevenueBlocks } from "../../components/report/RevenueBlocks.tsx";
import { SearchCards } from "../../components/report/SearchCards.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { useToday } from "../../hooks/use-today.ts";
import { type Change, compareOf, withChoice } from "../../lib/analytics.ts";
import { periodLine, rangeValue } from "../../lib/analytics-page.ts";
import type { Project } from "../../lib/api.ts";
import { isAd, isAnalytics } from "../../lib/connectors.ts";
import { rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import {
  backlinksView,
  connectLine,
  currencyNote,
  type LiveCheck,
  type PageReport as Report,
  readRecent,
  redirectOf,
  revenueByCurrency,
  revenueDays,
  revenueEmptyText,
  SECTIONS,
  type SectionId,
  type StatusChip,
  saveRecent,
  sectionAnchor,
  shortUrl,
  statusChips,
} from "../../lib/page-report.ts";
import {
  type PageReportSearch,
  pageSearch,
  timeFrameOf,
  withPage,
} from "../../lib/page-report-search.ts";
import { useProjects } from "../../lib/projects.ts";
import {
  analyticsSource,
  pageRevenueBlocks,
  revenueSource,
  searchSource,
  sourceMenu,
} from "../../lib/report-cards.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { Controls, headerRowClass } from "../analytics/controls.tsx";
import { SectionBoundary } from "../groups/cards.tsx";
import {
  useBacklinkList,
  useInspectionHistory,
  useLiveCheck,
  usePageReport,
  useRevenue,
  useSearchNumbers,
} from "./data.ts";
import { ConnectLine, LinkChipChevron, linkChipClass, Section, StatusPill } from "./parts.tsx";
import { withReadFailures } from "./reader.ts";
import { SearchBox } from "./search-box.tsx";
import { BacklinksCard, CheckAgain, Indexing, Seo, Technical } from "./sections.tsx";
import { Traffic } from "./traffic.tsx";

const route = getRouteApi("/p/$slug/page-report");

export function PageReportRoute() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  if (!project) return null;
  return <PageReportScreen key={project.id} project={project} />;
}

function PageReportScreen({ project }: { project: Project }) {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const tz = project.timeZone;
  const page = search.page ?? "";

  useEffect(() => {
    document.title = `${page ? `${page} · ` : ""}Page report · ${project.name} · ${APP_NAME}`;
  }, [page, project.name]);

  const today = useToday(tz);

  const [recent, setRecent] = useState(() => readRecent(project.id));
  const open = useCallback(
    (next: string) => {
      setRecent(saveRecent(project.id, next));
      void navigate({ search: (prev: PageReportSearch) => withPage(prev, next) });
    },
    [navigate, project.id],
  );
  const setChoice = useCallback(
    (change: Change) =>
      void navigate({
        search: (prev: PageReportSearch) => ({
          ...withChoice(timeFrameOf(prev), change),
          page: prev.page,
        }),
        resetScroll: false,
      }),
    [navigate],
  );
  // The Source menu: the project's analytics tools (shown with two or more).
  const { sources } = sourceMenu(project.connectors ?? [], search);

  return (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <div className="@container flex flex-col gap-4">
        {/* The box, with the range and Compare on its right (under it on a
            narrower page), as the heading is on every page with the controls. */}
        <div className={headerRowClass({ sources })}>
          <SearchBox projectId={project.id} value={page} recent={recent} onOpen={open} />
          <Controls
            search={timeFrameOf(search)}
            today={today}
            timeZone={tz}
            weekStart={project.weekStart}
            sources={sources}
            onChange={setChoice}
          />
        </div>
        {page ? (
          <PageReportBody key={page} project={project} input={page} today={today} />
        ) : (
          <Start recent={recent} onOpen={open} />
        )}
      </div>
    </PageContainer>
  );
}

/** Before any search: what the box takes, and the recent searches. */
function Start({ recent, onOpen }: { recent: string[]; onOpen: (page: string) => void }) {
  return (
    <div className="flex flex-col gap-4 pt-2">
      <EmptyStatePresentational
        icon={FileSearch}
        title="See one page from every side"
        description="Type part of a path to pick a page, or paste its full address and press Enter. The report shows its traffic, search, index status, live check, SEO, revenue and backlinks."
      >
        {recent.length > 0 && (
          <div className="flex w-full max-w-md flex-col items-center gap-2">
            <p className="text-xs text-foreground-lighter">Recent</p>
            <ul className="flex flex-wrap justify-center gap-1.5">
              {recent.map((r) => (
                <li key={r}>
                  <button
                    type="button"
                    onClick={() => onOpen(r)}
                    className="max-w-[18rem] truncate rounded-full border px-2.5 py-0.5 font-mono text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
                    title={r}
                  >
                    {r}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </EmptyStatePresentational>
    </div>
  );
}

function PageReportBody({
  project,
  input,
  today,
}: {
  project: Project;
  input: string;
  today: string;
}) {
  const report = usePageReport(project.id, input);
  const r = report.data;
  // The live check goes to the server's address for the page (else as typed), once the report
  // says it is on the site. Without the project's domains the server can't open any page: no check.
  const target = r?.onSite && !r.noDomains ? (r.url ?? input) : null;
  const check = useLiveCheck(project.id, target);

  if (report.isError && !r)
    return (
      <>
        <HeaderSkeleton still />
        <Failed
          what="the page report"
          error={report.error}
          onRetry={() => void report.refetch()}
          className="py-2"
        />
      </>
    );
  if (!r) return <HeaderSkeleton />;
  if (!r.onSite)
    return (
      <EmptyStatePresentational
        icon={Globe}
        title="Not a page of this site"
        description={r.reason ?? `${shortUrl(input)} isn't on ${project.name}'s domains.`}
      />
    );
  return <Loaded project={project} report={r} input={input} today={today} check={check} />;
}

const ROW = "h-5";

/** The address, title and chips' places while the report loads: the same heights. */
function HeaderSkeleton({ still = false }: { still?: boolean }) {
  return (
    <div className="flex flex-col gap-4" aria-busy={!still || undefined}>
      <header className="flex flex-col gap-1.5">
        <div className={cn(ROW, "flex items-center")}>
          <Skeleton className="h-3 w-56" />
        </div>
        <div className="flex h-8 items-center">
          <Skeleton className="h-5 w-80 max-w-full" />
        </div>
        <ChipRow loading />
      </header>
      <JumpLinks disabled />
      {!still && (
        <>
          <Card>
            <div className="grid grid-cols-2 gap-px border-b bg-border @min-[560px]:grid-cols-4">
              {Array.from({ length: 4 }, (_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: skeleton placeholders have no identity
                <div key={i} className="flex flex-col gap-2 bg-surface-100 p-3">
                  <Skeleton className="h-3 w-20" />
                  <Skeleton className="h-6 w-24" />
                  <Skeleton className="h-3 w-16" />
                </div>
              ))}
            </div>
            <div className="p-3">
              <Skeleton className="h-[240px] w-full" />
            </div>
          </Card>
          <div className="grid grid-cols-1 gap-4 @min-[680px]:grid-cols-2">
            <Card className="p-4">
              <Skeleton className="mb-3 h-4 w-32" />
              <div className="flex flex-col gap-2">
                <Skeleton className="h-6 w-full" />
                <Skeleton className="h-6 w-5/6" />
                <Skeleton className="h-6 w-2/3" />
              </div>
            </Card>
            <Card className="p-4">
              <Skeleton className="mb-3 h-4 w-32" />
              <div className="flex flex-col gap-2">
                <Skeleton className="h-6 w-full" />
                <Skeleton className="h-6 w-4/5" />
                <Skeleton className="h-6 w-3/4" />
              </div>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}

function Loaded({
  project,
  report,
  input,
  today,
  check,
}: {
  project: Project;
  report: Report;
  input: string;
  today: string;
  check: ReturnType<typeof useLiveCheck>;
}) {
  const search = route.useSearch();
  const sources = report.sources;
  const connectors = project.connectors ?? [];
  const primary = sources.analytics
    ? connectors.find((c) => c.primary && isAnalytics(c.type))
    : undefined;
  // The analytics tool the traffic numbers come from: the Source menu's, else the primary.
  const tool = primary ? sourceMenu(connectors, search).tool : undefined;
  const adNetworks = useMemo(
    () => (sources.ads ? connectors.filter((c) => isAd(c.type)) : []),
    [connectors, sources.ads],
  );
  const pageKey = report.pageKey;
  const pSearch = useMemo(
    () => (pageKey ? pageSearch(search, pageKey) : timeFrameOf(search)),
    [search, pageKey],
  );
  const has = { google: !!sources.gsc, bing: !!sources.bing };
  const searchNumbers = useSearchNumbers(project.id, pSearch, pageKey, has);
  const history = useInspectionHistory(project.id, pageKey, has.google);
  const [linksOpen, setLinksOpen] = useState(false);
  const links = useBacklinkList(project.id, pageKey, linksOpen);
  const revenue = useRevenue(project.id, pSearch, pageKey, adNetworks);
  const groups = useMemo(() => revenueByCurrency(revenue.networks), [revenue.networks]);
  // Quick glance's Revenue and RPM charts: this range's answer only (the
  // Revenue blocks keep the last one while a new one loads).
  const chartGroups = useMemo(() => revenueByCurrency(revenue.chart), [revenue.chart]);
  const revenueChart = useMemo(
    () => ({ groups: chartGroups, networks: revenue.chart }),
    [chartGroups, revenue.chart],
  );
  const revenueBlocks = useMemo(() => pageRevenueBlocks(groups), [groups]);
  const adSource = revenueSource(adNetworks.map((c) => c.type));

  const frame = timeFrameOf(search);
  const period = periodLine(
    rangeNameAndDates(resolveRange(rangeValue(frame, today), { today })),
    compareOf(frame),
  );
  const last: LiveCheck | null = check.last;
  // Until the live check answers, a site reader whose newest reads failed
  // shows that instead of its older cached status.
  const chips = withReadFailures(statusChips(report, last), report.siteReader, last);
  // A redirect's title is its destination's: the address asked has none of its own.
  const title = (redirectOf(last) ? null : last?.title?.trim()) || report.title?.trim() || null;
  const noDomains = report.noDomains === true;
  const url = report.url ?? input;

  const noNumbers = !pageKey;
  const line = (id: SectionId) => connectLine(id, sources);
  // Analytics counts as connected only with a primary connector to ask.
  const trafficLine = connectLine("traffic", { ...sources, analytics: !!primary });

  return (
    <div className="flex flex-col gap-4">
      <header className="flex min-w-0 flex-col gap-1.5">
        <p
          className={cn(ROW, "truncate font-mono text-xs leading-5 text-foreground-lighter")}
          title={url}
        >
          {/^https?:/i.test(url) ? (
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="rounded-sm hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-brand"
            >
              {shortUrl(url)}
            </a>
          ) : (
            url
          )}
        </p>
        <h1
          tabIndex={-1}
          className="h-8 truncate text-2xl leading-8 tracking-tight text-foreground outline-none"
          title={title ?? undefined}
        >
          {title ??
            (check.view.state === "checking" ? (
              <Skeleton className="inline-block h-5 w-80 max-w-full align-middle" />
            ) : (
              (report.pageKey ?? shortUrl(url))
            ))}
        </h1>
        <Chips chips={chips} slug={project.slug} />
      </header>

      <JumpLinks aside={period} />

      {noDomains && (
        <Note kind="warning">
          This project has no domains set, so Pragnatics reads any address by its path alone and
          can't open the page to check it. Add your site's domains in{" "}
          <Link
            to="/p/$slug/settings"
            params={{ slug: project.slug }}
            className="underline underline-offset-2 hover:text-foreground"
          >
            Project settings
          </Link>
          , under Page addresses.
        </Note>
      )}

      {noNumbers && (
        <Note kind="warning">
          No traffic, search or revenue data has arrived for this address yet.
        </Note>
      )}

      {pageKey ? (
        <SectionBoundary what="the traffic">
          <Traffic
            project={project}
            tool={tool}
            primaryId={primary?.id}
            pageKey={pageKey}
            today={today}
            period={period}
            searchNumbers={searchNumbers}
            revenue={revenueChart}
            revenueLoading={revenue.settling}
            hasSearch={has}
            hasRevenue={adNetworks.length > 0}
            connect={trafficLine}
          />
        </SectionBoundary>
      ) : (
        <Section id="traffic" title="Traffic" source={analyticsSource(tool?.type)}>
          {trafficLine && <ConnectLine>{trafficLine}</ConnectLine>}
        </Section>
      )}

      <Section id="search" title="Search" source={searchSource(has.google, has.bing)}>
        {line("search") ? (
          <ConnectLine>{line("search")}</ConnectLine>
        ) : (
          <SectionBoundary what="the search numbers">
            <SearchCards
              data={searchNumbers}
              compare={compareOf(frame)}
              what="page"
              bingTermsAtLeast
            />
          </SectionBoundary>
        )}
      </Section>

      <Section id="indexing" title="Indexing" source={searchSource(has.google, has.bing)}>
        {line("indexing") ? (
          <ConnectLine>{line("indexing")}</ConnectLine>
        ) : (
          <Indexing
            google={report.google}
            bing={report.bing}
            hasGoogle={has.google}
            hasBing={has.bing}
            reader={report.siteReader}
            url={url}
            history={history.data?.pages}
          />
        )}
      </Section>

      <LinksSection
        anchor={sectionAnchor("links")}
        backlinks={
          <BacklinksCard
            view={backlinksView(report)}
            list={{
              open: linksOpen,
              onOpenChange: setLinksOpen,
              data: links.data,
              loading: links.isPending,
              error: links.error,
              onRetry: () => void links.refetch(),
            }}
          />
        }
        internalLinks={
          pageKey ? (
            <SectionBoundary what="the internal links">
              <InternalLinksCard
                projectId={project.id}
                scope={{ page: pageKey }}
                hostname={project.hostnames?.[0]}
              />
            </SectionBoundary>
          ) : undefined
        }
      />

      <Section id="revenue" title="Revenue" source={adSource}>
        {line("revenue") ? (
          <ConnectLine>{line("revenue")}</ConnectLine>
        ) : (
          <SectionBoundary what="the revenue">
            <RevenueBlocks
              blocks={revenueBlocks}
              days={revenueDays(revenue.networks)}
              emptyText={revenueEmptyText(revenue.networks)}
              warning={currencyNote(groups)}
              loading={!!pageKey && revenue.loading}
              error={revenue.error}
              what="the page's revenue"
              onRetry={revenue.retry}
              busy={revenue.busy}
            />
          </SectionBoundary>
        )}
      </Section>

      <Section
        id="technical"
        title="Technical"
        aside={
          !noDomains && (
            <CheckAgain
              view={check.view}
              last={last}
              timeZone={project.timeZone}
              onAgain={check.again}
            />
          )
        }
      >
        {noDomains ? (
          <ConnectLine>The live check needs the project's domains (see above).</ConnectLine>
        ) : (
          <Technical view={check.view} last={last} reader={report.siteReader} />
        )}
      </Section>

      <Section id="seo" title="SEO details">
        {noDomains ? (
          <ConnectLine>
            The SEO details come from the live check, which needs the project's domains (see above).
          </ConnectLine>
        ) : (
          <Seo view={check.view} last={last} />
        )}
      </Section>
    </div>
  );
}

/**
 * The chips: the report cards' chip row, scrolling sideways so nothing under
 * it moves. Statuses are read-only pills; a page group is a link chip.
 */
function Chips({ chips, slug }: { chips: StatusChip[]; slug: string }) {
  return (
    <ChipRow>
      {chips.map((c) => (
        <li key={c.id} className="shrink-0">
          {c.groupId ? (
            <Link
              to="/p/$slug/groups/$groupId"
              params={{ slug, groupId: c.groupId }}
              className={linkChipClass}
              title={`Open page group: ${c.label}`}
            >
              <span className="text-foreground-lighter">Group</span> {c.label}
              <LinkChipChevron />
            </Link>
          ) : (
            <StatusPill tone={c.tone}>{c.label}</StatusPill>
          )}
        </li>
      ))}
    </ChipRow>
  );
}

/**
 * The jump links: one row, sticky at the top of the scroll area (under the
 * phone's top bar), scrolling sideways on a narrow page. The period line on
 * its right on a wide page.
 */
function JumpLinks({ aside, disabled = false }: { aside?: string; disabled?: boolean }) {
  return (
    <nav
      aria-label="Report sections"
      className="sticky top-[calc(var(--safe-top)+3rem)] z-20 -mx-4 flex h-11 items-center gap-3 border-b bg-background px-4 md:top-0 md:-mx-6 md:px-6 xl:-mx-10 xl:px-10"
    >
      <ul className="flex min-w-0 flex-1 gap-1 overflow-x-auto [scrollbar-width:none]">
        {SECTIONS.map((s) => (
          <li key={s.id} className="shrink-0">
            <a
              href={disabled ? undefined : `#${sectionAnchor(s.id)}`}
              aria-disabled={disabled || undefined}
              className={cn(
                "inline-flex h-7 items-center rounded-md px-2.5 text-[13px] text-foreground-light transition-colors focus-visible:outline-2 focus-visible:outline-brand",
                disabled ? "opacity-50" : "hover:bg-surface-200 hover:text-foreground",
              )}
            >
              {s.label}
            </a>
          </li>
        ))}
      </ul>
      {aside && (
        <span
          className="hidden w-[22rem] shrink-0 truncate text-right text-xs text-foreground-lighter @min-[55rem]:block"
          title={aside}
        >
          {aside}
        </span>
      )}
    </nav>
  );
}
