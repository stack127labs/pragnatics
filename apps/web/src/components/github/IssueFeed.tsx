// The Activity page's list of issues, pull requests and discussions updated
// in the range, newest update first (the API's order). One card:
//   the kind on the left (Issues · Pull requests · Discussions), the state on
//   the right (All · Open · Closed; kept in its place, unseen, on Discussions,
//   which have no such filter, so the kind switcher never moves)
//   a row per item: a status pill (Open, Closed, Merged, Answered), the title
//   (a link to GitHub when the repo's name is a real owner/name), and a quiet
//   line: #number, author, repo (two or more repos), the day it was opened,
//   closed, merged or answered, and its labels or category.
// Titles, labels and names come from GitHub: shown as React text only.

import { useId, useRef, useState } from "react";
import { FOCUS_KEPT, useDelayedBusy, useHeldHeight } from "../../hooks/use-delayed-busy.ts";
import { fullNumber } from "../../lib/analytics.ts";
import {
  type GithubDiscussionItem,
  type GithubIssueItem,
  githubRepoUrl,
  shortIsoDay,
} from "../../lib/github-page.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "../dashboard/Failed.tsx";
import { OptionSelector } from "../dashboard/OptionSelector.tsx";

export type IssueFeedKind = "issues" | "prs" | "discussions";
export type IssueFeedState = "all" | "open" | "closed";

const KINDS: { value: IssueFeedKind; label: string }[] = [
  { value: "issues", label: "Issues" },
  { value: "prs", label: "Pull requests" },
  { value: "discussions", label: "Discussions" },
];

const STATES: { value: IssueFeedState; label: string }[] = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
];

type Status = "Open" | "Closed" | "Merged" | "Answered";

const pillTone: Record<Status, string> = {
  Open: "border-brand-500/40 bg-brand-200 text-brand-600 dark:bg-brand-default/10",
  Merged: "border-strong bg-surface-200 text-foreground",
  Answered: "border-brand-500/40 bg-brand-200 text-brand-600 dark:bg-brand-default/10",
  Closed: "border-strong bg-surface-75 text-foreground-lighter",
};

interface FeedRow {
  key: string;
  number: number;
  title: string;
  status: Status;
  /** "Opened 3 Dec", "Merged 5 Dec". */
  when: string | null;
  author: string | null;
  repo: string | null;
  chips: string[];
  comments: number | null;
  reactions: number | null;
  href?: string;
}

const WORD: Record<Status, string> = {
  Open: "Opened",
  Closed: "Closed",
  Merged: "Merged",
  Answered: "Answered",
};

/** Exported for unit tests: converts a GitHub issue or pull request into a feed row. */
export function issueRow(item: GithubIssueItem, repo: string | null, year: string): FeedRow {
  const status: Status =
    item.isPullRequest && item.mergedAt ? "Merged" : item.state === "open" ? "Open" : "Closed";
  const at =
    status === "Merged"
      ? item.mergedAt
      : status === "Closed"
        ? (item.closedAt ?? item.createdAt)
        : item.createdAt;
  const day = shortIsoDay(at, year);
  const base = githubRepoUrl(repo);
  return {
    key: `${item.connectorId}:${item.number}`,
    number: item.number,
    title: item.title,
    status,
    when: day ? `${WORD[status]} ${day}` : null,
    author: item.author,
    repo,
    chips: item.labels ?? [],
    comments: item.comments ?? null,
    reactions: item.reactions ?? null,
    href: base ? `${base}/${item.isPullRequest ? "pull" : "issues"}/${item.number}` : undefined,
  };
}

/** Exported for unit tests: converts a GitHub discussion into a feed row. */
export function discussionRow(
  item: GithubDiscussionItem,
  repo: string | null,
  year: string,
): FeedRow {
  const status: Status = item.answeredAt ? "Answered" : item.closed ? "Closed" : "Open";
  // Discussions do not store a closing timestamp; keep the Closed badge and
  // label `createdAt` honestly as Opened instead of inventing a close date.
  const at = status === "Answered" ? item.answeredAt : item.createdAt;
  const label = status === "Answered" ? "Answered" : "Opened";
  const day = shortIsoDay(at, year);
  const base = githubRepoUrl(repo);
  return {
    key: `${item.connectorId}:${item.number}`,
    number: item.number,
    title: item.title,
    status,
    when: day ? `${label} ${day}` : null,
    author: item.author,
    repo,
    chips: item.category ? [item.category] : [],
    comments: null,
    reactions: null,
    href: base ? `${base}/discussions/${item.number}` : undefined,
  };
}

const EMPTY: Record<IssueFeedKind, Record<IssueFeedState, string>> = {
  issues: {
    all: "No issues updated in this range.",
    open: "No open issues updated in this range.",
    closed: "No closed issues updated in this range.",
  },
  prs: {
    all: "No pull requests updated in this range.",
    open: "No open pull requests updated in this range.",
    closed: "No closed pull requests updated in this range.",
  },
  discussions: {
    all: "No discussions updated in this range.",
    open: "No discussions updated in this range.",
    closed: "No discussions updated in this range.",
  },
};

export function IssueFeed({
  kind,
  onKind,
  state,
  onState,
  issues,
  discussions,
  totalCount,
  onLoadMore,
  canLoadMore = false,
  repoNames,
  multiRepo,
  year,
  loading = false,
  error,
  onRetry,
  busy = false,
  limit = 15,
}: {
  kind: IssueFeedKind;
  onKind: (kind: IssueFeedKind) => void;
  state: IssueFeedState;
  onState: (state: IssueFeedState) => void;
  /** Items for the selected kind (pre-filtered server-side by `kind` and `state`). */
  issues: GithubIssueItem[];
  discussions: GithubDiscussionItem[];
  /** Exact matching total across the range for the active kind/state, when known. */
  totalCount?: number;
  /** Ask the API for more rows when `totalCount` exceeds the loaded subset. */
  onLoadMore?: () => void;
  canLoadMore?: boolean;
  /** owner/name by connector ID, for items the API gave without their repo. */
  repoNames: Record<string, string>;
  multiRepo: boolean;
  year: string;
  /** The shown kind's list is loading, failed or is an older answer. */
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  busy?: boolean;
  /** Rows shown before expanding loaded rows. */
  limit?: number;
}) {
  const titleId = useId();
  const card = useRef<HTMLDivElement>(null);
  const failed = error !== undefined && error !== null && error !== false;
  const late = useDelayedBusy(busy) && !loading && !failed;
  const held = useHeldHeight(card, late);
  const [expanded, setExpanded] = useState(false);
  const repoOf = (connectorId: string, repo?: string) => repo ?? repoNames[connectorId] ?? null;

  const rows: FeedRow[] =
    kind === "discussions"
      ? discussions.map((d) => discussionRow(d, repoOf(d.connectorId, d.repo), year))
      : issues
          .filter((i) => i.isPullRequest === (kind === "prs"))
          .map((i) => issueRow(i, repoOf(i.connectorId, i.repo), year));
  const shown = expanded ? rows : rows.slice(0, limit);
  const total = totalCount !== undefined ? Math.max(totalCount, rows.length) : rows.length;
  const hasHiddenLoaded = !expanded && rows.length > limit;
  const hasMoreOnServer = total > rows.length && canLoadMore && !!onLoadMore;
  const noState = kind === "discussions";

  return (
    <Card
      ref={card}
      role="region"
      aria-labelledby={titleId}
      className={cn("@container flex min-w-0 flex-col px-3.5 pb-2.5 pt-3.5", FOCUS_KEPT)}
      style={held}
    >
      <h2 id={titleId} className="sr-only">
        Issues, pull requests and discussions
      </h2>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <OptionSelector
          label="Show"
          menuTitle="Show"
          options={KINDS}
          value={kind}
          onChange={(k) => {
            setExpanded(false);
            onKind(k);
          }}
          className="min-w-0 text-[13px]"
        />
        {/* Unseen on Discussions, its place kept, so nothing around it moves. */}
        <div
          className={cn("ml-auto", noState && "invisible")}
          aria-hidden={noState || undefined}
          inert={noState || undefined}
        >
          <OptionSelector
            label="State"
            menuTitle="State"
            align="end"
            options={STATES}
            value={state}
            onChange={(s) => {
              setExpanded(false);
              onState(s);
            }}
          />
        </div>
      </div>
      <p className="m-0 mb-1.5 text-xs leading-5 text-foreground-lighter">
        Updated in this range, newest first.
      </p>
      {failed ? (
        <Failed
          what={`the ${KINDS.find((k) => k.value === kind)?.label.toLowerCase() ?? "list"}`}
          error={error}
          onRetry={() => onRetry?.()}
          className="px-2 py-6"
        />
      ) : loading || late ? (
        <div aria-busy className="flex flex-col">
          <span role="status" className="sr-only">
            Loading
          </span>
          {Array.from({ length: late ? Math.min(shown.length, limit) || 1 : 6 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity.
            <div key={i} className="flex h-[52px] flex-col justify-center gap-2 px-1">
              <Skeleton className="h-3 w-3/5" />
              <Skeleton className="h-2.5 w-2/5" />
            </div>
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className="px-1 py-6 text-sm text-foreground-lighter">{EMPTY[kind][state]}</p>
      ) : (
        <>
          <ul className="m-0 flex list-none flex-col divide-y p-0">
            {shown.map((r) => (
              <FeedItem key={r.key} row={r} multiRepo={multiRepo} />
            ))}
          </ul>
          {(hasHiddenLoaded || expanded || hasMoreOnServer || total > shown.length) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-3 px-1">
              {hasHiddenLoaded ? (
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  className="rounded-md px-1.5 py-1 text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
                >
                  {total > rows.length
                    ? `Show ${fullNumber(rows.length)} of ${fullNumber(total)}`
                    : `Show all ${fullNumber(rows.length)}`}
                </button>
              ) : hasMoreOnServer ? (
                <button
                  type="button"
                  onClick={onLoadMore}
                  className="rounded-md px-1.5 py-1 text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
                >
                  Load more ({fullNumber(rows.length)} of {fullNumber(total)})
                </button>
              ) : null}
              {expanded && rows.length > limit && (
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  className="rounded-md px-1.5 py-1 text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
                >
                  Show fewer
                </button>
              )}
              {total > rows.length && !hasMoreOnServer && !hasHiddenLoaded && (
                <span className="text-xs text-foreground-lighter">
                  Showing newest {fullNumber(rows.length)} of {fullNumber(total)}.
                </span>
              )}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

function FeedItem({ row: r, multiRepo }: { row: FeedRow; multiRepo: boolean }) {
  const extra = r.chips.length > 3 ? r.chips.length - 3 : 0;
  const commentsLabel =
    r.comments !== null && r.comments > 0
      ? `${fullNumber(r.comments)} ${r.comments === 1 ? "comment" : "comments"}`
      : null;
  const reactionsLabel =
    r.reactions !== null && r.reactions > 0
      ? `${fullNumber(r.reactions)} ${r.reactions === 1 ? "reaction" : "reactions"}`
      : null;
  const meta = [
    `#${r.number}`,
    r.author,
    multiRepo ? r.repo : null,
    r.when,
    commentsLabel,
    reactionsLabel,
  ].filter((x): x is string => !!x);
  return (
    <li className="flex min-w-0 flex-col gap-1 px-1 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={cn(
            "inline-flex shrink-0 items-center rounded-full border px-1.5 py-px text-[10px] font-medium leading-4",
            pillTone[r.status],
          )}
        >
          {r.status}
        </span>
        {r.href ? (
          <a
            href={r.href}
            target="_blank"
            rel="noreferrer noopener"
            title={r.title}
            className="min-w-0 truncate rounded-sm text-[13px] text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-brand"
          >
            {r.title}
          </a>
        ) : (
          <span title={r.title} className="min-w-0 truncate text-[13px] text-foreground">
            {r.title}
          </span>
        )}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-xs leading-4 text-foreground-lighter">
        <span className="min-w-0 truncate">{meta.join(" · ")}</span>
        {r.chips.slice(0, 3).map((c) => (
          <span
            key={c}
            title={c}
            className="max-w-[10rem] truncate rounded-full border bg-surface-75 px-1.5 text-[10px] leading-4 text-foreground-light"
          >
            {c}
          </span>
        ))}
        {extra > 0 && <span className="text-[10px]">+{extra}</span>}
      </div>
    </li>
  );
}
