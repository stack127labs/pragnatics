// What the full list takes: its tabs, its rows and every prop.

import type { ReactNode } from "react";
import type { FullListColumn, FullListSort } from "../../../lib/full-list.ts";
import type { MetricFilter, MetricOption } from "../../../lib/metric-filters.ts";
import type { TopListTab } from "../TopList.tsx";

export type FullListTab = TopListTab;

export interface FullListRow {
  /** Unique in the list. Default: the name. */
  id?: string;
  name: string;
  /** A small mark before the name (16px), e.g. a logo or a flag. */
  icon?: ReactNode;
  /** Makes the name a link; another site's opens in a new tab. With `onClick`, a small open icon instead. */
  href?: string;
  /** Makes the row a button: a click or Enter calls it. */
  onClick?: () => void;
  /** The row's name for screen readers when it is a button: "Filter by page /blog". */
  actionLabel?: string;
  /** One value per column id. Null or missing: the connector didn't give one ("—"). */
  values: Record<string, number | null | undefined>;
  /** The real numbers are at least these: the columns marked `atLeast` show "≥". */
  atLeast?: boolean;
}

export interface FullListProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog's title: "Sources". */
  title: string;
  /** The card's tabs, on the right of the title. With one or none, just the title. */
  tabs?: FullListTab[];
  /** The selected tab's id (controlled). An id not in the list selects the first. */
  selected?: string;
  onSelect?: (id: string) => void;
  /** The name column's heading. Default "Name"; a tab's `nameLabel` wins. */
  nameLabel?: string;
  /** The value columns. Leave out a column the connector has no values for. */
  columns: FullListColumn[];
  /** The rows loaded so far, already searched and sorted. */
  rows: FullListRow[];
  sort: FullListSort;
  onSortChange: (sort: FullListSort) => void;
  search: string;
  onSearchChange: (search: string) => void;
  /** How many rows the whole list (with this search) has: the footer's "50 of 214". */
  total?: number | null;
  /**
   * What the shares are of: the main column's total for the whole list (0: no
   * shares). Default: the rows' sum once every row is loaded (no `hasMore`),
   * else no shares.
   */
  mainTotal?: number | null;
  /** More rows to load: scrolling near the bottom calls `onLoadMore`. */
  hasMore?: boolean;
  /** A loading row under the rows while the next page comes. */
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /**
   * Set when the next rows didn't load: the rows loaded so far stay, loading
   * on scroll stops, and the reason shows under them with Retry.
   */
  moreError?: unknown;
  /** Tries the next rows again. */
  onRetryMore?: () => void;
  /** The first page is loading: placeholder rows. */
  loading?: boolean;
  /** Set when the list didn't load: the reason and Retry. */
  error?: unknown;
  onRetry?: () => void;
  /** The line when there are no rows and no search. */
  emptyText?: string;
  /** Ids of the columns the person hid (controlled). The main column can't be hidden. */
  hiddenColumns?: string[];
  /** Given: a Columns menu to show and hide the columns. */
  onHiddenColumnsChange?: (hidden: string[]) => void;
  /** A short line over the rows (a Note, plain look): what the numbers leave out. */
  note?: ReactNode;
  /** Optional list-level performance filters ("Filter" button beside Columns). */
  metricFilters?: MetricFilter[];
  metricOptions?: MetricOption[];
  onMetricFiltersChange?: (next: MetricFilter[]) => void;
}
