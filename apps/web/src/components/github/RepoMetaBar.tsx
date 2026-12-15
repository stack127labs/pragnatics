// One repo's facts on its own page (routes/github/repo.tsx), in one quiet
// strip that wraps on a phone: default branch, watchers, size, last push,
// last sync, an Archived badge, a Copying history badge while the first
// sync runs, and the repo's topics. A fact GitHub hasn't given yet is left
// out, never shown as 0.

import { GitBranch } from "lucide-react";
import { fullNumber } from "../../lib/analytics.ts";
import { formatRepoSizeKb, type GithubRepoSummary, shortIsoDay } from "../../lib/github-page.ts";
import { QuietBadge } from "./ReleaseList.tsx";

export function RepoMetaBar({
  repo,
  lastSyncAt,
  historyCopied,
  year,
}: {
  /** The repo's summary (GET github/repos); undefined while loading. */
  repo?: GithubRepoSummary;
  lastSyncAt: string | null;
  historyCopied: boolean;
  year: string;
}) {
  const size = formatRepoSizeKb(repo?.size);
  const created = shortIsoDay(repo?.repoCreatedAt, year);
  const pushed = shortIsoDay(repo?.pushedAt, year);
  const synced = shortIsoDay(lastSyncAt, year);
  const facts: { key: string; label: string; value: string }[] = [];
  if (repo?.license) facts.push({ key: "license", label: "License", value: repo.license });
  if (repo?.watchers !== null && repo?.watchers !== undefined)
    facts.push({ key: "watchers", label: "Watchers", value: fullNumber(repo.watchers) });
  if (size) facts.push({ key: "size", label: "Size", value: size });
  if (created) facts.push({ key: "created", label: "Created", value: created });
  if (pushed) facts.push({ key: "pushed", label: "Last push", value: pushed });
  facts.push({ key: "synced", label: "Synced", value: synced ?? "Not yet" });
  const topics = repo?.topics ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs leading-5 text-foreground-lighter">
        {/* The facts' list flows into the row with the badges (a dl holds only its pairs). */}
        <dl className="m-0 contents">
          {repo?.defaultBranch && (
            <div className="flex min-w-0 items-center gap-1">
              <dt className="sr-only">Default branch</dt>
              <GitBranch aria-hidden className="size-3.5 shrink-0" />
              <dd
                className="m-0 max-w-[12rem] truncate font-mono text-foreground-light"
                title={repo.defaultBranch}
              >
                {repo.defaultBranch}
              </dd>
            </div>
          )}
          {facts.map((f) => (
            <div key={f.key} className="flex items-center gap-1 whitespace-nowrap">
              <dt>{f.label}</dt>
              <dd className="tabular m-0 text-foreground-light">{f.value}</dd>
            </div>
          ))}
        </dl>
        {repo?.archived && <QuietBadge>Archived</QuietBadge>}
        {!historyCopied && <QuietBadge>Copying history</QuietBadge>}
      </div>
      {topics.length > 0 && (
        <ul aria-label="Topics" className="m-0 flex list-none flex-wrap gap-1 p-0">
          {topics.map((t) => (
            <li
              key={t}
              className="max-w-[12rem] truncate rounded-full border bg-surface-75 px-2 text-[11px] leading-5 text-foreground-light"
              title={t}
            >
              {t}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
