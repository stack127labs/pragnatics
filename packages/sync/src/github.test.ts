import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { GithubClient, resetGithubBudgets } from "@pragnatics/connectors";
import { encryptSecret } from "@pragnatics/core";
import {
  addTestConnector,
  createDb,
  type Database,
  linkConnector,
  resetDatabase,
  saveCredential,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { githubDue, githubSummary, syncGithub } from "./github.ts";
import { runDueConnectors } from "./schedule.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const TOKEN = "github_pat_test_not_real";
const REPO_ID = 1240679185;
const R = `/repositories/${REPO_ID}`;
/** The head of main in the saved commits (the newest commit). */
const HEAD = "62ec4a0fed002df48d8cae8012e2dae52ebf5c14";
const branchAnswer = (name: string, sha: string) => () => ({
  status: 200,
  body: { name, commit: { sha } },
});
/** A commit as GitHub lists it. */
const commit = (sha: string, date: string) => ({
  sha,
  commit: { author: { date }, committer: { date } },
  author: { login: "someone" },
});

/** Trimmed real answers from example-org/example-repo, saved with the connector. */
const fixture = (name: string): unknown =>
  JSON.parse(
    readFileSync(
      new URL(`../../connectors/src/github/fixtures/${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const FIXTURES: Record<string, string> = {
  [R]: "repo",
  [`${R}/languages`]: "languages",
  [`${R}/stats/code_frequency`]: "code-frequency",
  [`${R}/stargazers`]: "stargazers",
  [`${R}/forks`]: "forks",
  [`${R}/releases`]: "releases",
  [`${R}/commits`]: "commits",
  [`${R}/issues`]: "issues",
  [`${R}/contributors`]: "contributors",
  [`${R}/actions/runs`]: "runs",
  [`${R}/traffic/views`]: "views",
  [`${R}/traffic/clones`]: "clones",
  [`${R}/traffic/popular/referrers`]: "referrers",
  [`${R}/traffic/popular/paths`]: "paths",
};

interface GraphqlBody {
  query?: string;
  variables?: Record<string, unknown>;
}

/** Builds a GraphQL stargazers reply from `{ login, starredAt }` rows. */
function starsGraphqlReply(
  rows: { login: string; starredAt: string }[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = {
    hasNextPage: false,
    endCursor: null,
  },
): Reply {
  return {
    status: 200,
    body: {
      data: {
        repository: {
          stargazers: {
            pageInfo,
            edges: rows.map((r) => ({ starredAt: r.starredAt, node: { login: r.login } })),
          },
        },
      },
    },
  };
}

/** A local GitHub. Each path answers from `answers`, else from its saved fixture. */
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };
let server: Server;
let base = "";
let answers: Record<
  string,
  (params: URLSearchParams, headers: IncomingHttpHeaders, body?: GraphqlBody) => Reply | undefined
> = {};
let calls: {
  path: string;
  params: URLSearchParams;
  headers: IncomingHttpHeaders;
  body?: GraphqlBody;
}[] = [];
let onCall: () => void = () => {};
let remaining = 4000;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://localhost");
      let body: GraphqlBody | undefined;
      if (chunks.length > 0) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as GraphqlBody;
        } catch {}
      }
      calls.push({ path: u.pathname, params: u.searchParams, headers: req.headers, body });
      onCall();
      const name = FIXTURES[u.pathname];
      let reply = answers[u.pathname]?.(u.searchParams, req.headers, body);
      if (!reply && u.pathname === "/graphql" && body?.query?.includes("stargazers")) {
        const list = (
          fixture("stargazers") as { starred_at: string; user: { login: string } }[]
        ).map((s) => ({ login: s.user.login, starredAt: s.starred_at }));
        const dir = body.variables?.direction === "DESC" ? [...list].reverse() : list;
        reply = starsGraphqlReply(dir);
      }
      reply ??= {
        status: name ? 200 : 404,
        body: name ? fixture(name) : { message: "Not Found" },
      };
      res.writeHead(reply.status, {
        "content-type": "application/json",
        "x-ratelimit-remaining": String(remaining),
        "x-ratelimit-limit": "5000",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
        "x-ratelimit-resource": u.pathname === "/graphql" ? "graphql" : "core",
        ...(reply.headers ?? {}),
      });
      res.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!url)("GitHub sync", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let connectorId: string;
  let projectId: string;
  let clock: number;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });

  afterAll(async () => {
    await conn?.close();
  });

  const START = Date.parse("2026-11-23T08:00:00Z");

  beforeEach(async () => {
    answers = { [`${R}/branches/main`]: branchAnswer("main", HEAD) };
    calls = [];
    onCall = () => {};
    remaining = 4000;
    clock = START;
    resetGithubBudgets();
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Sample Labs", type: "github" })
      .returning();
    projectId = project?.id as string;
    connectorId = await addConnector(TOKEN);
  });

  async function addConnector(token: string | null) {
    await db.delete(schema.connectors);
    const connector = await addTestConnector(
      db,
      projectId,
      {
        type: "github",
        name: "example-repo",
        config: { repo: "example-org/example-repo", repoId: REPO_ID },
      },
      token ? encryptSecret(JSON.stringify({ token }), secretKey) : null,
    );
    connectorId = connector.id;
    return connectorId;
  }

  const options = (over: { deadlineMs?: number; force?: boolean } = {}) => ({
    trigger: "manual",
    secretKey,
    force: over.force,
    deadline: new Date(clock + (over.deadlineMs ?? 3_600_000)),
    now: () => new Date(clock),
    createGithubClient: (token: string | null) => new GithubClient({ token, baseUrl: base }),
  });
  const run = (over?: Parameters<typeof options>[0]) =>
    syncGithub(conn, connectorId, options(over));
  const count = (table: Parameters<Database["$count"]>[0]) => db.$count(table);
  const asked = (path: string) => calls.filter((c) => c.path === `${R}${path}`);

  it("copies the full history on the first sync, then is not due until the next day", async () => {
    const results = await runDueConnectors(conn, options());
    expect(results).toHaveLength(1);
    const outcome = results[0]?.outcome;
    expect(outcome?.status).toBe("success");
    // Daily job first, then one page of each list (discussions are off for this repo).
    expect(calls.map((c) => c.path.replace(R, ""))).toEqual([
      "",
      "/languages",
      "/stats/code_frequency",
      "/traffic/views",
      "/traffic/clones",
      "/traffic/popular/referrers",
      "/traffic/popular/paths",
      "/contributors",
      "/releases",
      "/branches/main",
      "/graphql",
      "/forks",
      "/commits",
      "/issues",
      "/actions/runs",
    ]);
    for (const c of calls) {
      expect(c.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(c.headers["if-none-match"]).toBeUndefined();
    }
    const starCalls = calls.filter(
      (c) => c.path === "/graphql" && c.body?.query?.includes("stargazers"),
    );
    expect(starCalls).toHaveLength(1);
    expect(starCalls[0]?.body?.variables).toMatchObject({ direction: "ASC", after: null });
    // The commits are read from main's head, which is then known.
    expect(asked("/commits")[0]?.params.get("sha")).toBe(HEAD);
    expect(asked("/issues")[0]?.params.get("state")).toBe("all");
    expect(asked("/issues")[0]?.params.get("since")).toBeNull();
    expect(asked("/actions/runs")[0]?.params.get("created")).toBeNull();

    const [repo] = await db.select().from(schema.githubRepoDaily);
    expect(repo).toMatchObject({
      day: "2026-11-23",
      stars: 7,
      forks: 2,
      defaultBranch: "main",
      repoCreatedAt: new Date("2026-05-16T12:37:28Z"),
      license: null,
    });
    expect(await count(schema.githubLanguages)).toBe(1);
    expect(await count(schema.githubCodeFrequency)).toBe(3);
    expect(await count(schema.githubStars)).toBe(5);
    expect(await count(schema.githubForks)).toBe(2);
    expect(await count(schema.githubReleases)).toBe(3);
    expect(await count(schema.githubCommits)).toBe(5);
    expect(await count(schema.githubIssues)).toBe(6);
    const [issueOne] = await db
      .select()
      .from(schema.githubIssues)
      .where(eq(schema.githubIssues.number, 1));
    expect(issueOne).toMatchObject({ comments: 2, reactions: 3 });
    expect(await count(schema.githubContributors)).toBe(1);
    expect(await count(schema.githubRuns)).toBe(3);
    expect(await count(schema.githubTraffic)).toBe(14);
    expect(await count(schema.githubPopular)).toBe(3);
    expect(await db.$count(schema.syncWindowWork, eq(schema.syncWindowWork.scope, "github"))).toBe(
      0,
    );

    const stats = outcome?.status === "success" ? outcome.stats : undefined;
    expect(stats?.github).toMatchObject({
      daily: true,
      pass: "history",
      passFinished: true,
      codeFrequencyStatus: "ok",
    });
    expect(stats?.github?.skipped).toEqual(["discussions: turned off for this repo"]);
    expect(stats?.github?.rateRemaining).toBe(4000);

    expect(await githubDue(db, connectorId, new Date(clock + 60_000))).toEqual({
      daily: false,
      lists: false,
      retryAt: null,
    });
    calls = [];
    const again = await runDueConnectors(conn, { ...options(), force: false });
    expect(again[0]?.outcome.status).toBe("not-due");
    expect(calls).toHaveLength(0);
  });

  it("stops part way through a list and continues from the saved cursor", async () => {
    // Three pages of GraphQL stars; each call takes a second; the first run may work for 12 seconds.
    const cursors: (string | null)[] = [null, "cur-1", "cur-2"];
    answers["/graphql"] = (_p, _h, body) => {
      if (!body?.query?.includes("stargazers")) return undefined;
      const after = (body.variables?.after as string | null) ?? null;
      const idx = cursors.indexOf(after);
      const page = idx + 1;
      return starsGraphqlReply(
        [{ login: `user${page}`, starredAt: `2026-0${page}-01T00:00:00Z` }],
        page < 3
          ? { hasNextPage: true, endCursor: cursors[page] ?? null }
          : { hasNextPage: false, endCursor: null },
      );
    };
    onCall = () => {
      clock += 1000;
    };
    const first = await run({ deadlineMs: 12_000 });
    expect(first.status).toBe("partial");
    const starCalls = () =>
      calls
        .filter((c) => c.path === "/graphql" && c.body?.query?.includes("stargazers"))
        .map((c) => c.body?.variables?.after ?? null);
    expect(starCalls()).toEqual([null, "cur-1"]);
    expect(await githubDue(db, connectorId, new Date(clock))).toMatchObject({ lists: true });

    const second = await run();
    expect(second.status).toBe("success");
    // Every cursor was asked for exactly once, and the daily job did not run twice.
    expect(starCalls()).toEqual([null, "cur-1", "cur-2"]);
    expect(asked("")).toHaveLength(1);
    expect(await count(schema.githubStars)).toBe(3);
    const [history] = await db
      .select()
      .from(schema.syncState)
      .where(eq(schema.syncState.stream, "github_history"));
    expect(history?.cursor).toBeInstanceOf(Date);
  });

  it("reads only new items the next day, and keeps a snapshot only when it changed", async () => {
    await run();
    clock += 86_400_000;
    calls = [];
    const next = await run();
    expect(next.status).toBe("success");
    expect(next.status === "success" && next.stats.github?.pass).toBe("new");
    expect(asked("/issues")[0]?.params.get("since")).toBe("2026-11-23T08:34:23.000Z");
    // main did not move: no commit is read.
    expect(asked("/commits")).toHaveLength(0);
    // Runs are read one UTC day at a time, over the last 7 days (re-runs and late finishes).
    expect(asked("/actions/runs").map((c) => c.params.get("created"))).toEqual([
      "2026-11-17",
      "2026-11-18",
      "2026-11-19",
      "2026-11-20",
      "2026-11-21",
      "2026-11-22",
      "2026-11-23",
      "2026-11-24",
    ]);
    // Nothing changed: no new snapshot rows.
    expect(await count(schema.githubRepoDaily)).toBe(1);
    expect(await count(schema.githubLanguages)).toBe(1);
    expect(await count(schema.githubContributors)).toBe(1);
    expect(await count(schema.githubPopular)).toBe(3);

    // A new star the day after: one new repo row, incremental DESC GraphQL star check.
    const repo = fixture("repo") as Record<string, unknown>;
    answers[R] = () => ({ status: 200, body: { ...repo, stargazers_count: 8 } });
    clock += 86_400_000;
    calls = [];
    await run();
    expect(await count(schema.githubRepoDaily)).toBe(2);
    const starCalls = calls.filter(
      (c) => c.path === "/graphql" && c.body?.query?.includes("stargazers"),
    );
    expect(starCalls[0]?.body?.variables).toMatchObject({ direction: "DESC", after: null });
  });

  it("reads what the default branch gained since its last head, old commits merged today too", async () => {
    await run();
    expect(await count(schema.githubCommits)).toBe(5);
    // A branch with two commits from August is merged today: main's new head
    // is the merge, and the old commits are older than every stored one's day.
    const NEW = "a".repeat(40);
    const OLD1 = "b".repeat(40);
    const OLD2 = "c".repeat(40);
    answers[`${R}/branches/main`] = branchAnswer("main", NEW);
    answers[`${R}/compare/${HEAD}...${NEW}`] = (p) => ({
      status: 200,
      body: {
        status: "ahead",
        total_commits: 3,
        commits: [
          commit(OLD1, "2026-08-01T10:00:00Z"),
          commit(OLD2, "2026-08-02T10:00:00Z"),
          commit(NEW, "2026-11-24T09:00:00Z"),
        ].slice((Number(p.get("page")) - 1) * 100, Number(p.get("page")) * 100),
      },
    });
    clock += 86_400_000;
    calls = [];
    expect((await run()).status).toBe("success");
    expect(asked(`/compare/${HEAD}...${NEW}`).map((c) => c.params.get("page"))).toEqual(["1"]);
    expect(asked("/commits")).toHaveLength(0);
    const shas = (
      await db.select({ sha: schema.githubCommits.sha }).from(schema.githubCommits)
    ).map((r) => r.sha);
    expect(shas).toEqual(expect.arrayContaining([OLD1, OLD2, NEW]));
    expect(shas).toHaveLength(8);
    const [c] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(c?.config.commitsHead).toEqual({ branch: "main", sha: NEW });

    // The default branch changes to "trunk": what trunk adds over main's last head is read.
    const TRUNK = "d".repeat(40);
    const repo = fixture("repo") as Record<string, unknown>;
    answers[R] = () => ({ status: 200, body: { ...repo, default_branch: "trunk" } });
    answers[`${R}/branches/trunk`] = branchAnswer("trunk", TRUNK);
    answers[`${R}/compare/${NEW}...${TRUNK}`] = () => ({
      status: 200,
      body: {
        status: "diverged",
        total_commits: 1,
        commits: [commit(TRUNK, "2026-11-25T09:00:00Z")],
      },
    });
    clock += 86_400_000;
    calls = [];
    await run();
    expect(asked(`/compare/${NEW}...${TRUNK}`)).toHaveLength(1);
    expect(await count(schema.githubCommits)).toBe(9);
    const [after] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(after?.config.commitsHead).toEqual({ branch: "trunk", sha: TRUNK });
  });

  it("reads the branch whole again when its last head is gone (force push)", async () => {
    await run();
    const NEW = "e".repeat(40);
    answers[`${R}/branches/main`] = branchAnswer("main", NEW);
    answers[`${R}/compare/${HEAD}...${NEW}`] = () => ({
      status: 404,
      body: { message: "Not Found" },
    });
    answers[`${R}/commits`] = (p) =>
      p.get("sha") === NEW
        ? {
            status: 200,
            body: [commit(NEW, "2026-11-24T09:00:00Z"), ...(fixture("commits") as unknown[])],
          }
        : undefined;
    clock += 86_400_000;
    calls = [];
    expect((await run()).status).toBe("success");
    const read = asked("/commits");
    expect(read.map((c) => [c.params.get("sha"), c.params.get("since")])).toEqual([[NEW, null]]);
    expect(await count(schema.githubCommits)).toBe(6);
    const [c] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(c?.config.commitsHead).toEqual({ branch: "main", sha: NEW });
  });

  it("reads the branch whole once from its head when no head is kept yet (an older install)", async () => {
    await run();
    // An install from before heads were kept.
    await db.execute(sql`
      update connectors set config = config - 'commitsHead' where id = ${connectorId}`);
    // An old commit was merged: main's head is a merge whose parent is from August.
    const NEW = "f".repeat(40);
    const OLD = "9".repeat(40);
    answers[`${R}/branches/main`] = branchAnswer("main", NEW);
    answers[`${R}/commits`] = (p) =>
      p.get("sha") === NEW
        ? {
            status: 200,
            body: [
              commit(NEW, "2026-11-24T09:00:00Z"),
              commit(OLD, "2026-08-01T10:00:00Z"),
              ...(fixture("commits") as unknown[]),
            ],
          }
        : undefined;
    clock += 86_400_000;
    calls = [];
    expect((await run()).status).toBe("success");
    // Read by the head, not by commit date.
    expect(asked("/commits").map((c) => [c.params.get("sha"), c.params.get("since")])).toEqual([
      [NEW, null],
    ]);
    const shas = (
      await db.select({ sha: schema.githubCommits.sha }).from(schema.githubCommits)
    ).map((r) => r.sha);
    expect(shas).toEqual(expect.arrayContaining([NEW, OLD]));
    const [c] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(c?.config.commitsHead).toEqual({ branch: "main", sha: NEW });
  });

  it("reads the branch whole when GitHub's compare stops short, and never moves the head past what was stored", async () => {
    await run();
    const NEW = "1".repeat(40);
    const MID = "2".repeat(40);
    answers[`${R}/branches/main`] = branchAnswer("main", NEW);
    // The compare says 3 commits but gives 1, then an empty page (its cap).
    answers[`${R}/compare/${HEAD}...${NEW}`] = (p) => ({
      status: 200,
      body: {
        status: "ahead",
        total_commits: 300,
        commits: p.get("page") === "1" ? [commit(MID, "2026-11-23T12:00:00Z")] : [],
      },
    });
    // The branch read from its head is cut short too: it lacks the head itself.
    let withHead = false;
    answers[`${R}/commits`] = (p) =>
      p.get("sha") === NEW
        ? {
            status: 200,
            body: [
              ...(withHead ? [commit(NEW, "2026-11-24T09:00:00Z")] : []),
              commit(MID, "2026-11-23T12:00:00Z"),
              ...(fixture("commits") as unknown[]),
            ],
          }
        : undefined;
    clock += 86_400_000;
    calls = [];
    expect((await run()).status).toBe("success");
    expect(asked(`/compare/${HEAD}...${NEW}`).length).toBeGreaterThanOrEqual(1);
    expect(asked("/commits").map((c) => c.params.get("sha"))).toEqual([NEW]);
    const head = async () => {
      const [c] = await db
        .select()
        .from(schema.connectors)
        .where(eq(schema.connectors.id, connectorId));
      return c?.config.commitsHead;
    };
    // The head's commit was never listed: the last head stays.
    expect(await head()).toEqual({ branch: "main", sha: HEAD });
    // The next day GitHub lists it: the head moves.
    withHead = true;
    answers[`${R}/compare/${HEAD}...${NEW}`] = () => ({
      status: 200,
      body: {
        status: "ahead",
        total_commits: 2,
        commits: [commit(MID, "2026-11-23T12:00:00Z"), commit(NEW, "2026-11-24T09:00:00Z")],
      },
    });
    clock += 86_400_000;
    await run();
    expect(await head()).toEqual({ branch: "main", sha: NEW });
  });

  it("keeps a head whose commit GitHub listed but Pragnatics set aside, so the branch is not read whole every day", async () => {
    await run();
    await db.execute(sql`
      update connectors set config = config - 'commitsHead' where id = ${connectorId}`);
    // main's head is a commit Pragnatics cannot read (no dates): set aside.
    const NEW = "e".repeat(40);
    answers[`${R}/branches/main`] = branchAnswer("main", NEW);
    answers[`${R}/commits`] = (p) =>
      p.get("sha") === NEW
        ? {
            status: 200,
            body: [{ sha: NEW, commit: {} }, ...(fixture("commits") as unknown[])],
          }
        : undefined;
    clock += 86_400_000;
    expect((await run()).status).toBe("success");
    const [aside] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.syncRejects)
      .where(eq(schema.syncRejects.sourceId, `commits:${NEW}`));
    expect(aside?.n).toBe(1);
    const [c] = await db
      .select()
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(c?.config.commitsHead).toEqual({ branch: "main", sha: NEW });
    // The next day the head has not moved: no commit is read.
    clock += 86_400_000;
    calls = [];
    await run();
    expect(asked("/commits")).toEqual([]);
  });

  it("saves releases page by page and continues from the saved page after a stop", async () => {
    const release = fixture("releases") as Record<string, unknown>[];
    let limited = true;
    answers[`${R}/releases`] = (p) => {
      const page = Number(p.get("page"));
      if (page === 3 && limited)
        return { status: 429, body: { message: "slow down" }, headers: { "retry-after": "60" } };
      return {
        status: 200,
        body: [{ ...release[0], id: page, tag_name: `v${page}` }],
        headers: (page < 3
          ? { link: `<${base}${R}/releases?page=${page + 1}>; rel="next"` }
          : {}) as Record<string, string>,
      };
    };
    const first = await run();
    expect(first.status).toBe("partial");
    expect(asked("/releases").map((c) => c.params.get("page"))).toEqual(["1", "2", "3"]);
    // Pages 1 and 2 are kept, not lost with the stop.
    expect(await count(schema.githubReleases)).toBe(2);

    limited = false;
    clock += 120_000;
    calls = [];
    const second = await run();
    expect(second.status).toBe("success");
    expect(asked("/releases").map((c) => c.params.get("page"))).toEqual(["3"]);
    expect(await count(schema.githubReleases)).toBe(3);
    expect(
      await db.$count(schema.syncWindowWork, eq(schema.syncWindowWork.scope, "github-releases")),
    ).toBe(0);

    // The next daily job reads every release again from page 1.
    clock += 86_400_000;
    calls = [];
    await run();
    expect(asked("/releases").map((c) => c.params.get("page"))).toEqual(["1", "2", "3"]);
  });

  it("splits a day with more than 1,000 runs into smaller windows", async () => {
    await run();
    clock += 86_400_000;
    calls = [];
    // 1,200 runs on 2026-11-23, spread over the day: GitHub lists only 1,000 per query.
    const runsIn = (from: number, to: number) =>
      Math.round((1200 * (to - from + 1000)) / 86_400_000);
    const runFixture = (fixture("runs") as { workflow_runs: Record<string, unknown>[] })
      .workflow_runs[0];
    answers[`${R}/actions/runs`] = (p) => {
      const created = p.get("created") ?? "";
      const [a, b] = created.includes("..")
        ? created.split("..").map((x) => Date.parse(x))
        : [Date.parse(`${created}T00:00:00Z`), Date.parse(`${created}T23:59:59Z`)];
      const total = created.startsWith("2026-11-23") ? runsIn(a as number, b as number) : 0;
      return {
        status: 200,
        body: {
          total_count: total,
          workflow_runs: total
            ? [{ ...runFixture, id: a, created_at: new Date(a as number).toISOString() }]
            : [],
        },
      };
    };
    const outcome = await run();
    expect(outcome.status).toBe("success");
    const asks = asked("/actions/runs").map((c) => c.params.get("created"));
    expect(asks.filter((c) => c?.startsWith("2026-11-23"))).toEqual([
      "2026-11-23",
      "2026-11-23T00:00:00Z..2026-11-23T11:59:59Z",
      "2026-11-23T12:00:00Z..2026-11-23T23:59:59Z",
    ]);
    // The pass goes on to the next day, and nothing is reported missing.
    expect(asks.at(-1)).toBe("2026-11-24");
    expect(outcome.status === "success" && outcome.stats.github?.skipped).toEqual([
      "discussions: turned off for this repo",
    ]);
  });

  it("reads runs saved unfinished again until they finish", async () => {
    await run();
    // A run from 2026-11-05 was saved while still in progress.
    const [saved] = await db.select().from(schema.githubRuns).limit(1);
    await db
      .update(schema.githubRuns)
      .set({ status: "in_progress", conclusion: null, createdAt: new Date("2026-11-05T08:00:00Z") })
      .where(eq(schema.githubRuns.runId, saved?.runId as number));
    const runFixture = (fixture("runs") as { workflow_runs: Record<string, unknown>[] })
      .workflow_runs[0];
    answers[`${R}/actions/runs`] = (p) => ({
      status: 200,
      body:
        p.get("created") === "2026-11-05"
          ? {
              total_count: 1,
              workflow_runs: [
                {
                  ...runFixture,
                  id: saved?.runId,
                  status: "completed",
                  conclusion: "failure",
                  created_at: "2026-11-05T08:00:00Z",
                },
              ],
            }
          : { total_count: 0, workflow_runs: [] },
    });
    clock += 86_400_000;
    calls = [];
    expect((await run()).status).toBe("success");
    expect(asked("/actions/runs")[0]?.params.get("created")).toBe("2026-11-05");
    const [after] = await db
      .select()
      .from(schema.githubRuns)
      .where(eq(schema.githubRuns.runId, saved?.runId as number));
    expect(after).toMatchObject({ status: "completed", conclusion: "failure" });
  });

  it("sends saved ETags with a token and treats 'not changed' as free", async () => {
    answers[R] = () => ({ status: 200, body: fixture("repo"), headers: { etag: '"r1"' } });
    await run();
    answers[R] = () => ({ status: 304, headers: { etag: '"r1"' } });
    clock += 86_400_000;
    calls = [];
    const next = await run();
    expect(asked("")[0]?.headers["if-none-match"]).toBe('"r1"');
    expect(next.status === "success" && next.stats.github?.notModified).toBe(1);
    expect(await count(schema.githubRepoDaily)).toBe(1);
  });

  it("works without a token: no traffic, no discussions, no ETags", async () => {
    await addConnector(null);
    const outcome = await run();
    expect(outcome.status).toBe("success");
    expect(calls.some((c) => c.path.includes("/traffic/"))).toBe(false);
    expect(calls.every((c) => c.headers.authorization === undefined)).toBe(true);
    const github = outcome.status === "success" ? outcome.stats.github : undefined;
    expect(github?.noTrafficAccess).toBe(true);
    expect(github?.noStarList).toBe(true);
    expect(calls.some((c) => c.path === "/graphql")).toBe(false);
    expect(github?.skipped).toEqual([
      "traffic: needs a token with write access",
      "star list: needs a token; only the daily star count is kept",
      "discussions: need a token",
    ]);
  });

  it("treats traffic without write access as a normal state", async () => {
    answers[`${R}/traffic/views`] = () => ({
      status: 403,
      body: { message: "Must have push access to repository" },
    });
    const outcome = await run();
    expect(outcome.status).toBe("success");
    expect(outcome.status === "success" && outcome.stats.github?.noTrafficAccess).toBe(true);
    expect(asked("/traffic/clones")).toHaveLength(0);
    expect(await count(schema.githubTraffic)).toBe(0);
  });

  /** A second GitHub project that links the same repo with its own token. */
  async function otherProject(token: string) {
    const [other] = await db
      .insert(schema.projects)
      .values({ name: "Other Labs", type: "github" })
      .returning();
    const otherId = other?.id as string;
    await linkConnector(db, otherId, connectorId);
    await saveCredential(
      db,
      connectorId,
      otherId,
      encryptSecret(JSON.stringify({ token }), secretKey),
    );
    return otherId;
  }
  const trafficAccess = async () =>
    Object.fromEntries(
      (
        await db.execute<{ name: string; access: boolean }>(sql`
          select p.name, l.traffic_access as access from project_connectors l
          join projects p on p.id = l.project_id`)
      ).map((r) => [r.name, r.access]),
    );
  const NO_PUSH = { status: 403, body: { message: "Must have push access to repository" } };

  it("reads traffic with another project's token when this run's token cannot", async () => {
    const OTHER = "github_pat_other_not_real";
    await otherProject(OTHER);
    // The newest key (Other Labs) is tried first; it can read the repo but not its traffic.
    for (const path of ["views", "clones", "popular/referrers", "popular/paths"])
      answers[`${R}/traffic/${path}`] = (_p, headers) =>
        headers.authorization === `Bearer ${OTHER}` ? NO_PUSH : undefined;
    const outcome = await run();
    expect(outcome.status).toBe("success");
    expect(outcome.status === "success" && outcome.stats.github?.noTrafficAccess).toBeUndefined();
    expect(await count(schema.githubTraffic)).toBe(14);
    expect(await count(schema.githubPopular)).toBe(3);
    expect(asked("")[0]?.headers.authorization).toBe(`Bearer ${OTHER}`);
    expect(asked("/traffic/views").map((c) => c.headers.authorization)).toEqual([
      `Bearer ${OTHER}`,
      `Bearer ${TOKEN}`,
    ]);
    for (const path of ["/traffic/clones", "/traffic/popular/paths"])
      expect(asked(path).map((c) => c.headers.authorization)).toEqual([`Bearer ${TOKEN}`]);
    expect(await trafficAccess()).toEqual({ "Sample Labs": true, "Other Labs": false });
    // Every call is counted, with both tokens.
    expect(outcome.status === "success" && outcome.stats.requests).toBe(calls.length);

    // From now on the token that can read traffic is used first.
    clock += 86_400_000;
    calls = [];
    await run();
    expect(asked("")[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);

    // That token loses traffic access: no key can read it, so neither project sees it.
    answers[`${R}/traffic/views`] = () => NO_PUSH;
    clock += 86_400_000;
    const lost = await run();
    expect(lost.status === "success" && lost.stats.github?.noTrafficAccess).toBe(true);
    expect(await trafficAccess()).toEqual({ "Sample Labs": false, "Other Labs": false });
  });

  it("tries the next token when GitHub hides the repo from one (404)", async () => {
    const OTHER = "github_pat_other_not_real";
    await otherProject(OTHER);
    for (const reply of [{ status: 404, body: { message: "Not Found" } }, NO_PUSH]) {
      calls = [];
      await db.update(schema.connectorCredentials).set({ lastError: null, lastOkAt: null });
      answers[R] = (_p, headers) =>
        headers.authorization === `Bearer ${OTHER}` ? reply : undefined;
      const outcome = await run({ force: true });
      expect(outcome.status).toBe("success");
      expect(asked("").map((c) => c.headers.authorization)).toEqual([
        `Bearer ${OTHER}`,
        `Bearer ${TOKEN}`,
      ]);
      const keys = await db.execute<{ name: string; ok: boolean; error: string | null }>(sql`
        select p.name, k.last_ok_at is not null as ok, k.last_error as error
        from connector_credentials k join projects p on p.id = k.project_id order by p.name`);
      expect(keys).toEqual([
        {
          name: "Other Labs",
          ok: false,
          error: expect.stringContaining(`HTTP ${reply.status}`),
        },
        { name: "Sample Labs", ok: true, error: null },
      ]);
    }
  });

  it("tries the next token when a list answers 404 while a copy goes on (lost private repo)", async () => {
    const OTHER = "github_pat_other_not_real";
    await otherProject(OTHER);
    let lost = false;
    const cursors: (string | null)[] = [null, "cur-1", "cur-2"];
    answers["/graphql"] = (_p, headers, body) => {
      if (!body?.query?.includes("stargazers")) return undefined;
      if (lost && headers.authorization === `Bearer ${OTHER}`)
        return { status: 200, body: { errors: [{ type: "NOT_FOUND", message: "Not Found" }] } };
      const after = (body.variables?.after as string | null) ?? null;
      const page = cursors.indexOf(after) + 1;
      return starsGraphqlReply(
        [{ login: `user${page}`, starredAt: `2026-0${page}-01T00:00:00Z` }],
        page < 3
          ? { hasNextPage: true, endCursor: cursors[page] ?? null }
          : { hasNextPage: false, endCursor: null },
      );
    };
    onCall = () => {
      clock += 1000;
    };
    const first = await run({ deadlineMs: 11_000 });
    expect(first.status).toBe("partial");
    // The daily job is done, so the next run only goes on with the lists.
    lost = true;
    answers[R] = (_p, headers) =>
      headers.authorization === `Bearer ${OTHER}`
        ? { status: 404, body: { message: "Not Found" } }
        : undefined;
    calls = [];
    const second = await run();
    expect(second.status).toBe("success");
    // Only the check that the repo is gone for that token.
    expect(asked("").map((c) => c.headers.authorization)).toEqual([`Bearer ${OTHER}`]);
    const pages = calls
      .filter((c) => c.path === "/graphql" && c.body?.query?.includes("stargazers"))
      .map((c) => [c.body?.variables?.after ?? null, c.headers.authorization]);
    // The same cursor is asked again with the next token.
    expect(pages[0]?.[1]).toBe(`Bearer ${OTHER}`);
    expect(pages[1]).toEqual([pages[0]?.[0], `Bearer ${TOKEN}`]);
    expect(await count(schema.githubStars)).toBe(3);
  });

  it("does not refuse a key when a list answers 404 but the repo is still there", async () => {
    // For example a branch deleted while a copy goes on: commits answer 404.
    answers[`${R}/commits`] = () => ({ status: 404, body: { message: "No commit found" } });
    const outcome = await run();
    expect(outcome.status).toBe("failed");
    const [key] = await db.execute<{ error: string | null }>(
      sql`select last_error as error from connector_credentials`,
    );
    expect(key?.error ?? "").not.toMatch(/cannot see the repo/);
  });

  it("skips a refused star list and copies the rest of the history", async () => {
    answers["/graphql"] = (_p, _h, body) =>
      body?.query?.includes("stargazers")
        ? {
            status: 200,
            body: {
              errors: [{ type: "FORBIDDEN", message: "Resource not accessible by token" }],
            },
          }
        : undefined;
    const outcome = await run();
    expect(outcome.status).toBe("success");
    expect(outcome.status === "success" && outcome.stats.github?.noStarList).toBe(true);
    expect(await count(schema.githubStars)).toBe(0);
    expect(await count(schema.githubForks)).toBeGreaterThan(0);
    expect(await count(schema.githubCommits)).toBeGreaterThan(0);
  });

  it("reads the whole star list again (ASC) once a refused list can be read", async () => {
    const repo = fixture("repo") as Record<string, unknown>;
    answers[R] = () => ({ status: 200, body: { ...repo, stargazers_count: 450 } });
    answers["/graphql"] = (_p, _h, body) =>
      body?.query?.includes("stargazers")
        ? {
            status: 200,
            body: { errors: [{ type: "FORBIDDEN", message: "Resource not accessible" }] },
          }
        : undefined;
    await run();
    delete answers["/graphql"];
    clock += 86_400_000;
    calls = [];
    await run();
    // 450 stars, none stored: reads full history ASC from start.
    const starCalls = calls.filter(
      (c) => c.path === "/graphql" && c.body?.query?.includes("stargazers"),
    );
    expect(starCalls[0]?.body?.variables).toMatchObject({ direction: "ASC", after: null });
  });

  it("pauses at GitHub's hourly limit and makes no calls until it resets", async () => {
    answers[`${R}/commits`] = () => ({
      status: 403,
      body: { message: "API rate limit exceeded" },
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(clock / 1000) + 1200),
      },
    });
    const outcome = await run();
    expect(outcome.status).toBe("partial");
    const due = await githubDue(db, connectorId, new Date(clock + 1000));
    expect(due.retryAt?.getTime()).toBeGreaterThanOrEqual(clock + 60_000);
    // Stars and forks were saved before the stop.
    expect(await count(schema.githubStars)).toBe(5);
    calls = [];
    const next = await run({ force: true });
    expect(next.status).toBe("partial");
    expect(calls).toHaveLength(0);
  });

  it("stops before the limit when few calls are left for the token", async () => {
    remaining = 50;
    const outcome = await run();
    expect(outcome.status).toBe("partial");
    expect(calls).toHaveLength(1);
  });

  it("fails at once when the token expired, and warns a week before expiry", async () => {
    answers[R] = () => ({
      status: 200,
      body: fixture("repo"),
      headers: { "github-authentication-token-expiration": "2026-11-27 00:00:00 UTC" },
    });
    const ok = await run();
    expect(ok.status === "success" && githubSummary(ok.stats, new Date(clock))).toContain(
      "token expires on 2026-11-27",
    );

    answers[R] = () => ({ status: 401, body: { message: "Bad credentials" } });
    clock += 86_400_000;
    const outcome = await run();
    expect(outcome).toMatchObject({ status: "failed", permanent: true });
    expect(outcome.status === "failed" && outcome.error).toMatch(
      /HTTP 401, the service didn't accept the key\. The key may be wrong, expired or revoked/,
    );
    expect(outcome.status === "failed" && outcome.error).not.toContain("Bad credentials");
    expect(outcome.status === "failed" && outcome.error).not.toContain(TOKEN);
  });

  it("reads discussions with GraphQL when the repo has them", async () => {
    const repo = fixture("repo") as Record<string, unknown>;
    answers[R] = () => ({ status: 200, body: { ...repo, has_discussions: true } });
    const node = (number: number) => ({
      number,
      title: `Question ${number}`,
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-02T10:00:00Z",
      closed: false,
      answerChosenAt: null,
      author: { login: "someone" },
      category: { name: "Q&A" },
    });
    answers["/graphql"] = (_p, _h, body) => {
      if (!body?.query?.includes("discussions")) return undefined;
      return {
        status: 200,
        body: {
          data: {
            repository: {
              hasDiscussionsEnabled: true,
              discussions: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [node(1), node(2)],
              },
            },
          },
        },
      };
    };
    const outcome = await run();
    expect(outcome.status).toBe("success");
    expect(
      calls.filter((c) => c.path === "/graphql" && c.body?.query?.includes("discussions")),
    ).toHaveLength(1);
    expect(await count(schema.githubDiscussions)).toBe(2);
  });

  it("records code_frequency 202 (computing) and 422 (unavailable) honestly without failing", async () => {
    answers[`${R}/stats/code_frequency`] = () => ({ status: 202, body: {} });
    const computing = await run();
    expect(computing.status).toBe("success");
    expect(computing.status === "success" && computing.stats.github?.codeFrequencyStatus).toBe(
      "computing",
    );
    expect(await count(schema.githubCodeFrequency)).toBe(0);

    answers[`${R}/stats/code_frequency`] = () => ({
      status: 422,
      body: { message: "Repository has more than 10,000 commits" },
    });
    clock += 86_400_000;
    const unavail = await run();
    expect(unavail.status).toBe("success");
    expect(unavail.status === "success" && unavail.stats.github?.codeFrequencyStatus).toBe(
      "unavailable",
    );
  });

  it("replaces saved code_frequency weeks atomically when GitHub removes or empties weeks", async () => {
    await run();
    expect(await count(schema.githubCodeFrequency)).toBe(3);

    // Next day: GitHub returns only 1 week (e.g. rewritten history) -> stale weeks deleted.
    answers[`${R}/stats/code_frequency`] = () => ({
      status: 200,
      body: [[1794096000, 99, -12]],
    });
    clock += 86_400_000;
    await run();
    expect(await count(schema.githubCodeFrequency)).toBe(1);

    // Next day: GitHub returns [] (empty repo) -> all saved weeks removed.
    answers[`${R}/stats/code_frequency`] = () => ({ status: 200, body: [] });
    clock += 86_400_000;
    await run();
    expect(await count(schema.githubCodeFrequency)).toBe(0);
  });

  it("backfills repoCreatedAt/license and issue comments/reactions once and never loops on deleted issues", async () => {
    const repo = fixture("repo") as Record<string, unknown>;
    answers[R] = () => ({
      status: 200,
      body: { ...repo, license: { spdx_id: "MIT", name: "MIT License" } },
      headers: { etag: '"r-old"' },
    });
    await run();
    // Simulate a pre-migration DB: null columns, no github-enrich markers, plus a deleted issue (#999).
    await db.execute(sql`update github_repo_daily set repo_created_at = null, license = null`);
    await db.execute(sql`update github_issues set comments = null, reactions = null`);
    await db.execute(
      sql`insert into github_issues (connector_id, number, is_pull_request, title, state, created_at, updated_at)
          values (${connectorId}, 999, false, 'Deleted issue', 'closed', '2026-06-01T00:00:00Z', '2026-06-01T00:00:00Z')`,
    );
    await db.execute(sql`delete from sync_window_work where scope = 'github-enrich'`);

    clock += 86_400_000;
    calls = [];
    await run();
    // Repo ETag was bypassed once so repoCreatedAt and license got populated.
    expect(asked("")[0]?.headers["if-none-match"]).toBeUndefined();
    // Issues read without `since` once so comments and reactions got backfilled.
    expect(asked("/issues")[0]?.params.get("since")).toBeNull();
    const [latestRepo] = await db
      .select()
      .from(schema.githubRepoDaily)
      .orderBy(sql`day desc`)
      .limit(1);
    expect(latestRepo).toMatchObject({
      repoCreatedAt: new Date("2026-05-16T12:37:28Z"),
      license: "MIT",
    });
    const [issueOne] = await db
      .select()
      .from(schema.githubIssues)
      .where(eq(schema.githubIssues.number, 1));
    expect(issueOne).toMatchObject({ comments: 2, reactions: 3 });

    // Next day: deleted issue #999 still has comments = null, but backfill marker prevents repeating full scans.
    clock += 86_400_000;
    calls = [];
    await run();
    expect(asked("")[0]?.headers["if-none-match"]).toBe('"r-old"');
    expect(asked("/issues")[0]?.params.get("since")).toBe("2026-11-23T08:34:23.000Z");
  });

  it("backfills page 1 when a pre-migration history scan resumes at page 2", async () => {
    const all = fixture("issues") as Record<string, unknown>[];
    const page1 = all.slice(0, 1);
    const page2 = all.slice(1, 2);
    // Simulate a pre-migration history pass that already saved page 1 (with null comments/reactions)
    // and paused before page 2 without the `enrich` flag.
    await db.insert(schema.githubIssues).values({
      connectorId,
      number: 2,
      isPullRequest: true,
      title: "Page 1 issue",
      state: "open",
      createdAt: new Date("2026-11-02T08:32:17Z"),
      updatedAt: new Date("2026-11-02T08:32:21Z"),
    });
    await db.insert(schema.syncState).values({
      connectorId,
      stream: "github_daily",
      cursor: new Date(clock),
    });
    await db.insert(schema.syncWindowWork).values([
      {
        connectorId,
        scope: "github",
        key: "pass",
        value: { encoded: JSON.stringify({ mode: "history" }) },
      },
      {
        connectorId,
        scope: "github",
        key: "list:issues",
        value: { encoded: JSON.stringify({ page: 2, since: null }) },
      },
    ]);
    answers[`${R}/issues`] = (p) => {
      const page = Number(p.get("page") ?? 1);
      return {
        status: 200,
        body: page === 1 ? page1 : page2,
        headers: (page === 1 && !p.get("since")
          ? { link: `<${base}${R}/issues?page=2>; rel="next"` }
          : {}) as Record<string, string>,
      };
    };

    // Resume and finish the pre-migration history pass at page 2.
    await run();
    const [p1Before] = await db
      .select()
      .from(schema.githubIssues)
      .where(eq(schema.githubIssues.number, 2));
    expect(p1Before?.comments).toBeNull();

    // Next day: backfill runs without `since` so page 1 gets its comments/reactions.
    clock += 86_400_000;
    calls = [];
    await run();
    expect(asked("/issues")[0]?.params.get("since")).toBeNull();
    const [p1After] = await db
      .select()
      .from(schema.githubIssues)
      .where(eq(schema.githubIssues.number, 2));
    expect(p1After).toMatchObject({ comments: 0, reactions: 0 });

    // Following day: marker is now saved, so incremental `since` resumes.
    clock += 86_400_000;
    calls = [];
    await run();
    expect(asked("/issues")[0]?.params.get("since")).toBe("2026-11-02T08:32:38.000Z");
  });

  it("follows a renamed repo by its ID", async () => {
    const repo = fixture("repo") as Record<string, unknown>;
    answers[R] = () => ({
      status: 200,
      body: { ...repo, full_name: "example-org/example-repo-cms" },
    });
    await run();
    const [row] = await db
      .select({ config: schema.connectors.config })
      .from(schema.connectors)
      .where(eq(schema.connectors.id, connectorId));
    expect(row?.config).toEqual({
      repo: "example-org/example-repo-cms",
      repoId: REPO_ID,
      commitsHead: { branch: "main", sha: HEAD },
    });
  });

  it("has no re-import or history copy", async () => {
    const outcome = await syncGithub(conn, connectorId, { ...options(), historyCopy: true });
    expect(outcome.status).toBe("skipped");
    expect(calls).toHaveLength(0);
  });
});
