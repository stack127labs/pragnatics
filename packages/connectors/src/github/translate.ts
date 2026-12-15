// Turns GitHub REST and GraphQL answers into Pragnatics rows.
//
// - The shape of an answer (a list, or an object) must match, or the sync
//   stops with a ServiceFormatError.
// - Rows are checked one by one. A bad row is set aside (rejected), so one
//   strange row never blocks a sync.
// - Only logins are kept about people: never names, emails or avatars.

import { z } from "zod";
import { ServiceFormatError } from "../types.ts";

/** A row Pragnatics could not read, set aside with its reason. */
export interface GithubReject {
  sourceId: string;
  reason: string;
  raw: unknown;
}

export interface GithubTranslated<T> {
  rows: T[];
  rejected: GithubReject[];
}

/** Rows a list may set aside before Pragnatics assumes GitHub's format changed: over 10 and over 1%. */
const MAX_REJECTED = { rows: 10, share: 0.01 };

const formatError = (what: string, expected: string) =>
  new ServiceFormatError(
    `GitHub's answer to ${what} is not in the expected format (expected ${expected}). ` +
      "GitHub may have changed its API: check for a Pragnatics update.",
  );

function describe(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "unexpected format";
  const where = issue.path.length > 0 ? issue.path.join(".") : "row";
  return `${where}: ${issue.message}`;
}

const field = (raw: unknown, name: string) =>
  raw && typeof raw === "object" ? (raw as Record<string, unknown>)[name] : undefined;

/** Reads every row of a list, setting bad rows aside. */
function rows<T>(
  what: string,
  list: unknown,
  schema: z.ZodType<T>,
  idField: string,
): GithubTranslated<T> {
  if (!Array.isArray(list)) throw formatError(what, "a list");
  const out: GithubTranslated<T> = { rows: [], rejected: [] };
  list.forEach((raw, index) => {
    const parsed = schema.safeParse(raw);
    if (parsed.success) out.rows.push(parsed.data);
    else {
      const id = field(raw, idField);
      out.rejected.push({
        sourceId: `${what}:${typeof id === "string" || typeof id === "number" ? id : index}`.slice(
          0,
          500,
        ),
        reason: describe(parsed.error),
        raw,
      });
    }
  });
  if (
    out.rejected.length > MAX_REJECTED.rows &&
    out.rejected.length > list.length * MAX_REJECTED.share
  )
    throw new ServiceFormatError(
      `GitHub's answer to ${what} has ${out.rejected.length} of ${list.length} rows Pragnatics cannot read ` +
        `(first: ${out.rejected[0]?.reason}). GitHub may have changed its API: check for a Pragnatics update.`,
    );
  return out;
}

const time = z.iso.datetime({ offset: true }).transform((v) => new Date(v));
const optionalTime = time.nullish().transform((v) => v ?? null);
const count = z.number().int().nonnegative();
const id = z.number().int().positive();
const text = z
  .string()
  .nullish()
  .transform((v) => v ?? null);
/** A GitHub user, kept as its login only. Deleted accounts come back as null. */
const login = z
  .object({ login: z.string().min(1) })
  .nullish()
  .transform((u) => u?.login ?? null);

// ---------------------------------------------------------------------------
// The repo: GET /repos/{owner}/{name} or /repositories/{id}
// ---------------------------------------------------------------------------

export interface GithubRepo {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  stars: number;
  forks: number;
  /** People watching the repo (subscribers_count; GitHub's watchers_count is the star count). */
  watchers: number;
  /** Size in KB. */
  size: number;
  topics: string[];
  archived: boolean;
  hasDiscussions: boolean;
  pushedAt: Date | null;
  createdAt: Date | null;
  license: string | null;
  /** Whether the caller may push (traffic needs it). Null without a token. */
  canPush: boolean | null;
}

const licenseField = z
  .object({ spdx_id: text, name: text })
  .nullish()
  .transform((l) => {
    if (!l) return null;
    const spdx = l.spdx_id?.trim();
    if (spdx && spdx.toUpperCase() !== "NOASSERTION") return spdx;
    const name = l.name?.trim();
    return name && name.toUpperCase() !== "NOASSERTION" ? name : null;
  });

const repoSchema = z
  .object({
    id,
    full_name: z.string().min(3),
    private: z.boolean(),
    default_branch: z.string().min(1),
    stargazers_count: count,
    forks_count: count,
    subscribers_count: count.nullish(),
    size: count,
    topics: z.array(z.string()).nullish(),
    archived: z.boolean(),
    has_discussions: z.boolean().nullish(),
    pushed_at: optionalTime,
    created_at: optionalTime,
    license: licenseField,
    permissions: z.object({ push: z.boolean() }).nullish(),
  })
  .transform((r) => ({
    id: r.id,
    fullName: r.full_name,
    private: r.private,
    defaultBranch: r.default_branch,
    stars: r.stargazers_count,
    forks: r.forks_count,
    watchers: r.subscribers_count ?? 0,
    size: r.size,
    topics: r.topics ?? [],
    archived: r.archived,
    hasDiscussions: r.has_discussions ?? false,
    pushedAt: r.pushed_at,
    createdAt: r.created_at,
    license: r.license,
    canPush: r.permissions ? r.permissions.push : null,
  }));

export function translateRepo(value: unknown): GithubRepo {
  const parsed = repoSchema.safeParse(value);
  if (!parsed.success)
    throw new ServiceFormatError(
      `GitHub's answer about the repo is not in the expected format (${describe(parsed.error)}). ` +
        "GitHub may have changed its API: check for a Pragnatics update.",
    );
  return parsed.data;
}

/** GET /languages: bytes of code per language. */
export function translateLanguages(value: unknown): Record<string, number> {
  const parsed = z.record(z.string(), count).safeParse(value);
  if (!parsed.success) throw formatError("languages", "an object of byte counts");
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Stars and forks
// ---------------------------------------------------------------------------

export interface GithubStar {
  login: string;
  starredAt: Date;
}

const starSchema = z
  .object({ starred_at: time, user: z.object({ login: z.string().min(1) }) })
  .transform((r) => ({ login: r.user.login, starredAt: r.starred_at }));

/** GET /stargazers with `application/vnd.github.star+json`, so each row has its time. */
export function translateStars(value: unknown): GithubTranslated<GithubStar> {
  return rows("stargazers", value, starSchema, "starred_at");
}

export interface GithubStarPage extends GithubTranslated<GithubStar> {
  hasNext: boolean;
  endCursor: string | null;
}

const starEdgeSchema = z
  .object({ starredAt: time, node: z.object({ login: z.string().min(1) }) })
  .transform((e) => ({ login: e.node.login, starredAt: e.starredAt }));

const starsGraphqlAnswer = z.object({
  repository: z.object({
    stargazers: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      edges: z.array(z.unknown()),
    }),
  }),
});

/** The `data` of the GraphQL stargazers query (reads past REST's 40,000-star cap). */
export function translateStarsGraphql(data: unknown): GithubStarPage {
  const parsed = starsGraphqlAnswer.safeParse(data);
  if (!parsed.success)
    throw formatError("the stargazers query", "repository.stargazers with edges and pageInfo");
  const { stargazers } = parsed.data.repository;
  return {
    ...rows("stargazers", stargazers.edges, starEdgeSchema, "starredAt"),
    hasNext: stargazers.pageInfo.hasNextPage,
    endCursor: stargazers.pageInfo.endCursor,
  };
}

export interface GithubFork {
  forkId: number;
  fullName: string;
  owner: string | null;
  createdAt: Date;
}

const forkSchema = z
  .object({ id, full_name: z.string().min(3), owner: login, created_at: time })
  .transform((r) => ({
    forkId: r.id,
    fullName: r.full_name,
    owner: r.owner,
    createdAt: r.created_at,
  }));

export function translateForks(value: unknown): GithubTranslated<GithubFork> {
  return rows("forks", value, forkSchema, "id");
}

// ---------------------------------------------------------------------------
// Releases and their files
// ---------------------------------------------------------------------------

export interface GithubAsset {
  assetId: number;
  name: string;
  size: number;
  downloads: number;
}

export interface GithubRelease {
  releaseId: number;
  tag: string;
  name: string | null;
  draft: boolean;
  prerelease: boolean;
  author: string | null;
  createdAt: Date;
  publishedAt: Date | null;
  assets: GithubAsset[];
}

const assetSchema = z
  .object({ id, name: z.string(), size: count, download_count: count })
  .transform((a) => ({ assetId: a.id, name: a.name, size: a.size, downloads: a.download_count }));

const releaseSchema = z
  .object({
    id,
    tag_name: z.string(),
    name: text,
    draft: z.boolean(),
    prerelease: z.boolean(),
    author: login,
    created_at: time,
    published_at: optionalTime,
    assets: z.array(assetSchema).nullish(),
  })
  .transform((r) => ({
    releaseId: r.id,
    tag: r.tag_name,
    name: r.name,
    draft: r.draft,
    prerelease: r.prerelease,
    author: r.author,
    createdAt: r.created_at,
    publishedAt: r.published_at,
    assets: r.assets ?? [],
  }));

export function translateReleases(value: unknown): GithubTranslated<GithubRelease> {
  return rows("releases", value, releaseSchema, "id");
}

// ---------------------------------------------------------------------------
// Commits: sha, time and the author's login (null when the commit has none)
// ---------------------------------------------------------------------------

export interface GithubCommit {
  sha: string;
  committedAt: Date;
  authoredAt: Date | null;
  author: string | null;
}

const commitSchema = z
  .object({
    sha: z.string().regex(/^[0-9a-f]{40,64}$/),
    commit: z.object({
      author: z.object({ date: optionalTime }).nullish(),
      committer: z.object({ date: time }),
    }),
    author: login,
  })
  .transform((r) => ({
    sha: r.sha,
    committedAt: r.commit.committer.date,
    authoredAt: r.commit.author?.date ?? null,
    author: r.author,
  }));

export function translateCommits(value: unknown): GithubTranslated<GithubCommit> {
  return rows("commits", value, commitSchema, "sha");
}

// ---------------------------------------------------------------------------
// Issues and pull requests: /issues lists both; a PR has `pull_request`
// ---------------------------------------------------------------------------

export interface GithubIssue {
  number: number;
  isPullRequest: boolean;
  title: string;
  state: string;
  stateReason: string | null;
  author: string | null;
  labels: string[];
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
  mergedAt: Date | null;
  comments: number | null;
  reactions: number | null;
}

const issueSchema = z
  .object({
    number: id,
    title: z.string(),
    state: z.string().min(1),
    state_reason: text,
    user: login,
    labels: z
      .array(z.union([z.string(), z.object({ name: z.string() })]))
      .nullish()
      .transform((l) => (l ?? []).map((x) => (typeof x === "string" ? x : x.name))),
    created_at: time,
    updated_at: time,
    closed_at: optionalTime,
    pull_request: z.object({ merged_at: optionalTime }).nullish(),
    comments: count.nullish().transform((v) => v ?? null),
    reactions: z
      .object({ total_count: count })
      .nullish()
      .transform((r) => r?.total_count ?? null),
  })
  .transform((r) => ({
    number: r.number,
    isPullRequest: r.pull_request !== undefined && r.pull_request !== null,
    title: r.title,
    state: r.state,
    stateReason: r.state_reason,
    author: r.user,
    labels: r.labels,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    closedAt: r.closed_at,
    mergedAt: r.pull_request?.merged_at ?? null,
    comments: r.comments,
    reactions: r.reactions,
  }));

export function translateIssues(value: unknown): GithubTranslated<GithubIssue> {
  return rows("issues", value, issueSchema, "number");
}

// ---------------------------------------------------------------------------
// Contributors: login and commit count. Anonymous contributors are not listed.
// ---------------------------------------------------------------------------

export interface GithubContributor {
  login: string;
  commits: number;
}

const contributorSchema = z
  .object({ login: z.string().min(1), contributions: count })
  .transform((r) => ({ login: r.login, commits: r.contributions }));

export function translateContributors(value: unknown): GithubTranslated<GithubContributor> {
  // An empty repo answers 204 with no body.
  return rows("contributors", value ?? [], contributorSchema, "login");
}

// ---------------------------------------------------------------------------
// GitHub Actions runs: {"total_count": n, "workflow_runs": […]}
// ---------------------------------------------------------------------------

export interface GithubRun {
  runId: number;
  workflowId: number;
  workflow: string | null;
  event: string | null;
  branch: string | null;
  status: string | null;
  conclusion: string | null;
  attempt: number;
  createdAt: Date;
  startedAt: Date | null;
  updatedAt: Date;
}

const runSchema = z
  .object({
    id,
    workflow_id: id,
    name: text,
    event: text,
    head_branch: text,
    status: text,
    conclusion: text,
    run_attempt: z.number().int().positive().nullish(),
    created_at: time,
    run_started_at: optionalTime,
    updated_at: time,
  })
  .transform((r) => ({
    runId: r.id,
    workflowId: r.workflow_id,
    workflow: r.name,
    event: r.event,
    branch: r.head_branch,
    status: r.status,
    conclusion: r.conclusion,
    attempt: r.run_attempt ?? 1,
    createdAt: r.created_at,
    startedAt: r.run_started_at,
    updatedAt: r.updated_at,
  }));

export function translateRuns(value: unknown): GithubTranslated<GithubRun> & { total: number } {
  const total = field(value, "total_count");
  const list = field(value, "workflow_runs");
  if (typeof total !== "number" || !Array.isArray(list))
    throw formatError("actions/runs", "total_count and workflow_runs");
  return { ...rows("actions/runs", list, runSchema, "id"), total };
}

// ---------------------------------------------------------------------------
// Traffic: views and clones per UTC day, and the rolling top 10 lists
// ---------------------------------------------------------------------------

export interface GithubTrafficDay {
  day: string;
  count: number;
  uniques: number;
}

const trafficDay = z.object({ timestamp: time, count, uniques: count }).transform((r) => ({
  day: r.timestamp.toISOString().slice(0, 10),
  count: r.count,
  uniques: r.uniques,
}));

/** /traffic/views or /traffic/clones (both have per-day rows under `views` or `clones`). */
export function translateTraffic(
  kind: "views" | "clones",
  value: unknown,
): GithubTranslated<GithubTrafficDay> {
  const list = field(value, kind);
  if (!Array.isArray(list)) throw formatError(`traffic/${kind}`, `{"${kind}": […]}`);
  return rows(`traffic/${kind}`, list, trafficDay, "timestamp");
}

export interface GithubPopularRow {
  item: string;
  title: string | null;
  count: number;
  uniques: number;
}

const referrerSchema = z
  .object({ referrer: z.string().min(1), count, uniques: count })
  .transform((r) => ({ item: r.referrer, title: null, count: r.count, uniques: r.uniques }));
const pathSchema = z
  .object({ path: z.string().min(1), title: text, count, uniques: count })
  .transform((r) => ({ item: r.path, title: r.title, count: r.count, uniques: r.uniques }));

/** /traffic/popular/referrers or /traffic/popular/paths: top 10 over the last 14 days. */
export function translatePopular(
  kind: "referrer" | "path",
  value: unknown,
): GithubTranslated<GithubPopularRow> {
  return kind === "referrer"
    ? rows("traffic/popular/referrers", value, referrerSchema, "referrer")
    : rows("traffic/popular/paths", value, pathSchema, "path");
}

// ---------------------------------------------------------------------------
// Discussions (GraphQL)
// ---------------------------------------------------------------------------

export interface GithubDiscussion {
  number: number;
  title: string;
  category: string | null;
  author: string | null;
  createdAt: Date;
  updatedAt: Date;
  answeredAt: Date | null;
  closed: boolean;
}

export interface GithubDiscussionPage extends GithubTranslated<GithubDiscussion> {
  enabled: boolean;
  hasNext: boolean;
  endCursor: string | null;
}

const discussionSchema = z
  .object({
    number: id,
    title: z.string(),
    category: z.object({ name: z.string() }).nullish(),
    author: login,
    createdAt: time,
    updatedAt: time,
    answerChosenAt: optionalTime,
    closed: z.boolean().nullish(),
  })
  .transform((r) => ({
    number: r.number,
    title: r.title,
    category: r.category?.name ?? null,
    author: r.author,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    answeredAt: r.answerChosenAt,
    closed: r.closed ?? false,
  }));

const discussionsAnswer = z.object({
  repository: z.object({
    hasDiscussionsEnabled: z.boolean(),
    discussions: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      nodes: z.array(z.unknown()),
    }),
  }),
});

/** The `data` of the discussions query (see GithubClient.discussions). */
export function translateDiscussions(data: unknown): GithubDiscussionPage {
  const parsed = discussionsAnswer.safeParse(data);
  if (!parsed.success)
    throw formatError("the discussions query", "repository.discussions with nodes and pageInfo");
  const { hasDiscussionsEnabled, discussions } = parsed.data.repository;
  return {
    ...rows("discussions", discussions.nodes, discussionSchema, "number"),
    enabled: hasDiscussionsEnabled,
    hasNext: discussions.pageInfo.hasNextPage,
    endCursor: discussions.pageInfo.endCursor,
  };
}

// ---------------------------------------------------------------------------
// Weekly code frequency: GET /stats/code_frequency -> [[unixSec, +add, -del], ...]
// ---------------------------------------------------------------------------

export interface GithubCodeFrequencyWeek {
  /** UTC Sunday date (YYYY-MM-DD) starting the 7-day GitHub week. */
  week: string;
  additions: number;
  /** Stored as a non-negative count (GitHub returns deletions as <= 0). */
  deletions: number;
}

const codeFrequencyTuple = z
  .tuple([
    z.number().int().positive(),
    count,
    z
      .number()
      .int()
      .nonpositive()
      .transform((n) => Math.abs(n)),
  ])
  .transform(([sec, additions, deletions]) => ({
    week: new Date(sec * 1000).toISOString().slice(0, 10),
    additions,
    deletions,
  }));

/** /stats/code_frequency: weekly lines added and deleted across repo history. */
export function translateCodeFrequency(value: unknown): GithubTranslated<GithubCodeFrequencyWeek> {
  // Empty repos can answer 204 (null) or `{}`.
  if (
    value === null ||
    value === undefined ||
    (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)
  )
    return { rows: [], rejected: [] };
  return rows("stats/code_frequency", value, codeFrequencyTuple, "0");
}
