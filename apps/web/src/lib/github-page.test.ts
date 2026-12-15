import { describe, expect, it } from "vitest";
import { discussionRow, issueRow } from "../components/github/IssueFeed.tsx";
import {
  actionsMetrics,
  activityMetrics,
  commitAuthorRows,
  contributorRows,
  fillEventSeries,
  flatReleases,
  formatBytes,
  formatDuration,
  formatPercent,
  type GithubCodeFrequencyAnswer,
  type GithubCommitsAnswer,
  type GithubDiscussionsAnswer,
  type GithubForksAnswer,
  type GithubIssuesAnswer,
  type GithubMeta,
  type GithubPopularRepo,
  type GithubReleasesAnswer,
  type GithubReposAnswer,
  type GithubRunsAnswer,
  type GithubStarsAnswer,
  type GithubTrafficAnswer,
  githubNotices,
  githubQueryString,
  githubRepoOptionLabel,
  githubRepoUrl,
  githubUserUrl,
  languageParts,
  overviewMetrics,
  popularPageRows,
  popularReferrerRows,
  reachMetrics,
  recentForkRows,
  recentStarRows,
  repoTableRows,
  runOutcomeParts,
  workflowRows,
} from "./github-page.ts";
import {
  GITHUB_MAX_DAYS,
  githubRangeValue,
  githubResolvedRange,
  parseGithubSearch,
  withGithubRange,
  withGithubRepo,
  withGithubState,
} from "./github-search.ts";

function makeMeta(overrides?: Partial<GithubMeta>): GithubMeta {
  return {
    connectorType: "github",
    from: "2026-12-01",
    to: "2026-12-03",
    notes: [],
    repos: [
      {
        id: "r1",
        name: "acme/widget",
        repo: "acme/widget",
        lastSyncAt: "2026-12-03T12:00:00Z",
        lastError: null,
        historyCopied: true,
        noTrafficAccess: false,
        tokenWarning: null,
      },
    ],
    ...overrides,
  };
}

describe("github-search", () => {
  it("strips defaults and invalid params", () => {
    expect(parseGithubSearch({ range: "90d", state: "all", repo: "   " })).toEqual({
      range: undefined,
      from: undefined,
      to: undefined,
      per: undefined,
      repo: undefined,
      state: undefined,
    });
    expect(
      parseGithubSearch({
        range: "custom",
        from: "2026-11-01",
        to: "2026-11-30",
        per: "month",
        repo: "r1",
        state: "open",
      }),
    ).toEqual({
      range: "custom",
      from: "2026-11-01",
      to: "2026-11-30",
      per: "month",
      repo: "r1",
      state: "open",
    });
    // Ignores from/to when range is not custom
    expect(parseGithubSearch({ range: "30d", from: "2026-01-01", to: "2026-01-05" })).toMatchObject(
      { range: "30d", from: undefined, to: undefined },
    );
  });

  it("defaults to 90 UTC days and clamps ranges past 10 years", () => {
    expect(githubRangeValue({}, "2026-12-14")).toEqual({ preset: "90d" });
    expect(githubResolvedRange({}, "2026-12-14")).toEqual({
      from: "2026-09-16",
      to: "2026-12-14",
      preset: "90d",
    });
    const clamped = githubResolvedRange(
      { range: "custom", from: "2000-01-01", to: "2026-12-14" },
      "2026-12-14",
    );
    const days =
      Math.round(
        (Date.parse(`${clamped.to}T00:00:00Z`) - Date.parse(`${clamped.from}T00:00:00Z`)) /
          86_400_000,
      ) + 1;
    expect(days).toBe(GITHUB_MAX_DAYS);
  });

  it("updates range, repo and state cleanly", () => {
    const a = withGithubRange({ repo: "r1" }, { preset: "30d" });
    expect(a).toEqual({ repo: "r1", range: "30d" });
    // Default 90d leaves URL clean
    expect(withGithubRange(a, { preset: "90d" })).toEqual({ repo: "r1" });
    expect(withGithubRepo(a, undefined)).toEqual({ range: "30d" });
    expect(withGithubState(a, "closed")).toEqual({ repo: "r1", range: "30d", state: "closed" });
    expect(withGithubState({ state: "open" }, "all")).toEqual({});
  });
});

describe("github-page formatters & helpers", () => {
  it("formats bytes, duration, percentages, and safe GitHub URLs", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(820)).toBe("820 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5 MB");
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(134)).toBe("2m 14s");
    expect(formatPercent(0, 0)).toBeNull();
    expect(formatPercent(942, 1000)).toBe("94.2%");
    expect(formatPercent(100, 100)).toBe("100%");
    expect(githubUserUrl("octocat")).toBe("https://github.com/octocat");
    expect(githubUserUrl("bad/path")).toBeUndefined();
    expect(githubRepoUrl("acme/widget")).toBe("https://github.com/acme/widget");
    expect(githubRepoUrl("https://evil.test/x")).toBeUndefined();
    expect(githubRepoUrl("../repo")).toBeUndefined();
    expect(githubRepoUrl("./repo")).toBeUndefined();
    expect(githubRepoUrl("acme/..")).toBeUndefined();
    expect(githubRepoUrl("acme/.")).toBeUndefined();
    expect(githubRepoUrl("-acme/widget")).toBeUndefined();
  });

  it("builds query strings and zero-fills sparse event series", () => {
    expect(githubQueryString({ from: "2026-12-01", to: "2026-12-03", repo: "r1" })).toBe(
      "?repo=r1&from=2026-12-01&to=2026-12-03",
    );
    expect(
      fillEventSeries([{ day: "2026-12-02", n: 4 }], "2026-12-01", "2026-12-03", (r) => r.n),
    ).toEqual([
      { time: "2026-12-01", value: 0 },
      { time: "2026-12-02", value: 4 },
      { time: "2026-12-03", value: 0 },
    ]);
    expect(fillEventSeries([], "2026-12-01", "2026-12-03", () => 1)).toEqual([]);
  });

  it("collects token expiry, sync error, and history copying notices", () => {
    const meta = makeMeta({
      repos: [
        {
          id: "r1",
          name: "acme/widget",
          repo: "acme/widget",
          lastSyncAt: "2026-12-03T12:00:00Z",
          lastError: "rate limited",
          historyCopied: false,
          noTrafficAccess: false,
          tokenWarning: "token expires on 2026-12-08",
        },
      ],
    });
    const notices = githubNotices(meta);
    expect(notices.map((n) => n.kind)).toEqual(["warning", "warning", "info"]);
    expect(notices[0]?.text).toContain("token expires on 2026-12-08");
    expect(notices[1]?.text).toContain("rate limited");
    expect(notices[2]?.text).toContain("Still copying history");
  });
});

describe("overviewMetrics & honesty rules", () => {
  const repos: GithubReposAnswer = {
    meta: makeMeta(),
    repos: [
      {
        repo: "acme/widget",
        connectorId: "r1",
        stars: 1200,
        forks: 85,
        openIssues: 12,
        openPullRequests: 3,
        languages: { TypeScript: 4000, CSS: 1000 },
      },
    ],
    total: { stars: 1200, forks: 85, openIssues: 12, openPullRequests: 3 },
  };

  it("defaults first tile to Stars gained with total in sub and rebuilt note", () => {
    const stars: GithubStarsAnswer = {
      meta: makeMeta(),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          firstSync: "2026-12-02",
          days: [
            { day: "2026-12-01", added: 5, total: 1190, rebuilt: true },
            { day: "2026-12-02", added: 6, total: 1196, rebuilt: false },
            { day: "2026-12-03", added: 4, total: 1200, rebuilt: false },
          ],
        },
      ],
      total: [
        { day: "2026-12-01", added: 5, total: 1190, rebuilt: true },
        { day: "2026-12-02", added: 6, total: 1196, rebuilt: false },
        { day: "2026-12-03", added: 4, total: 1200, rebuilt: false },
      ],
      list: [
        { connectorId: "r1", repo: "acme/widget", login: "octocat", at: "2026-12-03T10:00:00Z" },
      ],
    };
    const forks: GithubForksAnswer = {
      meta: makeMeta(),
      repos: [],
      total: [
        { day: "2026-12-01", added: 0, total: 84, rebuilt: false },
        { day: "2026-12-02", added: 1, total: 85, rebuilt: false },
        { day: "2026-12-03", added: 0, total: 85, rebuilt: false },
      ],
      list: [],
    };
    const traffic: GithubTrafficAnswer = {
      meta: makeMeta(),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          noTrafficAccess: false,
          views: 300,
          clones: 40,
          days: [
            { day: "2026-12-02", views: 120, viewUniques: 80, clones: 15, cloneUniques: 10 },
            { day: "2026-12-03", views: 180, viewUniques: 110, clones: 25, cloneUniques: 18 },
          ],
        },
      ],
      total: {
        views: 300,
        clones: 40,
        days: [
          { day: "2026-12-02", views: 120, clones: 15 },
          { day: "2026-12-03", views: 180, clones: 25 },
        ],
      },
    };

    const metrics = overviewMetrics({ repos, stars, forks, traffic, singleRepo: true });
    expect(metrics.map((m) => m.id)).toEqual(["stars", "forks", "views", "clones"]);
    expect(metrics[0]?.label).toBe("Stars gained");
    expect(metrics[0]?.value).toBe("+15");
    expect(metrics[0]?.sub).toBe("1,200 total");
    expect(metrics[0]?.chartNote).toContain("rebuilt from current stars");
    // Rebuilt days never set fresh: true (single line style)
    expect(metrics[0]?.current.every((p) => !p.fresh)).toBe(true);

    // Single repo includes daily uniques on Views & Clones, and keeps missing days as null (never 0)
    expect(metrics[2]?.value).toBe("300");
    expect(metrics[2]?.current).toEqual([
      { time: "2026-12-01", value: null },
      { time: "2026-12-02", value: 120 },
      { time: "2026-12-03", value: 180 },
    ]);
    expect(metrics[2]?.earlierSeries).toEqual([
      { time: "2026-12-01", value: null },
      { time: "2026-12-02", value: 80 },
      { time: "2026-12-03", value: 110 },
    ]);
    expect(metrics[2]?.earlierLabel).toBe("Unique visitors");
    expect(metrics[2]?.chartNote).toContain("Traffic starts on 2 Dec 2026");

    // Multi-repo NEVER shows uniques as second line
    const multi = overviewMetrics({ repos, stars, forks, traffic, singleRepo: false });
    expect(multi[2]?.earlierSeries).toEqual([]);
    expect(multi[3]?.earlierSeries).toEqual([]);
  });

  it("keeps null star-list gaps and listUnavailable repos honest instead of showing 0", () => {
    const stars: GithubStarsAnswer = {
      meta: makeMeta(),
      repos: [],
      total: [
        { day: "2026-12-01", added: null, total: null, rebuilt: true },
        { day: "2026-12-02", added: 0, total: 1200, rebuilt: false },
      ],
      list: [],
    };
    const metrics = overviewMetrics({ repos, stars, singleRepo: true });
    expect(metrics[0]?.value).toBeNull();
    expect(metrics[0]?.note).toContain("Star list isn't available");
    expect(metrics[0]?.current[0]?.value).toBeNull();

    // Even when all days in range are after firstSync (added: 0 while total rises 100 -> 110),
    // listUnavailable: true keeps Stars gained unknown (null) with no fake 0 line.
    const unavailableAfterSync: GithubStarsAnswer = {
      meta: makeMeta(),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          firstSync: "2026-11-01",
          listUnavailable: true,
          days: [
            { day: "2026-12-01", added: 0, total: 100, rebuilt: false },
            { day: "2026-12-02", added: 0, total: 105, rebuilt: false },
            { day: "2026-12-03", added: 0, total: 110, rebuilt: false },
          ],
        },
      ],
      total: [
        { day: "2026-12-01", added: 0, total: 100, rebuilt: false },
        { day: "2026-12-02", added: 0, total: 105, rebuilt: false },
        { day: "2026-12-03", added: 0, total: 110, rebuilt: false },
      ],
      list: [],
    };
    const m2 = overviewMetrics({ repos, stars: unavailableAfterSync, singleRepo: true });
    expect(m2[0]?.value).toBeNull();
    expect(m2[0]?.current).toEqual([]);
    expect(m2[0]?.note).toContain("daily star gains aren't tracked");
  });

  it("shows unknown (null, never 0) when traffic range precedes all saved traffic", () => {
    const beforeCoverage: GithubTrafficAnswer = {
      meta: makeMeta({ from: "2026-10-01", to: "2026-10-03" }),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          noTrafficAccess: false,
          firstDay: "2026-12-01",
          views: 0,
          clones: 0,
          days: [],
        },
      ],
      total: { views: 0, clones: 0, days: [] },
    };
    const res = reachMetrics({ traffic: beforeCoverage, singleRepo: true });
    expect(res.metrics[0]?.value).toBeNull();
    expect(res.metrics[0]?.note).toContain("Traffic history starts on 1 Dec 2026");
    expect(res.metrics[1]?.value).toBeNull();

    // Once range is on/after firstDay, 0 views is honest.
    const coveredZero: GithubTrafficAnswer = {
      meta: makeMeta({ from: "2026-12-01", to: "2026-12-03" }),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          noTrafficAccess: false,
          firstDay: "2026-11-20",
          views: 0,
          clones: 0,
          days: [],
        },
      ],
      total: { views: 0, clones: 0, days: [] },
    };
    const res2 = reachMetrics({ traffic: coveredZero, singleRepo: true });
    expect(res2.metrics[0]?.value).toBe("0");

    // Combined traffic across staggered history start dates (A starts Dec 1, B starts Dec 3)
    // flags partial coverage on the tile, chart note, and per-day tooltips.
    const staggeredTraffic: GithubTrafficAnswer = {
      meta: makeMeta({
        from: "2026-12-01",
        to: "2026-12-03",
        repos: [
          {
            id: "r1",
            name: "acme/a",
            repo: "acme/a",
            lastSyncAt: "2026-12-03T12:00:00Z",
            lastError: null,
            historyCopied: true,
            noTrafficAccess: false,
            tokenWarning: null,
          },
          {
            id: "r2",
            name: "acme/b",
            repo: "acme/b",
            lastSyncAt: "2026-12-03T12:00:00Z",
            lastError: null,
            historyCopied: true,
            noTrafficAccess: false,
            tokenWarning: null,
          },
        ],
      }),
      repos: [
        {
          repo: "acme/a",
          connectorId: "r1",
          noTrafficAccess: false,
          firstDay: "2026-12-01",
          views: 25,
          clones: 3,
          days: [
            { day: "2026-12-01", views: 10, viewUniques: 5, clones: 1, cloneUniques: 1 },
            { day: "2026-12-02", views: 10, viewUniques: 5, clones: 1, cloneUniques: 1 },
            { day: "2026-12-03", views: 5, viewUniques: 3, clones: 1, cloneUniques: 1 },
          ],
        },
        {
          repo: "acme/b",
          connectorId: "r2",
          noTrafficAccess: false,
          firstDay: "2026-12-03",
          views: 10,
          clones: 2,
          days: [{ day: "2026-12-03", views: 10, viewUniques: 6, clones: 2, cloneUniques: 1 }],
        },
      ],
      total: {
        views: 35,
        clones: 5,
        days: [
          { day: "2026-12-01", views: 10, clones: 1 },
          { day: "2026-12-02", views: 10, clones: 1 },
          { day: "2026-12-03", views: 15, clones: 3 },
        ],
      },
    };
    const staggered = reachMetrics({ traffic: staggeredTraffic, singleRepo: false });
    expect(staggered.metrics[0]?.value).toBe("35");
    expect(staggered.metrics[0]?.sub).toBe("1 of 2 full range");
    expect(staggered.metrics[0]?.chartNote).toContain(
      "all repos in view are covered from 3 Dec 2026",
    );
    expect(staggered.metrics[0]?.current[0]?.note).toContain("1 of 2 repos");
    expect(staggered.metrics[0]?.current[2]?.note).toBeUndefined();
  });

  it("preserves null before firstMeasuredDay on daily release downloads", () => {
    const releases: GithubReleasesAnswer = {
      meta: makeMeta({ from: "2026-12-01", to: "2026-12-03" }),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          downloads: 500,
          firstMeasuredDay: "2026-12-02",
          releases: [
            {
              tag: "v1.0.0",
              name: "v1.0.0",
              prerelease: false,
              draft: false,
              publishedAt: "2026-11-01T00:00:00Z",
              downloads: 500,
              files: [],
            },
          ],
          days: [{ day: "2026-12-02", downloads: 12 }],
        },
      ],
      total: {
        downloads: 500,
        firstMeasuredDay: "2026-12-02",
        days: [{ day: "2026-12-02", downloads: 12 }],
      },
    };
    const res = reachMetrics({ releases, singleRepo: true });
    expect(res.metrics[2]?.value).toBe("12");
    expect(res.metrics[2]?.current).toEqual([
      { time: "2026-12-01", value: null },
      { time: "2026-12-02", value: 12 },
      { time: "2026-12-03", value: 0 },
    ]);

    // When asked range ends before firstMeasuredDay, Downloads in range is null (not 0).
    const earlier = reachMetrics({
      releases: {
        ...releases,
        meta: makeMeta({ from: "2026-11-01", to: "2026-11-10" }),
        total: { downloads: 500, firstMeasuredDay: "2026-12-02", days: [] },
      },
      singleRepo: true,
    });
    expect(earlier.metrics[2]?.value).toBeNull();
    expect(earlier.metrics[2]?.current).toEqual([]);
    expect(earlier.metrics[2]?.note).toContain("Daily download tracking starts on 2 Dec 2026");

    // Combined downloads where repo A is measured (12) and repo B only has its first snapshot
    // (firstMeasuredDay: null) clearly notes partial repo coverage on tile & chart.
    const partialMeasured = reachMetrics({
      releases: {
        meta: makeMeta({ from: "2026-12-01", to: "2026-12-03" }),
        repos: [
          {
            repo: "acme/a",
            connectorId: "r1",
            downloads: 500,
            firstMeasuredDay: "2026-12-01",
            releases: [],
            days: [{ day: "2026-12-02", downloads: 12 }],
          },
          {
            repo: "acme/b",
            connectorId: "r2",
            downloads: 300,
            firstMeasuredDay: null,
            releases: [],
            days: [],
          },
        ],
        total: {
          downloads: 800,
          firstMeasuredDay: "2026-12-01",
          days: [{ day: "2026-12-02", downloads: 12 }],
        },
      },
      singleRepo: false,
    });
    expect(partialMeasured.metrics[2]?.value).toBe("12");
    expect(partialMeasured.metrics[2]?.sub).toBe("1 of 2 repos");
    expect(partialMeasured.metrics[2]?.chartNote).toContain("Includes 1 of 2 repos");
  });

  it("shows null (never 0) when all repos lack traffic access, and annotates partial access", () => {
    const noAccessTraffic: GithubTrafficAnswer = {
      meta: makeMeta({
        repos: [
          {
            id: "r1",
            name: "acme/widget",
            repo: "acme/widget",
            lastSyncAt: "2026-12-03T12:00:00Z",
            lastError: null,
            historyCopied: true,
            noTrafficAccess: true,
            tokenWarning: null,
          },
        ],
      }),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          noTrafficAccess: true,
          views: 0,
          clones: 0,
          days: [],
        },
      ],
      total: { views: 0, clones: 0, days: [] },
    };

    const res = reachMetrics({ traffic: noAccessTraffic, singleRepo: false });
    expect(res.allNoTrafficAccess).toBe(true);
    expect(res.metrics[0]?.value).toBeNull();
    expect(res.metrics[0]?.note).toContain("write access");
    expect(res.metrics[1]?.value).toBeNull();

    // Partial access (1 of 2 repos)
    const partialTraffic: GithubTrafficAnswer = {
      meta: makeMeta({
        repos: [
          {
            id: "r1",
            name: "acme/widget",
            repo: "acme/widget",
            lastSyncAt: "2026-12-03T12:00:00Z",
            lastError: null,
            historyCopied: true,
            noTrafficAccess: false,
            tokenWarning: null,
          },
          {
            id: "r2",
            name: "acme/cli",
            repo: "acme/cli",
            lastSyncAt: "2026-12-03T12:00:00Z",
            lastError: null,
            historyCopied: true,
            noTrafficAccess: true,
            tokenWarning: null,
          },
        ],
      }),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          noTrafficAccess: false,
          views: 50,
          clones: 5,
          days: [{ day: "2026-12-03", views: 50, viewUniques: 30, clones: 5, cloneUniques: 4 }],
        },
        {
          repo: "acme/cli",
          connectorId: "r2",
          noTrafficAccess: true,
          views: 0,
          clones: 0,
          days: [],
        },
      ],
      total: { views: 50, clones: 5, days: [{ day: "2026-12-03", views: 50, clones: 5 }] },
    };
    const partial = reachMetrics({ traffic: partialTraffic, singleRepo: false });
    expect(partial.allNoTrafficAccess).toBe(false);
    expect(partial.metrics[0]?.value).toBe("50");
    expect(partial.metrics[0]?.sub).toBe("1 of 2 repos");
  });
});

describe("languageParts, repos table, releases, popular, activity & actions", () => {
  it("aggregates top 5 languages plus Other", () => {
    const parts = languageParts([
      {
        repo: "acme/a",
        connectorId: "r1",
        languages: { TypeScript: 500, CSS: 200, Rust: 150, Go: 100, Shell: 40, HTML: 10 },
      },
      {
        repo: "acme/b",
        connectorId: "r2",
        languages: { TypeScript: 500, Python: 50 },
      },
    ]);
    expect(parts.map((p) => p.label)).toEqual([
      "TypeScript",
      "CSS",
      "Rust",
      "Go",
      "Python",
      "Other",
    ]);
    expect(parts[0]?.count).toBe(1000);
    expect(parts[5]?.sub).toBe("2 more");
    expect(parts[5]?.count).toBe(50);
  });

  it("maps repos table rows with null views when repo lacks traffic access", () => {
    const rows = repoTableRows(
      {
        meta: makeMeta(),
        repos: [
          {
            repo: "acme/widget",
            connectorId: "r1",
            stars: 40,
            forks: 5,
            openIssues: 2,
            openPullRequests: 1,
          },
        ],
        total: { stars: 40, forks: 5, openIssues: 2, openPullRequests: 1 },
      },
      {
        meta: makeMeta(),
        repos: [
          {
            repo: "acme/widget",
            connectorId: "r1",
            noTrafficAccess: true,
            views: 0,
            clones: 0,
            days: [],
          },
        ],
        total: { views: 0, clones: 0, days: [] },
      },
      "oss",
    );
    expect(rows[0]?.href).toBe("/p/oss/connectors/r1");
    expect(rows[0]?.values?.views).toBeNull();
  });

  it("handles recent growth, releases, and single-repo popular lists", () => {
    const stars: GithubStarsAnswer = {
      meta: makeMeta(),
      repos: [],
      total: [],
      list: [
        { connectorId: "r1", repo: "acme/widget", login: "alice", at: "2026-12-03T10:00:00Z" },
      ],
    };
    expect(recentStarRows(stars, true)[0]?.name).toBe("alice · acme/widget");
    const forks: GithubForksAnswer = {
      meta: makeMeta(),
      repos: [],
      total: [],
      list: [
        {
          connectorId: "r1",
          repo: "acme/widget",
          fork: "bob/widget",
          login: "bob",
          at: "2026-12-03T10:00:00Z",
        },
      ],
    };
    expect(recentForkRows(forks, false)[0]?.href).toBe("https://github.com/bob/widget");

    const releases: GithubReleasesAnswer = {
      meta: makeMeta(),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          downloads: 500,
          releases: [
            {
              tag: "v1.0.0",
              name: "v1.0.0",
              prerelease: false,
              draft: false,
              publishedAt: "2026-11-01T00:00:00Z",
              downloads: 200,
              files: [],
            },
            {
              tag: "v1.1.0",
              name: "v1.1.0",
              prerelease: false,
              draft: false,
              publishedAt: "2026-12-01T00:00:00Z",
              downloads: 300,
              files: [],
            },
          ],
          days: [{ day: "2026-12-02", downloads: 12 }],
        },
      ],
      total: { downloads: 500, days: [{ day: "2026-12-02", downloads: 12 }] },
    };
    expect(flatReleases(releases).map((r) => r.tag)).toEqual(["v1.1.0", "v1.0.0"]);

    const popularRepo: GithubPopularRepo = {
      repo: "acme/widget",
      connectorId: "r1",
      noTrafficAccess: false,
      snapshotDay: "2026-12-03",
      referrers: [{ referrer: "github.com", count: 80, uniques: 40 }],
      pages: [{ path: "/acme/widget", title: "acme/widget", count: 120, uniques: 60 }],
    };
    expect(popularReferrerRows(popularRepo)[0]?.values?.uniques).toBe(40);
    expect(popularPageRows(popularRepo)[0]?.values?.uniques).toBe(60);
    expect(popularReferrerRows({ ...popularRepo, noTrafficAccess: true })).toEqual([]);
  });

  it("handles Activity metrics, null commit authors, and all-history contributors", () => {
    const commits: GithubCommitsAnswer = {
      meta: makeMeta(),
      repos: [],
      total: {
        commits: 7,
        days: [{ day: "2026-12-02", commits: 7 }],
        authors: [
          { author: "alice", commits: 5 },
          { author: null, commits: 2 },
        ],
      },
    };
    const issues: GithubIssuesAnswer = {
      meta: makeMeta(),
      repos: [],
      total: {
        openIssues: 9,
        openPullRequests: 4,
        days: [
          {
            day: "2026-12-02",
            issuesOpened: 3,
            issuesClosed: 2,
            pullRequestsOpened: 2,
            pullRequestsMerged: 1,
          },
        ],
      },
      items: [],
    };
    const discussions: GithubDiscussionsAnswer = {
      meta: makeMeta(),
      repos: [],
      total: { opened: 1, days: [{ day: "2026-12-03", opened: 1 }] },
      items: [],
    };
    const codeFrequency: GithubCodeFrequencyAnswer = {
      meta: makeMeta({ from: "2026-11-29", to: "2026-12-06" }),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          status: "ok",
          additions: 240,
          deletions: 60,
          weeks: [
            { week: "2026-11-29", additions: 140, deletions: 40 },
            { week: "2026-12-06", additions: 100, deletions: 20 },
          ],
        },
      ],
      total: {
        additions: 240,
        deletions: 60,
        weeks: [
          { week: "2026-11-29", additions: 140, deletions: 40 },
          { week: "2026-12-06", additions: 100, deletions: 20 },
        ],
      },
    };
    const m = activityMetrics({ commits, codeFrequency, issues, discussions, today: "2026-12-08" });
    expect(m.map((x) => x.value)).toEqual(["7", "+240", "3", "2", "1"]);
    expect(m[1]?.sub).toBe("−60 removed");
    expect(m[1]?.step).toBe("week");
    expect(m[1]?.current).toEqual([
      { time: "2026-11-29", value: 140 },
      { time: "2026-12-06", value: 100, fresh: true },
    ]);
    expect(m[1]?.earlierSeries).toEqual([
      { time: "2026-11-29", value: 40 },
      { time: "2026-12-06", value: 20, fresh: true },
    ]);
    expect(m[2]?.sub).toBe("9 open");
    expect(m[2]?.earlierLabel).toBe("Closed");
    expect(m[3]?.earlierLabel).toBe("Merged");
    expect(commitAuthorRows(commits)[1]).toMatchObject({
      name: "(no GitHub login)",
      value: 2,
      href: undefined,
    });
    expect(
      contributorRows({ meta: makeMeta(), repos: [], total: [{ login: "alice", commits: 99 }] })[0]
        ?.href,
    ).toBe("https://github.com/alice");

    // Code frequency honest states: sub-week (no Sunday), unavailable (>10k commits), computing, partial.
    const baseCfRepo = codeFrequency.repos[0] ?? {
      repo: "acme/widget",
      connectorId: "r1",
      status: "ok" as const,
      additions: 240,
      deletions: 60,
      weeks: [],
    };
    const subWeek = activityMetrics({
      codeFrequency: {
        ...codeFrequency,
        meta: makeMeta({ from: "2026-12-01", to: "2026-12-04" }),
        repos: [{ ...baseCfRepo, additions: null, deletions: null, weeks: [] }],
        total: { additions: null, deletions: null, weeks: [] },
      },
    });
    expect(subWeek[1]?.value).toBeNull();
    expect(subWeek[1]?.chartNote).toMatch(/Sunday/);

    const unavailable = activityMetrics({
      codeFrequency: {
        ...codeFrequency,
        repos: [
          {
            ...baseCfRepo,
            status: "unavailable",
            additions: null,
            deletions: null,
            weeks: [],
          },
        ],
        total: { additions: null, deletions: null, weeks: [] },
      },
    });
    expect(unavailable[1]?.value).toBeNull();
    expect(unavailable[1]?.chartNote).toMatch(/10,000 commits/);

    const partial = activityMetrics({
      codeFrequency: {
        ...codeFrequency,
        repos: [
          baseCfRepo,
          {
            repo: "acme/huge",
            connectorId: "r2",
            status: "unavailable",
            additions: null,
            deletions: null,
            weeks: [],
          },
        ],
      },
    });
    expect(partial[1]?.sub).toBe("1 of 2 repos");
    expect(partial[1]?.chartNote).toMatch(/Includes 1 of 2 repos/);

    // Stale saved weeks (repo later returned 422 or 202) always warn plainly.
    const staleSingle = activityMetrics({
      codeFrequency: {
        ...codeFrequency,
        repos: [{ ...baseCfRepo, status: "unavailable", stale: true }],
        total: { ...codeFrequency.total, stale: true },
      },
    });
    expect(staleSingle[1]?.value).toBe("+240");
    expect(staleSingle[1]?.sub).toBe("stale · >10k commits");
    expect(staleSingle[1]?.chartNote).toMatch(/earlier saved weeks.*10,000 commits/);

    const staleComputingMulti = activityMetrics({
      codeFrequency: {
        ...codeFrequency,
        repos: [
          baseCfRepo,
          { ...baseCfRepo, repo: "acme/two", connectorId: "r2", status: "computing", stale: true },
        ],
        total: { ...codeFrequency.total, stale: true },
      },
    });
    expect(staleComputingMulti[1]?.sub).toBe("stale · computing");
    expect(staleComputingMulti[1]?.chartNote).toMatch(/1 repo shows earlier saved weeks/);

    // Issue rows carry comments and reactions cleanly.
    const row = issueRow(
      {
        connectorId: "r1",
        repo: "acme/widget",
        number: 12,
        isPullRequest: false,
        title: "Popular bug",
        state: "open",
        stateReason: null,
        author: "alice",
        labels: ["bug"],
        createdAt: "2026-12-01T10:00:00Z",
        closedAt: null,
        mergedAt: null,
        comments: 5,
        reactions: 12,
      },
      "acme/widget",
      "2026",
    );
    expect(row.comments).toBe(5);
    expect(row.reactions).toBe(12);
  });

  it("computes Actions totals, exact finished-run duration, outcomes, and closed discussion labels", () => {
    const runs: GithubRunsAnswer = {
      meta: makeMeta(),
      repos: [
        {
          repo: "acme/widget",
          connectorId: "r1",
          workflows: [
            // 1 finished @ 10s + 99 running = 100 runs; second workflow 1 finished @ 100s => exact avg 55s (not 11s!)
            { workflow: "CI", runs: 100, success: 1, failure: 0, cancelled: 0, seconds: 10 },
            { workflow: null, runs: 1, success: 1, failure: 0, cancelled: 0, seconds: 100 },
          ],
          days: [{ day: "2026-12-02", runs: 101, failure: 0 }],
        },
      ],
      total: {
        runs: 101,
        failure: 0,
        finishedRuns: 2,
        seconds: 55,
        days: [{ day: "2026-12-02", runs: 101, failure: 0 }],
      },
    };
    const m = actionsMetrics(runs);
    expect(m.map((x) => x.value)).toEqual(["101", "2.0%", "0", "55s"]);
    // Pass rate & Avg duration do NOT fabricate daily curves
    expect(m[1]?.current).toEqual([]);
    expect(m[3]?.current).toEqual([]);
    const parts = runOutcomeParts(runs);
    expect(parts.map((p) => [p.id, p.count])).toEqual([
      ["success", 2],
      ["failure", 0],
      ["cancelled", 0],
      ["other", 99],
    ]);
    const wf = workflowRows(runs, true);
    expect(wf[0]?.name).toBe("CI · acme/widget");
    expect(wf[1]?.name).toBe("(unnamed workflow) · acme/widget");

    // Without total.seconds across multiple workflows, never fall back to run-weighted average.
    const noTotalSeconds: GithubRunsAnswer = {
      ...runs,
      total: { runs: 101, failure: 0, days: runs.total.days },
    };
    expect(actionsMetrics(noTotalSeconds)[3]?.value).toBeNull();

    // Closed discussions without closedAt keep Closed status but label createdAt as Opened.
    const closedDisc = discussionRow(
      {
        connectorId: "r1",
        repo: "acme/widget",
        number: 7,
        title: "Old thread",
        category: "General",
        author: "alice",
        createdAt: "2026-01-01T10:00:00Z",
        answeredAt: null,
        closed: true,
      },
      "acme/widget",
      "2026",
    );
    expect(closedDisc.status).toBe("Closed");
    expect(closedDisc.when).toBe("Opened 1 Jan");
  });

  it("formats GitHub Repo dropdown option labels safely", () => {
    expect(githubRepoOptionLabel("widget", "acme/widget")).toBe("widget");
    expect(githubRepoOptionLabel("  widget  ", "acme/widget")).toBe("widget");
    expect(githubRepoOptionLabel("   ", "acme/widget")).toBe("acme/widget");
    expect(githubRepoOptionLabel("All repos", "acme/widget")).toBe("All repos (acme/widget)");
    expect(githubRepoOptionLabel("all repos", "acme/widget")).toBe("all repos (acme/widget)");
  });
});
