// Thin client for GitHub's REST API, plus GraphQL for discussions. Read-only.
//
// - The token (optional for public repos) travels only in the Authorization
//   header, never in a URL, a log or an error message.
// - Calls are counted per token, not per repo: one token may serve several
//   repos, and they share its hourly limit. GitHub's X-RateLimit-Remaining is
//   remembered per token, and calls stop a little before the limit.
// - A rate limit (primary or secondary), Retry-After or "slow down" becomes
//   HTTP 429 with the time to wait, so the sync pauses instead of failing.
// - A 401 means the token expired or was revoked.
// - The repo is read by its numeric ID (/repositories/{id}), so a renamed or
//   moved repo keeps working.

import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { PragnaticsError } from "@pragnatics/core";
import { HttpError, parseJson, requestFailed, retryAfterMs } from "../http.ts";
import { ServiceFormatError } from "../types.ts";
import {
  translateCodeFrequency,
  translateCommits,
  translateContributors,
  translateDiscussions,
  translateForks,
  translateIssues,
  translateLanguages,
  translatePopular,
  translateReleases,
  translateRepo,
  translateRuns,
  translateStars,
  translateStarsGraphql,
  translateTraffic,
} from "./translate.ts";

export const GITHUB_API = "https://api.github.com";
/** Rows per page for every list. */
export const GITHUB_PAGE_SIZE = 100;
/** Discussions per GraphQL page (each page costs about one point). */
export const GITHUB_DISCUSSION_PAGE = 50;
/** Stargazers per GraphQL page (supports cursor pagination past REST's 40,000-star cap). */
export const GITHUB_STAR_GRAPHQL_PAGE = 100;

/** Settings of a GitHub connector (`connectors.config`). The token is the secret. */
export interface GithubConfig {
  /** owner/name, as GitHub shows it now. Updated by the sync when the repo is renamed. */
  repo: string;
  /** GitHub's numeric repo ID: one history even after a rename or move. */
  repoId: number;
}

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/**
 * Checks `owner/name` as typed, or a repo's github.com address (with or
 * without https:// and www., with a trailing .git, slash, query or #part).
 */
export function githubRepoName(value: string): string {
  const repo = value
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (!REPO.test(repo)) throw new PragnaticsError(`Give the repo as owner/name (got "${value}")`);
  return repo;
}

/** Checks stored settings. Throws a clear error. */
export function githubConfig(config: Record<string, unknown>): GithubConfig {
  const { repo, repoId } = config;
  if (typeof repo !== "string" || !REPO.test(repo))
    throw new PragnaticsError("GitHub connector needs repo, as owner/name");
  if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0)
    throw new PragnaticsError("GitHub connector needs repoId, GitHub's numeric repo ID");
  return { repo, repoId };
}

/** The stored secret: `{"token": "…"}`, or none for public repos. */
export function githubToken(secret: string | null): string | null {
  if (!secret) return null;
  const parsed = JSON.parse(secret) as { token?: unknown };
  if (typeof parsed.token !== "string" || !parsed.token)
    throw new PragnaticsError("GitHub connector credentials have no token");
  return parsed.token;
}

/** GitHub's `github-authentication-token-expiration` header, for example `2026-02-21 00:00:00 UTC`. */
export function tokenExpiry(header: string | null): Date | null {
  const match = header
    ?.trim()
    .match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}) ?(UTC|[+-]\d{4})?$/);
  if (!match) return null;
  const zone =
    !match[3] || match[3] === "UTC" ? "Z" : `${match[3].slice(0, 3)}:${match[3].slice(3)}`;
  const at = new Date(`${match[1]}T${match[2]}${zone}`);
  return Number.isNaN(at.getTime()) ? null : at;
}

interface Budget {
  remaining: number;
  limit: number;
  resetAt: number;
}

/**
 * Calls left per token and resource (core REST, or GraphQL points), shared by
 * every client in this process: repos with the same token share its limit.
 */
const budgets = new Map<string, Budget>();

/** For tests: forget what is known about every token's limit. */
export function resetGithubBudgets() {
  budgets.clear();
}

export interface GithubClientOptions {
  token?: string | null;
  baseUrl?: string;
  timeoutMs?: number;
  /** Calls kept back from the hourly limit. Default 100 with a token, 3 without. */
  reserve?: number;
  now?: () => number;
}

export interface GithubPage<T> {
  /** HTTP status (200, 202, 204, 304). */
  status: number;
  /** Null when GitHub answered "not changed" (304) or empty body (204). */
  body: T | null;
  etag: string | null;
  hasNext: boolean;
}

export class GithubClient {
  private readonly token: string | null;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly reserve: number;
  private readonly key: string;
  private readonly now: () => number;
  /** Calls that count against the hourly limit. */
  requests = 0;
  /** Calls answered "not changed": free with a token. */
  notModified = 0;
  /** From the token expiry header, when GitHub sends it. */
  tokenExpiresAt: Date | null = null;

  constructor(options: GithubClientOptions = {}) {
    this.token = options.token ?? null;
    this.baseUrl = (options.baseUrl ?? GITHUB_API).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.reserve = options.reserve ?? (this.token ? 100 : 3);
    this.now = options.now ?? Date.now;
    // Never keep the token itself as a key: a short hash names it.
    this.key = this.token
      ? createHash("sha256").update(this.token).digest("hex").slice(0, 16)
      : "no-token";
  }

  get hasToken() {
    return this.token !== null;
  }

  /** Calls left this hour for this token (or this address without one), if known. */
  remaining(resource: "core" | "graphql" = "core"): number | null {
    return budgets.get(`${this.key}:${resource}`)?.remaining ?? null;
  }

  /** Stops before the limit: throws a 429 with the time until GitHub resets it. */
  private checkBudget(resource: "core" | "graphql", what: string) {
    const budget = budgets.get(`${this.key}:${resource}`);
    if (!budget) return;
    const wait = budget.resetAt - this.now();
    if (wait <= 0) {
      budgets.delete(`${this.key}:${resource}`);
      return;
    }
    if (budget.remaining <= Math.min(this.reserve, Math.floor(budget.limit / 10)))
      throw new HttpError(
        `GitHub ${what}: ${budget.remaining} of ${budget.limit} ${resource === "graphql" ? "GraphQL points" : "calls"} left this hour${this.token ? " for this token" : " without a token"}; waiting until ${new Date(budget.resetAt).toISOString()}`,
        429,
        wait,
      );
  }

  private remember(headers: Headers) {
    const remaining = Number(headers.get("x-ratelimit-remaining"));
    const limit = Number(headers.get("x-ratelimit-limit"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    const resource = headers.get("x-ratelimit-resource") === "graphql" ? "graphql" : "core";
    if (headers.has("x-ratelimit-remaining") && Number.isFinite(remaining) && reset > 0)
      budgets.set(`${this.key}:${resource}`, {
        remaining,
        limit: Number.isFinite(limit) && limit > 0 ? limit : remaining,
        resetAt: reset * 1000,
      });
    const expires = tokenExpiry(headers.get("github-authentication-token-expiration"));
    if (expires) this.tokenExpiresAt = expires;
  }

  /** One HTTP call, with retries after network and server errors. */
  private async send(
    what: string,
    url: string,
    init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
    resource: "core" | "graphql",
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "user-agent": "Pragnatics (self-hosted analytics)",
      "x-github-api-version": "2022-11-28",
      ...init.headers,
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    let lastError: unknown;
    for (let attempt = 0; attempt <= 2; attempt++) {
      if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1), undefined, { signal });
      this.checkBudget(resource, what);
      const timeout = AbortSignal.timeout(this.timeoutMs);
      try {
        signal?.throwIfAborted();
        this.requests++;
        const response = await fetch(url, {
          ...init,
          headers,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        this.remember(response.headers);
        if (response.status === 304) {
          // Free with a token; it still counts without one.
          if (this.token) this.requests--;
          this.notModified++;
          return response;
        }
        if (response.ok || response.status === 204) return response;
        const error = await this.failure(what, response);
        if (response.status >= 500 && attempt < 2) {
          lastError = error;
          continue;
        }
        throw error;
      } catch (error) {
        if (error instanceof HttpError) throw this.redact(error);
        if (signal?.aborted) throw signal.reason ?? error;
        lastError = requestFailed(`GitHub ${what}`, error, timeout.aborted, this.timeoutMs);
      }
    }
    throw lastError instanceof Error
      ? this.redact(lastError)
      : new PragnaticsError(`GitHub ${what} failed`);
  }

  /** GitHub's error answer as one clear HttpError. */
  private async failure(what: string, response: Response): Promise<HttpError> {
    const text = (await response.text().catch(() => "")).slice(0, 500);
    let message = text;
    try {
      const parsed = JSON.parse(text) as { message?: unknown };
      if (typeof parsed.message === "string") message = parsed.message;
    } catch {}
    message = message.replace(/\s+/g, " ").trim().slice(0, 200);
    const status = response.status;
    const asked = retryAfterMs(response.headers.get("retry-after"));
    const remaining = response.headers.get("x-ratelimit-remaining");
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    const limited =
      status === 429 ||
      (status === 403 && (asked !== null || remaining === "0" || /rate limit/i.test(message)));
    if (limited) {
      // Retry-After first, then the limit's reset time, else at least a minute (GitHub's advice).
      const untilReset = remaining === "0" && reset > 0 ? reset * 1000 - this.now() : null;
      const wait = Math.max(60_000, asked ?? untilReset ?? 60_000);
      return new HttpError(
        `GitHub ${what} failed: HTTP ${status} ${message || "rate limited"} (waiting ${Math.round(wait / 1000)} s)`,
        429,
        wait,
      );
    }
    if (status === 401)
      return new HttpError(
        this.token
          ? `GitHub ${what} failed: HTTP 401 token expired or revoked. Make a new token and save it with pnpm cli connector set-github.`
          : `GitHub ${what} failed: HTTP 401 ${message || "this needs a token"}`,
        401,
      );
    return new HttpError(
      `GitHub ${what} failed: HTTP ${status}${message ? ` ${message}` : ""}`,
      status,
    );
  }

  private redact<E extends Error>(error: E): E {
    if (this.token) error.message = error.message.replaceAll(this.token, "…");
    return error;
  }

  /** GET one REST path. `etag` asks for "not changed" (free only with a token). */
  async get<T = unknown>(
    path: string,
    params: Record<string, string | number> = {},
    options: { accept?: string; etag?: string | null; signal?: AbortSignal } = {},
  ): Promise<GithubPage<T>> {
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) query.set(k, String(v));
    const url = `${this.baseUrl}${path}${query.size ? `?${query}` : ""}`;
    const headers: Record<string, string> = {
      accept: options.accept ?? "application/vnd.github+json",
    };
    if (options.etag && this.token) headers["if-none-match"] = options.etag;
    const what = path.replace(/^\/repositories\/\d+/, "").replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const response = await this.send(
      what || "repo",
      url,
      { method: "GET", headers },
      "core",
      options.signal,
    );
    const etag = response.headers.get("etag");
    const hasNext = /rel="next"/.test(response.headers.get("link") ?? "");
    if (response.status === 304) return { status: 304, body: null, etag, hasNext: false };
    const text = await response.text();
    return {
      status: response.status,
      body: text ? parseJson<T>(text, `GitHub ${what || "repo"}`) : null,
      etag,
      hasNext,
    };
  }

  /** One GraphQL query. Its points are counted apart from REST calls. */
  async graphql(
    query: string,
    variables: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.token) throw new PragnaticsError("GitHub GraphQL needs a token");
    const response = await this.send(
      "graphql",
      `${this.baseUrl}/graphql`,
      {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ query, variables }),
      },
      "graphql",
      signal,
    );
    const body = parseJson<{
      data?: unknown;
      errors?: { type?: string; message?: string }[];
    }>(await response.text(), "GitHub graphql");
    const error = body.errors?.[0];
    if (error) {
      if (error.type === "RATE_LIMITED")
        throw new HttpError(
          `GitHub graphql failed: HTTP 429 ${error.message ?? "rate limited"}`,
          429,
          60_000,
        );
      const status = error.type === "NOT_FOUND" ? 404 : error.type === "FORBIDDEN" ? 403 : 400;
      throw this.redact(
        new HttpError(
          `GitHub graphql failed: HTTP ${status} ${error.type ?? ""} ${error.message ?? ""}`.trim(),
          status,
        ),
      );
    }
    return body.data;
  }

  // -------------------------------------------------------------------------
  // Typed reads
  // -------------------------------------------------------------------------

  /** Setup: the repo by owner/name, to learn its ID. */
  async repoByName(repo: string, signal?: AbortSignal) {
    const page = await this.get(`/repos/${repo}`, {}, { signal });
    return translateRepo(page.body);
  }

  async repo(repoId: number, etag?: string | null, signal?: AbortSignal) {
    const page = await this.get(`/repositories/${repoId}`, {}, { etag, signal });
    return { repo: page.body === null ? null : translateRepo(page.body), etag: page.etag };
  }

  async languages(repoId: number, etag?: string | null, signal?: AbortSignal) {
    const page = await this.get(`/repositories/${repoId}/languages`, {}, { etag, signal });
    return {
      languages: page.body === null ? null : translateLanguages(page.body),
      etag: page.etag,
    };
  }

  /** One page of people who star the repo, oldest first, with the time they starred it. */
  async stars(repoId: number, page: number, signal?: AbortSignal) {
    const answer = await this.get(
      `/repositories/${repoId}/stargazers`,
      { per_page: GITHUB_PAGE_SIZE, page },
      { accept: "application/vnd.github.star+json", signal },
    );
    return { ...translateStars(answer.body), hasNext: answer.hasNext };
  }

  /** One page of forks, oldest first. */
  async forks(repoId: number, page: number, signal?: AbortSignal) {
    const answer = await this.get(
      `/repositories/${repoId}/forks`,
      { per_page: GITHUB_PAGE_SIZE, page, sort: "oldest" },
      { signal },
    );
    return { ...translateForks(answer.body), hasNext: answer.hasNext };
  }

  async releases(repoId: number, page: number, signal?: AbortSignal) {
    const answer = await this.get(
      `/repositories/${repoId}/releases`,
      { per_page: GITHUB_PAGE_SIZE, page },
      { signal },
    );
    return { ...translateReleases(answer.body), hasNext: answer.hasNext };
  }

  /** One page of commits on a branch, newest first, optionally only since a time. */
  async commits(
    repoId: number,
    branch: string,
    page: number,
    since: string | null,
    signal?: AbortSignal,
  ) {
    const answer = await this.get(
      `/repositories/${repoId}/commits`,
      { sha: branch, per_page: GITHUB_PAGE_SIZE, page, ...(since ? { since } : {}) },
      { signal },
    );
    return { ...translateCommits(answer.body ?? []), hasNext: answer.hasNext };
  }

  /**
   * The commit a branch points to (its head), or null when the branch or the
   * repo's history does not exist (an empty repo).
   */
  async branchHead(repoId: number, branch: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const answer = await this.get<{ commit?: { sha?: unknown } }>(
        `/repositories/${repoId}/branches/${encodeURIComponent(branch)}`,
        {},
        { signal },
      );
      const sha = answer.body?.commit?.sha;
      if (typeof sha !== "string" || !/^[0-9a-f]{40,64}$/.test(sha))
        throw new ServiceFormatError("GitHub's branch answer has no commit SHA");
      return sha;
    } catch (error) {
      if (error instanceof HttpError && (error.status === 404 || error.status === 409)) return null;
      throw error;
    }
  }

  /**
   * One page of the commits reachable from `head` but not from `base`
   * (GitHub's compare, base...head), oldest first: what a branch gained,
   * old commits merged into it included. `total` is how many there are.
   */
  async compareCommits(
    repoId: number,
    baseSha: string,
    headSha: string,
    page: number,
    signal?: AbortSignal,
  ) {
    const answer = await this.get<{ commits?: unknown; total_commits?: unknown }>(
      `/repositories/${repoId}/compare/${baseSha}...${headSha}`,
      { per_page: GITHUB_PAGE_SIZE, page },
      { signal },
    );
    const total = typeof answer.body?.total_commits === "number" ? answer.body.total_commits : 0;
    const list = Array.isArray(answer.body?.commits) ? answer.body.commits : [];
    return {
      ...translateCommits(list),
      total,
      // An empty page is the end of what GitHub gives (its compare lists a
      // limited number of commits), even when the total says there are more:
      // the caller compares what it got with `total`.
      hasNext: list.length > 0 && (answer.hasNext || page * GITHUB_PAGE_SIZE < total),
    };
  }

  /** One page of issues and PRs, least recently updated first, optionally only since a time. */
  async issues(repoId: number, page: number, since: string | null, signal?: AbortSignal) {
    const answer = await this.get(
      `/repositories/${repoId}/issues`,
      {
        state: "all",
        sort: "updated",
        direction: "asc",
        per_page: GITHUB_PAGE_SIZE,
        page,
        ...(since ? { since } : {}),
      },
      { signal },
    );
    return { ...translateIssues(answer.body), hasNext: answer.hasNext };
  }

  async contributors(repoId: number, page: number, signal?: AbortSignal) {
    const answer = await this.get(
      `/repositories/${repoId}/contributors`,
      { per_page: GITHUB_PAGE_SIZE, page },
      { signal },
    );
    return { ...translateContributors(answer.body), hasNext: answer.hasNext };
  }

  /**
   * One page of Actions runs, newest first. `created` limits it to one day
   * (YYYY-MM-DD) or a time range (`2026-11-23T00:00:00Z..2026-11-23T11:59:59Z`):
   * GitHub returns at most 1,000 runs for a filtered query, so the daily sync
   * asks day by day (a busy day in smaller windows) and the first copy pages
   * without a filter.
   */
  async runs(repoId: number, page: number, created: string | null, signal?: AbortSignal) {
    const answer = await this.get(
      `/repositories/${repoId}/actions/runs`,
      { per_page: GITHUB_PAGE_SIZE, page, ...(created ? { created } : {}) },
      { signal },
    );
    return { ...translateRuns(answer.body), hasNext: answer.hasNext };
  }

  /** Views or clones per UTC day for GitHub's last 14 days. Needs write access. */
  async traffic(
    repoId: number,
    kind: "views" | "clones",
    etag?: string | null,
    signal?: AbortSignal,
  ) {
    const answer = await this.get(`/repositories/${repoId}/traffic/${kind}`, {}, { etag, signal });
    return {
      days: answer.body === null ? null : translateTraffic(kind, answer.body),
      etag: answer.etag,
    };
  }

  /** The top 10 referrers or pages over the last 14 days. Needs write access. */
  async popular(
    repoId: number,
    kind: "referrer" | "path",
    etag?: string | null,
    signal?: AbortSignal,
  ) {
    const path = kind === "referrer" ? "referrers" : "paths";
    const answer = await this.get(
      `/repositories/${repoId}/traffic/popular/${path}`,
      {},
      { etag, signal },
    );
    return {
      rows: answer.body === null ? null : translatePopular(kind, answer.body),
      etag: answer.etag,
    };
  }

  /** One page of stargazers via GraphQL (supports cursor pagination past REST's 40k cap). */
  async starsGraphql(
    repo: string,
    after: string | null,
    direction: "ASC" | "DESC",
    signal?: AbortSignal,
  ) {
    const [owner, name] = repo.split("/");
    const data = await this.graphql(
      STARGAZERS_QUERY,
      { owner, name, after, direction, first: GITHUB_STAR_GRAPHQL_PAGE },
      signal,
    );
    return translateStarsGraphql(data);
  }

  /**
   * Weekly lines added and deleted (/stats/code_frequency).
   * - 202: GitHub is still computing the stats cache (retry next sync; no ETag).
   * - 422: Repo has >10,000 commits (GitHub skips code frequency).
   */
  async codeFrequency(repoId: number, etag?: string | null, signal?: AbortSignal) {
    try {
      const answer = await this.get(
        `/repositories/${repoId}/stats/code_frequency`,
        {},
        { etag, signal },
      );
      if (answer.status === 304)
        return { status: "not_modified" as const, weeks: null, etag: answer.etag };
      if (answer.status === 202) return { status: "computing" as const, weeks: null, etag: null };
      return {
        status: "ok" as const,
        weeks: translateCodeFrequency(answer.body),
        etag: answer.etag,
      };
    } catch (error) {
      if (error instanceof HttpError && error.status === 422)
        return { status: "unavailable" as const, weeks: null, etag: null };
      throw error;
    }
  }

  /**
   * One page of discussions by last update. Oldest first for the first copy;
   * newest first afterwards, stopping at the last saved update.
   */
  async discussions(
    repo: string,
    after: string | null,
    direction: "ASC" | "DESC",
    signal?: AbortSignal,
  ) {
    const [owner, name] = repo.split("/");
    const data = await this.graphql(
      DISCUSSIONS_QUERY,
      { owner, name, after, direction, first: GITHUB_DISCUSSION_PAGE },
      signal,
    );
    return translateDiscussions(data);
  }
}

const STARGAZERS_QUERY = `query($owner: String!, $name: String!, $after: String, $direction: OrderDirection!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    stargazers(first: $first, after: $after, orderBy: {field: STARRED_AT, direction: $direction}) {
      pageInfo { hasNextPage endCursor }
      edges { starredAt node { login } }
    }
  }
}`;

const DISCUSSIONS_QUERY = `query($owner: String!, $name: String!, $after: String, $direction: OrderDirection!, $first: Int!) {
  repository(owner: $owner, name: $name) {
    hasDiscussionsEnabled
    discussions(first: $first, after: $after, orderBy: {field: UPDATED_AT, direction: $direction}) {
      pageInfo { hasNextPage endCursor }
      nodes { number title createdAt updatedAt closed answerChosenAt author { login } category { name } }
    }
  }
}`;
