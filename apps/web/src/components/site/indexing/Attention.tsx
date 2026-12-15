// Pages needing attention: sitemap pages with a problem, worst first (an
// error or failed read, not found, blocked by robots.txt, not indexed or
// unknown to Google, a redirect), each with its problems in plain words, as
// the Links cards list pages. The first 10 from the page's answer; Show more
// asks for the next ones (`cards/indexing?site=1&offset=`).
//
// With a bar row picked (`part`, the page's `?pages=`), the list is that
// row's pages instead (`cards/indexing?site=1&part=`, Show more with
// `&part=&offset=`); the section's heading shows the row as a chip
// (PartChip) that clears it.
//
// A row opens the page's Page report; the small ↗ after its name, seen on
// hover and keyboard focus, opens the live page in a new tab. On the right,
// the page's problems, or what the list is for a page with none ("Opens
// fine", "Indexed"). While loading it keeps the full list's height (FIRST
// rows and the footer).

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { fullNumber } from "../../../lib/analytics.ts";
import type { AnalyticsSearch } from "../../../lib/analytics-search.ts";
import { api } from "../../../lib/api.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { Failed } from "../../dashboard/Failed.tsx";
import { OpenLink } from "../../dashboard/TopList.tsx";
import {
  partChip,
  partRows,
  rowStatus,
  type SiteHealthAnswer,
  type SiteHealthPage,
  type SiteHealthPart,
} from "./data.ts";

/** Rows the page's answer lists (`limit`), and rows asked for each Show more. */
export const FIRST = 10;
const MORE = 50;

type List = { pages: SiteHealthPage[]; total: number; more: boolean };

export function AttentionCard({
  projectId,
  slug,
  answer,
  rangeKey,
  part,
  reportSearch,
  loading,
  error,
  onRetry,
  footer,
}: {
  projectId: string;
  /** The project's slug, for the rows' Page report links. */
  slug: string;
  /** The page's answer: its first rows and the count. */
  answer: SiteHealthAnswer | undefined;
  /** The page's range params (the answer's key), so more rows follow the same answer. */
  rangeKey: string;
  /** A bar row's pages instead of the pages needing attention. */
  part: SiteHealthPart | null;
  /** The time frame the rows' Page reports open with. */
  reportSearch: AnalyticsSearch;
  loading: boolean;
  error?: unknown;
  onRetry: () => void;
  /** Links on the footer's right (each engine's own crawl page). */
  footer?: ReactNode;
}) {
  const base = `/projects/${encodeURIComponent(projectId)}/cards/indexing?site=1${rangeKey ? `&${rangeKey}` : ""}`;
  // A row's pages: their own first rows (the page's answer has the site's).
  const partFirst = useQuery({
    queryKey: ["cards", projectId, "indexing", rangeKey, "part", part],
    queryFn: () => api<SiteHealthAnswer>(`${base}&part=${part}&limit=${FIRST}`),
    enabled: part !== null,
  });
  const first: List | undefined = part
    ? partFirst.data && partRows(partFirst.data, part)
    : answer?.attention;
  const more = useInfiniteQuery({
    queryKey: ["cards", projectId, "indexing-more", rangeKey, part],
    queryFn: ({ pageParam }) =>
      api<SiteHealthAnswer>(
        `${base}${part ? `&part=${part}` : ""}&limit=${MORE}&offset=${pageParam}`,
      ).then((a): List => (part ? partRows(a, part) : a.attention)),
    initialPageParam: FIRST,
    getNextPageParam: (last, all) =>
      last.more ? FIRST + all.reduce((n, p) => n + p.pages.length, 0) : undefined,
    enabled: false,
  });
  const extra = more.data?.pages.flatMap((p) => p.pages) ?? [];
  const rows = [...(first?.pages ?? []), ...extra];
  const lastMore = more.data?.pages.at(-1)?.more ?? first?.more ?? false;
  const total = first?.total ?? 0;

  const failed = error ?? (part && partFirst.isError ? partFirst.error : undefined);
  const waiting = loading || !answer || (part !== null && partFirst.isPending);
  const body = failed ? (
    <Failed
      what="the pages needing attention"
      error={failed}
      onRetry={error ? onRetry : () => void partFirst.refetch()}
    />
  ) : waiting ? (
    // The loaded list's height (FIRST rows of 30px), so nothing under it moves.
    <div className="flex flex-col" aria-busy>
      {Array.from({ length: FIRST }, (_, k) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders, all alike
        <div key={k} className="flex h-[30px] items-center px-2">
          <Skeleton className="h-4 w-full rounded-sm" />
        </div>
      ))}
    </div>
  ) : rows.length === 0 ? (
    <p className="text-sm text-foreground-lighter">
      {part
        ? "No pages to list here."
        : answer.pages.total === 0
          ? // Why there are no pages is said once, in Site check.
            "Nothing to list until Pragnatics has read the site's sitemaps."
          : answer.site
            ? "No page needs attention: every page read opens fine."
            : "Pragnatics hasn't read the site's pages yet. It reads a few at a time."}
    </p>
  ) : (
    <ul
      className="flex flex-col"
      aria-label={part ? `${partChip(answer, part)}: pages` : "Pages needing attention"}
    >
      {rows.map((r) => (
        <PageRow key={r.pageKey} row={r} part={part} slug={slug} reportSearch={reportSearch} />
      ))}
    </ul>
  );

  const canMore = !failed && !waiting && lastMore;
  // While loading, the footer's place is kept (Show more comes with most answers).
  const footerPlace = waiting;
  return (
    <Card className="@container flex min-w-0 flex-col gap-2.5 px-3.5 py-3.5">
      {body}
      {(canMore || footer || footerPlace) && (
        <div className="mt-auto flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-1 pt-1">
          {canMore ? (
            <Button
              type="button"
              variant="default"
              size="tiny"
              loading={more.isFetching}
              onClick={() => void (more.data ? more.fetchNextPage() : more.refetch())}
            >
              Show more ({fullNumber(total - rows.length)} left)
            </Button>
          ) : (
            <span />
          )}
          {footer && <span className="flex items-center gap-4 text-xs">{footer}</span>}
        </div>
      )}
      {more.isError && (
        <Failed what="more pages" error={more.error} onRetry={() => void more.refetch()} />
      )}
    </Card>
  );
}

/** The picked bar row on the section heading's right: "Not found · 12 ✕"; a click clears it. */
export function PartChip({
  answer,
  part,
  onClear,
}: {
  answer: SiteHealthAnswer | undefined;
  part: SiteHealthPart;
  onClear: () => void;
}) {
  const text = partChip(answer, part);
  return (
    <button
      type="button"
      onClick={onClear}
      aria-label={`Showing ${text}. Show the pages needing attention instead`}
      title="Show the pages needing attention"
      className="inline-flex h-[26px] min-w-0 max-w-[18rem] shrink cursor-pointer items-center gap-1.5 rounded-md border border-default bg-surface-200 pl-2 pr-1.5 text-xs text-foreground transition-colors hover:bg-surface-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
    >
      <span className="tabular min-w-0 truncate">{text}</span>
      <X aria-hidden className="size-3.5 shrink-0 text-foreground-lighter" />
    </button>
  );
}

function PageRow({
  row,
  part,
  slug,
  reportSearch,
}: {
  row: SiteHealthPage;
  part: SiteHealthPart | null;
  slug: string;
  reportSearch: AnalyticsSearch;
}) {
  const status = rowStatus(row, part);
  return (
    <li className="group relative isolate flex h-[30px] min-w-0 items-center gap-2 rounded-[5px] px-2 text-[13px] hover:bg-surface-200 focus-within:bg-surface-200">
      {/* The whole row is the link: its ::after covers the row, under the ↗. */}
      <span className="flex min-w-0 flex-1 basis-0 items-center gap-1.5">
        <Link
          to="/p/$slug/page-report"
          params={{ slug }}
          search={{ ...reportSearch, page: row.pageKey }}
          title={`${row.url} — ${status.label}`}
          className="min-w-0 truncate text-foreground after:absolute after:inset-0 after:z-[1] after:rounded-[5px] focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-brand"
        >
          <bdi>{row.pageKey}</bdi>
        </Link>
        <OpenLink href={row.url} name={row.pageKey} external />
      </span>
      <span className="flex min-w-0 max-w-[45%] shrink items-center gap-1.5 pl-2 text-xs text-foreground-light @min-[520px]:max-w-[18rem]">
        <span
          aria-hidden
          className="size-2 shrink-0 rounded-[2px]"
          style={{ background: status.color }}
        />
        <span className="min-w-0 truncate">{status.label}</span>
      </span>
    </li>
  );
}
