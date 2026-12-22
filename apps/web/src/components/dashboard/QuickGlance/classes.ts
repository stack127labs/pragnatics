// The class names of the tile grid, the tiles and the note and title places over the chart, and the chart's colours.

// ---------------------------------------------------------------------------
// Classes. Container query widths match WIDE (820) and MEDIUM (560) in lib/quick-glance.ts.
// ---------------------------------------------------------------------------

export const rowGrid =
  "grid grid-cols-2 gap-px bg-border @min-[560px]:grid-cols-[repeat(var(--qg-count),minmax(0,1fr))]";
export const tabsGrid = `${rowGrid} border-b`;
/** Several rows (`rows`): one under the other, a 1px line between. */
export const tabsRows = "flex flex-col gap-px border-b bg-border";

export const tileBase =
  "relative flex min-w-0 cursor-pointer flex-col gap-1 bg-surface-100 p-3 text-left transition-colors hover:bg-surface-200 focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand @max-[820px]:p-2.5";

/** The first tile on narrow widths with an odd count: the whole row, value left, change right. */
export const tileFirstRow =
  "@max-[560px]:col-span-2 @max-[560px]:grid @max-[560px]:grid-cols-[minmax(0,1fr)_auto] @max-[560px]:items-end @max-[560px]:gap-x-3";

export const selectedLine =
  "bg-surface-200 after:absolute after:inset-x-0 after:top-0 after:h-0.5 after:bg-brand";

/** The label, and the source on its right (cut before the label is). */
export const labelRowClass =
  "flex min-w-0 items-baseline gap-2 text-xs leading-4 text-foreground-light @max-[560px]:col-start-1";

export const valueBase =
  "tabular truncate text-[22px] leading-7 tracking-tight text-foreground @max-[820px]:text-[19px] @max-[560px]:col-start-1";
export const valueNarrow = "@max-[560px]:text-xl";
export const valueFirstRow = "@max-[560px]:text-[26px] @max-[560px]:leading-8";

// The change and "vs …" line keeps its height without them (no compare, or
// none possible), so the tiles never change size: two lines from 560 to 819px.
export const deltaBase =
  "flex min-h-[18px] @max-[820px]:min-h-9 @max-[560px]:min-h-[18px] min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 @max-[820px]:flex-col @max-[820px]:items-start @max-[560px]:flex-row @max-[560px]:items-center";
export const deltaFirstRow =
  "@max-[560px]:col-start-2 @max-[560px]:row-span-2 @max-[560px]:row-start-1 @max-[560px]:self-center @max-[560px]:justify-end";

/**
 * The note over the chart: at least one line, two under MEDIUM (a note that
 * wraps on a phone for one range and not another never moves the chart). The
 * loading placeholder keeps the same place.
 */
export const noteSlot = "px-1 pb-1.5 @max-[560px]:min-h-[38px]";
/**
 * `fixedNote`: exactly one line (16px and the 6px under it), two under
 * MEDIUM, whatever the words; the note's text is cut at the last line.
 */
export const noteSlotFixed =
  "h-[22px] overflow-hidden px-1 pb-1.5 *:line-clamp-1 @max-[560px]:h-[38px] @max-[560px]:*:line-clamp-2";

export const vsClass = "tabular truncate text-xs leading-4 text-foreground-lighter";

/** `chartTitle`: one line (20px and the 4px under it), cut with "…". */
export const chartTitleClass =
  "m-0 h-6 truncate px-1 pb-1 text-[13px] font-medium leading-5 text-foreground";

/** The colours, from the theme's tokens (Chart.tsx resolves them for light and dark). */
export const CURRENT_COLOR = "var(--chart-1)";
export const CURRENT_FILL = "color-mix(in srgb, var(--chart-1) 14%, transparent)";
// The compared series' colours: earlierLook (lib/quick-glance.ts).
/** The widest a bar gets (few bars on a wide chart). */
export const BAR_MAX = 48;

/** Points not final yet: the brand colour, lighter (a dotted line, a pale bar). */
export const FRESH_COLOR = "color-mix(in srgb, var(--chart-1) 50%, transparent)";
export const FRESH_BAR = "color-mix(in srgb, var(--chart-1) 40%, transparent)";
