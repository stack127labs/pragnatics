// /p/SLUG/settings/connectors/CONNECTOR_ID/syncs: one connector's sync history,
// opened from the Status row on the connector page. Everyone who can see the
// project reads it. Newest first, 50 at a time with Show more. The filters
// live in the address (lib/sync-history.ts), so back, forward and a copied
// link keep them; their defaults stay out of it.
//
//   GET …/connectors                                  → the connector's name (Back link)
//   GET …/connectors/CONNECTOR/syncs?result=&from=&to=&job=&trigger=&before=&limit=50
//
// Contract: docs/api.md, "Sync history".

import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { ArrowLeft, ChevronDown, History, RefreshCw, SearchX } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import { APP_NAME } from "../../components/shell/brand.tsx";
import type { Connector, Project } from "../../lib/api.ts";
import { connectorsQuery, serviceName } from "../../lib/connectors.ts";
import { useProjects } from "../../lib/projects.ts";
import {
  customError,
  duration,
  fullTime,
  groupRuns,
  hasFilters,
  RESULT_LABEL,
  RESULTS,
  runTime,
  type SyncHistory as SyncHistoryAnswer,
  type SyncResult,
  type SyncRun,
  type SyncSearch,
  showing,
  syncHistoryQuery,
  TIMES,
  TRIGGER_LABEL,
  TRIGGERS,
  today,
  withFilter,
} from "../../lib/sync-history.ts";
import { readableZone } from "../../lib/time-zones.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../ui/supabase/src/components/shadcn/ui/select.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "../../ui/supabase/src/components/shadcn/ui/toggle-group.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { FormError } from "../auth/parts.tsx";
import { SettingsPage } from "../settings-nav.tsx";

const route = getRouteApi("/p/$slug/settings/connectors/$connectorId/syncs");

/** 16px text on phones, so iOS does not zoom into the field. */
const fieldText = "text-base md:text-sm";

const backLink =
  "mb-4 inline-flex max-w-full items-center gap-1.5 rounded-sm text-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted";

export function SyncHistory() {
  const { slug, connectorId } = route.useParams();
  const project = useProjects().find((p) => p.slug === slug);
  if (!project) return null;
  return (
    <SettingsPage slug={project.slug} tab="connectors">
      <HistoryScreen key={connectorId} project={project} connectorId={connectorId} />
    </SettingsPage>
  );
}

function HistoryScreen({ project, connectorId }: { project: Project; connectorId: string }) {
  const connector = useQuery(connectorsQuery(project.id)).data?.connectors.find(
    (c) => c.id === connectorId,
  );
  const search = route.useSearch();

  useEffect(() => {
    const name = connector?.name ?? "Connector";
    document.title = `Sync history · ${name} · ${project.name} · ${APP_NAME}`;
  }, [connector?.name, project.name]);

  return (
    <>
      <Link
        to="/p/$slug/settings/connectors/$connectorId"
        params={{ slug: project.slug, connectorId }}
        className={backLink}
      >
        <ArrowLeft size={14} aria-hidden className="shrink-0" />
        <span className="truncate">{connector?.name ?? "Connector"}</span>
      </Link>
      <header className="mb-5 flex flex-col gap-0.5">
        <h2 className="text-lg text-foreground">Sync history</h2>
        {connector && <ConnectorLine connector={connector} />}
      </header>
      {connector?.type === "pragnatics" ? (
        // The script never syncs: hits are counted as they arrive.
        <Card>
          <EmptyStatePresentational
            icon={History}
            className="py-10"
            title="No syncs for the Pragnatics script"
            description="The script sends each visit to Pragnatics as it happens, so there is nothing to sync. Its connector page shows whether data is arriving."
          />
        </Card>
      ) : (
        <HistoryList project={project} connectorId={connectorId} search={search} />
      )}
    </>
  );
}

function ConnectorLine({ connector: c }: { connector: Connector }) {
  return (
    <p className="truncate text-xs text-foreground-lighter" title={c.label}>
      {serviceName(c.type)} · <span className="font-mono">{c.label}</span>
    </p>
  );
}

// ---------------------------------------------------------------------------
// The history: filters, count, list, Show more
// ---------------------------------------------------------------------------

function HistoryList({
  project,
  connectorId,
  search,
}: {
  project: Project;
  connectorId: string;
  search: SyncSearch;
}) {
  const navigate = route.useNavigate();
  const history = useInfiniteQuery({
    ...syncHistoryQuery(project.id, connectorId, search, project.timeZone),
    // A filter change keeps the old list, dimmed, until the new one comes.
    placeholderData: keepPreviousData,
    // While a sync runs, ask again every 30 seconds (only in a visible tab).
    refetchInterval: (query) =>
      query.state.data?.pages[0]?.runs.some((r) => r.result === "running") ? 30_000 : false,
  });
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const setFilter = (change: Partial<Record<keyof SyncSearch, string>>, replace = false) =>
    void navigate({
      search: (prev) => withFilter(prev, change),
      replace,
      resetScroll: false,
    });
  const clear = () => void navigate({ search: {}, resetScroll: false });

  const pages = history.data?.pages;
  const first = pages?.[0];
  const runs = useMemo(() => pages?.flatMap((p) => p.runs) ?? [], [pages]);
  const items = useMemo(() => groupRuns(runs), [runs]);
  const filtered = hasFilters(search);
  const badDates = customError(search);

  return (
    <div className="flex flex-col gap-4">
      <Filters
        search={search}
        timeZone={project.timeZone}
        jobs={first?.jobs ?? []}
        badDates={badDates}
        onChange={setFilter}
      />

      {(first || filtered) && (
        <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          {first && !badDates && (
            <p className="tabular text-foreground-light" aria-live="polite">
              {showing(first.total)}
            </p>
          )}
          {filtered && (
            <Button type="button" variant="text" size="tiny" onClick={clear}>
              Clear filters
            </Button>
          )}
        </div>
      )}

      {badDates ? null : history.isPending ? (
        <ListSkeleton />
      ) : history.isError && !first ? (
        <Card>
          <div className="flex flex-col items-start gap-3 p-4">
            <FormError title="Could not load the sync history" message={history.error.message} />
            <Button
              type="button"
              variant="default"
              icon={<RefreshCw />}
              onClick={() => void history.refetch()}
            >
              Try again
            </Button>
          </div>
        </Card>
      ) : !runs.length ? (
        <Card>
          {filtered ? (
            <EmptyStatePresentational
              icon={SearchX}
              title="No syncs match these filters"
              description="Try a longer time or fewer filters."
              className="py-10"
            >
              <Button type="button" variant="default" onClick={clear}>
                Clear filters
              </Button>
            </EmptyStatePresentational>
          ) : (
            <EmptyStatePresentational
              icon={History}
              title="No syncs yet"
              description="Each sync shows here once it starts."
              className="py-10"
            />
          )}
        </Card>
      ) : (
        <Zone.Provider value={project.timeZone}>
          <Card
            className={cn(
              "overflow-hidden transition-opacity",
              history.isPlaceholderData && "opacity-60",
            )}
            aria-busy={history.isPlaceholderData || undefined}
          >
            <ul className="divide-y divide-default">
              {items.map((item) => (
                <li key={item.key}>
                  {item.kind === "run" ? (
                    <RunRow run={item.run} jobs={first?.jobs ?? []} now={now} />
                  ) : (
                    <FailuresRow
                      runs={item.runs}
                      error={item.error}
                      jobs={first?.jobs ?? []}
                      now={now}
                    />
                  )}
                </li>
              ))}
            </ul>
          </Card>
          {history.isFetchNextPageError && (
            <FormError title="Could not load more syncs" message={history.error?.message ?? null} />
          )}
          {history.hasNextPage && (
            <div className="flex justify-center">
              <Button
                type="button"
                variant="default"
                loading={history.isFetchingNextPage}
                className="h-10 w-full md:h-auto md:w-auto"
                onClick={() => void history.fetchNextPage()}
              >
                {history.isFetchNextPageError ? "Try again" : "Show more"}
              </Button>
            </div>
          )}
        </Zone.Provider>
      )}
    </div>
  );
}

function ListSkeleton() {
  return (
    <Card aria-busy className="divide-y divide-default">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex items-start gap-3 px-4 py-3.5">
          <Skeleton className="mt-1.5 size-2 rounded-full" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-56 max-w-full" />
            <Skeleton className="h-3.5 w-80 max-w-full" />
          </div>
        </div>
      ))}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function Field({ label, id, children }: { label: string; id?: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span id={id} className="text-xs text-foreground-lighter">
        {label}
      </span>
      {children}
    </div>
  );
}

function Filters({
  search,
  timeZone,
  jobs,
  badDates,
  onChange,
}: {
  search: SyncSearch;
  timeZone: string;
  jobs: SyncHistoryAnswer["jobs"];
  badDates: string | null;
  onChange: (change: Partial<Record<keyof SyncSearch, string>>, replace?: boolean) => void;
}) {
  const id = useId();
  const max = today(timeZone);
  const zone = readableZone(timeZone);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-4 md:flex-row md:flex-wrap md:items-end md:gap-x-6">
        <Field label="Result" id={`${id}-result`}>
          <ToggleGroup
            type="single"
            variant="segmented"
            tone="outline"
            size="sm"
            allowDeselect={false}
            value={search.result ?? "all"}
            onValueChange={(v: string) => v && onChange({ result: v })}
            aria-labelledby={`${id}-result`}
            className="w-full md:w-auto"
          >
            {RESULTS.map((o) => (
              <ToggleGroupItem
                key={o.value}
                value={o.value}
                className="min-w-0 flex-1 whitespace-nowrap px-3 text-xs sm:text-sm md:flex-none"
              >
                {o.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>
        <Field label="Time" id={`${id}-time`}>
          <ToggleGroup
            type="single"
            variant="segmented"
            tone="outline"
            size="sm"
            allowDeselect={false}
            value={search.time ?? "all"}
            onValueChange={(v: string) => v && onChange({ time: v })}
            aria-labelledby={`${id}-time`}
            className="w-full md:w-auto"
          >
            {TIMES.map((o) => (
              <ToggleGroupItem
                key={o.value}
                value={o.value}
                className="min-w-0 flex-1 whitespace-nowrap px-1 text-xs sm:px-2.5 sm:text-sm md:flex-none"
              >
                {o.value === "24h" ? (
                  <>
                    <span className="sm:hidden">24 hours</span>
                    <span className="hidden sm:inline">{o.label}</span>
                  </>
                ) : (
                  o.label
                )}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>
        <div className="grid grid-cols-2 gap-3 md:flex md:gap-6">
          {jobs.length > 0 && (
            <Field label="Job" id={`${id}-job`}>
              <Select value={search.job ?? "all"} onValueChange={(v) => onChange({ job: v })}>
                <SelectTrigger
                  size="small"
                  aria-labelledby={`${id}-job`}
                  className={cn(fieldText, "w-full md:w-44")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All jobs</SelectItem>
                  {jobs.map((j) => (
                    <SelectItem key={j.key} value={j.key}>
                      {j.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}
          <Field label="Started by" id={`${id}-by`}>
            <Select value={search.by ?? "all"} onValueChange={(v) => onChange({ by: v })}>
              <SelectTrigger
                size="small"
                aria-labelledby={`${id}-by`}
                className={cn(fieldText, "w-full md:w-36")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TRIGGERS.map((t) => (
                  <SelectItem key={t.value} value={t.value}>
                    {t.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
      </div>

      {search.time === "custom" && (
        <fieldset className="flex flex-col gap-1.5 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none">
          <legend className="sr-only">Custom dates</legend>
          <div className="grid grid-cols-2 gap-3 md:flex md:items-end md:gap-4">
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${id}-from`} className="text-xs text-foreground-lighter">
                From
              </label>
              <Input
                id={`${id}-from`}
                type="date"
                value={search.from ?? ""}
                max={search.to ?? max}
                aria-invalid={badDates ? true : undefined}
                aria-describedby={`${id}-dates`}
                onChange={(e) => onChange({ from: e.target.value }, true)}
                className={cn(fieldText, "w-full md:w-44")}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${id}-to`} className="text-xs text-foreground-lighter">
                To
              </label>
              <Input
                id={`${id}-to`}
                type="date"
                value={search.to ?? ""}
                min={search.from}
                max={max}
                aria-invalid={badDates ? true : undefined}
                aria-describedby={`${id}-dates`}
                onChange={(e) => onChange({ to: e.target.value }, true)}
                className={cn(fieldText, "w-full md:w-44")}
              />
            </div>
          </div>
          <p
            id={`${id}-dates`}
            className={cn("text-xs", badDates ? "text-destructive" : "text-foreground-lighter")}
          >
            {badDates ?? `Days in the project's time zone, ${zone}. Both days are included.`}
          </p>
        </fieldset>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

const DOT: Record<SyncResult, string> = {
  worked: "bg-brand-600",
  partial: "bg-foreground-muted",
  failed: "bg-destructive-600",
  running: "bg-brand-600 animate-pulse motion-reduce:animate-none",
};

const PART_DONE = "Did part of the work; the next sync goes on";

const rowButton =
  "flex w-full items-start gap-3 px-4 py-3 text-left text-sm transition-colors hover:bg-surface-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-foreground-muted";

function Dot({ result }: { result: SyncResult }) {
  return <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", DOT[result])} />;
}

/** The project's time zone, for the run times (the zone the Custom dates use). */
const Zone = createContext("UTC");

function When({ iso, now }: { iso: string; now: number }) {
  const timeZone = useContext(Zone);
  return (
    <time dateTime={iso} title={fullTime(iso, timeZone)} className="tabular">
      {runTime(iso, timeZone, now)}
    </time>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <ChevronDown
      size={16}
      aria-hidden
      className={cn(
        "mt-0.5 shrink-0 text-foreground-lighter transition-transform motion-reduce:transition-none",
        open && "rotate-180",
      )}
    />
  );
}

/** "Today 14:32 · 2 min 10 s · Manual", with the job badges after. */
function RunMeta({
  run,
  jobs,
  now,
  showResult,
}: {
  run: SyncRun;
  jobs: SyncHistoryAnswer["jobs"];
  now: number;
  showResult: boolean;
}) {
  const label = (key: string) => jobs.find((j) => j.key === key)?.label ?? key;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {showResult && (
        <span
          className={cn(
            "text-foreground",
            run.result === "failed" && "text-destructive",
            run.result === "partial" && "underline decoration-dotted underline-offset-4",
          )}
          title={run.result === "partial" ? PART_DONE : undefined}
        >
          {RESULT_LABEL[run.result]}
        </span>
      )}
      <span className="text-foreground-light">
        <When iso={run.startedAt} now={now} />
        {run.durationMs !== null && <span className="tabular"> · {duration(run.durationMs)}</span>}
      </span>
      {run.trigger !== "schedule" && (
        <span className="text-xs text-foreground-lighter">{TRIGGER_LABEL[run.trigger]}</span>
      )}
      {run.jobs.map((key) => (
        <span
          key={key}
          className="rounded-full border border-strong bg-surface-75 px-2 py-px text-xs text-foreground-light"
        >
          {label(key)}
        </span>
      ))}
    </span>
  );
}

function RunRow({
  run,
  jobs,
  now,
  nested = false,
}: {
  run: SyncRun;
  jobs: SyncHistoryAnswer["jobs"];
  now: number;
  nested?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const canOpen = run.details.length > 0;
  const body = (
    <>
      <Dot result={run.result} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <RunMeta run={run} jobs={jobs} now={now} showResult />
        {run.summary && (
          <span className="break-words leading-snug text-foreground-light">{run.summary}</span>
        )}
        {run.result === "failed" && run.error && (
          <span className="break-words leading-snug text-destructive">{run.error}</span>
        )}
      </span>
    </>
  );
  const pad = nested && "pl-9";
  if (!canOpen)
    return <div className={cn("flex items-start gap-3 px-4 py-3 text-sm", pad)}>{body}</div>;
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className={cn(rowButton, pad)}
        onClick={() => setOpen((o) => !o)}
      >
        {body}
        <Chevron open={open} />
      </button>
      {open && <Details id={id} run={run} nested={nested} />}
    </>
  );
}

function Details({ id, run, nested }: { id: string; run: SyncRun; nested: boolean }) {
  return (
    <dl
      id={id}
      className={cn(
        "grid gap-x-6 gap-y-1.5 border-t border-dashed border-default bg-surface-75 px-4 py-3 pl-9 text-sm md:grid-cols-[minmax(8rem,auto)_1fr]",
        nested && "pl-14",
      )}
    >
      {run.details.map((d) => (
        <div key={d.label} className="contents">
          <dt className="text-foreground-lighter">{d.label}</dt>
          <dd className="mb-1.5 break-words text-foreground md:mb-0">{d.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** "Failed 6 times · same error", opening to each time. */
function FailuresRow({
  runs,
  error,
  jobs,
  now,
}: {
  runs: SyncRun[];
  error: string;
  jobs: SyncHistoryAnswer["jobs"];
  now: number;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const newest = runs[0] as SyncRun;
  const oldest = runs.at(-1) as SyncRun;
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className={rowButton}
        onClick={() => setOpen((o) => !o)}
      >
        <Dot result="failed" />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-destructive">Failed {runs.length} times · same error</span>
            <span className="text-foreground-light">
              <When iso={oldest.startedAt} now={now} /> to <When iso={newest.startedAt} now={now} />
            </span>
          </span>
          <span className="break-words leading-snug text-destructive">{error}</span>
        </span>
        <Chevron open={open} />
      </button>
      {open && (
        <ul
          id={id}
          className="divide-y divide-default border-t border-dashed border-default bg-surface-75"
        >
          {runs.map((run) => (
            <li key={run.id}>
              <RunRow run={{ ...run, error: null }} jobs={jobs} now={now} nested />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
