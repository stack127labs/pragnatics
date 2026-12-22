// GitHub routes.

import {
  type GithubQuery,
  githubCodeFrequency,
  githubCommits,
  githubContributors,
  githubDiscussions,
  githubForks,
  githubIssues,
  githubNumbers,
  githubPopular,
  githubReleases,
  githubRepos,
  githubRuns,
  githubStars,
  githubTraffic,
} from "@pragnatics/stats";
import type { ApiContext } from "./context.ts";
import { BadRequest } from "./routes.ts";

export function addGithubRoutes(apiCtx: ApiContext) {
  const { project, num, read, db } = apiCtx;
  // GitHub, from Pragnatics' own copy. Per repo and project total.
  const githubQuery = (p: Record<string, string>, q: URLSearchParams): GithubQuery => ({
    projectId: project(p),
    repo: q.get("repo") ?? undefined,
    from: q.get("from") ?? undefined,
    to: q.get("to") ?? undefined,
    limit: num(q, "limit"),
    offset: num(q, "offset"),
  });
  const github = "/api/projects/:project/github";
  const githubRoutes = {
    repos: githubRepos,
    numbers: githubNumbers,
    stars: githubStars,
    forks: githubForks,
    releases: githubReleases,
    traffic: githubTraffic,
    referrers: githubPopular,
    commits: githubCommits,
    "code-frequency": githubCodeFrequency,
    contributors: githubContributors,
    runs: githubRuns,
    discussions: githubDiscussions,
  } as const;
  for (const [path, answer] of Object.entries(githubRoutes))
    read("GET", `${github}/${path}`, async ({ params, query }) =>
      answer(db, githubQuery(params, query)),
    );
  read("GET", `${github}/issues`, async ({ params, query }) => {
    const state = query.get("state") ?? undefined;
    if (state !== undefined && state !== "open" && state !== "closed")
      throw new BadRequest("Send state as open or closed");
    const kind = query.get("kind") ?? undefined;
    if (kind !== undefined && kind !== "issue" && kind !== "pr")
      throw new BadRequest("Send kind as issue or pr");
    return githubIssues(db, { ...githubQuery(params, query), state, kind });
  });
}
