// The page's header and its controls: the Date range picker (with previous
// and next period arrows), on the pages that show analytics numbers the
// Source (which analytics tool the numbers come from), and what the numbers
// are compared with. Every choice lives in the address; a change made here
// is also kept for the tab's session (lib/session-range.ts), so other pages
// open on it.
//
// The arrows must stay in one place press after press, so nothing here
// depends on how long the range's name or a tool's name is. The picker's
// group, Source and Compare have fixed widths (ARROWS_GROUP_WIDTH, 21.25rem;
// Source 12.5rem, room for "Source: Pragnatics tag", a longer name cut short
// with "…"; Compare 14.5rem, room for its longest, "Compare: Same days last
// year"), and where they go is decided only by the page's width (container
// queries on the page), never by the text in them. Without Source (one
// analytics tool, or a page without the menu):
//   880px and wider  the controls on the right of the title
//   600 to 879px     the controls on one line under the title, on the right
//   under 600px      under the title on the left: the picker, then Compare
//                    under it (each at most the page's width)
// 600 fits the picker (340px), a 12px gap and Compare (232px); 880 adds the
// title's 256px and a 24px gap. With Source, it sits between the picker and
// Compare (before Compare):
//   1076px and wider the picker, Source and Compare on the right of the title
//   796 to 1075px    the three on one line under the title, on the right
//   600 to 795px     the picker and Source on one line under the title, on
//                    the right, Compare on the line under them, on the right
//   under 600px      under the title on the left, one under the other
// 796 is the picker, Source (200px) and Compare with two 12px gaps; 1076 adds
// the title's 256px and a 24px gap. The widths are fixed, so the second line
// at 600 to 795px comes from the page's width alone. Whether Source shows
// depends only on the project's analytics tools, so switching Source or
// Compare never moves anything.

import type { ReactNode, Ref } from "react";
import { ConnectorIcon } from "../../components/brand-icons.tsx";
import { type DatePreset, DateRangePicker } from "../../components/dashboard/DateRangePicker.tsx";
import { DropdownButton } from "../../components/dashboard/DropdownButton.tsx";
import {
  type AnalyticsSearch,
  type Change,
  type CompareTool,
  compareOff,
  compareOptions,
  compareWith,
  sourceChange,
  toolIdOf,
} from "../../lib/analytics.ts";
import { rangeChange, rangeValue } from "../../lib/analytics-page.ts";
import type { Connector } from "../../lib/api.ts";
import { rememberChange } from "../../lib/session-range.ts";

export interface ControlsProps {
  search: AnalyticsSearch;
  /** Today in the project's time zone: the latest day that can be picked. */
  today: string;
  timeZone: string;
  /** The day the project's weeks start on (the calendar's first column). */
  weekStart?: 0 | 1 | 6;
  /** The connector's first day with data. */
  minDate?: string;
  /**
   * The connector's newest day with data, when it is days behind (Bing):
   * presets end there and the next arrow stops there.
   */
  lastDay?: string;
  /** The presets to offer (default all). */
  presets?: DatePreset[];
  /**
   * Greys the picker, its arrows and Compare out in place, with this reason
   * in their titles: the tab's numbers aren't a range (Search Console's
   * Crawl tab). Nothing moves.
   */
  off?: string;
  /**
   * The other analytics tools Compare offers (the Traffic page and an
   * analytics connector's page, with two or more): the same days counted by
   * that tool. With them All time greys out only the two periods.
   */
  tools?: CompareTool[];
  /**
   * The Source menu, before Compare (the website's Traffic page, the page
   * groups and the Page report): every analytics tool of the project
   * (lib/analytics.ts analyticsTools), the one the numbers come from
   * (`value`) and the primary's ID (picked, it leaves the address). Shown
   * only with two or more tools.
   */
  sources?: { tools: CompareTool[]; value: string; primaryId?: string };
  onChange: (change: Change) => void;
}

/**
 * The page's header: the service logo and the connector's name (h1), the
 * service, label and last sync under it, and the controls (see above).
 * Needs an `@container` around it: the page.
 */
export function PageHeader({
  connector,
  service,
  synced,
  headingRef,
  ...controls
}: ControlsProps & {
  connector: Connector;
  /** The service's name: "Umami". */
  service: string;
  /** "synced 4 min ago", or nothing before the first sync. */
  synced?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <ControlsHeader {...controls}>
      <h1
        ref={headingRef}
        tabIndex={-1}
        className="flex min-w-0 items-center gap-2.5 text-2xl tracking-tight text-foreground outline-none"
      >
        <span className="grid size-8 shrink-0 place-items-center rounded-md border bg-surface-100 text-foreground-light">
          <ConnectorIcon type={connector.type} size={16} />
        </span>
        <span className="truncate">{connector.name}</span>
      </h1>
      {/* One line, cut short with "…" (the whole line in its title): a longer
            "synced 10 min ago" or a late font never wraps it, so the controls
            under the header never move down. */}
      <p
        className="truncate text-sm text-foreground-lighter"
        title={[service, connector.label, typeof synced === "string" ? synced : null]
          .filter(Boolean)
          .join(" · ")}
      >
        {service} · <span className="font-mono text-xs">{connector.label}</span>
        {synced && <> · {synced}</>}
      </p>
    </ControlsHeader>
  );
}

/**
 * The layout every page with the controls shares: the page's own heading on
 * the left, the controls on its right (see the widths above), both starting
 * at the top of the page. Needs an `@container` around it: the page.
 */
export function ControlsHeader({ children, ...controls }: ControlsProps & { children: ReactNode }) {
  return (
    <div className={headerRowClass(controls)}>
      <header className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</header>
      <Controls {...controls} />
    </div>
  );
}

/** Whether the controls show the Source menu: two or more analytics tools. */
const hasSource = (p: Pick<ControlsProps, "sources">) => (p.sources?.tools.length ?? 0) > 1;

/**
 * The row of a page's heading (or search box) and its controls: side by
 * side from 880px of page width, from 1076px with Source (see above), else
 * the controls under the heading.
 */
export const headerRowClass = (p: Pick<ControlsProps, "sources">) =>
  hasSource(p)
    ? "flex flex-col gap-3 @min-[67.25rem]:flex-row @min-[67.25rem]:items-start @min-[67.25rem]:gap-6"
    : "flex flex-col gap-3 @min-[55rem]:flex-row @min-[55rem]:items-start @min-[55rem]:gap-6";

export function Controls({
  search,
  today,
  timeZone,
  weekStart,
  minDate,
  lastDay,
  presets,
  off,
  tools = [],
  sources,
  onChange: setChoice,
}: ControlsProps) {
  const ids = tools.map((t) => toolIdOf(t.value) ?? "");
  // All time with tools: only the periods are greyed out (in the menu).
  const compareOffNow = tools.length ? null : compareOff(search);
  // The person's own change: kept for the tab's session (lib/session-range.ts),
  // so the next page opens on the same time frame. Saved before the address
  // changes, so the route already reads it.
  const onChange = (change: Change) => {
    rememberChange(change);
    setChoice(change);
  };
  const withSource = sources && hasSource({ sources });
  return (
    <div
      className={
        withSource
          ? // Compare wraps under the picker and Source only under 796px (fixed widths, so by the page's width alone).
            "flex min-w-0 flex-col items-start gap-2 @min-[37.5rem]:flex-row @min-[37.5rem]:flex-wrap @min-[37.5rem]:justify-end @min-[37.5rem]:gap-x-3 @min-[67.25rem]:shrink-0 @min-[67.25rem]:flex-nowrap"
          : "flex min-w-0 flex-col items-start gap-2 @min-[37.5rem]:flex-row @min-[37.5rem]:justify-end @min-[37.5rem]:gap-3 @min-[55rem]:shrink-0"
      }
    >
      <DateRangePicker
        value={rangeValue(search, today)}
        onChange={(v) => onChange(rangeChange(v))}
        timeZone={timeZone}
        today={today}
        weekStart={weekStart}
        minDate={minDate}
        lastDay={lastDay}
        presets={presets}
        align="end"
        arrows
        off={off}
        // Quick glance already shows the dates over its chart.
        showDates={false}
        className="shrink-0"
      />
      {withSource && (
        <DropdownButton
          label="Source"
          menuTitle="Numbers from"
          options={sources.tools}
          value={sources.value}
          onChange={(v) => onChange(sourceChange(v, sources.primaryId))}
          // Compare's height, and a fixed width: a longer name is cut short.
          className="h-[34px] w-[12.5rem] shrink-0 [&>svg]:ml-auto"
        />
      )}
      <DropdownButton
        label="Compare"
        menuTitle="Compare with"
        options={compareOptions(search, tools)}
        value={compareWith(search, ids)}
        onChange={(v) => onChange({ compare: v })}
        // All time compares with no earlier period: without other tools the
        // button stays, greyed, with why.
        disabled={!!(off || compareOffNow)}
        reason={off ?? compareOffNow ?? undefined}
        // The same height as the date picker's button, and a fixed width
        // (the chevron on the right) so a value never moves anything.
        className="h-[34px] w-[14.5rem] shrink-0 [&>svg]:ml-auto"
      />
    </div>
  );
}
