// A pass over every list: starting one (what is new since the last), and reading it page by page until done or out of time.

import { HttpError } from "@pragnatics/connectors";
import { and, eq, like, max, min, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { setCursor } from "../bing.ts";
import { KeyRefused } from "../credentials.ts";
import { describeError } from "../engine.ts";
import {
  type Ctx,
  DAY,
  ENRICH_SCOPE,
  GITHUB_LISTS,
  type GithubList,
  githubCommits,
  githubDiscussions,
  githubForks,
  githubIssues,
  githubRuns,
  githubStars,
  syncWindowWork,
  WORK_SCOPE,
} from "./context.ts";
import { cursors, passWaiting } from "./is-due.ts";
import { addDays, type ListState, type PassState, readPage, saveHead } from "./list-page.ts";
import { latestRepo } from "./repo-snapshot.ts";
import { byConnector, dropWork, loadWork, saveWork, skip, today, workLane } from "./writes.ts";

/** Each "new" pass reads Actions runs again from at least this many days back (re-runs, late finishes). */
const RUNS_REVISIT_DAYS = 7;
/** Runs saved unfinished are read again up to this many days back (GitHub's longest run time). */
const RUNS_UNFINISHED_DAYS = 35;

/** The day a "new" pass starts reading Actions runs from. */
async function runsStartDay(ctx: Ctx) {
  const day = today(ctx);
  const [row] = await ctx.db
    .select({ newest: max(githubRuns.createdAt) })
    .from(githubRuns)
    .where(byConnector(ctx, githubRuns));
  const [unfinished] = await ctx.db
    .select({ oldest: min(githubRuns.createdAt) })
    .from(githubRuns)
    .where(
      and(
        byConnector(ctx, githubRuns),
        sql`${githubRuns.status} is distinct from 'completed'`,
        sql`${githubRuns.createdAt} >= ${`${addDays(day, -RUNS_UNFINISHED_DAYS)}T00:00:00Z`}::timestamptz`,
      ),
    );
  const dayOf = (at: Date | null | undefined) => (at ? at.toISOString().slice(0, 10) : null);
  return [
    addDays(dayOf(row?.newest) ?? day, -1),
    addDays(day, -RUNS_REVISIT_DAYS),
    dayOf(unfinished?.oldest),
  ]
    .filter((d): d is string => d !== null)
    .sort()[0] as string;
}

/** Starts a pass over every list, unless one is still going. */
export async function startPass(ctx: Ctx) {
  if (await passWaiting(ctx.db, ctx.connectorId)) return;
  const cursor = await cursors(ctx.db, ctx.connectorId);
  const mode: PassState["mode"] = cursor("github_history") ? "new" : "history";
  const repo = await latestRepo(ctx);
  const newest = async (table: PgTable & { connectorId: PgColumn }, column: PgColumn) => {
    const [row] = await ctx.db
      .select({ at: max(column) })
      .from(table as PgTable)
      .where(eq(table.connectorId, ctx.connectorId));
    return row?.at instanceof Date ? row.at.toISOString() : null;
  };
  const stored = (table: typeof githubStars | typeof githubForks) =>
    ctx.db.$count(table, byConnector(ctx, table));
  /** Lists oldest first: start one page before the end (the last two pages). */
  const lastPages = (total: number) => Math.max(1, Math.ceil(total / 100) - 1);

  const states: Partial<Record<GithubList, ListState>> = {};
  if (mode === "history") {
    for (const list of GITHUB_LISTS)
      states[list] = {
        page: 1,
        since: null,
        day: null,
        after: null,
        ...(list === "stars" ? { direction: "ASC" as const } : {}),
        ...(list === "issues" ? { enrich: true } : {}),
      };
  } else {
    const commitsSince = await newest(githubCommits, githubCommits.committedAt);
    // Read only the last two pages, unless more than a page is missing (for
    // example a list GitHub refused before and a token that can read it now):
    // then the whole list is read again from page 1.
    const from = async (
      count: number | undefined,
      table: typeof githubStars | typeof githubForks,
    ) => {
      const have = await stored(table);
      return count !== undefined && have + 100 < count ? 1 : lastPages(count ?? have);
    };
    const haveStars = await stored(githubStars);
    const needFullStars =
      (repo?.stars !== undefined && haveStars + 100 < repo.stars) ||
      (haveStars === 0 && (repo?.stars ?? 0) > 0);
    states.stars = needFullStars
      ? { page: 1, after: null, direction: "ASC" }
      : {
          page: 1,
          after: null,
          direction: "DESC",
          stopAt: await newest(githubStars, githubStars.starredAt),
        };
    states.forks = { page: await from(repo?.forks, githubForks) };
    states.commits = {
      page: 1,
      since: commitsSince ? new Date(Date.parse(commitsSince) - DAY).toISOString() : null,
    };
    // Backfill at most once when existing rows predate migration 0054 (comments IS NULL).
    // A completion marker in ENRICH_SCOPE prevents repeating full scans if a deleted issue stays null.
    const issuesEnriched =
      (await loadWork<boolean>(ctx, ENRICH_SCOPE, "issues-engagement")) === true;
    let needsIssueEnrich = false;
    if (!issuesEnriched) {
      const [row] = await ctx.db
        .select({ n: sql<number>`1` })
        .from(githubIssues)
        .where(and(byConnector(ctx, githubIssues), sql`${githubIssues.comments} is null`))
        .limit(1);
      needsIssueEnrich = Boolean(row);
    }
    states.issues = needsIssueEnrich
      ? { page: 1, since: null, enrich: true }
      : { page: 1, since: await newest(githubIssues, githubIssues.updatedAt) };
    states.runs = { page: 1, day: await runsStartDay(ctx) };
    states.discussions = {
      page: 1,
      after: null,
      stopAt: await newest(githubDiscussions, githubDiscussions.updatedAt),
    };
  }
  if (states.commits) {
    const branch = repo?.defaultBranch ?? "main";
    const head = await ctx.client.branchHead(ctx.config.repoId, branch, ctx.signal);
    const known = ctx.commitsHead;
    states.commits.branch = branch;
    states.commits.head = head;
    if (mode === "new" && head && !known) {
      // No head kept yet (an install from before heads were kept): the
      // branch is read whole once, from its head now, so old commits merged
      // later are not missed; then its head is known.
      states.commits = { page: 1, branch, head, since: null };
      ctx.log(
        `GitHub ${ctx.config.repo}: reading ${branch} whole once, from its head ${head.slice(0, 7)}, to start following its head`,
      );
    } else if (mode === "new" && head && known) {
      if (known.sha === head) {
        // The default branch did not move: no commit is new.
        delete states.commits;
        if (known.branch !== branch) await saveHead(ctx.db, ctx, { branch, sha: head });
      } else {
        // What the branch gained since the last head (a new default branch too).
        states.commits = { page: 1, branch, head, base: known.sha, since: null };
        if (known.branch !== branch)
          ctx.log(
            `GitHub ${ctx.config.repo}: the default branch is now ${branch} (was ${known.branch}); reading the commits it adds`,
          );
      }
    }
  }
  // Stargazers (GraphQL) and discussions both need a token.
  if (!ctx.client.hasToken) {
    delete states.stars;
    ctx.stats.github.noStarList = true;
    skip(ctx, "star list: needs a token; only the daily star count is kept");
    delete states.discussions;
    skip(ctx, "discussions: need a token");
  } else if (repo && !repo.hasDiscussions) {
    delete states.discussions;
    skip(ctx, "discussions: turned off for this repo");
  }
  await ctx.db.transaction(async (tx) => {
    await saveWork(tx, ctx, WORK_SCOPE, "pass", { mode } satisfies PassState);
    for (const [list, state] of Object.entries(states))
      await saveWork(tx, ctx, WORK_SCOPE, `list:${list}`, state);
  });
  ctx.log(
    `GitHub ${ctx.config.repo}: ${mode === "history" ? "copying the full history" : "reading new items"}`,
  );
}

/** Lists still waiting in the pass. */
async function listsLeft(ctx: Ctx): Promise<GithubList[]> {
  const rows = await ctx.db
    .select({ key: syncWindowWork.key })
    .from(syncWindowWork)
    .where(and(workLane(ctx.connectorId), like(syncWindowWork.key, "list:%")));
  const keys = new Set(rows.map((r) => r.key.slice(5)));
  return GITHUB_LISTS.filter((l) => keys.has(l));
}

/** Reads lists page by page until the pass is done (true) or out of time (false). */
export async function continuePass(ctx: Ctx): Promise<boolean> {
  const pass = (await loadWork<PassState>(ctx, WORK_SCOPE, "pass")) ?? { mode: "history" };
  ctx.stats.github.pass = pass.mode;
  try {
    for (const list of await listsLeft(ctx)) {
      for (;;) {
        const state = await loadWork<ListState>(ctx, WORK_SCOPE, `list:${list}`);
        if (!state) break;
        if (!ctx.timeLeft()) return false;
        await readPage(ctx, list, state, pass).catch(async (error: unknown) => {
          // A 404 with a token can mean the token lost the repo (a private
          // repo's access was removed): then the key is refused and the sync
          // tries the next one. A list can also answer 404 for its own reasons
          // (a deleted branch), so the repo itself is asked first.
          if (!(ctx.client.hasToken && error instanceof HttpError && error.status === 404))
            throw error;
          const lost = await ctx.client.repo(ctx.config.repoId, undefined, ctx.signal).then(
            () => false,
            (repoError: unknown) => repoError instanceof HttpError && repoError.status === 404,
          );
          if (lost)
            throw new KeyRefused(`${describeError(error)} (this token cannot see the repo)`, error);
          throw error;
        });
        ctx.stats.github.pages = (ctx.stats.github.pages ?? 0) + 1;
      }
    }
  } finally {
    ctx.stats.github.listsLeft = await listsLeft(ctx);
  }
  await ctx.db.transaction(async (tx) => {
    await dropWork(tx, ctx, "pass");
    if (pass.mode === "history") await setCursor(tx, ctx.connectorId, "github_history", ctx.now());
  });
  ctx.stats.github.passFinished = true;
  ctx.log(
    `GitHub ${ctx.config.repo}: ${pass.mode === "history" ? "full history copied" : "new items read"}`,
  );
  return true;
}
