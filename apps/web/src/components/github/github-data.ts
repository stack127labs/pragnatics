// TanStack Query hooks for all GitHub endpoints (/api/projects/:id/github/*).
// Every queryKey includes `projectId` so live updates (use-live-data.ts)
// automatically refetch when a sync finishes without reloading the page.

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import {
  type GithubCodeFrequencyAnswer,
  type GithubCommitsAnswer,
  type GithubContributorsAnswer,
  type GithubDiscussionsAnswer,
  type GithubForksAnswer,
  type GithubIssuesAnswer,
  type GithubNumbersAnswer,
  type GithubPopularAnswer,
  type GithubReleasesAnswer,
  type GithubReposAnswer,
  type GithubRequestParams,
  type GithubRunsAnswer,
  type GithubStarsAnswer,
  type GithubTrafficAnswer,
  githubQueryString,
} from "../../lib/github-page.ts";

function useGithubEndpoint<T>(
  projectId: string,
  endpoint: string,
  params: GithubRequestParams,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["github", projectId, endpoint, params] as const,
    queryFn: ({ signal }) =>
      api<T>(`/projects/${projectId}/github/${endpoint}${githubQueryString(params)}`, { signal }),
    enabled,
    placeholderData: keepPreviousData,
  });
}

export const useGithubRepos = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo">,
  enabled = true,
) => useGithubEndpoint<GithubReposAnswer>(projectId, "repos", params, enabled);

export const useGithubNumbers = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to">,
  enabled = true,
) => useGithubEndpoint<GithubNumbersAnswer>(projectId, "numbers", params, enabled);

export const useGithubStars = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to" | "limit" | "offset">,
  enabled = true,
) => useGithubEndpoint<GithubStarsAnswer>(projectId, "stars", params, enabled);

export const useGithubForks = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to" | "limit" | "offset">,
  enabled = true,
) => useGithubEndpoint<GithubForksAnswer>(projectId, "forks", params, enabled);

export const useGithubTraffic = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to">,
  enabled = true,
) => useGithubEndpoint<GithubTrafficAnswer>(projectId, "traffic", params, enabled);

export const useGithubPopular = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo">,
  enabled = true,
) => useGithubEndpoint<GithubPopularAnswer>(projectId, "referrers", params, enabled);

export const useGithubReleases = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to" | "limit">,
  enabled = true,
) => useGithubEndpoint<GithubReleasesAnswer>(projectId, "releases", params, enabled);

export const useGithubCommits = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to" | "limit">,
  enabled = true,
) => useGithubEndpoint<GithubCommitsAnswer>(projectId, "commits", params, enabled);

export const useGithubCodeFrequency = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to">,
  enabled = true,
) => useGithubEndpoint<GithubCodeFrequencyAnswer>(projectId, "code-frequency", params, enabled);

export const useGithubContributors = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "limit">,
  enabled = true,
) => useGithubEndpoint<GithubContributorsAnswer>(projectId, "contributors", params, enabled);

export const useGithubIssues = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to" | "state" | "kind" | "limit" | "offset">,
  enabled = true,
) => useGithubEndpoint<GithubIssuesAnswer>(projectId, "issues", params, enabled);

export const useGithubRuns = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to">,
  enabled = true,
) => useGithubEndpoint<GithubRunsAnswer>(projectId, "runs", params, enabled);

export const useGithubDiscussions = (
  projectId: string,
  params: Pick<GithubRequestParams, "repo" | "from" | "to" | "limit" | "offset">,
  enabled = true,
) => useGithubEndpoint<GithubDiscussionsAnswer>(projectId, "discussions", params, enabled);
