// Releases: every release the API lists (lib/github-page.ts flatReleases),
// newest first, in one card. Each row: the tag (mono), the release's own name
// when it differs, quiet badges (Latest, Prerelease, Draft), the repo with
// two or more repos, the day it was published and its all-time downloads. A
// release with files opens (a real button with aria-expanded) to list each
// file with its size and downloads. Text only: names come from GitHub and are
// shown as text, never as HTML.
//
// Fits a 375px phone: the name line truncates, the numbers keep their place
// on the right, and the files' sizes hide on a very narrow card.

import { ChevronRight } from "lucide-react";
import { useId, useRef, useState } from "react";
import { FOCUS_KEPT, useDelayedBusy, useHeldHeight } from "../../hooks/use-delayed-busy.ts";
import { fullNumber } from "../../lib/analytics.ts";
import {
  formatBytes,
  type GithubFlatRelease,
  githubRepoUrl,
  shortIsoDay,
} from "../../lib/github-page.ts";
import { Card } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Failed } from "../dashboard/Failed.tsx";

/** A small quiet label: Latest, Prerelease, Draft, Archived. */
export function QuietBadge({
  children,
  tone = "default",
}: {
  children: string;
  tone?: "default" | "brand";
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-full border px-1.5 py-px text-[10px] font-medium leading-4 whitespace-nowrap",
        tone === "brand"
          ? "border-brand-500/40 bg-brand-200 text-brand-600 dark:bg-brand-default/10"
          : "border-strong bg-surface-75 text-foreground-light",
      )}
    >
      {children}
    </span>
  );
}

/** The newest release of each repo that is neither a draft nor a prerelease. */
function latestIds(releases: GithubFlatRelease[]): Set<string> {
  const seen = new Set<string>();
  const out = new Set<string>();
  for (const r of releases) {
    if (r.draft || r.prerelease || seen.has(r.connectorId)) continue;
    seen.add(r.connectorId);
    out.add(`${r.connectorId}:${r.tag}`);
  }
  return out;
}

export function ReleaseList({
  releases,
  multiRepo,
  year,
  loading = false,
  error,
  onRetry,
  busy = false,
  limit = 20,
}: {
  releases: GithubFlatRelease[];
  multiRepo: boolean;
  /** The current year: dates in it leave the year out. */
  year: string;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  busy?: boolean;
  /** Rows shown before "Show all". */
  limit?: number;
}) {
  const titleId = useId();
  const card = useRef<HTMLDivElement>(null);
  const failed = error !== undefined && error !== null && error !== false;
  const late = useDelayedBusy(busy) && !loading && !failed;
  const held = useHeldHeight(card, late);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [all, setAll] = useState(false);
  const latest = latestIds(releases);
  const shown = all ? releases : releases.slice(0, limit);
  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <Card
      ref={card}
      role="region"
      aria-labelledby={titleId}
      className={cn("@container flex min-w-0 flex-col px-3.5 pb-2.5 pt-3.5", FOCUS_KEPT)}
      style={held}
    >
      <div className="mb-2.5 flex min-w-0 items-center justify-between gap-3">
        <h2 id={titleId} className="text-[15px] font-medium leading-6 text-foreground">
          Releases
        </h2>
        <span className="min-w-0 truncate text-xs text-foreground-lighter">All-time downloads</span>
      </div>
      {failed ? (
        <Failed
          what="the releases"
          error={error}
          onRetry={() => onRetry?.()}
          className="px-2 py-6"
        />
      ) : loading || late ? (
        <div aria-busy className="flex flex-col">
          <span role="status" className="sr-only">
            Loading
          </span>
          {Array.from({ length: late ? Math.min(shown.length, limit) || 1 : 5 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity.
            <div key={i} className="flex h-[44px] items-center gap-3 px-2">
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-3 w-16" />
              <Skeleton className="ml-auto h-3 w-12" />
            </div>
          ))}
        </div>
      ) : releases.length === 0 ? (
        <p className="px-2 py-6 text-sm text-foreground-lighter">No releases found.</p>
      ) : (
        <>
          <ul className="m-0 flex list-none flex-col divide-y p-0">
            {shown.map((r) => {
              const key = `${r.connectorId}:${r.tag}`;
              return (
                <ReleaseRow
                  key={key}
                  release={r}
                  latest={latest.has(key)}
                  multiRepo={multiRepo}
                  year={year}
                  open={open.has(key)}
                  onToggle={() => toggle(key)}
                />
              );
            })}
          </ul>
          {releases.length > limit && (
            <button
              type="button"
              onClick={() => setAll((a) => !a)}
              className="mt-1.5 self-start rounded-md px-2 py-1 text-xs text-foreground-light transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
            >
              {all ? "Show fewer" : `Show all ${fullNumber(releases.length)}`}
            </button>
          )}
        </>
      )}
    </Card>
  );
}

function ReleaseRow({
  release: r,
  latest,
  multiRepo,
  year,
  open,
  onToggle,
}: {
  release: GithubFlatRelease;
  latest: boolean;
  multiRepo: boolean;
  year: string;
  open: boolean;
  onToggle: () => void;
}) {
  const filesId = useId();
  const hasFiles = r.files.length > 0;
  const name = r.name?.trim() && r.name.trim() !== r.tag ? r.name.trim() : null;
  const published = shortIsoDay(r.publishedAt, year);
  const repoUrl = githubRepoUrl(r.repo);
  const tagUrl = repoUrl ? `${repoUrl}/releases/tag/${encodeURIComponent(r.tag)}` : undefined;
  const words = [multiRepo ? r.repo : null, published ?? (r.draft ? "Not published" : null)]
    .filter(Boolean)
    .join(" · ");

  const main = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          className="truncate font-mono text-[13px] text-foreground underline-offset-2 group-hover:underline"
          title={r.tag}
        >
          {r.tag}
        </span>
        {latest && <QuietBadge tone="brand">Latest</QuietBadge>}
        {r.prerelease && <QuietBadge>Prerelease</QuietBadge>}
        {r.draft && <QuietBadge>Draft</QuietBadge>}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-foreground-lighter">
        {name && (
          <span className="min-w-0 truncate text-foreground-light" title={name}>
            {name}
          </span>
        )}
        {name && words && <span aria-hidden>·</span>}
        {words && <span className="shrink-0 truncate">{words}</span>}
      </span>
    </>
  );

  return (
    <li className="min-w-0">
      <div className="flex min-h-[44px] min-w-0 items-center gap-2 px-1 py-1.5">
        {hasFiles ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={filesId}
            onClick={onToggle}
            className="grid size-6 shrink-0 place-items-center rounded-md text-foreground-lighter transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
          >
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3.5 transition-transform motion-reduce:transition-none",
                open && "rotate-90",
              )}
            />
            <span className="sr-only">
              {open ? "Hide" : "Show"} files of {r.tag}
            </span>
          </button>
        ) : (
          <span aria-hidden className="size-6 shrink-0" />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {tagUrl ? (
            <a
              href={tagUrl}
              target="_blank"
              rel="noreferrer noopener"
              className="group flex min-w-0 flex-col gap-0.5 rounded-sm focus-visible:outline-2 focus-visible:outline-brand"
            >
              {main}
            </a>
          ) : (
            main
          )}
        </div>
        <span className="tabular shrink-0 text-right text-[13px] text-foreground">
          <span className="sr-only">Downloads: </span>
          {fullNumber(r.downloads)}
        </span>
      </div>
      {hasFiles && open && (
        <ul
          id={filesId}
          className="m-0 mb-2 ml-9 flex list-none flex-col rounded-md border bg-surface-75 p-0"
        >
          {r.files.map((f, i) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: file names can repeat across uploads.
              key={`${f.name}:${i}`}
              className="flex min-h-[30px] min-w-0 items-center gap-3 border-b px-2.5 py-1 text-xs last:border-b-0"
            >
              <span
                className="min-w-0 flex-1 truncate font-mono text-foreground-light"
                title={f.name}
              >
                {f.name}
              </span>
              <span className="tabular shrink-0 text-foreground-lighter @max-[340px]:hidden">
                {formatBytes(f.size)}
              </span>
              <span className="tabular w-14 shrink-0 text-right text-foreground">
                <span className="sr-only">Downloads: </span>
                {fullNumber(f.downloads)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
