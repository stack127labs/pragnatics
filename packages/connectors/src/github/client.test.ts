import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../http.ts";
import {
  GithubClient,
  githubConfig,
  githubRepoName,
  githubToken,
  resetGithubBudgets,
  tokenExpiry,
} from "./client.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

/** A tiny local GitHub. Each path answers with the next reply in its list. */
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
let server: Server;
let base = "";
const replies = new Map<string, Reply[]>();
const seen: { url: URL; headers: IncomingHttpHeaders }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    seen.push({ url, headers: req.headers });
    const queue = replies.get(url.pathname) ?? [];
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    res.writeHead(reply?.status ?? 404, {
      "content-type": "application/json",
      ...(reply?.headers ?? {}),
    });
    res.end(reply?.body === undefined ? "" : JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  replies.clear();
  seen.length = 0;
  resetGithubBudgets();
});

const TOKEN = "github_pat_test_not_real";
const NOW = Date.parse("2026-11-23T12:00:00Z");
const client = (token: string | null = TOKEN) =>
  new GithubClient({ token, baseUrl: base, now: () => NOW });
const limits = (remaining: number, limit = 5000, resource = "core") => ({
  "x-ratelimit-remaining": String(remaining),
  "x-ratelimit-limit": String(limit),
  "x-ratelimit-reset": String(NOW / 1000 + 1800),
  "x-ratelimit-resource": resource,
});
const star = (login: string) => ({ starred_at: "2026-05-22T05:07:18Z", user: { login } });

describe("GitHub client", () => {
  it("sends the token in a header only, asks for star times, and reads the next-page link", async () => {
    replies.set("/repositories/7/stargazers", [
      {
        status: 200,
        body: [star("a")],
        headers: { ...limits(4999), link: '<https://x/?page=2>; rel="next"' },
      },
    ]);
    const github = client();
    const page = await github.stars(7, 1);
    expect(page.rows).toEqual([{ login: "a", starredAt: new Date("2026-05-22T05:07:18Z") }]);
    expect(page.hasNext).toBe(true);
    const call = seen[0];
    expect(call?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(call?.headers.accept).toBe("application/vnd.github.star+json");
    expect(call?.url.searchParams.get("per_page")).toBe("100");
    expect(call?.url.toString()).not.toContain(TOKEN);
    expect(github.requests).toBe(1);
    expect(github.remaining()).toBe(4999);
  });

  it("works without a token for public repos", async () => {
    replies.set("/repositories/7/forks", [{ status: 200, body: [], headers: limits(59, 60) }]);
    await client(null).forks(7, 1);
    expect(seen[0]?.headers.authorization).toBeUndefined();
    expect(seen[0]?.url.searchParams.get("sort")).toBe("oldest");
  });

  it("counts calls per token: a second client with the same token stops before the limit", async () => {
    replies.set("/repositories/7/languages", [
      { status: 200, body: { TypeScript: 10 }, headers: limits(90) },
    ]);
    await client().languages(7);
    const error = await client()
      .languages(8)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(429);
    expect((error as HttpError).retryAfter).toBe(1800_000);
    expect(seen).toHaveLength(1);
    // Another token has its own limit.
    await new GithubClient({ token: "other", baseUrl: base, now: () => NOW }).languages(7);
    expect(seen).toHaveLength(2);
  });

  it("asks 'not changed' only with a token, and a 304 is free", async () => {
    replies.set("/repositories/7", [{ status: 304, headers: { etag: '"abc"', ...limits(4000) } }]);
    const github = client();
    const answer = await github.repo(7, '"abc"');
    expect(answer.repo).toBeNull();
    expect(seen[0]?.headers["if-none-match"]).toBe('"abc"');
    expect(github.requests).toBe(0);
    expect(github.notModified).toBe(1);

    replies.set("/repositories/7/languages", [{ status: 200, body: {}, headers: limits(50, 60) }]);
    await client(null).languages(7, '"abc"');
    expect(seen[1]?.headers["if-none-match"]).toBeUndefined();
  });

  it("turns rate limits into a pause with the time to wait", async () => {
    replies.set("/repositories/7/commits", [
      {
        status: 403,
        body: { message: "API rate limit exceeded for user" },
        headers: limits(0),
      },
    ]);
    const primary = (await client()
      .commits(7, "main", 1, null)
      .catch((e: unknown) => e)) as HttpError;
    expect(primary.status).toBe(429);
    expect(primary.retryAfter).toBe(1800_000);

    resetGithubBudgets();
    replies.set("/repositories/7/issues", [
      {
        status: 403,
        body: { message: "You have exceeded a secondary rate limit." },
        headers: { "retry-after": "120" },
      },
    ]);
    const secondary = (await client()
      .issues(7, 1, null)
      .catch((e: unknown) => e)) as HttpError;
    expect(secondary.status).toBe(429);
    expect(secondary.retryAfter).toBe(120_000);
  });

  it("says a 401 means the token expired, and never shows the token", async () => {
    replies.set("/repositories/7", [
      { status: 401, body: { message: `Bad credentials ${TOKEN}` } },
    ]);
    const error = (await client()
      .repo(7)
      .catch((e: unknown) => e)) as HttpError;
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/token expired or revoked/);
    expect(error.message).not.toContain(TOKEN);
  });

  it("keeps a 403 without a rate limit as a refusal (for example traffic without write access)", async () => {
    replies.set("/repositories/7/traffic/views", [
      { status: 403, body: { message: "Must have push access to repository" } },
    ]);
    const error = (await client()
      .traffic(7, "views")
      .catch((e: unknown) => e)) as HttpError;
    expect(error.status).toBe(403);
    expect(error.message).toBe(
      "GitHub /traffic/views failed: HTTP 403 Must have push access to repository",
    );
  });

  it("tries again after a server error", async () => {
    replies.set("/repositories/7/releases", [
      { status: 502, body: { message: "Bad gateway" } },
      { status: 200, body: [] },
    ]);
    const answer = await client().releases(7, 1);
    expect(answer.rows).toEqual([]);
    expect(seen).toHaveLength(2);
  });

  it("reads the token expiry header", async () => {
    replies.set("/repositories/7/languages", [
      {
        status: 200,
        body: {},
        headers: { "github-authentication-token-expiration": "2026-12-01 09:00:00 UTC" },
      },
    ]);
    const github = client();
    await github.languages(7);
    expect(github.tokenExpiresAt?.toISOString()).toBe("2026-12-01T09:00:00.000Z");
    expect(tokenExpiry("2023-10-25 09:00:00 -0700")?.toISOString()).toBe(
      "2023-10-25T16:00:00.000Z",
    );
    expect(tokenExpiry("soon")).toBeNull();
  });

  it("counts GraphQL points apart from REST calls", async () => {
    replies.set("/graphql", [
      {
        status: 200,
        body: {
          data: {
            repository: {
              hasDiscussionsEnabled: true,
              discussions: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        },
        headers: limits(4900, 5000, "graphql"),
      },
    ]);
    const github = client();
    const page = await github.discussions("o/r", null, "ASC");
    expect(page.enabled).toBe(true);
    expect(github.remaining("graphql")).toBe(4900);
    expect(github.remaining("core")).toBeNull();
    await expect(client(null).discussions("o/r", null, "ASC")).rejects.toThrow(/needs a token/);
  });

  it("reads stargazers via GraphQL and maps FORBIDDEN errors to HTTP 403", async () => {
    replies.set("/graphql", [
      {
        status: 200,
        body: {
          data: {
            repository: {
              stargazers: {
                pageInfo: { hasNextPage: true, endCursor: "c1" },
                edges: [{ starredAt: "2026-05-22T05:07:18Z", node: { login: "a" } }],
              },
            },
          },
        },
        headers: limits(4950, 5000, "graphql"),
      },
      {
        status: 200,
        body: { errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] },
        headers: limits(4949, 5000, "graphql"),
      },
    ]);
    const github = client();
    const page = await github.starsGraphql("o/r", null, "ASC");
    expect(page.rows).toEqual([{ login: "a", starredAt: new Date("2026-05-22T05:07:18Z") }]);
    expect(page.hasNext).toBe(true);
    expect(page.endCursor).toBe("c1");
    const err = (await github
      .starsGraphql("o/r", null, "ASC")
      .catch((e: unknown) => e)) as HttpError;
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(403);
  });

  it("handles codeFrequency 200, 304, 202 (computing), and 422 (unavailable)", async () => {
    replies.set("/repositories/7/stats/code_frequency", [
      { status: 200, body: [[1794096000, 50, -10]], headers: { etag: '"cf1"', ...limits(4990) } },
      { status: 304, headers: { etag: '"cf1"', ...limits(4990) } },
      { status: 202, body: {}, headers: limits(4989) },
      { status: 422, body: { message: "Too many commits" }, headers: limits(4988) },
    ]);
    const github = client();
    const ok = await github.codeFrequency(7);
    expect(ok).toEqual({
      status: "ok",
      weeks: { rows: [{ week: "2026-11-08", additions: 50, deletions: 10 }], rejected: [] },
      etag: '"cf1"',
    });
    expect(await github.codeFrequency(7, '"cf1"')).toEqual({
      status: "not_modified",
      weeks: null,
      etag: '"cf1"',
    });
    expect(await github.codeFrequency(7)).toEqual({
      status: "computing",
      weeks: null,
      etag: null,
    });
    expect(await github.codeFrequency(7)).toEqual({
      status: "unavailable",
      weeks: null,
      etag: null,
    });
  });
});

describe("GitHub settings", () => {
  it("checks owner/name and the stored settings", () => {
    expect(githubRepoName("https://github.com/example-org/example-repo.git")).toBe(
      "example-org/example-repo",
    );
    expect(githubRepoName("github.com/example-org/example-repo/")).toBe("example-org/example-repo");
    expect(githubRepoName("http://www.github.com/a/b?tab=readme#x")).toBe("a/b");
    expect(() => githubRepoName("example-repo")).toThrow(/owner\/name/);
    expect(() => githubRepoName("https://github.com/a/b/issues")).toThrow(/owner\/name/);
    expect(githubConfig({ repo: "a/b", repoId: 5 })).toEqual({ repo: "a/b", repoId: 5 });
    expect(() => githubConfig({ repo: "a/b" })).toThrow(/repoId/);
  });

  it("reads the optional token", () => {
    expect(githubToken(null)).toBeNull();
    expect(githubToken(JSON.stringify({ token: "t" }))).toBe("t");
    expect(() => githubToken("{}")).toThrow(/no token/);
  });
});
