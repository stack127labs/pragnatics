// /components/full-list: every state of Full list, with sample data. A dialog
// can't live inside an Example frame, so each example has an Open button.
// The search, the sort and the pages of 50 are done in memory here, with the
// rules a real page's server answer follows (lib/full-list.ts).

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  FullList,
  type FullListColumn,
  type FullListProps,
  type FullListRow,
  type FullListSort,
  type FullListTab,
} from "../../components/dashboard/FullList.tsx";
import { formats, PAGE_SIZE, searchRows, sortFullRows } from "../../lib/full-list.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  fullChannels,
  fullPages,
  fullPagesMissing,
  fullSources,
  fullUtm,
  type SampleFullRow,
} from "./sample-data.ts";
import { Example } from "./showcase.tsx";

/** Visitors, Bounce rate, Visit duration: the website columns. */
export const WEBSITE_COLUMNS: FullListColumn[] = [
  { id: "visitors", label: "Visitors", main: true },
  { id: "bounce", label: "Bounce rate", shortLabel: "Bounce", format: formats.percent },
  { id: "duration", label: "Visit duration", shortLabel: "Duration", format: formats.duration },
];

/** A source's mark: its letter in a small square, coloured from the chart tokens. */
function LetterIcon({ mark, index }: { mark: string; index: number }) {
  return (
    <span
      className="flex size-3.5 items-center justify-center rounded-[3px] text-[8px] font-bold leading-none text-white"
      style={{ background: `var(--chart-${(index % 8) + 1})` }}
    >
      {mark}
    </span>
  );
}

export const toFullRows = (rows: SampleFullRow[]): FullListRow[] =>
  rows.map((r, i) => ({
    name: r.name,
    href: r.href,
    icon: r.mark ? <LetterIcon mark={r.mark} index={i} /> : undefined,
    values: { visitors: r.visitors, bounce: r.bounce, duration: r.duration },
  }));

const SOURCE_TABS: FullListTab[] = [
  { id: "sources", label: "Sources", nameLabel: "Source" },
  { id: "channels", label: "Channels", nameLabel: "Channel" },
  { id: "utm", label: "UTM", nameLabel: "UTM source" },
];

const SOURCE_ROWS: Record<string, FullListRow[]> = {
  sources: toFullRows(fullSources),
  channels: toFullRows(fullChannels),
  utm: toFullRows(fullUtm),
};

const DEFAULT_SORT: FullListSort = { by: "visitors", dir: "desc" };

/**
 * What a page does around a Full list, in memory: search and sort all the
 * rows, then hand them out 50 at a time after a short wait, like a server.
 * Changing the tab, the search or the sort starts again at the first page.
 */
export function useFullListDemo(
  all: FullListRow[],
  { delay = 400, defaultSort = DEFAULT_SORT }: { delay?: number; defaultSort?: FullListSort } = {},
) {
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<FullListSort>(defaultSort);
  const [hidden, setHidden] = useState<string[]>([]);
  const [count, setCount] = useState(PAGE_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);

  const matched = useMemo(() => sortFullRows(searchRows(all, search), sort), [all, search, sort]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new list, search or sort starts at page one.
  useEffect(() => {
    setCount(PAGE_SIZE);
    setLoadingMore(false);
  }, [all, search, sort]);

  useEffect(() => {
    if (!loadingMore) return;
    const t = setTimeout(() => {
      setCount((c) => c + PAGE_SIZE);
      setLoadingMore(false);
    }, delay);
    return () => clearTimeout(t);
  }, [loadingMore, delay]);

  const onLoadMore = useCallback(() => setLoadingMore(true), []);
  const visitorsTotal = useMemo(() => all.reduce((s, r) => s + (r.values.visitors ?? 0), 0), [all]);

  return {
    rows: matched.slice(0, count),
    total: matched.length,
    mainTotal: visitorsTotal,
    hasMore: count < matched.length,
    loadingMore,
    onLoadMore,
    search,
    onSearchChange: setSearch,
    sort,
    onSortChange: setSort,
    hiddenColumns: hidden,
    onHiddenColumnsChange: setHidden,
    reset: () => {
      setSearch("");
      setSort(defaultSort);
      setCount(PAGE_SIZE);
      setLoadingMore(false);
    },
  };
}

type DemoProps = Omit<
  FullListProps,
  | "open"
  | "onOpenChange"
  | "rows"
  | "sort"
  | "onSortChange"
  | "search"
  | "onSearchChange"
  | "columns"
> & { columns?: FullListColumn[]; firstSearch?: string };

/** An Open button and the Full list it opens, over rows per tab. */
function Demo({
  rowsByTab,
  firstTab,
  firstSearch,
  label = "Open",
  ...props
}: DemoProps & { rowsByTab: Record<string, FullListRow[]>; firstTab: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(firstTab);
  const { reset, ...demo } = useFullListDemo(rowsByTab[tab] ?? []);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        type="button"
        variant="default"
        size="small"
        onClick={() => {
          reset();
          if (firstSearch) demo.onSearchChange(firstSearch);
          setOpen(true);
        }}
      >
        {label}
      </Button>
      <FullList
        open={open}
        onOpenChange={setOpen}
        columns={WEBSITE_COLUMNS}
        selected={tab}
        onSelect={setTab}
        {...demo}
        {...props}
      />
    </div>
  );
}

/** The error state: Retry shows the placeholders for a moment, then the same error again. */
function FailedDemo() {
  const [open, setOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!retrying) return;
    const t = setTimeout(() => setRetrying(false), 900);
    return () => clearTimeout(t);
  }, [retrying]);
  return (
    <div>
      <Button type="button" variant="default" size="small" onClick={() => setOpen(true)}>
        Open
      </Button>
      <FullList
        open={open}
        onOpenChange={setOpen}
        title="Sources"
        nameLabel="Source"
        columns={WEBSITE_COLUMNS}
        rows={[]}
        sort={DEFAULT_SORT}
        onSortChange={() => {}}
        search=""
        onSearchChange={() => {}}
        loading={retrying}
        error={retrying ? undefined : new Error("The API didn't answer in time.")}
        onRetry={() => setRetrying(true)}
      />
    </div>
  );
}

/** The first page loading, for good. */
function LoadingDemo() {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  return (
    <div>
      <Button type="button" variant="default" size="small" onClick={() => setOpen(true)}>
        Open
      </Button>
      <FullList
        open={open}
        onOpenChange={setOpen}
        title="Pages"
        nameLabel="Page"
        columns={WEBSITE_COLUMNS}
        rows={[]}
        sort={DEFAULT_SORT}
        onSortChange={() => {}}
        search={search}
        onSearchChange={setSearch}
        loading
      />
    </div>
  );
}

const one = (rows: FullListRow[]) => ({ all: rows });

export function FullListExamples() {
  return (
    <>
      <p className="text-sm text-foreground-light">
        The phone version (full screen, sort chips, the other columns under each name) follows the
        window, not the frame: open an example in a window under 720px wide to see it. The Phone
        width below doesn't change it.
      </p>
      <Example
        title="Sources, Channels, UTM"
        note="About 200 sources: 50 at first, 50 more each time you scroll near the bottom (a 0.4s wait, like a server). Click a header to sort; again flips it. Columns hides Bounce rate or Visit duration. Press / to search; Esc clears the search, then closes."
      >
        <Demo title="Sources" tabs={SOURCE_TABS} firstTab="sources" rowsByTab={SOURCE_ROWS} />
      </Example>
      <Example
        title="Long page addresses, as links"
        note="Cut short with “…”; hover for the whole address. Each opens in a new tab. Up and Down move between rows, Enter opens the link."
      >
        <Demo
          title="Pages"
          nameLabel="Page"
          firstTab="all"
          rowsByTab={one(toFullRows(fullPages))}
        />
      </Example>
      <Example
        title="Some values missing"
        note="A connector with only daily totals: a row it has no bounce rate or duration for shows “—”, and sorts last by that column either way."
      >
        <Demo
          title="Pages"
          nameLabel="Page"
          firstTab="all"
          rowsByTab={one(toFullRows(fullPagesMissing))}
        />
      </Example>
      <Example title="No matches" note="Opens with a search nothing matches.">
        <Demo
          title="Sources"
          nameLabel="Source"
          firstTab="all"
          firstSearch="zzz-nothing"
          rowsByTab={one(SOURCE_ROWS.sources ?? [])}
        />
      </Example>
      <Example title="Loading" note="The first page: placeholder rows under the header.">
        <LoadingDemo />
      </Example>
      <Example title="Error" note="Retry shows the placeholders, then this sample error again.">
        <FailedDemo />
      </Example>
      <Example
        title="A short list"
        note="8 rows and nothing more to load: the pop-up is as tall as its rows."
      >
        <Demo
          title="Channels"
          nameLabel="Channel"
          firstTab="all"
          rowsByTab={one(toFullRows(fullChannels.slice(0, 8)))}
        />
      </Example>
    </>
  );
}
