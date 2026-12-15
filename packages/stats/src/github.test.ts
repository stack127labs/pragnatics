import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  schema,
  setTrafficAccess,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  githubCodeFrequency,
  githubCommits,
  githubContributors,
  githubIssues,
  githubNumbers,
  githubPopular,
  githubReleases,
  githubRepos,
  githubRuns,
  githubStars,
  githubTraffic,
} from "./github.ts";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("GitHub answers", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId = "";
  let a: { connectorId: string };
  let b: { connectorId: string };
  const t = (iso: string) => new Date(iso);

  beforeAll(async () => {
    conn = createDb(url as string, { max: 2 });
    db = conn.db;
    await resetDatabase(db);
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Labs", type: "github" })
      .returning();
    projectId = project?.id as string;
    const repo = async (name: string) => {
      const c = await addTestConnector(db, projectId, {
        type: "github",
        name,
        config: { repo: `labs/${name}`, repoId: 1 },
      });
      return { connectorId: c.id };
    };
    a = await repo("one");
    b = await repo("two");
    // This project's own token can read both repos' traffic.
    await setTrafficAccess(db, a.connectorId, projectId, true);
    await setTrafficAccess(db, b.connectorId, projectId, true);

    // Repo one: first synced on 11-20 with 3 stars; one more star on 11-21.
    const snap = (
      ref: typeof a,
      day: string,
      stars: number,
      extra?: { repoCreatedAt?: Date; license?: string },
    ) => ({
      ...ref,
      day,
      fullName: "x",
      stars,
      forks: 1,
      watchers: 2,
      size: 10,
      defaultBranch: "main",
      archived: false,
      hasDiscussions: false,
      ...extra,
    });
    await db
      .insert(schema.githubRepoDaily)
      .values([
        snap(a, "2026-11-20", 3),
        snap(a, "2026-11-21", 4, { repoCreatedAt: t("2026-05-16T12:37:28Z"), license: "MIT" }),
        snap(b, "2026-11-20", 10),
      ]);
    await db.insert(schema.githubStars).values([
      { ...a, login: "p1", starredAt: t("2026-11-18T10:00:00Z") },
      { ...a, login: "p2", starredAt: t("2026-11-19T10:00:00Z") },
      { ...a, login: "p3", starredAt: t("2026-11-20T10:00:00Z") },
      { ...a, login: "p4", starredAt: t("2026-11-21T10:00:00Z") },
    ]);
    // Same people visit both repos: uniques must never be added across repos.
    await db.insert(schema.githubTraffic).values([
      { ...a, day: "2026-11-20", views: 10, viewUniques: 3, clones: 2, cloneUniques: 1 },
      { ...b, day: "2026-11-20", views: 5, viewUniques: 3, clones: 1, cloneUniques: 1 },
    ]);
    await db.insert(schema.githubPopular).values([
      { ...a, kind: "referrer", day: "2026-11-19", item: "old.com", count: 9, uniques: 9 },
      { ...a, kind: "referrer", day: "2026-11-21", item: "github.com", count: 4, uniques: 2 },
      {
        ...a,
        kind: "path",
        day: "2026-11-21",
        item: "/labs/one",
        title: "Overview",
        count: 6,
        uniques: 3,
      },
    ]);
    await db.insert(schema.githubReleases).values({
      ...a,
      releaseId: 5,
      tag: "v1",
      draft: false,
      prerelease: false,
      createdAt: t("2026-11-01T00:00:00Z"),
      publishedAt: t("2026-11-01T00:00:00Z"),
    });
    await db.insert(schema.githubReleaseAssets).values([
      {
        ...a,
        assetId: 9,
        day: "2026-11-20",
        releaseId: 5,
        name: "app.zip",
        size: 1,
        downloads: 40,
      },
      {
        ...a,
        assetId: 9,
        day: "2026-11-21",
        releaseId: 5,
        name: "app.zip",
        size: 1,
        downloads: 47,
      },
    ]);
    await db.insert(schema.githubCommits).values([
      { ...a, sha: "a1", committedAt: t("2026-11-20T01:00:00Z"), author: "dev" },
      { ...b, sha: "b1", committedAt: t("2026-11-20T02:00:00Z"), author: "dev" },
      { ...b, sha: "b2", committedAt: t("2026-11-21T02:00:00Z"), author: null },
    ]);
    const issue = (
      ref: typeof a,
      number: number,
      pr: boolean,
      state: string,
      extra?: { comments?: number; reactions?: number },
    ) => ({
      ...ref,
      number,
      isPullRequest: pr,
      title: `#${number}`,
      state,
      createdAt: t("2026-11-20T00:00:00Z"),
      updatedAt: t("2026-11-21T00:00:00Z"),
      closedAt: state === "closed" ? t("2026-11-21T00:00:00Z") : null,
      mergedAt: pr && state === "closed" ? t("2026-11-21T00:00:00Z") : null,
      ...extra,
    });
    await db
      .insert(schema.githubIssues)
      .values([
        issue(a, 1, false, "open", { comments: 4, reactions: 7 }),
        issue(a, 2, true, "closed", { comments: 1, reactions: 0 }),
        issue(b, 1, true, "open"),
      ]);
    await db.insert(schema.githubContributors).values([
      { ...a, login: "dev", day: "2026-11-20", commits: 5 },
      { ...b, login: "dev", day: "2026-11-20", commits: 2 },
      { ...b, login: "left", day: "2026-11-20", commits: 1 },
      { ...b, login: "left", day: "2026-11-21", commits: 1, gone: true },
    ]);
    await db.insert(schema.githubRuns).values({
      ...a,
      runId: 1,
      workflowId: 1,
      workflow: "CI",
      status: "completed",
      conclusion: "failure",
      createdAt: t("2026-11-20T00:00:00Z"),
      startedAt: t("2026-11-20T00:00:00Z"),
      updatedAt: t("2026-11-20T00:01:30Z"),
    });
  });

  afterAll(async () => {
    await conn?.close();
  });

  const range = { from: "2026-11-17", to: "2026-11-21" };

  it("lists repos with their newest numbers, and counts open issues from Pragnatics' copy", async () => {
    const answer = await githubRepos(db, { projectId });
    expect(answer.meta.repos.map((r) => r.repo)).toEqual(["labs/one", "labs/two"]);
    expect(answer.repos[0]).toMatchObject({ stars: 4, openIssues: 1, openPullRequests: 0 });
    expect(answer.total).toEqual({ stars: 14, forks: 2, openIssues: 1, openPullRequests: 1 });
    const one = await githubRepos(db, { projectId, repo: "LABS/TWO" });
    expect(one.repos).toHaveLength(1);
    await expect(githubRepos(db, { projectId, repo: "labs/none" })).rejects.toThrow(/No repo/);
  });

  it("carries the daily snapshot forward, null before the first sync", async () => {
    const answer = await githubNumbers(db, { projectId, ...range });
    const one = answer.repos[0]?.rows ?? [];
    expect(one.map((r) => r.stars)).toEqual([null, null, null, 3, 4]);
    expect(answer.total.at(-1)).toEqual({ day: "2026-11-21", stars: 14, forks: 2 });
  });

  it("marks the star curve before the first sync as rebuilt", async () => {
    const answer = await githubStars(db, { projectId, ...range, repo: "labs/one" });
    expect(answer.repos[0]?.days).toEqual([
      { day: "2026-11-17", added: 0, total: 0, rebuilt: true },
      { day: "2026-11-18", added: 1, total: 1, rebuilt: true },
      { day: "2026-11-19", added: 1, total: 2, rebuilt: true },
      { day: "2026-11-20", added: 1, total: 3, rebuilt: false },
      { day: "2026-11-21", added: 1, total: 4, rebuilt: false },
    ]);
    expect(answer.list[0]).toMatchObject({ login: "p4", repo: "labs/one" });
  });

  it("leaves days before the first sync unknown when a repo has no star list", async () => {
    // labs/two has a star count (10) but GitHub refused its list.
    const answer = await githubStars(db, { projectId, ...range });
    expect(answer.repos[0]?.listUnavailable).toBe(false);
    expect(answer.repos[1]?.listUnavailable).toBe(true);
    expect(answer.repos[1]?.days.slice(2, 4)).toEqual([
      { day: "2026-11-19", added: null, total: null, rebuilt: true },
      { day: "2026-11-20", added: 0, total: 10, rebuilt: false },
    ]);
    expect(answer.total[2]).toMatchObject({ added: null, total: null });
    expect(answer.total[3]).toMatchObject({ total: 13 });
  });

  it("adds views and clones across repos but never unique visitors", async () => {
    const answer = await githubTraffic(db, { projectId, ...range });
    expect(answer.total).toEqual({
      views: 15,
      clones: 3,
      days: [{ day: "2026-11-20", views: 15, clones: 3 }],
    });
    expect(JSON.stringify(answer.total)).not.toMatch(/niques/);
    expect(answer.repos[0]?.firstDay).toBe("2026-11-20");
    expect(answer.repos[0]?.days[0]).toMatchObject({ viewUniques: 3 });
    // Even for an earlier range, firstDay still reveals when traffic history starts.
    const earlier = await githubTraffic(db, { projectId, from: "2026-10-01", to: "2026-10-10" });
    expect(earlier.repos[0]?.firstDay).toBe("2026-11-20");
    expect(earlier.total.days).toEqual([]);
  });

  it("gives the newest top 10 lists with per-kind snapshot dates, never added up", async () => {
    // Give pages a newer snapshot than referrers on labs/two to confirm separate dates.
    await db.insert(schema.githubPopular).values([
      { ...b, kind: "referrer", day: "2026-11-19", item: "blog.example", count: 3, uniques: 2 },
      {
        ...b,
        kind: "path",
        day: "2026-11-21",
        item: "/labs/two",
        title: "Two",
        count: 5,
        uniques: 3,
      },
    ]);
    try {
      const answer = await githubPopular(db, { projectId });
      expect(answer.repos[0]).toMatchObject({
        snapshotDay: "2026-11-21",
        referrersSnapshotDay: "2026-11-21",
        pagesSnapshotDay: "2026-11-21",
        referrers: [{ referrer: "github.com", count: 4, uniques: 2 }],
        pages: [{ path: "/labs/one", title: "Overview", count: 6, uniques: 3 }],
      });
      expect(answer.repos[1]).toMatchObject({
        referrersSnapshotDay: "2026-11-19",
        pagesSnapshotDay: "2026-11-21",
      });
      expect(answer).not.toHaveProperty("total");
    } finally {
      await db
        .delete(schema.githubPopular)
        .where(eq(schema.githubPopular.connectorId, b.connectorId));
    }
  });

  it("counts downloads per day from snapshot growth and reports firstMeasuredDay", async () => {
    const answer = await githubReleases(db, { projectId, ...range });
    expect(answer.repos[0]?.releases[0]).toMatchObject({ tag: "v1", downloads: 47 });
    expect(answer.repos[0]?.days).toEqual([{ day: "2026-11-21", downloads: 7 }]);
    expect(answer.repos[0]?.firstMeasuredDay).toBe("2026-11-21");
    expect(answer.total.firstMeasuredDay).toBe("2026-11-21");
    expect(answer.total.downloads).toBe(47);
  });

  it("counts total downloads over every release, whatever the limit", async () => {
    // A newer release on repo two with 100 downloads; limit 1 lists only that one.
    await db.insert(schema.githubReleases).values({
      ...b,
      releaseId: 6,
      tag: "v2",
      draft: false,
      prerelease: false,
      createdAt: t("2026-11-10T00:00:00Z"),
      publishedAt: t("2026-11-10T00:00:00Z"),
    });
    await db.insert(schema.githubReleaseAssets).values({
      ...b,
      assetId: 10,
      day: "2026-11-21",
      releaseId: 6,
      name: "app2.zip",
      size: 1,
      downloads: 100,
    });
    try {
      const answer = await githubReleases(db, { projectId, ...range, limit: 1 });
      expect(answer.repos.flatMap((r) => r.releases)).toHaveLength(1);
      expect(answer.repos.map((r) => r.downloads)).toEqual([47, 100]);
      expect(answer.total.downloads).toBe(147);
    } finally {
      await db
        .delete(schema.githubReleaseAssets)
        .where(eq(schema.githubReleaseAssets.connectorId, b.connectorId));
      await db
        .delete(schema.githubReleases)
        .where(eq(schema.githubReleases.connectorId, b.connectorId));
    }
  });

  it("counts commits, issues, contributors and runs per repo and in total", async () => {
    const commits = await githubCommits(db, { projectId, ...range });
    expect(commits.total.commits).toBe(3);
    expect(commits.total.authors).toEqual([
      { author: "dev", commits: 2 },
      { author: null, commits: 1 },
    ]);
    const issues = await githubIssues(db, { projectId, ...range });
    expect(issues.total).toMatchObject({ openIssues: 1, openPullRequests: 1 });
    expect(issues.totalItems).toBe(3);
    const onlyIssues = await githubIssues(db, { projectId, ...range, kind: "issue", limit: 1 });
    expect(onlyIssues.totalItems).toBe(1);
    expect(onlyIssues.items.every((i) => !i.isPullRequest)).toBe(true);
    const onlyPrs = await githubIssues(db, { projectId, ...range, kind: "pr", limit: 1 });
    expect(onlyPrs.totalItems).toBe(2);
    expect(onlyPrs.items).toHaveLength(1);
    expect(onlyPrs.items.every((i) => i.isPullRequest)).toBe(true);
    expect(issues.total.days).toContainEqual({
      day: "2026-11-21",
      issuesOpened: 0,
      issuesClosed: 0,
      pullRequestsOpened: 0,
      pullRequestsMerged: 1,
    });
    const people = await githubContributors(db, { projectId });
    expect(people.total).toEqual([{ login: "dev", commits: 7 }]);
    const runs = await githubRuns(db, { projectId, ...range });
    expect(runs.repos[0]?.workflows).toEqual([
      { workflow: "CI", runs: 1, success: 0, failure: 1, cancelled: 0, seconds: 90 },
    ]);
    expect(runs.total).toMatchObject({ finishedRuns: 1, seconds: 90 });
  });

  it("preserves star-list refusal across later partial syncs until a star read succeeds", async () => {
    // labs/one already has saved stars; simulate switching to a token that gets refused,
    // followed by a partial sync that never reads stars.
    await db.insert(schema.syncRuns).values([
      {
        connectorId: a.connectorId,
        trigger: "schedule",
        status: "success",
        startedAt: t("2026-11-21T01:00:00Z"),
        finishedAt: t("2026-11-21T01:05:00Z"),
        stats: { github: { noStarList: true } },
      },
      {
        connectorId: a.connectorId,
        trigger: "schedule",
        status: "partial",
        startedAt: t("2026-11-21T02:00:00Z"),
        finishedAt: t("2026-11-21T02:02:00Z"),
        stats: { github: { pages: 1 } },
      },
    ]);
    try {
      const refused = await githubStars(db, { projectId, repo: "labs/one", ...range });
      expect(refused.repos[0]?.listUnavailable).toBe(true);

      // Once a later sync reads stars successfully and records noStarList: false, access is restored.
      await db.insert(schema.syncRuns).values({
        connectorId: a.connectorId,
        trigger: "schedule",
        status: "success",
        startedAt: t("2026-11-21T03:00:00Z"),
        finishedAt: t("2026-11-21T03:05:00Z"),
        stats: { github: { noStarList: false } },
      });
      const restored = await githubStars(db, { projectId, repo: "labs/one", ...range });
      expect(restored.repos[0]?.listUnavailable).toBe(false);
    } finally {
      await db.delete(schema.syncRuns).where(eq(schema.syncRuns.connectorId, a.connectorId));
    }
  });

  it("marks unchanged release downloads as measured once a later UTC day completes a release check", async () => {
    await db.insert(schema.githubReleases).values({
      ...b,
      releaseId: 7,
      tag: "v3",
      draft: false,
      prerelease: false,
      createdAt: t("2026-11-18T00:00:00Z"),
      publishedAt: t("2026-11-18T00:00:00Z"),
    });
    await db.insert(schema.githubReleaseAssets).values({
      ...b,
      assetId: 11,
      day: "2026-11-19",
      releaseId: 7,
      name: "quiet.zip",
      size: 10,
      downloads: 50,
    });
    try {
      // Before any release check on a later UTC day, firstMeasuredDay is null — even after a
      // list-only successful sync that never checked releases.
      await db.insert(schema.syncRuns).values({
        connectorId: b.connectorId,
        trigger: "schedule",
        status: "success",
        startedAt: t("2026-11-20T01:00:00Z"),
        finishedAt: t("2026-11-20T01:02:00Z"),
        stats: { github: { pages: 1 } },
      });
      const before = await githubReleases(db, { projectId, repo: "labs/two", ...range });
      expect(before.repos[0]?.firstMeasuredDay).toBeNull();

      // A full release check completes on 2026-11-21 (skipping 2026-11-20): firstMeasuredDay is
      // 2026-11-21, never backdated to unchecked 2026-11-20.
      await db.insert(schema.syncRuns).values({
        connectorId: b.connectorId,
        trigger: "schedule",
        status: "partial",
        startedAt: t("2026-11-21T01:00:00Z"),
        finishedAt: t("2026-11-21T01:02:00Z"),
        stats: { github: { releasesCheckedDay: "2026-11-21" } },
      });
      const after = await githubReleases(db, { projectId, repo: "labs/two", ...range });
      expect(after.repos[0]?.firstMeasuredDay).toBe("2026-11-21");
    } finally {
      await db.delete(schema.syncRuns).where(eq(schema.syncRuns.connectorId, b.connectorId));
      await db
        .delete(schema.githubReleaseAssets)
        .where(eq(schema.githubReleaseAssets.connectorId, b.connectorId));
      await db
        .delete(schema.githubReleases)
        .where(eq(schema.githubReleases.connectorId, b.connectorId));
    }
  });

  it("averages finished Actions runs across workflows without weighting by unfinished runs", async () => {
    // Workflow A: 1 finished @ 10s + 3 in_progress; Workflow B: 1 finished @ 100s => exact avg 55s (not 28s).
    await db.insert(schema.githubRuns).values([
      {
        ...b,
        runId: 101,
        workflowId: 10,
        workflow: "Fast",
        status: "completed",
        conclusion: "success",
        createdAt: t("2026-11-20T01:00:00Z"),
        startedAt: t("2026-11-20T01:00:00Z"),
        updatedAt: t("2026-11-20T01:00:10Z"),
      },
      {
        ...b,
        runId: 102,
        workflowId: 10,
        workflow: "Fast",
        status: "in_progress",
        conclusion: null,
        createdAt: t("2026-11-20T01:01:00Z"),
        startedAt: t("2026-11-20T01:01:00Z"),
        updatedAt: t("2026-11-20T01:01:05Z"),
      },
      {
        ...b,
        runId: 103,
        workflowId: 10,
        workflow: "Fast",
        status: "in_progress",
        conclusion: null,
        createdAt: t("2026-11-20T01:02:00Z"),
        startedAt: t("2026-11-20T01:02:00Z"),
        updatedAt: t("2026-11-20T01:02:05Z"),
      },
      {
        ...b,
        runId: 104,
        workflowId: 11,
        workflow: "Slow",
        status: "completed",
        conclusion: "success",
        createdAt: t("2026-11-20T02:00:00Z"),
        startedAt: t("2026-11-20T02:00:00Z"),
        updatedAt: t("2026-11-20T02:01:40Z"),
      },
    ]);
    try {
      const runs = await githubRuns(db, { projectId, repo: "labs/two", ...range });
      expect(runs.total.finishedRuns).toBe(2);
      expect(runs.total.seconds).toBe(55);
    } finally {
      await db.delete(schema.githubRuns).where(eq(schema.githubRuns.connectorId, b.connectorId));
    }
  });

  it("answers from the repos linked to the project, shared ones included", async () => {
    const [other] = await db
      .insert(schema.projects)
      .values({ name: "Other labs", type: "github" })
      .returning();
    await linkConnector(db, other?.id as string, a.connectorId);
    const answer = await githubRepos(db, { projectId: other?.id as string });
    expect(answer.meta.repos.map((r) => r.id)).toEqual([a.connectorId]);
  });

  it("shows traffic only to a project whose own token can read it", async () => {
    const [other] = await db
      .insert(schema.projects)
      .values({ name: "Public link", type: "github" })
      .returning();
    const otherId = other?.id as string;
    // Linked without a token (a public repo): the repo's data, but not its traffic.
    await linkConnector(db, otherId, a.connectorId);
    const traffic = await githubTraffic(db, { projectId: otherId, ...range });
    expect(traffic.meta.repos[0]?.noTrafficAccess).toBe(true);
    expect(traffic.meta.notes.join(" ")).toMatch(/no traffic access for this project/);
    expect(traffic.repos[0]).toMatchObject({ noTrafficAccess: true, views: 0, days: [] });
    expect(traffic.total).toMatchObject({ views: 0, clones: 0, days: [] });
    const popular = await githubPopular(db, { projectId: otherId });
    expect(popular.repos[0]).toMatchObject({
      noTrafficAccess: true,
      snapshotDay: null,
      referrers: [],
      pages: [],
    });
    expect((await githubRepos(db, { projectId: otherId })).repos[0]).toMatchObject({ stars: 4 });

    // The first project still sees it.
    const own = await githubTraffic(db, { projectId, ...range });
    expect(own.repos[0]).toMatchObject({ noTrafficAccess: false, views: 10 });
  });

  it("returns repo creation date, license, and issue comments and reactions", async () => {
    const repos = await githubRepos(db, { projectId, repo: "labs/one" });
    expect(repos.repos[0]).toMatchObject({
      license: "MIT",
      repoCreatedAt: expect.anything(),
    });
    expect(new Date(String(repos.repos[0]?.repoCreatedAt)).toISOString()).toBe(
      "2026-05-16T12:37:28.000Z",
    );
    const issues = await githubIssues(db, { projectId, ...range });
    expect(issues.items.find((i) => i.repo === "labs/one" && i.number === 1)).toMatchObject({
      comments: 4,
      reactions: 7,
    });
    expect(issues.items.find((i) => i.repo === "labs/two" && i.number === 1)).toMatchObject({
      comments: null,
      reactions: null,
    });
  });

  it("answers weekly code frequency honestly across ok, unavailable, and sub-week ranges", async () => {
    await db.insert(schema.githubCodeFrequency).values([
      { ...a, week: "2026-11-08", additions: 300, deletions: 40 },
      { ...a, week: "2026-11-15", additions: 120, deletions: 35 },
    ]);
    await db.insert(schema.syncRuns).values([
      {
        connectorId: a.connectorId,
        trigger: "schedule",
        status: "success",
        startedAt: t("2026-11-21T00:00:00Z"),
        finishedAt: t("2026-11-21T00:01:00Z"),
        stats: { github: { codeFrequencyStatus: "ok" } },
      },
      {
        connectorId: b.connectorId,
        trigger: "schedule",
        status: "success",
        startedAt: t("2026-11-21T00:00:00Z"),
        finishedAt: t("2026-11-21T00:01:00Z"),
        stats: { github: { codeFrequencyStatus: "unavailable" } },
      },
    ]);
    try {
      const both = await githubCodeFrequency(db, {
        projectId,
        from: "2026-11-08",
        to: "2026-11-21",
      });
      expect(both.repos[0]).toMatchObject({
        repo: "labs/one",
        status: "ok",
        stale: false,
        additions: 420,
        deletions: 75,
      });
      expect(both.repos[1]).toMatchObject({
        repo: "labs/two",
        status: "unavailable",
        stale: false,
        additions: null,
        deletions: null,
        weeks: [],
      });
      expect(both.total).toEqual({
        stale: false,
        additions: 420,
        deletions: 75,
        weeks: [
          { week: "2026-11-08", additions: 300, deletions: 40 },
          { week: "2026-11-15", additions: 120, deletions: 35 },
        ],
      });

      // When a repo with saved weeks later returns 422 (unavailable), flag stale explicitly.
      await db.insert(schema.syncRuns).values({
        connectorId: a.connectorId,
        trigger: "schedule",
        status: "success",
        startedAt: t("2026-11-22T00:00:00Z"),
        finishedAt: t("2026-11-22T00:01:00Z"),
        stats: { github: { codeFrequencyStatus: "unavailable" } },
      });
      const staleAnswer = await githubCodeFrequency(db, {
        projectId,
        repo: "labs/one",
        from: "2026-11-08",
        to: "2026-11-21",
      });
      expect(staleAnswer.repos[0]).toMatchObject({
        status: "unavailable",
        stale: true,
        additions: 420,
        deletions: 75,
      });
      expect(staleAnswer.total.stale).toBe(true);

      // Mon–Fri range with no Sunday inside: never returns fake 0.
      const subWeek = await githubCodeFrequency(db, {
        projectId,
        repo: "labs/one",
        from: "2026-11-16",
        to: "2026-11-20",
      });
      expect(subWeek.repos[0]).toMatchObject({ additions: null, deletions: null, weeks: [] });
      expect(subWeek.total).toMatchObject({ additions: null, deletions: null, weeks: [] });
    } finally {
      await db
        .delete(schema.githubCodeFrequency)
        .where(eq(schema.githubCodeFrequency.connectorId, a.connectorId));
      await db.delete(schema.syncRuns);
    }
  });

  it("says when a project has no GitHub repos", async () => {
    const [site] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    await expect(githubRepos(db, { projectId: site?.id as string })).rejects.toThrow(
      "No GitHub repos in this project",
    );
  });
});
