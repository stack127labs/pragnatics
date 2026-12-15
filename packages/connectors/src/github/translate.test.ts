import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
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

/** Trimmed real answers from example-org/example-repo (2026-11-23). */
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

describe("GitHub translate (real answers)", () => {
  it("reads the repo numbers; watchers are subscribers, not stars", () => {
    expect(translateRepo(fixture("repo"))).toEqual({
      id: 1240679185,
      fullName: "example-org/example-repo",
      private: false,
      defaultBranch: "main",
      stars: 7,
      forks: 2,
      watchers: 0,
      size: 3635,
      topics: expect.arrayContaining(["supabase", "postgres"]),
      archived: false,
      hasDiscussions: false,
      pushedAt: new Date("2026-11-09T08:27:47Z"),
      createdAt: new Date("2026-05-16T12:37:28Z"),
      license: null,
      canPush: true,
    });
    const raw = fixture("repo") as Record<string, unknown>;
    expect(
      translateRepo({ ...raw, license: { spdx_id: "MIT", name: "MIT License" } }).license,
    ).toBe("MIT");
    expect(
      translateRepo({ ...raw, license: { spdx_id: "NOASSERTION", name: "Custom License" } })
        .license,
    ).toBe("Custom License");
    expect(
      translateRepo({ ...raw, license: { spdx_id: "NOASSERTION", name: "NOASSERTION" } }).license,
    ).toBeNull();
  });

  it("reads languages as bytes", () => {
    const languages = translateLanguages(fixture("languages"));
    expect(Object.keys(languages)).toContain("TypeScript");
    expect(Object.values(languages).every((n) => Number.isInteger(n))).toBe(true);
  });

  it("reads stars with their time and keeps only the login", () => {
    const { rows, rejected } = translateStars(fixture("stargazers"));
    expect(rejected).toEqual([]);
    expect(rows[0]).toEqual({
      login: "example-user",
      starredAt: new Date("2026-05-22T05:07:18Z"),
    });
  });

  it("reads forks", () => {
    const { rows } = translateForks(fixture("forks"));
    expect(rows[0]).toEqual({
      forkId: 1251514295,
      fullName: "fork-one/example-repo",
      owner: "fork-one",
      createdAt: new Date("2026-05-27T16:49:14Z"),
    });
  });

  it("reads releases and their files", () => {
    const { rows } = translateReleases(fixture("releases"));
    expect(rows[0]).toMatchObject({ tag: "v0.2.2", draft: false, prerelease: false, assets: [] });
    const withFile = translateReleases([
      {
        ...(fixture("releases") as Record<string, unknown>[])[0],
        assets: [{ id: 9, name: "app.zip", size: 1200, download_count: 31 }],
      },
    ]);
    expect(withFile.rows[0]?.assets).toEqual([
      { assetId: 9, name: "app.zip", size: 1200, downloads: 31 },
    ]);
  });

  it("reads commits by sha, and keeps commits whose author has no GitHub login", () => {
    const real = fixture("commits") as Record<string, unknown>[];
    const { rows, rejected } = translateCommits([...real, { ...real[0], author: null }]);
    expect(rejected).toEqual([]);
    expect(rows[0]).toEqual({
      sha: "62ec4a0fed002df48d8cae8012e2dae52ebf5c14",
      committedAt: new Date("2026-11-01T18:44:32Z"),
      authoredAt: new Date("2026-11-01T18:44:32Z"),
      author: "example-dev",
    });
    expect(rows.at(-1)?.author).toBeNull();
  });

  it("tells pull requests from issues and reads merged_at", () => {
    const real = fixture("issues") as Record<string, unknown>[];
    const issue = { ...real[0], number: 99, pull_request: undefined };
    const merged = {
      ...real[0],
      number: 100,
      state: "closed",
      closed_at: "2026-11-03T00:00:00Z",
      pull_request: { merged_at: "2026-11-03T00:00:00Z" },
    };
    const { rows } = translateIssues([...real, issue, merged]);
    expect(rows[0]).toMatchObject({
      number: 2,
      isPullRequest: true,
      state: "open",
      author: "dependabot[bot]",
      labels: ["dependencies", "javascript"],
      mergedAt: null,
    });
    expect(rows.find((r) => r.number === 99)?.isPullRequest).toBe(false);
    expect(rows.find((r) => r.number === 100)?.mergedAt).toEqual(new Date("2026-11-03T00:00:00Z"));
    const withEngagement = translateIssues([
      { ...real[0], comments: 4, reactions: { total_count: 9 } },
    ]);
    expect(withEngagement.rows[0]).toMatchObject({ comments: 4, reactions: 9 });
  });

  it("reads contributors, and an empty repo's empty answer", () => {
    expect(translateContributors(fixture("contributors")).rows[0]).toEqual({
      login: "example-dev",
      commits: 3,
    });
    expect(translateContributors(null).rows).toEqual([]);
  });

  it("reads Actions runs", () => {
    const { rows, total } = translateRuns(fixture("runs"));
    expect(total).toBe(21);
    expect(rows[0]).toMatchObject({
      runId: 45138957642,
      conclusion: "success",
      startedAt: new Date("2026-11-23T08:28:58Z"),
      updatedAt: new Date("2026-11-23T08:34:25Z"),
      attempt: 1,
    });
  });

  it("reads traffic per UTC day and the top 10 lists", () => {
    const views = translateTraffic("views", fixture("views"));
    expect(views.rows).toHaveLength(14);
    expect(views.rows[0]).toEqual({ day: "2026-11-09", count: 0, uniques: 0 });
    expect(translateTraffic("clones", fixture("clones")).rows).toHaveLength(14);
    expect(translatePopular("referrer", fixture("referrers")).rows).toEqual([
      { item: "github.com", title: null, count: 1, uniques: 1 },
    ]);
    expect(translatePopular("path", fixture("paths")).rows[0]).toEqual({
      item: "/example-org/example-repo",
      title: "Overview",
      count: 2,
      uniques: 2,
    });
  });

  it("reads discussions, and a repo with them turned off", () => {
    const off = translateDiscussions((fixture("discussions-disabled") as { data: unknown }).data);
    expect(off).toMatchObject({ enabled: false, rows: [], hasNext: false });
    // The shape GitHub's GraphQL docs give for a discussion (example-repo has none).
    const on = translateDiscussions({
      repository: {
        hasDiscussionsEnabled: true,
        discussions: {
          pageInfo: { hasNextPage: true, endCursor: "Y3Vyc29y" },
          nodes: [
            {
              number: 4,
              title: "How do I self-host?",
              createdAt: "2026-11-01T10:00:00Z",
              updatedAt: "2026-11-02T10:00:00Z",
              closed: false,
              answerChosenAt: "2026-11-02T09:00:00Z",
              author: null,
              category: { name: "Q&A" },
            },
          ],
        },
      },
    });
    expect(on).toMatchObject({ enabled: true, hasNext: true, endCursor: "Y3Vyc29y" });
    expect(on.rows[0]).toMatchObject({ number: 4, author: null, category: "Q&A" });
  });

  it("reads GraphQL stargazers with cursor pagination", () => {
    const page = translateStarsGraphql({
      repository: {
        stargazers: {
          pageInfo: { hasNextPage: true, endCursor: "cur_100" },
          edges: [
            { starredAt: "2026-05-22T05:07:18Z", node: { login: "alice" } },
            { starredAt: "bad", node: { login: "broken" } },
          ],
        },
      },
    });
    expect(page.hasNext).toBe(true);
    expect(page.endCursor).toBe("cur_100");
    expect(page.rows).toEqual([{ login: "alice", starredAt: new Date("2026-05-22T05:07:18Z") }]);
    expect(page.rejected).toHaveLength(1);
  });

  it("reads weekly code frequency tuples and empty repo shapes", () => {
    const res = translateCodeFrequency(fixture("code-frequency"));
    expect(res.rejected).toEqual([]);
    expect(res.rows).toEqual([
      { week: "2026-11-08", additions: 320, deletions: 45 },
      { week: "2026-11-15", additions: 185, deletions: 120 },
      { week: "2026-11-22", additions: 0, deletions: 0 },
    ]);
    expect(translateCodeFrequency(null).rows).toEqual([]);
    expect(translateCodeFrequency({}).rows).toEqual([]);
  });
});

describe("GitHub translate (bad answers)", () => {
  it("sets a bad row aside and keeps the rest", () => {
    const real = fixture("stargazers") as unknown[];
    const { rows, rejected } = translateStars([...real, { starred_at: "yesterday" }]);
    expect(rows).toHaveLength(real.length);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.sourceId).toBe("stargazers:yesterday");
  });

  it("stops on an answer in a new shape", () => {
    expect(() => translateStars({ stars: [] })).toThrow(ServiceFormatError);
    expect(() => translateRuns([])).toThrow(ServiceFormatError);
    expect(() => translateRepo({ id: "x" })).toThrow(ServiceFormatError);
    const many = Array.from({ length: 12 }, () => ({ id: "bad" }));
    expect(() => translateForks(many)).toThrow(/12 of 12 rows/);
  });
});
