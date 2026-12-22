// What every part of the GitHub sync shares: the tables, the limits, the saved-work scopes, the list names, the sync options and one run's context.

import type { GithubClient, GithubConfig } from "@pragnatics/connectors";
import { type createDb, type Database, schema } from "@pragnatics/db";
import type { SyncOptions } from "../engine.ts";

export const {
  connectors,
  syncState,
  syncRuns,
  syncRejects,
  syncWindowWork,
  githubRepoDaily,
  githubLanguages,
  githubStars,
  githubForks,
  githubReleases,
  githubReleaseAssets,
  githubTraffic,
  githubPopular,
  githubCommits,
  githubIssues,
  githubContributors,
  githubRuns,
  githubDiscussions,
  githubCodeFrequency,
} = schema;

export type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
export type SyncRunStats = schema.SyncRunStats;

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
/** Warn this long before the token expires. */
export const TOKEN_WARNING_MS = 7 * DAY;
/** GitHub lists at most 500 contributors (5 pages). */
export const MAX_CONTRIBUTOR_PAGES = 5;
export const WORK_SCOPE = "github";
export const ETAG_SCOPE = "github-etag";
export const RELEASES_SCOPE = "github-releases";
export const ENRICH_SCOPE = "github-enrich";

export const GITHUB_LISTS = ["stars", "forks", "commits", "issues", "runs", "discussions"] as const;
export type GithubList = (typeof GITHUB_LISTS)[number];

export interface GithubSyncOptions extends SyncOptions {
  /** Run the daily job even if it ran less than a day ago (CLI sync). */
  force?: boolean;
  /** Builds the GitHub client. Tests point it at a local server. */
  createGithubClient?: (token: string | null) => GithubClient;
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

/** Another project's key, with its own client. */
export interface OtherKey {
  projectId: string;
  /** The key as saved (encrypted), to check it is still current when writing its access. */
  stored: string;
  client: GithubClient;
}

/** The default branch's head the commits were last read to (config.commitsHead). */
export interface CommitsHead {
  branch: string;
  sha: string;
}

export interface Ctx {
  db: Database;
  connectorId: string;
  config: GithubConfig;
  /** The default branch's head the commits were last read to, when known. */
  commitsHead: CommitsHead | null;
  client: GithubClient;
  /** The project whose key `client` uses; null without a key (public repo). */
  keyProject: string | null;
  /** This run's key as saved (encrypted); null without a key. */
  keyStored: string | null;
  /** The connector's other keys, for traffic (which not every key can read). */
  otherKeys: () => Promise<OtherKey[]>;
  stats: SyncRunStats & { github: NonNullable<SyncRunStats["github"]> };
  signal: AbortSignal;
  timeLeft: () => boolean;
  now: () => Date;
  log: (message: string) => void;
}
