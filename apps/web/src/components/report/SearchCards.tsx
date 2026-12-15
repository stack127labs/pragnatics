// Search: a Google card and a Bing card, side by side from 680px of content
// width (one under the other below). Each card is the engine's own numbers
// for the page or group (Clicks, Impressions, CTR, Position, with the
// change from the period before) and its top search terms; View all lists
// every term the answer has. Only connected engines get a card: one alone
// takes the whole row. The engines are never added up here: each card is
// one engine (Quick glance's Search clicks tile adds them, and says so).
//
// The Page report (gsc/totals and gsc/page, bing/page with `page=KEY`), a
// page group (gsc/totals and gsc/queries, bing/totals and bing/terms with
// `group=ID`) and the website's Search page (the same routes, no filter:
// `what="site"`) give the same shapes, so all use this. For the whole site
// Bing's numbers are its own daily site totals (not whole weeks of pages),
// and each card is titled by its list ("Queries", "Search terms"): the
// page names the engine over it.

import { ArrowDown, ArrowUp } from "lucide-react";
import { useMemo, useState } from "react";
import { reloading, useDelayedBusy } from "../../hooks/use-delayed-busy.ts";
import { type CompareKey, fullNumber } from "../../lib/analytics.ts";
import {
  type BingTotalsAnswer,
  bingMetrics,
  noDataText as bingNoData,
} from "../../lib/bing-page.ts";
import { spanLabel } from "../../lib/date-range.ts";
import { type QueryRow, queryRows } from "../../lib/group-dashboard.ts";
import {
  freshNote,
  type GscTotalsAnswer,
  gscMetrics,
  noDataText as gscNoData,
} from "../../lib/gsc-page.ts";
import { type QuickGlanceMetric, tileChip } from "../../lib/quick-glance.ts";
import { BING_CARD_NOTE, bingCardText } from "../../lib/report-cards.ts";
import { lastOf, PAGE_COLUMNS } from "../../lib/search-numbers.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "../dashboard/Failed.tsx";
import { FullList, type FullListSort } from "../dashboard/FullList.tsx";
import { Note } from "../dashboard/Note.tsx";
import { TopList } from "../dashboard/TopList.tsx";
import { InfoTip, NumberText } from "./InfoTip.tsx";

/** One answer's state, as React Query gives it. */
export interface EngineQuery<T> {
  data?: T | null;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isPlaceholderData: boolean;
  refetch: () => unknown;
}

/** Both engines' answers for the page or group. */
export interface SearchData {
  /** Whether each engine is connected (and asked). */
  google: boolean;
  bing: boolean;
  gTotals: EngineQuery<GscTotalsAnswer>;
  /** The queries answer (`queries`, `rows` or `terms`: queryRows reads any). */
  gQueries: EngineQuery<unknown>;
  bTotals: EngineQuery<BingTotalsAnswer>;
  bTerms: EngineQuery<unknown>;
}

export function SearchCards({
  data,
  compare,
  what,
  bingTermsAtLeast = false,
  figures = true,
}: {
  data: SearchData;
  compare: CompareKey;
  /**
   * "page", "group" or "site": the empty lines say "this page", "this
   * group's pages" or "the site"; "site" also reads Bing's daily site totals.
   */
  what: "page" | "group" | "site";
  /** Bing lists one page's terms for its top pages only: every count is "at least". */
  bingTermsAtLeast?: boolean;
  /** The engine's four numbers over its list (default); off where the page's tiles already show them. */
  figures?: boolean;
}) {
  const both = data.google && data.bing;
  return (
    <div className={cn("grid grid-cols-1 gap-4", both && "@min-[680px]:grid-cols-2")}>
      {data.google && (
        <EngineCard
          engine="google"
          totals={data.gTotals}
          terms={data.gQueries}
          compare={compare}
          what={what}
          figures={figures}
        />
      )}
      {data.bing && (
        <EngineCard
          engine="bing"
          totals={data.bTotals}
          terms={data.bTerms}
          compare={compare}
          what={what}
          termsAtLeast={bingTermsAtLeast}
          figures={figures}
        />
      )}
    </div>
  );
}

const NAME = { google: "Google", bing: "Bing" } as const;

function EngineCard({
  engine,
  totals,
  terms,
  compare,
  what,
  termsAtLeast = false,
  figures: withFigures,
}: {
  engine: "google" | "bing";
  totals: EngineQuery<GscTotalsAnswer> | EngineQuery<BingTotalsAnswer>;
  terms: EngineQuery<unknown>;
  compare: CompareKey;
  what: "page" | "group" | "site";
  termsAtLeast?: boolean;
  figures: boolean;
}) {
  const answer = totals.data ?? undefined;
  const meta = answer?.meta;
  const metrics = useMemo(
    () =>
      !answer
        ? []
        : engine === "google"
          ? gscMetrics(answer as GscTotalsAnswer, compare)
          : what === "site"
            ? // The whole site: Bing's own daily totals, as its page shows them.
              bingMetrics(answer as BingTotalsAnswer, compare, "day", false)
            : // A page or a group is pages: Bing gives page numbers per week only.
              bingMetrics(answer as BingTotalsAnswer, compare, "week", true),
    [answer, engine, compare, what],
  );
  const list = useMemo(
    () =>
      queryRows((terms.data ?? undefined) as Record<string, unknown> | undefined).map((q) =>
        termsAtLeast && q.clicks > 0 ? { ...q, atLeast: true } : q,
      ),
    [terms.data, termsAtLeast],
  );
  const rows = useMemo(() => list.map(termRow), [list]);
  const [open, setOpen] = useState(false);
  // The days this engine's numbers cover: Google's days, Bing's whole weeks
  // (a page or group's Bing numbers leave out the days outside them).
  const site = what === "site";
  const bing =
    engine === "bing" && !site ? bingCardText(meta as BingTotalsAnswer["meta"] | undefined) : null;
  const empty = bing
    ? bing.empty
    : engine === "bing"
      ? bingNoData(meta as BingTotalsAnswer["meta"] | undefined)
      : gscNoData(meta as GscTotalsAnswer["meta"] | undefined);
  const days = bing
    ? bing.days
    : meta?.range && !meta.range.noData
      ? spanLabel(meta.range.start, lastOf(meta.range), { year: false })
      : null;
  const termsName = engine === "google" ? "queries" : "search terms";
  const whose = what === "page" ? "this page" : what === "site" ? "the site" : "this group's pages";
  const caveat =
    engine === "google"
      ? "Google hides rare queries, so these can add up to less than the clicks above."
      : site
        ? BING_SITE_TERMS_NOTE
        : BING_CARD_NOTE;
  const fresh = engine === "google" && answer ? freshNote(meta as GscTotalsAnswer["meta"]) : null;
  // The days and the note are the numbers' answer's: while its placeholder
  // shows they go too, their place kept (the list's own placeholder hides them as well).
  const totalsLate = useDelayedBusy(reloading(totals)) && !totals.isPending;

  const figures = !withFigures ? undefined : totals.isError && !answer ? (
    <Failed
      what={`${NAME[engine]}'s numbers`}
      error={totals.error}
      onRetry={() => void totals.refetch()}
      className="py-1"
    />
  ) : (
    <Figures metrics={metrics} loading={totals.isPending} busy={reloading(totals)} />
  );

  return (
    <>
      <TopList
        title={site ? (engine === "google" ? "Queries" : "Search terms") : NAME[engine]}
        // The days, then what to know about the numbers in a tooltip (no line in the card).
        aside={
          <span className={cn("flex min-w-0 items-center gap-1.5", totalsLate && "invisible")}>
            {days && <span className="truncate">{days}</span>}
            <InfoTip label={`About ${NAME[engine]}'s numbers`}>
              {[fresh, caveat].filter(Boolean).join(" ")}
            </InfoTip>
          </span>
        }
        nameLabel={engine === "google" ? "Query" : "Search term"}
        rows={empty ? [] : rows}
        ordered
        columns={PAGE_COLUMNS}
        loading={terms.isPending && !empty}
        error={terms.isError && !terms.data && !empty ? terms.error : undefined}
        onRetry={() => void terms.refetch()}
        busy={reloading(terms)}
        // As tall as while loading, so the cards under it never move.
        keepHeight
        emptyText={empty ?? `No ${termsName} led to ${whose} in this range.`}
        onViewAll={empty ? undefined : () => setOpen(true)}
        note={figures}
        // The four numbers show their own placeholder.
        liveNote
      />
      <TermsFullList
        open={open}
        onOpenChange={setOpen}
        title={`${NAME[engine]} ${termsName}`}
        nameLabel={engine === "google" ? "Query" : "Search term"}
        terms={list}
        whose={whose}
      />
    </>
  );
}

/** The site's Bing card: its numbers are daily, its terms are whole weeks. */
const BING_SITE_TERMS_NOTE =
  "Bing lists search terms by whole weeks (Friday to Thursday), so they can cover fewer days than the numbers above.";

const termRow = (q: QueryRow) => ({
  id: q.name,
  name: q.name,
  value: q.clicks,
  values: { impressions: q.impressions, ctr: q.ctr, position: q.position },
  ...(q.atLeast ? { atLeast: true } : {}),
});

const chipTone = {
  good: "text-brand-600",
  bad: "text-destructive",
  flat: "text-foreground-light",
} as const;

/** The engine's four numbers, two to a row on a narrow card. */
function Figures({
  metrics,
  loading,
  busy,
}: {
  metrics: QuickGlanceMetric[];
  loading: boolean;
  /** An older answer while the new one loads: after a moment, the placeholder (useDelayedBusy). */
  busy: boolean;
}) {
  // The placeholder's lines are the numbers' own: the height never changes.
  const late = useDelayedBusy(busy);
  const placeholder = loading || late;
  const shown = loading || !metrics.length ? PLACEHOLDER : metrics;
  return (
    <dl
      aria-busy={loading || busy || undefined}
      className="grid grid-cols-2 gap-x-4 gap-y-2 py-1 @min-[420px]:grid-cols-4"
    >
      {shown.map((m) => {
        const chip = placeholder ? null : tileChip(m);
        return (
          <div key={m.id} className="flex min-w-0 flex-col gap-0.5">
            <dt className="truncate text-xs leading-4 text-foreground-light">{m.label}</dt>
            <dd className="tabular truncate text-[19px] leading-7 tracking-tight text-foreground">
              {placeholder ? (
                <Skeleton className="inline-block h-[0.75em] w-14 align-middle" />
              ) : m.value === null ? (
                "—"
              ) : (
                <NumberText text={m.value} />
              )}
            </dd>
            <dd
              className={cn(
                "tabular min-h-4 truncate text-xs leading-4",
                chip ? chipTone[chip.tone] : "text-foreground-lighter",
              )}
              title={m.earlier !== null ? `vs ${m.earlier}` : undefined}
            >
              {chip && (
                <span className="inline-flex items-center gap-0.5 align-top">
                  {chip.arrow === "up" ? (
                    <ArrowUp size={12} aria-label="Up" />
                  ) : chip.arrow === "down" ? (
                    <ArrowDown size={12} aria-label="Down" />
                  ) : null}
                  {chip.text}
                </span>
              )}
              {chip && m.earlier !== null && (
                <span className="text-foreground-lighter"> vs {m.earlier}</span>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

const PLACEHOLDER: QuickGlanceMetric[] = [
  ["clicks", "Clicks"],
  ["impressions", "Impressions"],
  ["ctr", "CTR"],
  ["position", "Avg position"],
].map(([id, label]) => ({
  id: id as string,
  label: label as string,
  value: null,
  earlier: null,
  change: null,
  better: "up",
  current: [],
  earlierSeries: [],
}));

/** Every term the answer has, searchable and sortable here (no more to ask for). */
function TermsFullList({
  open,
  onOpenChange,
  title,
  nameLabel,
  terms,
  whose,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  nameLabel: string;
  terms: QueryRow[];
  whose: string;
}) {
  const [text, setText] = useState("");
  const [sort, setSort] = useState<FullListSort>({ by: "clicks", dir: "desc" });
  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    const dir = sort.dir === "asc" ? 1 : -1;
    const key = sort.by as "clicks" | "impressions" | "ctr" | "position";
    return terms
      .filter((t) => !q || t.name.toLowerCase().includes(q))
      .sort((a, b) => {
        if (sort.by === "name") return a.name.localeCompare(b.name) * dir;
        const x = a[key];
        const y = b[key];
        if (x === null) return 1;
        if (y === null) return -1;
        return (x - y) * dir;
      })
      .map((t) => ({
        id: t.name,
        name: t.name,
        values: { clicks: t.clicks, impressions: t.impressions, ctr: t.ctr, position: t.position },
        ...(t.atLeast ? { atLeast: true } : {}),
      }));
  }, [terms, text, sort]);
  return (
    <FullList
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      nameLabel={nameLabel}
      columns={PAGE_COLUMNS.map((c) => ({
        id: c.id,
        label: c.spokenLabel ?? c.label,
        ...(c.format ? { format: c.format } : {}),
        ...(c.atLeast ? { atLeast: true } : {}),
      }))}
      rows={rows}
      sort={sort}
      onSortChange={setSort}
      search={text}
      onSearchChange={setText}
      total={terms.length}
      // The engine's top terms, not all of the clicks: no shares of them.
      mainTotal={0}
      hasMore={false}
      emptyText={`Nothing led to ${whose} in this range.`}
      note={
        <Note look="plain" className="text-xs">
          The top {fullNumber(terms.length)} from the engine for this range.
        </Note>
      }
    />
  );
}
