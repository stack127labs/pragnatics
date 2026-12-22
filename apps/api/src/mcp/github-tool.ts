// The `github` tool: GitHub repository reports.

import type { Database } from "@pragnatics/db";
import {
  GITHUB_NOTES,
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
import * as z from "zod";
import { GITHUB, offset, report } from "./report-inputs.ts";
import type { ToolsContext } from "./tools-context.ts";

export function addGithubTool(toolsCtx: ToolsContext) {
  const { has, githubQuery, tool, project, db } = toolsCtx;
  if (has.github) {
    const githubReport = (line: string, fn: (db: Database, q: GithubQuery) => Promise<unknown>) =>
      report(line, GITHUB, async (q) => fn(db, githubQuery(q)));
    tool(
      "github",
      "GitHub",
      "GitHub repos of GitHub projects, from Pragnatics' copy, in UTC days, per repo and as a project total. Shared inputs: project, repo (owner/name, default every repo), from/to, limit, offset. report:",
      {
        repos: githubReport(
          "repos with their newest stars, forks, watchers, size, languages, topics and open issues; start here.",
          githubRepos,
        ),
        numbers: githubReport("stars, forks, watchers and size per day.", githubNumbers),
        stars: githubReport("new stars per day, the total and who starred.", githubStars),
        forks: githubReport("new forks per day, the total and the forks made.", githubForks),
        releases: githubReport(
          "releases with their files and download counts, downloads per day.",
          githubReleases,
        ),
        traffic: githubReport(
          "views and clones per day with uniques (repos with traffic access).",
          githubTraffic,
        ),
        referrers: githubReport(
          "top 10 referring sites and popular pages over GitHub's last 14 days.",
          githubPopular,
        ),
        commits: githubReport("commits per day and the top authors.", githubCommits),
        code_frequency: githubReport(
          "weekly lines added and removed (Sun–Sat UTC weeks).",
          githubCodeFrequency,
        ),
        contributors: githubReport("contributors and their commit counts now.", githubContributors),
        runs: githubReport("Actions runs per workflow and per day.", githubRuns),
        discussions: githubReport(
          "discussions opened per day and updated in the range.",
          githubDiscussions,
        ),
        issues: report(
          "issues and pull requests opened, closed and merged per day, and open now; state.",
          { ...GITHUB, state: z.enum(["open", "closed"]).optional() },
          async (q) => githubIssues(db, { ...githubQuery(q), state: q.state }),
        ),
      },
      {
        project,
        repo: z.string().optional().describe("owner/name. Default: every repo."),
        from: z.string().optional().describe("First UTC day, YYYY-MM-DD."),
        to: z.string().optional().describe("Last UTC day, YYYY-MM-DD."),
        state: z.enum(["open", "closed"]).optional().describe("issues."),
        limit: z.number().int().min(1).max(1000).optional().describe("Rows, default 50."),
        offset,
      },
      `Rebuilt days, traffic access and other notes: projects report=guide topic=github. ${GITHUB_NOTES.untrusted}`,
      GITHUB_NOTES.untrusted,
    );
  }
}
