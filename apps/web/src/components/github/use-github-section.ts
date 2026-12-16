// What every GitHub section page (routes/github/*.tsx) works out the same
// way: today in UTC, the range and repo from the address, the project's
// GitHub connectors (repos), and the request params for the answers.

import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { type ReloadState, reloading } from "../../hooks/use-delayed-busy.ts";
import { useToday } from "../../hooks/use-today.ts";
import type { Connector, Project } from "../../lib/api.ts";
import { connectorsQuery } from "../../lib/connectors.ts";
import type { DateRangeValue } from "../../lib/date-range.ts";
import {
  type GithubIssueState,
  type GithubSearch,
  githubRangeValue,
  githubResolvedRange,
  withGithubRange,
  withGithubRepo,
  withGithubState,
} from "../../lib/github-search.ts";
import { ALL_REPOS } from "./GithubHeader.tsx";

/** Today as a UTC day, checked again every minute (updates state only on day change). */
export function useUtcToday() {
  return useToday("UTC");
}

/** The project's GitHub connectors, in the API's order. */
export function useGithubConnectors(projectId: string) {
  const q = useQuery(connectorsQuery(projectId));
  const repos: Connector[] = (q.data?.connectors ?? []).filter((c) => c.type === "github");
  return { query: q, repos, loaded: !!q.data };
}

export function useGithubSection(project: Project) {
  const search = useSearch({ strict: false }) as GithubSearch;
  const navigate = useNavigate();
  const today = useUtcToday();
  const { from, to } = githubResolvedRange(search, today);
  const { query: connectors, repos, loaded } = useGithubConnectors(project.id);
  const projectGithubRepos = useMemo(
    () => (project.connectors ?? []).filter((c) => c.type === "github"),
    [project.connectors],
  );
  // The address may name a repo by its connector ID or its owner/name
  // (case-insensitive, matching packages/stats/src/github.ts); one not in
  // the project shows every repo.
  const wantedRepo = search.repo?.trim().toLowerCase();
  const match = wantedRepo
    ? repos.find((c) => c.id.toLowerCase() === wantedRepo || c.label.toLowerCase() === wantedRepo)
    : undefined;
  const repoId =
    match?.id ??
    (wantedRepo
      ? projectGithubRepos.find((c) => c.id.toLowerCase() === wantedRepo)?.id
      : undefined);
  const singleRepo = (loaded ? repos.length : projectGithubRepos.length) === 1 || !!repoId;
  // When no specific repo slug needs label resolution, start GitHub queries immediately
  // using project.connectors instead of waiting for GET /connectors first.
  const ready = loaded
    ? repos.length > 0
    : projectGithubRepos.length > 0 && (!wantedRepo || !!repoId);

  const setSearch = useCallback(
    (next: (prev: GithubSearch) => GithubSearch) =>
      void navigate({ to: ".", search: next as never, resetScroll: false }),
    [navigate],
  );

  return {
    search,
    today,
    year: today.slice(0, 4),
    from,
    to,
    connectors,
    repos,
    loaded,
    /** Connectors known and at least one repo: the answers may be asked for. */
    ready,
    repoId,
    singleRepo,
    multiRepo: !singleRepo,
    repoNames: Object.fromEntries(repos.map((c) => [c.id, c.label])) as Record<string, string>,
    params: { repo: repoId, from, to },
    range: {
      value: githubRangeValue(search, today),
      onChange: (v: DateRangeValue) => setSearch((prev) => withGithubRange(prev, v)),
      today,
    },
    repo: {
      repos,
      value: repoId ?? ALL_REPOS,
      onChange: (v: string) =>
        setSearch((prev) => withGithubRepo(prev, v === ALL_REPOS ? undefined : v)),
    },
    setState: (state: GithubIssueState | "all") =>
      setSearch((prev) => withGithubState(prev, state)),
  };
}

interface QueryLike extends ReloadState {
  data?: unknown;
  isError: boolean;
  error: unknown;
  refetch: () => unknown;
}

/** One card fed by several answers: loading until all came, the first error, an older answer. */
export function combined(queries: QueryLike[]) {
  const failed = queries.find((q) => q.isError && !q.data);
  return {
    loading: !failed && queries.some((q) => !q.data),
    error: failed ? failed.error : undefined,
    busy: queries.some((q) => reloading(q)),
    retry: () => {
      for (const q of queries) if (q.isError) void q.refetch();
    },
  };
}
