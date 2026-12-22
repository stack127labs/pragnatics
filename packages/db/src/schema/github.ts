// GitHub tables, one connector per repository.

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
} from "drizzle-orm/pg-core";
import { day, oneOf, utc } from "./columns.ts";
import { connectorColumns } from "./projects.ts";

// ---------------------------------------------------------------------------
// GitHub. One connector per repo; every table is keyed
// by connector. Snapshot tables (`day` = the UTC day seen) get a new row only
// when something changed. User logins are kept as GitHub shows them; nothing
// else about people is stored.
// ---------------------------------------------------------------------------

/** Repo numbers, a new row only when one changed (GET /repos/{repo}). */
export const githubRepoDaily = pgTable(
  "github_repo_daily",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    fullName: text("full_name").notNull(),
    stars: integer("stars").notNull(),
    forks: integer("forks").notNull(),
    /** People watching the repo (GitHub's subscribers_count). */
    watchers: integer("watchers").notNull(),
    /** Repo size in KB, as GitHub gives it. */
    size: integer("size").notNull(),
    defaultBranch: text("default_branch").notNull(),
    topics: text("topics").array().notNull().default(sql`'{}'::text[]`),
    archived: boolean("archived").notNull(),
    hasDiscussions: boolean("has_discussions").notNull(),
    pushedAt: utc("pushed_at"),
    /** When the repo was created on GitHub (nullable on snapshots saved before migration 0054). */
    repoCreatedAt: utc("repo_created_at"),
    /** SPDX license identifier (e.g. "MIT") or license name; null when none or not yet synced. */
    license: text("license"),
  },
  (t) => [primaryKey({ name: "github_repo_daily_pkey", columns: [t.connectorId, t.day] })],
);

/** Bytes per language, a new row only when they changed (/languages). */
export const githubLanguages = pgTable(
  "github_languages",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    bytes: jsonb("bytes").$type<Record<string, number>>().notNull(),
  },
  (t) => [primaryKey({ name: "github_languages_pkey", columns: [t.connectorId, t.day] })],
);

/** Who stars the repo now, and since when (/stargazers). */
export const githubStars = pgTable(
  "github_stars",
  {
    ...connectorColumns(),
    login: text("login").notNull(),
    starredAt: utc("starred_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_stars_pkey", columns: [t.connectorId, t.login] }),
    index("github_stars_time_idx").on(t.connectorId, t.starredAt),
  ],
);

/** Forks that still exist, and when they were made (/forks). */
export const githubForks = pgTable(
  "github_forks",
  {
    ...connectorColumns(),
    forkId: bigint("fork_id", { mode: "number" }).notNull(),
    fullName: text("full_name").notNull(),
    owner: text("owner"),
    createdAt: utc("created_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_forks_pkey", columns: [t.connectorId, t.forkId] }),
    index("github_forks_time_idx").on(t.connectorId, t.createdAt),
  ],
);

/** Releases (/releases). */
export const githubReleases = pgTable(
  "github_releases",
  {
    ...connectorColumns(),
    releaseId: bigint("release_id", { mode: "number" }).notNull(),
    tag: text("tag").notNull(),
    name: text("name"),
    draft: boolean("draft").notNull(),
    prerelease: boolean("prerelease").notNull(),
    author: text("author"),
    createdAt: utc("created_at").notNull(),
    publishedAt: utc("published_at"),
  },
  (t) => [primaryKey({ name: "github_releases_pkey", columns: [t.connectorId, t.releaseId] })],
);

/** Release files and their download counts, a new row only when the count changed. */
export const githubReleaseAssets = pgTable(
  "github_release_assets",
  {
    ...connectorColumns(),
    assetId: bigint("asset_id", { mode: "number" }).notNull(),
    day: day("day").notNull(),
    releaseId: bigint("release_id", { mode: "number" }).notNull(),
    name: text("name").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    downloads: integer("downloads").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_release_assets_pkey", columns: [t.connectorId, t.assetId, t.day] }),
    index("github_release_assets_release_idx").on(
      t.connectorId,
      t.releaseId,
      t.assetId,
      t.day.desc().nullsFirst(),
    ),
  ],
);

/** Views and clones per UTC day. GitHub keeps 14 days; Pragnatics keeps every day it saw. */
export const githubTraffic = pgTable(
  "github_traffic",
  {
    ...connectorColumns(),
    day: day("day").notNull(),
    views: integer("views").notNull().default(0),
    viewUniques: integer("view_uniques").notNull().default(0),
    clones: integer("clones").notNull().default(0),
    cloneUniques: integer("clone_uniques").notNull().default(0),
  },
  (t) => [primaryKey({ name: "github_traffic_pkey", columns: [t.connectorId, t.day] })],
);

export const GITHUB_POPULAR_KINDS = ["referrer", "path"] as const;
export type GithubPopularKind = (typeof GITHUB_POPULAR_KINDS)[number];

/**
 * Top 10 referrers and pages over GitHub's last 14 days. One snapshot per day
 * it changed; snapshots overlap, so they are never added up.
 */
export const githubPopular = pgTable(
  "github_popular",
  {
    ...connectorColumns(),
    kind: text("kind", { enum: GITHUB_POPULAR_KINDS }).notNull(),
    day: day("day").notNull(),
    /** The referring site, or the page path. */
    item: text("item").notNull(),
    title: text("title"),
    count: integer("count").notNull(),
    uniques: integer("uniques").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_popular_pkey", columns: [t.connectorId, t.kind, t.day, t.item] }),
    check("github_popular_kind_check", oneOf(t.kind.name, GITHUB_POPULAR_KINDS)),
  ],
);

/** Commits on the default branch, by sha (/commits). */
export const githubCommits = pgTable(
  "github_commits",
  {
    ...connectorColumns(),
    sha: text("sha").notNull(),
    committedAt: utc("committed_at").notNull(),
    authoredAt: utc("authored_at"),
    /** The author's GitHub login, or null when the commit has none. */
    author: text("author"),
  },
  (t) => [
    primaryKey({ name: "github_commits_pkey", columns: [t.connectorId, t.sha] }),
    index("github_commits_time_idx").on(t.connectorId, t.committedAt),
  ],
);

/** Issues and pull requests; an update replaces the row (/issues?state=all). */
export const githubIssues = pgTable(
  "github_issues",
  {
    ...connectorColumns(),
    number: integer("number").notNull(),
    isPullRequest: boolean("is_pull_request").notNull(),
    title: text("title").notNull(),
    state: text("state").notNull(),
    stateReason: text("state_reason"),
    author: text("author"),
    labels: text("labels").array().notNull().default(sql`'{}'::text[]`),
    createdAt: utc("created_at").notNull(),
    updatedAt: utc("updated_at").notNull(),
    closedAt: utc("closed_at"),
    mergedAt: utc("merged_at"),
    /** Comment count on the issue/PR; null on rows saved before migration 0054. */
    comments: integer("comments"),
    /** Total reaction count on the issue/PR; null on rows saved before migration 0054. */
    reactions: integer("reactions"),
  },
  (t) => [
    primaryKey({ name: "github_issues_pkey", columns: [t.connectorId, t.number] }),
    index("github_issues_updated_idx").on(t.connectorId, t.updatedAt),
    index("github_issues_state_pr_idx").on(t.connectorId, t.state, t.isPullRequest),
    index("github_issues_created_idx").on(t.connectorId, t.createdAt),
    index("github_issues_closed_idx").on(t.connectorId, t.closedAt),
    index("github_issues_merged_idx").on(t.connectorId, t.mergedAt),
  ],
);

/** Contributors and their commit counts, a new row only when a count changed. */
export const githubContributors = pgTable(
  "github_contributors",
  {
    ...connectorColumns(),
    login: text("login").notNull(),
    day: day("day").notNull(),
    commits: integer("commits").notNull(),
    gone: boolean("gone").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "github_contributors_pkey", columns: [t.connectorId, t.login, t.day] }),
  ],
);

/** GitHub Actions runs (/actions/runs). */
export const githubRuns = pgTable(
  "github_runs",
  {
    ...connectorColumns(),
    runId: bigint("run_id", { mode: "number" }).notNull(),
    workflowId: bigint("workflow_id", { mode: "number" }).notNull(),
    workflow: text("workflow"),
    event: text("event"),
    branch: text("branch"),
    status: text("status"),
    conclusion: text("conclusion"),
    attempt: integer("attempt").notNull().default(1),
    createdAt: utc("created_at").notNull(),
    startedAt: utc("started_at"),
    updatedAt: utc("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ name: "github_runs_pkey", columns: [t.connectorId, t.runId] }),
    index("github_runs_time_idx").on(t.connectorId, t.createdAt),
  ],
);

/** Discussions (GraphQL; token only). */
export const githubDiscussions = pgTable(
  "github_discussions",
  {
    ...connectorColumns(),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    category: text("category"),
    author: text("author"),
    createdAt: utc("created_at").notNull(),
    updatedAt: utc("updated_at").notNull(),
    answeredAt: utc("answered_at"),
    closed: boolean("closed").notNull().default(false),
  },
  (t) => [
    primaryKey({ name: "github_discussions_pkey", columns: [t.connectorId, t.number] }),
    index("github_discussions_created_idx").on(t.connectorId, t.createdAt),
    index("github_discussions_updated_idx").on(t.connectorId, t.updatedAt),
  ],
);

/** Weekly code churn (/stats/code_frequency): lines added and removed per UTC Sunday week. */
export const githubCodeFrequency = pgTable(
  "github_code_frequency",
  {
    ...connectorColumns(),
    /** UTC Sunday date (YYYY-MM-DD) starting the 7-day GitHub week. */
    week: day("week").notNull(),
    additions: integer("additions").notNull().default(0),
    /** Stored as a non-negative integer (GitHub's API returns deletions as <= 0). */
    deletions: integer("deletions").notNull().default(0),
  },
  (t) => [primaryKey({ name: "github_code_frequency_pkey", columns: [t.connectorId, t.week] })],
);
