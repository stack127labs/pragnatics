// The website's Indexing page (/p/SLUG/indexing, lib/nav.ts SITE_SECTIONS):
// what the search engines and Pragnatics' own site reader know of every page
// in the site's sitemaps, in the page group dashboard's "Indexing and crawl"
// and "Links" look, for the whole site. Top to bottom:
//   Heading        the page's name alone, with the range and Compare on its
//                  right when Bing is connected (its crawl chart and its "in
//                  results" weeks follow the range), then Bing's period line
//                  on the right (components/site/SiteHeader.tsx, the same on
//                  all four section pages); without Bing nothing on the page
//                  has a range, so no controls or period line show, and the
//                  heading stays where it is on every section page
//   Tiles          Pages in sitemaps, Indexed by Google (of the pages
//                  checked), In Bing's index, Broken pages (not found, errors
//                  and failed reads, blocked; a status dot when there are
//                  some): today's state, each with its source; "No data" with
//                  why in its ⓘ
//   Index status   the group dashboard's bars over every sitemap page: Google,
//                  Bing (connected engines only), Site check; one line on
//                  what to connect without either engine. A row with pages
//                  picks them for the list below (`?pages=site.not_found`)
//   Pages needing attention  sitemap pages with a problem, worst first, with
//                  Show more, and a link to Search Console's Crawl tab; with
//                  a bar row picked, that row's pages, its chip on the
//                  heading's right clearing it. A row opens the Page report
//   Crawl          the Bing page's Crawl overview (pages crawled, errors,
//                  timeouts, blocked by robots.txt, a bar chart), Open in Bing
//                  to Bing's Crawl tab; one line without Bing (Google's API
//                  gives no crawl numbers)
//   Links          Bing's backlinks and the site reader's internal links: last,
//                  since their cards' height is known only once they load
//
// One answer for the tiles, bars and list (`cards/indexing?site=1`,
// packages/stats/src/site-health.ts; a bar row's list adds `part=`); the
// crawl chart is `bing/crawl`, the links `cards/links?site=1` and
// `cards/backlinks?site=1`.
//
// Controls never move: which sections and controls show is decided from the
// project's connectors, known before any number; every card keeps its
// loaded height while it loads.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { LinksSection } from "../../components/report/Links.tsx";
import { InternalLinksCard, SiteBacklinks } from "../../components/report/LinksCards.tsx";
import { ConnectLine, ReportSection } from "../../components/report/Section.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { AttentionCard, FIRST, PartChip } from "../../components/site/indexing/Attention.tsx";
import { BingCrawlGlance } from "../../components/site/indexing/BingCrawl.tsx";
import {
  attentionSource,
  BING_SOURCE,
  indexTiles,
  periodTip,
  type SiteHealthAnswer,
  type SiteHealthPart,
  shownPart,
} from "../../components/site/indexing/data.ts";
import { IndexBars } from "../../components/site/indexing/IndexBars.tsx";
import { IndexTiles } from "../../components/site/indexing/IndexTiles.tsx";
import { PeriodLine, SiteHeader } from "../../components/site/SiteHeader.tsx";
import { answerOf, reloading } from "../../hooks/use-delayed-busy.ts";
import {
  type AnalyticsSearch,
  type Change,
  compareOf,
  customError,
  withChoice,
} from "../../lib/analytics.ts";
import { rangeValue } from "../../lib/analytics-page.ts";
import { api, type Project } from "../../lib/api.ts";
import { BING_TIME_ZONE, bingParams, bingPeriodLine, noDataText } from "../../lib/bing-page.ts";
import type { BingCrawlAnswer } from "../../lib/crawl.ts";
import { rangeNameAndDates, resolveRange, todayIn as todayInZone } from "../../lib/date-range.ts";
import { enginesOf } from "../../lib/group-dashboard.ts";
import { findSection } from "../../lib/nav.ts";
import { useProjects } from "../../lib/projects.ts";
import { lastOf } from "../../lib/search-numbers.ts";
import { today as todayIn } from "../../lib/sync-history.ts";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { SectionBoundary } from "../groups/cards.tsx";

export function IndexingPage() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  const label = findSection("website", "indexing")?.label ?? "Indexing";

  useEffect(() => {
    if (project) document.title = `${label} · ${project.name} · ${APP_NAME}`;
  }, [project, label]);

  if (!project) return null;
  return (
    // The group page's frame, so the heading and controls sit where they sit there.
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <Indexing key={project.id} project={project} label={label} />
    </PageContainer>
  );
}

function Indexing({ project, label }: { project: Project; label: string }) {
  // The section routes are made in a loop (router.tsx), so read loosely:
  // parseAnalyticsSearch has already checked the address.
  const search = useSearch({ strict: false }) as AnalyticsSearch;
  const navigate = useNavigate();
  const tz = project.timeZone;

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const today = todayIn(tz, now);
  const setChoice = useCallback(
    (change: Change) =>
      void navigate({
        to: ".",
        search: (prev) => withChoice(prev as AnalyticsSearch, change),
        resetScroll: false,
      }),
    [navigate],
  );

  const connectors = project.connectors ?? [];
  const engines = enginesOf(connectors.map((c) => c.type));
  const hasGoogle = engines.includes("google");
  const hasBing = engines.includes("bing");
  const gsc = connectors.find((c) => c.type === "gsc");
  const bing = connectors.find((c) => c.type === "bing");
  const compare = compareOf(search);
  const badDates = hasBing ? customError(search) : null;
  // The bar row whose pages the list shows (`?pages=`): only an engine that is connected.
  const part = shownPart(search.pages, engines);
  const setPart = useCallback(
    (next: SiteHealthPart | null) =>
      void navigate({
        to: ".",
        search: (prev) => ({ ...(prev as AnalyticsSearch), pages: next ?? undefined }),
        resetScroll: false,
      }),
    [navigate],
  );

  // Only Bing's numbers have a range: without Bing the answer is asked without one.
  const range = hasBing ? (bingParams(search, [])?.toString() ?? null) : "";
  const health = useQuery({
    queryKey: ["cards", project.id, "indexing", range],
    queryFn: () =>
      api<SiteHealthAnswer>(
        `/projects/${encodeURIComponent(project.id)}/cards/indexing?site=1&limit=${FIRST}${range ? `&${range}` : ""}`,
      ),
    enabled: range !== null,
    placeholderData: keepPreviousData,
  });
  // Dates that aren't valid ask nothing: no older range's numbers as if current.
  const answer = answerOf(health);
  const failed = health.isError && !answer ? health.error : undefined;
  const tiles = useMemo(
    () => indexTiles(answer, { google: hasGoogle, bing: hasBing }),
    [answer, hasGoogle, hasBing],
  );

  // Bing's crawl days for the range (the Bing page's Crawl tab asks the same).
  const crawlParams = hasBing ? bingParams(search, [], {}, { compare: true }) : null;
  const crawl = useQuery({
    queryKey: ["bing", project.id, null, "crawl", crawlParams?.toString()],
    queryFn: () =>
      api<BingCrawlAnswer>(`/projects/${encodeURIComponent(project.id)}/bing/crawl?${crawlParams}`),
    enabled: !!crawlParams,
    placeholderData: keepPreviousData,
  });
  const meta = crawl.isPlaceholderData ? undefined : crawl.data?.meta;
  const known = crawl.data?.meta;
  const lastDay = known?.newestDay ?? undefined;
  const bingToday = todayInZone(BING_TIME_ZONE, now);
  const name = rangeNameAndDates(
    resolveRange(rangeValue(search, lastDay ?? bingToday), {
      today: bingToday,
      lastDay,
      minDate: known?.firstDay ?? undefined,
    }),
    meta ? { start: meta.range.start, end: lastOf(meta.range) } : undefined,
  );
  const period = bingPeriodLine(name, compare, meta);

  return (
    <div className="@container flex flex-col gap-4">
      {/* Without Bing nothing on the page has a range: no controls, the title where it always is. */}
      <SiteHeader
        title={label}
        controls={
          hasBing
            ? { search, today, timeZone: tz, weekStart: project.weekStart, onChange: setChoice }
            : null
        }
      />
      {/* Bing's days for the range (its crawl follows it), in the period line's place. */}
      {hasBing && (
        <PeriodLine
          tip={periodTip(
            health.isPlaceholderData ? undefined : answer,
            meta ? { start: meta.range.start, end: lastOf(meta.range) } : undefined,
          )}
        >
          {badDates ? null : period}
        </PeriodLine>
      )}

      {badDates && (
        <Note look="quiet" kind="warning">
          {badDates}
        </Note>
      )}

      {badDates ? null : (
        <IndexTiles
          tiles={tiles}
          loading={health.isPending && range !== null}
          error={failed}
          onRetry={() => void health.refetch()}
          busy={reloading(health)}
        />
      )}

      <ReportSection anchor="indexing-status" title="Index status">
        {badDates ? null : (
          <SectionBoundary what="the index status">
            <IndexBars
              answer={answer}
              engines={engines}
              loading={health.isPending && range !== null}
              error={failed}
              onRetry={() => void health.refetch()}
              busy={reloading(health)}
              part={part}
              onPart={setPart}
            />
          </SectionBoundary>
        )}
        {!engines.length && (
          <ConnectLine>
            Connect Google Search Console to see which pages Google has indexed, or Bing to see its
            index and crawl.
          </ConnectLine>
        )}
      </ReportSection>

      <ReportSection
        anchor="indexing-attention"
        title="Pages needing attention"
        source={attentionSource(hasGoogle)}
        aside={
          part && !badDates ? (
            <PartChip answer={answer} part={part} onClear={() => setPart(null)} />
          ) : null
        }
      >
        {badDates ? null : (
          <SectionBoundary what="the pages needing attention">
            <AttentionCard
              projectId={project.id}
              slug={project.slug}
              answer={answer}
              rangeKey={range ?? ""}
              part={part}
              reportSearch={timeOnly(search)}
              loading={health.isPending && range !== null}
              error={failed}
              onRetry={() => void health.refetch()}
              footer={
                gsc && (
                  <ViewAll slug={project.slug} connectorId={gsc.id}>
                    Open in Search Console →
                  </ViewAll>
                )
              }
            />
          </SectionBoundary>
        )}
      </ReportSection>
      <ReportSection
        anchor="indexing-crawl"
        title="Crawl"
        source={hasBing ? BING_SOURCE : null}
        aside={
          bing && (
            <ViewAll slug={project.slug} connectorId={bing.id}>
              Open in Bing →
            </ViewAll>
          )
        }
      >
        {hasBing ? (
          badDates ? null : (
            <SectionBoundary what="Bing's crawl numbers">
              <BingCrawlGlance
                crawl={crawl}
                compare={compare}
                period={period}
                empty={noDataText(meta)}
              />
            </SectionBoundary>
          )
        ) : (
          <ConnectLine>
            Connect Bing Webmaster Tools to see how often Bing crawls the site. Google's API gives
            no crawl numbers.
          </ConnectLine>
        )}
      </ReportSection>

      {/* Each card names its own source: Bing's backlinks, Pragnatics' own site reader. */}
      <LinksSection
        anchor="indexing-links"
        backlinks={
          <SectionBoundary what="the backlinks">
            <SiteBacklinks projectId={project.id} />
          </SectionBoundary>
        }
        internalLinks={
          <SectionBoundary what="the internal links">
            <InternalLinksCard
              projectId={project.id}
              scope={{ site: true }}
              hostname={project.hostnames?.[0]}
            />
          </SectionBoundary>
        }
      />
    </div>
  );
}

/** The range alone, for the rows' Page reports (the list's own `pages` stays here). */
const timeOnly = (s: AnalyticsSearch): AnalyticsSearch => ({
  ...(s.range ? { range: s.range } : {}),
  ...(s.from ? { from: s.from } : {}),
  ...(s.to ? { to: s.to } : {}),
  ...(s.per ? { per: s.per } : {}),
  ...(s.compare ? { compare: s.compare } : {}),
});

/** A quiet link to a search connector's own Crawl tab. */
function ViewAll({
  slug,
  connectorId,
  children,
}: {
  slug: string;
  connectorId: string;
  children: ReactNode;
}) {
  return (
    <Link
      to="/p/$slug/connectors/$connectorId"
      params={{ slug, connectorId }}
      search={{ view: "crawl" }}
      className="shrink-0 rounded-sm text-xs text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
    >
      {children}
    </Link>
  );
}
