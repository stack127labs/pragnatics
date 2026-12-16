// /p/SLUG/groups: the website's page groups
// as cards in a responsive grid, one per group (`GET …/cards/groups`, paged):
// its name and page count, its visitors with the change from the period
// before and their source, a small chart of its visitors, and one quiet row
// of its search clicks and revenue (each with its source) when those are
// connected. Nothing else: why a number is "≥" or "—" is its tooltip, and
// the reasons are said once in the page's last lines, not on every card
// (how pages get in is on the group's page). A card opens the group's page. New group (admins and managers)
// opens the setup pop-up (setup.tsx), then the new group's page. Viewers see
// the same list with no New group.
//
// The range, Source (with two or more analytics tools: which one the
// visitors come from, else the primary) and Compare are on the heading's
// right, as on every page with them, and live in the address. Controls never move: the heading and the
// controls come first, then a row of one fixed height with the period line
// and the pager (above the cards, so a short last page doesn't move it);
// cards have one fixed height, loading or loaded.

import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate, useParams } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Layers, Plus } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Failed } from "../../components/dashboard/Failed.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import { Sparkline } from "../../components/dashboard/Sparkline.tsx";
import { useGroupCards } from "../../components/report/cards-data.ts";
import { HoverTip, NumberText } from "../../components/report/InfoTip.tsx";
import { SourceLabel } from "../../components/report/SourceLabel.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { reloading, useDelayedBusy, useHeldHeight } from "../../hooks/use-delayed-busy.ts";
import { useToday } from "../../hooks/use-today.ts";
import { type Change, compareOf, customError, withChoice } from "../../lib/analytics.ts";
import { periodLine, rangeValue } from "../../lib/analytics-page.ts";
import type { Project } from "../../lib/api.ts";
import {
  cardParams,
  GROUP_CARD,
  type GroupCardFact,
  type GroupCardView,
  groupCardNotes,
  groupCardView,
  groupsListPanel,
  groupsListState,
  type SparkPoint,
  shownDaysOf,
} from "../../lib/cards.ts";
import { rangeNameAndDates, resolveRange } from "../../lib/date-range.ts";
import { chipBase, chipTone } from "../../lib/glance-styles.ts";
import { groupsQuery, siteNoteQuery } from "../../lib/page-groups.ts";
import { plainNotes } from "../../lib/plain-notes.ts";
import { useProjects } from "../../lib/projects.ts";
import { changeChip } from "../../lib/quick-glance.ts";
import { sourceMenu } from "../../lib/report-cards.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { ControlsHeader } from "../analytics/controls.tsx";
import { useCanEdit } from "./parts.tsx";

const loadGroupSetup = () => import("./setup.tsx");
const GroupSetup = lazy(() => loadGroupSetup().then((m) => ({ default: m.GroupSetup })));

/** What a page group is, in one line. */
export const GROUPS_LINE =
  "A page group is a named set of pages, like every page under /blog, so you can see their traffic together.";

const route = getRouteApi("/p/$slug/groups");

/** Groups per page of the list: a full grid of 2 or 3 columns. */
const PAGE = 24;

export function GroupsList() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  useEffect(() => {
    if (project) document.title = `Page groups · ${project.name} · ${APP_NAME}`;
  }, [project]);
  if (!project) return null;
  return <Groups key={project.id} project={project} />;
}

function Groups({ project }: { project: Project }) {
  const canEdit = useCanEdit(project);
  const navigate = useNavigate();
  const search = route.useSearch();
  const go = route.useNavigate();
  const tz = project.timeZone;

  const today = useToday(tz);
  const setChoice = useCallback(
    (change: Change) => void go({ search: (prev) => withChoice(prev, change), resetScroll: false }),
    [go],
  );

  // Fetch group metadata and card numbers in parallel so the list loads in one roundtrip.
  const groups = useQuery(groupsQuery(project.id));
  const list = groups.data?.groups ?? [];
  const [offset, setOffset] = useState(0);
  // The analytics tool the visitors come from: the Source menu's, else the primary.
  const { tool, sources } = sourceMenu(project.connectors ?? [], search);
  const params = cardParams(search, null, {
    limit: String(PAGE),
    offset: String(offset),
    ...(tool ? { source: tool.id } : {}),
  });
  const cards = useGroupCards(project.id, groups.isPending || list.length > 0 ? params : null);
  const answer = cards.data;
  const compare = compareOf(search);
  // The days the list shows: search clicks counted over other days say which.
  const resolved = resolveRange(rangeValue(search, today), { today });
  const shownFrom = resolved.from;
  const shownTo = resolved.to;
  const shownPreset = resolved.preset;
  const shown = useMemo(
    () => shownDaysOf({ from: shownFrom, to: shownTo, preset: shownPreset }, compare),
    [shownFrom, shownTo, shownPreset, compare],
  );
  const views = useMemo(
    () => (answer?.groups ?? []).map((g) => groupCardView(g, compare, shown)),
    [answer, compare, shown],
  );
  const total = answer?.total ?? list.length;
  // Back to the first page when the list gets shorter (a group removed).
  useEffect(() => {
    if (offset > 0 && offset >= total) setOffset(0);
  }, [offset, total]);

  const [creating, setCreating] = useState(false);
  const [setupLoaded, setSetupLoaded] = useState(false);
  const openCreate = () => {
    setSetupLoaded(true);
    setCreating(true);
  };
  const preloadSetup = () => void loadGroupSetup();
  const site = useQuery(siteNoteQuery(project.id));
  // Custom days to fix ("From must be on or before To."): said in the cards'
  // place; nothing is asked, so nothing is loading.
  const badDates = customError(search);
  const period = badDates ? null : periodLine(rangeNameAndDates(resolved), compare);
  const state = groupsListState({
    groupsPending: groups.isPending,
    groupsFailed: groups.isError && !groups.data,
    count: list.length,
    badDates,
    hasAnswer: !!answer,
    cardsFailed: cards.isError,
  });
  const loading = state === "loading";
  const panel = groupsListPanel(state);
  // The cards' reasons, each said once here (not on every card), then the answer's.
  // The answer's go (their place kept) while the cards show their placeholders.
  const notes = [
    ...[
      ...(state === "cards" ? groupCardNotes(views) : []),
      ...plainNotes(answer?.notes, answer?.source?.name ?? "the source"),
    ].map((text) => ({ text, old: true })),
    ...(site.data ? [{ text: site.data, old: false }] : []),
  ];
  // A slow reload (dates, Source, a page of groups): after a moment the
  // placeholders, as many as the cards shown, at the list's height.
  const grid = useRef<HTMLUListElement>(null);
  const late = useDelayedBusy(reloading(cards)) && !loading;
  const held = useHeldHeight(grid, late);
  const placeholders = late
    ? Math.max(1, views.length)
    : Math.max(1, Math.min(PAGE, (list.length || 6) - offset));

  return (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-10 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <div className="@container flex flex-col gap-4">
        <ControlsHeader
          search={search}
          today={today}
          timeZone={tz}
          weekStart={project.weekStart}
          sources={sources}
          onChange={setChoice}
        >
          <div className="flex min-w-0 items-center gap-3">
            <h1
              tabIndex={-1}
              className="truncate text-2xl tracking-tight text-foreground outline-none"
            >
              Page groups
            </h1>
            {canEdit && (
              <Button
                type="button"
                variant="primary"
                size="tiny"
                icon={<Plus />}
                className="h-8 shrink-0"
                onMouseEnter={preloadSetup}
                onFocus={preloadSetup}
                onClick={openCreate}
              >
                New group
              </Button>
            )}
          </div>
          <p className="truncate text-sm text-foreground-light" title={GROUPS_LINE}>
            {GROUPS_LINE}
          </p>
        </ControlsHeader>

        {/* One fixed height: the period line, and the pager on the right. */}
        <div className="flex h-8 min-w-0 items-center justify-between gap-3">
          <p
            className="min-w-0 truncate text-xs text-foreground-lighter"
            title={period ?? undefined}
          >
            {list.length > 0 && period ? `Visitors: ${period}` : null}
          </p>
          {total > PAGE && (
            <Pager
              offset={offset}
              total={total}
              more={answer?.more ?? offset + PAGE < total}
              onMove={setOffset}
            />
          )}
        </div>

        {/* No groups or an error: one card's height (groupsListPanel), as loading was. */}
        {state === "groups-failed" ? (
          <Card className={panel ?? undefined}>
            <Failed
              what="the page groups"
              error={groups.error}
              onRetry={() => void groups.refetch()}
            />
          </Card>
        ) : state === "empty" ? (
          <Card className={panel ?? undefined}>
            <EmptyStatePresentational
              icon={Layers}
              title="No page groups yet"
              description="Make your first group to see its pages' numbers together."
              className="border-0 bg-transparent px-0 py-0"
            >
              {canEdit && (
                <Button
                  type="button"
                  variant="default"
                  onMouseEnter={preloadSetup}
                  onFocus={preloadSetup}
                  onClick={openCreate}
                >
                  New group
                </Button>
              )}
            </EmptyStatePresentational>
          </Card>
        ) : state === "bad-dates" ? (
          <Note kind="warning">{badDates}</Note>
        ) : state === "cards-failed" ? (
          <Card className={panel ?? undefined}>
            <Failed
              what="the groups' numbers"
              error={cards.error}
              onRetry={() => void cards.refetch()}
            />
          </Card>
        ) : (
          <ul
            ref={grid}
            aria-label="Page groups"
            aria-busy={loading || reloading(cards) || undefined}
            className="grid grid-cols-1 gap-4 @min-[600px]:grid-cols-2 @min-[960px]:grid-cols-3"
            style={held}
          >
            {loading || late
              ? Array.from({ length: placeholders }, (_, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
                  <li key={i}>
                    <GroupCardSkeleton />
                  </li>
                ))
              : views.map((v) => (
                  <li key={v.id}>
                    <GroupCardTile view={v} slug={project.slug} search={search} />
                  </li>
                ))}
          </ul>
        )}

        {notes.map((note) => (
          <Note key={note.text} look="quiet" className={late && note.old ? "invisible" : undefined}>
            {note.text}
          </Note>
        ))}
      </div>

      {canEdit && (setupLoaded || creating) && (
        <Suspense fallback={null}>
          <GroupSetup
            project={project}
            group={null}
            open={creating}
            onOpenChange={setCreating}
            onCreated={(groupId) =>
              void navigate({
                to: "/p/$slug/groups/$groupId",
                params: { slug: project.slug, groupId },
              })
            }
          />
        </Suspense>
      )}
    </PageContainer>
  );
}

// ---------------------------------------------------------------------------
// The pager: "1–24 of 57" between two arrows, one fixed width
// ---------------------------------------------------------------------------

function Pager({
  offset,
  total,
  more,
  onMove,
}: {
  offset: number;
  total: number;
  more: boolean;
  onMove: (offset: number) => void;
}) {
  const last = Math.min(offset + PAGE, total);
  const arrow =
    "grid size-8 place-items-center rounded-md border text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-brand";
  return (
    <nav aria-label="Pages of groups" className="flex shrink-0 items-center gap-1.5">
      <button
        type="button"
        className={arrow}
        aria-label="Previous groups"
        disabled={offset === 0}
        onClick={() => onMove(Math.max(0, offset - PAGE))}
      >
        <ChevronLeft size={15} aria-hidden />
      </button>
      <span className="tabular w-[7.5rem] text-center text-xs text-foreground-light">
        {offset + 1}–{last} of {total}
      </span>
      <button
        type="button"
        className={arrow}
        aria-label="Next groups"
        disabled={!more}
        onClick={() => onMove(offset + PAGE)}
      >
        <ChevronRight size={15} aria-hidden />
      </button>
    </nav>
  );
}

// ---------------------------------------------------------------------------
// One group's card
// ---------------------------------------------------------------------------

/** Every card's height, loading or loaded, so the grid never moves (GROUP_CARD). */
const CARD = GROUP_CARD;

function GroupCardTile({
  view,
  slug,
  search,
}: {
  view: GroupCardView;
  slug: string;
  search: ReturnType<typeof route.useSearch>;
}) {
  const v = view.visitors;
  const chip = changeChip(v.change, "up");
  const facts = [
    view.searchClicks && { id: "clicks", label: "Search clicks", ...view.searchClicks },
    view.revenue && { id: "revenue", label: "Revenue", ...view.revenue },
  ].filter((f): f is GroupCardFact & { id: string; label: string } => !!f);
  // The reasons, for screen readers (the numbers' tooltips are hover only
  // here, inside a link; the page's last lines say them for everyone).
  const tips = [
    v.tip && `Visitors: ${v.tip}`,
    ...facts.map((f) => f.tip && `${f.label}: ${f.tip}`),
  ].filter(Boolean);
  const tipsId = `group-card-tips-${view.id}`;
  return (
    <Link
      to="/p/$slug/groups/$groupId"
      params={{ slug, groupId: view.id }}
      search={{
        ...(search.range ? { range: search.range } : {}),
        ...(search.from ? { from: search.from, to: search.to } : {}),
        ...(search.compare ? { compare: search.compare } : {}),
        ...(search.source ? { source: search.source } : {}),
      }}
      aria-describedby={tips.length ? tipsId : undefined}
      className="group block rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <Card className={cn(CARD, "transition-colors group-hover:border-foreground-muted")}>
        <div className="flex h-6 min-w-0 items-baseline justify-between gap-3">
          <h2
            className="truncate text-[15px] font-medium leading-6 text-foreground"
            title={view.name}
          >
            {view.name}
          </h2>
          <span className="tabular shrink-0 text-xs text-foreground-lighter">
            {view.pages ?? "— pages"}
          </span>
        </div>

        <div className="flex min-w-0 items-end justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-2 text-xs leading-4 text-foreground-light">
              Visitors
              <SourceLabel source={v.source} />
            </span>
            <span className="flex h-7 min-w-0 items-center gap-2">
              <HoverTip tip={v.tip} className="min-w-0 truncate">
                <span className="tabular text-[22px] leading-7 tracking-tight text-foreground">
                  {v.value === null ? "—" : <NumberText text={v.value} />}
                </span>
              </HoverTip>
              {chip && (
                <span className={cn(chipBase, chipTone[chip.tone])}>
                  {chip.arrow === "up" ? (
                    <ArrowUp size={12} aria-label="Up" />
                  ) : chip.arrow === "down" ? (
                    <ArrowDown size={12} aria-label="Down" />
                  ) : null}
                  {chip.text}
                </span>
              )}
            </span>
          </div>
          <Spark points={view.spark} />
        </div>

        {facts.length > 0 && (
          <dl className="grid grid-cols-2 gap-3 border-t pt-2.5">
            {facts.map((f) => (
              <div key={f.id} className="flex min-w-0 flex-col gap-0.5">
                <dt className="flex min-w-0 items-center gap-2 text-xs leading-4 text-foreground-light">
                  <span className="truncate">{f.label}</span>
                  <SourceLabel source={f.source} />
                </dt>
                <dd className="flex min-w-0 text-[13px] leading-5 text-foreground">
                  <HoverTip tip={f.tip} className="tabular min-w-0 truncate">
                    {f.value === null ? "—" : <NumberText text={f.value} />}
                  </HoverTip>
                </dd>
              </div>
            ))}
          </dl>
        )}
        {tips.length > 0 && (
          <span id={tipsId} className="sr-only">
            {tips.join(" ")}
          </span>
        )}
      </Card>
    </Link>
  );
}

const SPARK_W = 112;
const SPARK_H = 40;

/** Visitors over the range, a quiet line: no axis, no numbers (the card has them). */
function Spark({ points }: { points: SparkPoint[] }) {
  return (
    <Sparkline
      points={points}
      width={SPARK_W}
      height={SPARK_H}
      className="shrink-0 overflow-visible"
    />
  );
}

function GroupCardSkeleton() {
  return (
    <Card className={CARD} aria-hidden>
      <div className="flex h-6 items-center justify-between gap-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-3 w-14" />
      </div>
      <div className="flex items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <Skeleton className="my-0.5 h-3 w-20" />
          <Skeleton className="my-0.5 h-6 w-24" />
        </div>
        <Skeleton className="h-10 w-28" />
      </div>
      <div className="grid grid-cols-2 gap-3 border-t pt-2.5">
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-3.5 w-16" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-3.5 w-16" />
        </div>
      </div>
    </Card>
  );
}
