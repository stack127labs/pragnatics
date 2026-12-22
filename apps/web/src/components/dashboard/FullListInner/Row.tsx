// One row with the bar behind it, and how rows are prepared for drawing (key, share and bar width).

import { type KeyboardEvent, useId } from "react";
import {
  cellText,
  cellValue,
  detailText,
  type FullListColumn,
  fullListTotal,
  lowerBound,
  shareTextExact,
} from "../../../lib/full-list.ts";
import { shownName } from "../../../lib/page-name.ts";
import { barWidth, isExternal, shareOf } from "../../../lib/top-list.ts";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { OpenLink } from "../TopList.tsx";
import type { FullListRow } from "./props.ts";

/** The bar: the brand colour, light. From the theme's token, so it follows light and dark. */
const BAR = "color-mix(in srgb, hsl(var(--brand-default)) 16%, transparent)";

interface Prepared {
  key: string;
  row: FullListRow;
  main: number | null;
  share: number | null;
  bar: number | null;
}

export function prepare(
  rows: FullListRow[],
  main: FullListColumn | undefined,
  mainTotal: number | null | undefined,
  hasMore: boolean,
) {
  const mainOf = (r: FullListRow) => (main ? cellValue(r, main.id) : null);
  const top = rows.reduce((m, r) => Math.max(m, mainOf(r) ?? 0), 0);
  const sum = fullListTotal(rows, main, mainTotal, hasMore);
  const seen = new Map<string, number>();
  return rows.map((row): Prepared => {
    const base = row.id ?? row.name;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const value = mainOf(row);
    return {
      key: n ? `${base}\u0000${n}` : base,
      row,
      main: value,
      share: lowerBound(row, main) ? null : shareOf(value, sum),
      bar: barWidth(value, top),
    };
  });
}

export function Row({
  item,
  index,
  phone,
  template,
  columns,
  others,
  main,
  tabIndex,
  onFocus,
  onKeyDown,
}: {
  item: Prepared;
  index: number;
  phone: boolean;
  template: string;
  columns: FullListColumn[];
  others: FullListColumn[];
  main: FullListColumn | undefined;
  tabIndex: number;
  onFocus: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}) {
  const { row, share, bar } = item;
  const hintId = useId();
  const external = row.href ? isExternal(row.href) : false;
  const nameText = row.onClick ? (
    <>
      <span className="truncate" title={shownName(row.name)}>
        <bdi>{shownName(row.name)}</bdi>
      </span>
      {row.href && (
        <OpenLink
          href={row.href}
          name={shownName(row.name)}
          external={external}
          tabIndex={tabIndex}
        />
      )}
    </>
  ) : row.href ? (
    <a
      href={row.href}
      tabIndex={-1}
      className="min-w-0 truncate underline-offset-2 hover:underline"
      title={shownName(row.name)}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      <bdi>{shownName(row.name)}</bdi>
      {external && <span className="sr-only"> (opens in a new tab)</span>}
    </a>
  ) : (
    <span className="truncate" title={shownName(row.name)}>
      <bdi>{shownName(row.name)}</bdi>
    </span>
  );
  const name = (
    <span className="relative flex min-w-0 items-center gap-[7px] text-foreground">
      {row.icon && (
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
          {row.icon}
        </span>
      )}
      {nameText}
    </span>
  );
  // What Enter (or a click) does on a button row: the row's description,
  // hidden so it isn't read twice.
  const hint = row.onClick && row.actionLabel && (
    <span id={hintId} hidden>
      {row.actionLabel}
    </span>
  );
  // Seen on hover and on keyboard focus; screen readers always hear it, after the value.
  const shareSpoken = share !== null && (
    <span className="sr-only">, {shareTextExact(share)} of the total</span>
  );
  const shareBit = share !== null && (
    <span
      aria-hidden
      className="mr-1.5 text-[11.5px] text-foreground-lighter opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
    >
      {shareTextExact(share)}
    </span>
  );
  const value = (c: FullListColumn) => {
    const v = cellValue(row, c.id);
    return v === null ? (
      <>
        <span aria-hidden>—</span>
        <span className="sr-only">no number</span>
      </>
    ) : row.atLeast && c.atLeast ? (
      <>
        <span className="sr-only">at least </span>
        <span aria-hidden className="mr-px text-[11px] text-foreground-lighter">
          ≥
        </span>
        {cellText(c, v)}
      </>
    ) : (
      cellText(c, v)
    );
  };

  return (
    <tr
      aria-rowindex={phone ? undefined : index + 2}
      data-row
      tabIndex={tabIndex}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onClick={row.onClick}
      aria-describedby={row.onClick && row.actionLabel ? hintId : undefined}
      className={cn(
        "group relative grid items-center gap-2.5 rounded-[5px] px-2 text-[13px] leading-5 outline-none hover:bg-surface-200 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-brand",
        row.onClick && "cursor-pointer",
        phone ? "min-h-[44px] py-1.5" : "h-[30px]",
      )}
      style={{ gridTemplateColumns: phone ? "minmax(0,1fr) auto" : template }}
    >
      {phone ? (
        <>
          <td className="flex min-w-0 flex-col">
            {bar !== null && <Bar width={bar} />}
            {name}
            {hint}
            {others.length > 0 && (
              <span className="tabular relative truncate text-[11px] leading-4 text-foreground-lighter">
                {detailText(row, others)}
              </span>
            )}
          </td>
          {main && (
            <td className="tabular relative flex items-baseline justify-end">
              <span className="sr-only">{main.label}: </span>
              {shareBit}
              {value(main)}
              {shareSpoken}
            </td>
          )}
        </>
      ) : (
        <>
          <td className="min-w-0">
            {bar !== null && <Bar width={bar} />}
            {name}
            {hint}
          </td>
          {columns.map((c) => (
            <td
              key={c.id}
              className="tabular relative flex items-baseline justify-end whitespace-nowrap text-foreground"
            >
              <span className="sr-only">{c.label}: </span>
              {c === main && shareBit}
              {value(c)}
              {c === main && shareSpoken}
            </td>
          ))}
        </>
      )}
    </tr>
  );
}

/**
 * The bar behind a row. It sits in the first cell but is placed against the
 * row (the row is the nearest positioned box: the cell isn't positioned).
 */
const Bar = ({ width }: { width: number }) => (
  <span
    aria-hidden
    className="absolute inset-y-0 left-0 rounded-[5px]"
    style={{ width: `${width}%`, background: BAR }}
  />
);
