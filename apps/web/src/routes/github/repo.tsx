// One GitHub repo's own page (/p/SLUG/connectors/ID, from routes/
// connector-data.tsx). Top to bottom:
//   the header     the GitHub logo, the connector's name, "GitHub · owner/
//                  repo", and the range picker (UTC days) on the right, at
//                  the same places as every connector page's header
//   the period line, the repo's facts (components/github/RepoMetaBar.tsx)
//                  and quiet notes (token, failed sync, history copying)
//   four tabs      Overview, Traffic & Releases, Activity and Actions: the
//                  section pages' own bodies (routes/github/*.tsx) for this
//                  repo alone, so Views and Clones show their unique
//                  visitors and cloners. Only the open tab asks the API.
//
// The range, the tab and the issue state are this page's own state, not the
// address: the connector route reads its address with the analytics pages'
// rules (lib/analytics-search.ts, where 30 days is the default and leaves the
// address), which would turn GitHub's "Last 30 days" back into 90. A link
// with a GitHub range (?range=7d) still opens on it.

import { type KeyboardEvent, lazy, Suspense, useMemo, useRef, useState } from "react";
import { ConnectorIcon } from "../../components/brand-icons.tsx";
import {
  GITHUB_DAYS_TIP,
  GithubControls,
  GithubNotes,
  githubHeaderRowClass,
} from "../../components/github/GithubHeader.tsx";
import type { GithubTop } from "../../components/github/GithubPage.tsx";
import { useGithubRepos } from "../../components/github/github-data.ts";
import type { IssueFeedState } from "../../components/github/IssueFeed.tsx";
import { RepoMetaBar } from "../../components/github/RepoMetaBar.tsx";
import { useUtcToday } from "../../components/github/use-github-section.ts";
import { PeriodLine } from "../../components/site/SiteHeader.tsx";
import type { Connector, Project } from "../../lib/api.ts";
import type { DateRangeValue } from "../../lib/date-range.ts";
import { githubPeriodLabel } from "../../lib/github-page.ts";
import {
  githubRangeValue,
  githubResolvedRange,
  parseGithubSearch,
  withGithubRange,
} from "../../lib/github-search.ts";
import { parseSearch } from "../../lib/search-params.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { OverviewBody } from "./overview.tsx";

const loadReach = () => import("./reach.tsx");
const loadActivity = () => import("./activity.tsx");
const loadActions = () => import("./actions.tsx");
const ReachBody = lazy(() => loadReach().then((m) => ({ default: m.ReachBody })));
const ActivityBody = lazy(() => loadActivity().then((m) => ({ default: m.ActivityBody })));
const ActionsBody = lazy(() => loadActions().then((m) => ({ default: m.ActionsBody })));

const preloadRepoTab = (id: RepoTab) => {
  if (id === "reach") void loadReach();
  else if (id === "activity") void loadActivity();
  else if (id === "actions") void loadActions();
};

type RepoTab = "overview" | "reach" | "activity" | "actions";

const TABS: { id: RepoTab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "reach", label: "Traffic & Releases" },
  { id: "activity", label: "Activity" },
  { id: "actions", label: "Actions" },
];

/** The range in the address when the page opens (a shared link), else GitHub's 90 days. */
const startRange = (today: string): DateRangeValue =>
  githubRangeValue(parseGithubSearch(parseSearch(window.location.search)), today);

export function GithubRepoPage({ project, connector }: { project: Project; connector: Connector }) {
  const today = useUtcToday();
  const year = today.slice(0, 4);
  const [range, setRange] = useState<DateRangeValue>(() => startRange(today));
  const [tab, setTab] = useState<RepoTab>("overview");
  const [issueState, setIssueState] = useState<IssueFeedState>("all");
  // The same rules as the section pages' address (presets, custom days, the 10-year cap).
  const { from, to } = githubResolvedRange(withGithubRange({}, range), today);
  const params = useMemo(() => ({ repo: connector.id, from, to }), [connector.id, from, to]);

  // The repo's facts and the notes: one small answer, shared with the Overview tab.
  const repos = useGithubRepos(project.id, { repo: connector.id });
  const summary = repos.data?.repos.find((r) => r.connectorId === connector.id);
  const metaRepo = repos.data?.meta.repos.find((r) => r.id === connector.id);

  const body = {
    project,
    params,
    singleRepo: true,
    multiRepo: false,
    year,
    repoNames: { [connector.id]: connector.label },
    enabled: true,
    // The header and its notes are above the tabs.
    top: (() => null) as GithubTop,
    periodLabel: githubPeriodLabel(from, to),
  };

  return (
    <div className="@container flex flex-col gap-4">
      <div className={githubHeaderRowClass(false)}>
        <header className="flex min-w-0 flex-1 flex-col gap-1.5">
          <h1 className="flex min-w-0 items-center gap-2.5 text-2xl tracking-tight text-foreground">
            <span className="grid size-8 shrink-0 place-items-center rounded-md border bg-surface-100 text-foreground-light">
              <ConnectorIcon type="github" size={16} />
            </span>
            <span className="truncate">{connector.name}</span>
          </h1>
          <p
            className="truncate text-sm text-foreground-lighter"
            title={`GitHub · ${connector.label}`}
          >
            GitHub · <span className="font-mono text-xs">{connector.label}</span>
          </p>
        </header>
        <GithubControls range={{ value: range, onChange: setRange, today }} />
      </div>
      <PeriodLine tip={GITHUB_DAYS_TIP}>{githubPeriodLabel(from, to)}</PeriodLine>
      <RepoMetaBar
        repo={summary}
        lastSyncAt={metaRepo?.lastSyncAt ?? connector.lastSyncAt}
        historyCopied={metaRepo?.historyCopied ?? connector.firstSync?.done !== false}
        year={year}
      />
      <GithubNotes meta={repos.data?.meta} projectSlug={project.slug} />
      <RepoTabs tab={tab} onTab={setTab} />
      <div id="github-repo-panel" role="tabpanel" aria-labelledby={`github-repo-tab-${tab}`}>
        <Suspense
          fallback={
            <div className="flex flex-col gap-4" aria-busy>
              <Skeleton className="h-72 w-full rounded-lg" />
              <Skeleton className="h-56 w-full rounded-lg" />
            </div>
          }
        >
          {tab === "overview" ? (
            <OverviewBody {...body} repoCount={1} repoTable={false} />
          ) : tab === "reach" ? (
            <ReachBody {...body} canReadTraffic={connector.github?.traffic !== false} />
          ) : tab === "activity" ? (
            <ActivityBody
              {...body}
              today={today}
              issueState={issueState}
              onIssueState={setIssueState}
            />
          ) : (
            <ActionsBody {...body} />
          )}
        </Suspense>
      </div>
    </div>
  );
}

/**
 * The tab row under the header, in the look of the connector pages' tabs
 * (routes/search/crawl.tsx ViewTabs): 40px tall whatever the tab, so nothing
 * under it moves. Arrow keys, Home and End move between tabs.
 */
function RepoTabs({ tab, onTab }: { tab: RepoTab; onTab: (tab: RepoTab) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const next =
      e.key === "ArrowRight"
        ? (i + 1) % TABS.length
        : e.key === "ArrowLeft"
          ? (i - 1 + TABS.length) % TABS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? TABS.length - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    const t = TABS[next];
    if (!t) return;
    onTab(t.id);
    refs.current[next]?.focus();
  };
  return (
    <div className="border-b border-default">
      <div
        role="tablist"
        aria-label="Repo views"
        onKeyDown={onKeyDown}
        className="-mb-px flex gap-4 overflow-x-auto [scrollbar-width:none] md:gap-5"
      >
        {TABS.map((t, i) => {
          const active = t.id === tab;
          return (
            <button
              key={t.id}
              ref={(el) => {
                refs.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`github-repo-tab-${t.id}`}
              aria-selected={active}
              aria-controls="github-repo-panel"
              tabIndex={active ? 0 : -1}
              onMouseEnter={() => preloadRepoTab(t.id)}
              onFocus={() => preloadRepoTab(t.id)}
              onClick={() => onTab(t.id)}
              className={cn(
                "flex h-10 shrink-0 items-center whitespace-nowrap rounded-t-sm border-b-2 text-sm transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted",
                active
                  ? "border-foreground text-foreground"
                  : "border-transparent text-foreground-lighter hover:text-foreground-light",
              )}
            >
              {t.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
