// The four GitHub section pages' shared top (routes/github/*.tsx), so
// switching between Overview, Traffic & Releases, Activity and Actions never
// moves the title, the range picker, its arrows or the Repo menu:
//   the title (h1) on the left, the controls on its right: the range picker
//   (UTC days, GitHub's presets) and, with two or more repos in the project,
//   the Repo menu (All repos, or one). The widths are fixed and where they go
//   is decided only by the page's width (container queries), the same rules
//   as ControlsHeader (routes/analytics/controls.tsx): side by side from
//   880px of page width (1076px with the Repo menu), else under the title,
//   on one line from 600px. Whether the Repo menu shows depends only on the
//   project's repos, so it is the same on every section page.
//   the period line ("15 Sep – 14 Dec 2026 · UTC days") on the right under it
//   quiet notes: a token that expires soon, a failed sync, history still copying
// Needs an `@container` around it: the page.

import { Link } from "@tanstack/react-router";
import type { Connector, Project } from "../../lib/api.ts";
import type { DateRangeValue } from "../../lib/date-range.ts";
import {
  type GithubMeta,
  githubNotices,
  githubPeriodLabel,
  githubRepoOptionLabel,
} from "../../lib/github-page.ts";
import { GITHUB_MAX_DAYS, GITHUB_PRESETS } from "../../lib/github-search.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { ConnectorIcon } from "../brand-icons.tsx";
import { type DatePreset, DateRangePicker } from "../dashboard/DateRangePicker.tsx";
import { DropdownButton } from "../dashboard/DropdownButton.tsx";
import { Note, noteActionClass } from "../dashboard/Note.tsx";
import { PeriodLine } from "../site/SiteHeader.tsx";

/** The Repo menu's value for every repo together. */
export const ALL_REPOS = "all";

export const GITHUB_DAYS_TIP = "Days are UTC days, as GitHub gives them.";

export interface GithubRangeControl {
  value: DateRangeValue;
  onChange: (value: DateRangeValue) => void;
  /** Today in UTC: the latest day that can be picked. */
  today: string;
}

export interface GithubRepoControl {
  /** The project's GitHub connectors (shown only with two or more). */
  repos: Pick<Connector, "id" | "name" | "label">[];
  /** A connector ID, or ALL_REPOS. */
  value: string;
  onChange: (value: string) => void;
}

/** The row of the heading and the controls: side by side from 880px (1076px with Repo). */
export const githubHeaderRowClass = (withRepo: boolean) =>
  withRepo
    ? "flex flex-col gap-3 @min-[67.25rem]:flex-row @min-[67.25rem]:items-start @min-[67.25rem]:gap-6"
    : "flex flex-col gap-3 @min-[55rem]:flex-row @min-[55rem]:items-start @min-[55rem]:gap-6";

const controlsClass = (withRepo: boolean) =>
  withRepo
    ? "flex min-w-0 flex-col items-start gap-2 @min-[37.5rem]:flex-row @min-[37.5rem]:justify-end @min-[37.5rem]:gap-3 @min-[67.25rem]:shrink-0"
    : "flex min-w-0 flex-col items-start gap-2 @min-[37.5rem]:flex-row @min-[37.5rem]:justify-end @min-[37.5rem]:gap-3 @min-[55rem]:shrink-0";

/** The range picker and (with two or more repos) the Repo menu, at fixed widths. */
export function GithubControls({
  range,
  repo,
}: {
  range: GithubRangeControl;
  repo?: GithubRepoControl | null;
}) {
  const withRepo = !!repo && repo.repos.length > 1;
  return (
    <div className={controlsClass(withRepo)}>
      <DateRangePicker
        value={range.value}
        onChange={range.onChange}
        timeZone="UTC"
        today={range.today}
        presets={GITHUB_PRESETS as DatePreset[]}
        maxDays={GITHUB_MAX_DAYS}
        align="end"
        arrows
        // The period line under the header says the dates.
        showDates={false}
        className="shrink-0"
      />
      {withRepo && repo && (
        <DropdownButton
          label="Repo"
          menuTitle="Repository"
          options={[
            { value: ALL_REPOS, label: "All repos" },
            ...repo.repos.map((r) => ({
              value: r.id,
              label: githubRepoOptionLabel(r.name, r.label),
            })),
          ]}
          value={repo.value}
          onChange={repo.onChange}
          align="end"
          // The picker's height and a fixed width: a longer name is cut short.
          className="h-[34px] w-[14rem] shrink-0 [&>svg]:ml-auto"
        />
      )}
    </div>
  );
}

export function GithubHeader({
  title,
  range,
  repo,
  from,
  to,
  meta,
  projectSlug,
}: {
  title: string;
  range: GithubRangeControl;
  repo?: GithubRepoControl | null;
  /** The resolved UTC days, for the period line. */
  from: string;
  to: string;
  /** Any answer's meta, for the notes (token, errors, copying); undefined while loading. */
  meta?: GithubMeta;
  projectSlug: string;
}) {
  const withRepo = !!repo && repo.repos.length > 1;
  return (
    <>
      <div className={githubHeaderRowClass(withRepo)}>
        <header className="flex min-w-0 flex-1 flex-col gap-1.5">
          <h1 className="truncate text-2xl tracking-tight text-foreground">{title}</h1>
        </header>
        <GithubControls range={range} repo={repo} />
      </div>
      <PeriodLine tip={GITHUB_DAYS_TIP}>{githubPeriodLabel(from, to)}</PeriodLine>
      <GithubNotes meta={meta} projectSlug={projectSlug} />
    </>
  );
}

/** Quiet page notes from the answer's meta; a token or sync problem links to Connectors. */
export function GithubNotes({ meta, projectSlug }: { meta?: GithubMeta; projectSlug: string }) {
  const notices = githubNotices(meta);
  if (!notices.length) return null;
  return (
    <div className="flex flex-col gap-1">
      {notices.map((n) => (
        <Note
          key={n.id}
          look="quiet"
          kind={n.kind}
          action={
            n.kind === "warning" ? (
              <Link
                to="/p/$slug/settings/connectors"
                params={{ slug: projectSlug }}
                className={noteActionClass}
              >
                Open connectors
              </Link>
            ) : undefined
          }
        >
          {n.text}
        </Note>
      ))}
    </div>
  );
}

/** A GitHub project with no repos yet: one calm card instead of numbers. */
export function GithubEmptyRepos({ project }: { project: Project }) {
  const canAdd = project.role === "admin" || project.role === "manager";
  return (
    <EmptyStatePresentational
      icon={<ConnectorIcon type="github" size={24} />}
      title="No repos yet"
      description={
        canAdd
          ? "Add a GitHub repo to see its stars, traffic, releases and activity here."
          : "An admin or manager can add GitHub repos in Project settings."
      }
    >
      {canAdd && (
        <Button asChild variant="primary">
          <Link to="/p/$slug/settings/connectors/new" params={{ slug: project.slug }}>
            Add a repo
          </Link>
        </Button>
      )}
    </EmptyStatePresentational>
  );
}
