// /components/top-list: every state of Top list, with sample data.

import { type ReactNode, useEffect, useMemo, useState } from "react";
import { FullList, type FullListRow } from "../../components/dashboard/FullList.tsx";
import { Note } from "../../components/dashboard/Note.tsx";
import {
  TopList,
  type TopListProps,
  type TopListRow,
} from "../../components/dashboard/TopList.tsx";
import { countryName, flag } from "../../lib/analytics.ts";
import { ctrList, PAGE_COLUMNS, pagesNote, positionText } from "../../lib/bing-page.ts";
import { timeDay } from "../../lib/crawl.ts";
import { bingPages, bingTotals } from "./bing-sample.ts";
import { toFullRows, useFullListDemo } from "./full-list.tsx";
import {
  BIG_TOTAL,
  bigAndSmall,
  countries,
  fewRows,
  fullPages,
  fullSources,
  longPages,
  manyPages,
  pagesByTab,
  type SampleFullRow,
  type SampleRow,
  sources,
  withMissing,
} from "./sample-data.ts";
import { Example } from "./showcase.tsx";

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

const plain = (rows: SampleRow[]): TopListRow[] =>
  rows.map(({ name, value, href }) => ({ name, value, href }));

const sourceRows: TopListRow[] = sources.map((s, i) => ({
  name: s.name,
  value: s.value,
  href: s.href,
  icon: s.mark ? <LetterIcon mark={s.mark} index={i} /> : undefined,
}));

const countryRows: TopListRow[] = countries.map((c) => ({
  id: c.code,
  name: countryName(c.code, "en"),
  value: c.value,
  icon: <span className="text-sm leading-none">{flag(c.code)}</span>,
}));

const PAGE_TABS = [
  { id: "pages", label: "Pages", nameLabel: "Page" },
  { id: "entry", label: "Entry", nameLabel: "Entry page" },
  { id: "exit", label: "Exit", nameLabel: "Exit page" },
];

/** How many rows the full list has when it is made longer. */
const FULL_ROWS = 200;

/**
 * The full list behind a card: the card's rows (same values), then, with
 * `more`, the rows of that longer sample it doesn't have, scaled to sit under
 * the card's last row, up to 200. Only the card's value column.
 */
function fullRows(rows: TopListRow[], more?: SampleFullRow[]): FullListRow[] {
  const own: FullListRow[] = rows.map((r) => ({ ...r, values: { visitors: r.value } }));
  if (!more) return own;
  const names = new Set(rows.map((r) => r.name));
  const floor = Math.min(...rows.map((r) => r.value ?? Number.POSITIVE_INFINITY));
  const extra = toFullRows(more).filter((r) => !names.has(r.name));
  const top = Math.max(1, ...extra.map((r) => r.values.visitors ?? 0));
  const scaled = extra.map((r) => ({
    ...r,
    values: { visitors: Math.max(1, Math.round(((r.values.visitors ?? 0) / top) * floor * 0.9)) },
  }));
  return [...own, ...scaled].slice(0, Math.max(FULL_ROWS, own.length));
}

/** A Top list whose View all opens the Full list with the same rows (made longer with `more`). */
function Demo({ more, ...props }: TopListProps & { more?: SampleFullRow[] }) {
  const [open, setOpen] = useState(false);
  const all = useMemo(() => fullRows(props.rows, more), [props.rows, more]);
  const { reset, mainTotal, ...demo } = useFullListDemo(all);
  const columns = useMemo(
    () => [{ id: "visitors", label: props.valueLabel ?? "Visitors", main: true }],
    [props.valueLabel],
  );
  return (
    <div className="flex min-w-0 flex-col">
      <TopList
        {...props}
        onViewAll={() => {
          reset();
          setOpen(true);
        }}
      />
      <FullList
        open={open}
        onOpenChange={setOpen}
        title={props.title}
        tabs={props.tabs}
        selected={props.selected}
        onSelect={props.onSelect}
        nameLabel={props.nameLabel}
        columns={columns}
        mainTotal={props.total ?? mainTotal}
        {...demo}
      />
    </div>
  );
}

const BING_FULL_COLUMNS = [
  { id: "clicks", label: "Clicks", main: true, atLeast: true },
  { id: "impressions", label: "Impressions", shortLabel: "Impr.", atLeast: true },
  { id: "ctr", label: "CTR", format: ctrList },
  { id: "position", label: "Position", shortLabel: "Pos.", format: positionText },
];

/** Bing's Pages: several numbers per row, "≥" on pages outside the top 100 some weeks. */
function ColumnsDemo() {
  const [open, setOpen] = useState(false);
  const rows: TopListRow[] = bingPages.map((p) => ({
    id: p.pageKey,
    name: p.pageKey,
    href: p.page,
    value: p.clicks,
    values: { impressions: p.impressions, ctr: p.ctr, position: p.position },
    atLeast: p.atLeast,
  }));
  const all = useMemo(
    () =>
      bingPages.map((p) => ({
        id: p.pageKey,
        name: p.pageKey,
        href: p.page,
        atLeast: p.atLeast,
        values: { clicks: p.clicks, impressions: p.impressions, ctr: p.ctr, position: p.position },
      })),
    [],
  );
  const {
    reset,
    mainTotal: _,
    ...demo
  } = useFullListDemo(all, {
    defaultSort: { by: "clicks", dir: "desc" },
  });
  const note = (
    <Note look="quiet">
      {pagesNote(bingTotals.meta, bingPages.filter((p) => p.atLeast).length)}
    </Note>
  );
  return (
    <div className="flex min-w-0 flex-col">
      <TopList
        title="Pages"
        nameLabel="Page"
        columns={PAGE_COLUMNS}
        rows={rows}
        ordered
        note={note}
        onViewAll={() => {
          reset();
          setOpen(true);
        }}
      />
      <FullList
        open={open}
        onOpenChange={setOpen}
        title="Pages"
        nameLabel="Page"
        columns={BING_FULL_COLUMNS}
        mainTotal={0}
        note={note}
        {...demo}
        hiddenColumns={undefined}
        onHiddenColumnsChange={undefined}
      />
    </div>
  );
}

/** Pages with three tabs, keeping its own selection as a page would. */
function PagesDemo() {
  const [tab, setTab] = useState("pages");
  // The same array while the tab stays, so the full list keeps its pages loaded.
  const rows = useMemo(() => plain(pagesByTab[tab] ?? []), [tab]);
  return (
    <Demo
      title="Pages"
      tabs={PAGE_TABS}
      selected={tab}
      onSelect={setTab}
      rows={rows}
      more={fullPages}
    />
  );
}

/** The error state: Retry shows the placeholders for a moment, then the same error again. */
function FailedDemo(props: Omit<TopListProps, "rows">) {
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (!retrying) return;
    const t = setTimeout(() => setRetrying(false), 900);
    return () => clearTimeout(t);
  }, [retrying]);
  return (
    <TopList
      {...props}
      rows={[]}
      loading={retrying}
      error={retrying ? undefined : new Error("The API didn't answer in time.")}
      onRetry={() => setRetrying(true)}
    />
  );
}

/** Two cards side by side when the frame's content is 640px or wider (inside its 16px padding), else one below the other (the page's job, not the card's). */
function Pair({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 gap-3 @min-[640px]:grid-cols-2">{children}</div>;
}

/** Bing's newest found pages: the value is when Bing found the page (ms). */
const NEWEST_FOUND: TopListRow[] = [
  ["/blog/marathon-checklist", "2026-11-16", 2],
  ["/blog/winter-running", "2026-11-11", 2],
  ["/blog/new-arrivals", "2026-11-09", 1],
  ["/articles/7-day-beginner-running-plan-complete-guide", "2026-11-01", 5],
  ["/blog/gift-guide", "2026-10-30", 1],
].map(([name, day, links]) => ({
  name: String(name),
  value: Date.parse(`${day}T09:00:00Z`),
  values: { links: Number(links) },
}));

export function TopListExamples() {
  return (
    <>
      <Example
        title="Tabs: Pages, Entry, Exit"
        note="Each tab has its own rows and column heading. The top row's bar is full; the % is the share of the rows' sum. View all is under the rows on every list that has rows, and opens the Full list (here about 200 rows, 50 at a time as you scroll)."
      >
        <PagesDemo />
      </Example>
      <Example
        title="Icons and links, side by side"
        note="Sources with a mark and a link (opens in a new tab; Direct has none), next to countries with flags."
      >
        <Pair>
          <Demo title="Sources" nameLabel="Source" rows={sourceRows} more={fullSources} />
          <Demo title="Countries" nameLabel="Country" rows={countryRows} />
        </Pair>
      </Example>
      <Example
        title="More than 10 rows"
        note="34 pages: the first 10 show. View all opens the Full list with all of them."
      >
        <Demo title="Pages" nameLabel="Page" rows={plain(manyPages)} />
      </Example>
      <Example
        title="Long names"
        note="Cut short with “…”; hover for the whole address. Under 360px the % column hides (try Phone)."
      >
        <Demo title="Pages" nameLabel="Page" rows={plain(longPages)} />
      </Example>
      <Example
        title="Very big and very small numbers"
        note="12.5M down to 3. The total is 31M, more than these rows, so the shares are of the whole list."
      >
        <Demo
          title="Search surfaces"
          nameLabel="Surface"
          valueLabel="Impressions"
          rows={plain(bigAndSmall)}
          total={BIG_TOTAL}
        />
      </Example>
      <Example
        title="A missing value"
        note="(not set) has no number from the connector: “—”, no bar, no %, and it goes last."
      >
        <Demo title="Channels" nameLabel="Channel" rows={plain(withMissing)} />
      </Example>
      <Example title="Only 3 rows" note="The card is as tall as its rows; View all is still there.">
        <Demo title="Devices" nameLabel="Device" rows={plain(fewRows)} />
      </Example>
      <Example
        title="Several columns (Bing's Pages)"
        note="columns: Clicks (the bar and the order), Impr., CTR and Position, each a fixed width so they line up; no share column. Impr. and CTR hide under 470px of card, Position under 280px (try Phone). “≥” marks the counts of a page with atLeast (outside Bing's top 100 in some weeks). The note is the quiet Note. View all opens the Full list with the same “≥”."
      >
        <ColumnsDemo />
      </Example>
      <Example
        title="No bars (dates)"
        note="bars={false}: the value is a date, not an amount to compare (Bing's Pages Bing knows, Newest found). The columns format their numbers as dates."
      >
        <TopList
          title="Pages Bing knows"
          nameLabel="Page"
          bars={false}
          ordered
          columns={[
            { id: "found", label: "Found", format: timeDay("2026"), width: 84 },
            { id: "links", label: "Links in", width: 64, hide: "narrow" },
          ]}
          rows={NEWEST_FOUND}
        />
      </Example>
      <Example title="Loading" note="Placeholder rows of the same height, 10 by default.">
        <TopList title="Pages" tabs={PAGE_TABS} selected="pages" rows={[]} loading />
      </Example>
      <Example title="Empty" note="No rows in the period, so no View all.">
        <TopList title="Countries" nameLabel="Country" rows={[]} />
      </Example>
      <Example title="Error" note="Retry shows the placeholders, then this sample error again.">
        <FailedDemo title="Sources" nameLabel="Source" loadingCount={7} />
      </Example>
    </>
  );
}
