// One page of one list (stars, forks, commits, issues, runs, discussions): its rows and the next place saved in one transaction, with the shape of a pass's saved place.

import { type GithubReject, HttpError } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import { upsert } from "../bing.ts";
import {
  type CommitsHead,
  type Ctx,
  connectors,
  DAY,
  ENRICH_SCOPE,
  type GithubList,
  githubCommits,
  githubDiscussions,
  githubForks,
  githubIssues,
  githubRuns,
  githubStars,
  syncRejects,
  type Tx,
  WORK_SCOPE,
} from "./context.ts";
import {
  base,
  byConnector,
  counted,
  dropWork,
  saveRejects,
  saveWork,
  skip,
  today,
} from "./writes.ts";

/** Keeps the head the commits are read to, in the given transaction. */
export async function saveHead(tx: Tx, ctx: Ctx, head: CommitsHead) {
  await tx
    .update(connectors)
    .set({ config: sql`${connectors.config} || ${JSON.stringify({ commitsHead: head })}::jsonb` })
    .where(eq(connectors.id, ctx.connectorId));
  ctx.commitsHead = head;
}

// ---------------------------------------------------------------------------
// Lists: a pass reads each list page by page and saves its place after every page
// ---------------------------------------------------------------------------

export interface ListState {
  page: number;
  /** Commits and issues: only what changed since this time. */
  since?: string | null;
  /** Commits: the branch read. */
  branch?: string;
  /** Commits: the branch's head when the pass started; kept as config.commitsHead when read. */
  head?: string | null;
  /** Commits: the head read last time; the commits from it to `head` are read (compare). */
  base?: string | null;
  /** Commits: how many commits this read got so far (stored or rejected), to check it was not cut short. */
  got?: number;
  /** Runs in a "new" pass: the UTC day being read (one day per query, under GitHub's 1,000 cap). */
  day?: string | null;
  /**
   * Runs: a part of `day` (first and last second, ISO), used when the day has
   * more runs than GitHub lists for one query.
   */
  from?: string | null;
  to?: string | null;
  /** Stars and discussions: GraphQL cursor, direction, and time to stop at in a "new" pass. */
  after?: string | null;
  stopAt?: string | null;
  direction?: "ASC" | "DESC";
  /** Issues: true during the one-time full backfill for comments/reactions after migration 0054. */
  enrich?: boolean;
}

export interface PassState {
  mode: "history" | "new";
}

export const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** GitHub lists at most this many runs for a query filtered by `created`. */
const RUNS_CAP = 1000;
/** A time in GitHub's search form, to the second: 2026-11-23T00:00:00Z. */
const searchTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** One page of one list: its rows and the next place (or the end) in one transaction. */
export async function readPage(ctx: Ctx, list: GithubList, state: ListState, pass: PassState) {
  const { client, signal } = ctx;
  const { repoId } = ctx.config;
  const key = `list:${list}`;
  let next: ListState | null = null;
  let write: (tx: Tx) => Promise<number>;
  let rejected: GithubReject[] = [];
  const after = (hasNext: boolean) => (hasNext ? { ...state, page: state.page + 1 } : null);

  if (list === "stars") {
    if (!client.hasToken) {
      ctx.stats.github.noStarList = true;
      skip(ctx, "star list: needs a token; only the daily star count is kept");
      next = null;
      write = async () => 0;
    } else {
      let refused = false;
      const direction = state.direction ?? (pass.mode === "history" ? "ASC" : "DESC");
      const answer = await client
        .starsGraphql(ctx.config.repo, state.after ?? null, direction, signal)
        .catch((error) => {
          // GitHub refuses the star list to tokens that lack access (403).
          // The daily star count still comes from the repo snapshot, so this is
          // a normal state. A 404 is not this refusal: continuePass checks if
          // the token lost access to the repo.
          if (error instanceof HttpError && error.status === 403) {
            refused = true;
            ctx.stats.github.noStarList = true;
            skip(
              ctx,
              "star list: GitHub refuses it to this token; only the daily star count is kept",
            );
            return { rows: [], rejected: [], hasNext: false, endCursor: null };
          }
          throw error;
        });
      if (!refused) ctx.stats.github.noStarList = false;
      rejected = answer.rejected;
      const stopAt = direction === "DESC" && state.stopAt ? Date.parse(state.stopAt) : null;
      const reachedOld = stopAt !== null && answer.rows.some((r) => r.starredAt.getTime() < stopAt);
      next =
        !refused && answer.hasNext && answer.endCursor && !reachedOld
          ? { ...state, page: state.page + 1, after: answer.endCursor, direction }
          : null;
      write = (tx) =>
        upsert(
          tx,
          githubStars,
          [githubStars.connectorId, githubStars.login],
          answer.rows.map((r) => ({ ...base(ctx), ...r })),
        );
    }
  } else if (list === "forks") {
    const answer = await client.forks(repoId, state.page, signal);
    rejected = answer.rejected;
    next = after(answer.hasNext);
    write = (tx) =>
      upsert(
        tx,
        githubForks,
        [githubForks.connectorId, githubForks.forkId],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
  } else if (list === "commits") {
    const empty = { rows: [], rejected: [], hasNext: false };
    let gone = false;
    const answer =
      state.base && state.head
        ? await client
            .compareCommits(repoId, state.base, state.head, state.page, signal)
            .catch((error) => {
              // The last head is gone (a force push removed it): the branch
              // is read whole again from its head.
              if (error instanceof HttpError && (error.status === 404 || error.status === 422)) {
                gone = true;
                return empty;
              }
              throw error;
            })
        : await client
            .commits(
              repoId,
              state.head ?? state.branch ?? "main",
              state.page,
              state.since ?? null,
              signal,
            )
            .catch((error) => {
              // An empty repo answers 409 ("Git Repository is empty"): nothing to read.
              if (error instanceof HttpError && error.status === 409) return empty;
              throw error;
            });
    rejected = answer.rejected;
    const compare = Boolean(state.base && state.head) && !gone;
    const got = (state.got ?? 0) + answer.rows.length + answer.rejected.length;
    // An empty page is the end of what GitHub gives, even if it says there is more.
    const more = answer.hasNext && answer.rows.length + answer.rejected.length > 0;
    const total = "total" in answer && typeof answer.total === "number" ? answer.total : 0;
    // GitHub's compare lists a limited number of commits: a compare that
    // ended short of its total is read again as the whole branch from its head.
    const short = compare && !more && got < total;
    const whole = { page: 1, branch: state.branch, head: state.head, since: null, got: 0 };
    next = gone || short ? whole : more ? { ...state, page: state.page + 1, got } : null;
    if (gone)
      ctx.log(
        `GitHub ${ctx.config.repo}: the last known head ${state.base?.slice(0, 7)} is gone; reading ${state.branch} whole`,
      );
    if (short)
      ctx.log(
        `GitHub ${ctx.config.repo}: GitHub's compare gave ${got} of ${total} new commits; reading ${state.branch} whole from its head`,
      );
    const head = state.head && state.branch ? { branch: state.branch, sha: state.head } : null;
    write = async (tx) => {
      const n = await upsert(
        tx,
        githubCommits,
        [githubCommits.connectorId, githubCommits.sha],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
      // The list is read to its end: the head it was read to is kept, only
      // when that head's commit is stored (a list cut short never moves it),
      // or GitHub listed it and it was set aside (a row Pragnatics could not
      // read): GitHub has the commit, so it is a safe head to compare from,
      // and the branch is not read whole again every day for it.
      if (!next && head) {
        const setAside = `commits:${head.sha}`;
        const [found] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(githubCommits)
          .where(and(byConnector(ctx, githubCommits), eq(githubCommits.sha, head.sha)));
        const [aside] = answer.rejected.some((r) => r.sourceId === setAside)
          ? [{ n: 1 }]
          : await tx
              .select({ n: sql<number>`count(*)::int` })
              .from(syncRejects)
              .where(
                and(
                  eq(syncRejects.connectorId, ctx.connectorId),
                  eq(syncRejects.kind, "github"),
                  eq(syncRejects.sourceId, setAside),
                ),
              );
        if (found?.n || aside?.n) await saveHead(tx, ctx, head);
        else
          ctx.log(
            `GitHub ${ctx.config.repo}: the head ${head.sha.slice(0, 7)} of ${head.branch} was not in what GitHub listed; its head is not moved, the next pass reads from the last one`,
          );
      }
      return n;
    };
  } else if (list === "issues") {
    const answer = await client.issues(repoId, state.page, state.since ?? null, signal);
    rejected = answer.rejected;
    next = after(answer.hasNext);
    write = async (tx) => {
      const n = await upsert(
        tx,
        githubIssues,
        [githubIssues.connectorId, githubIssues.number],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
      // Mark one-time enrichment complete only when the full scan started with enrichment support.
      if (!next && state.enrich) await saveWork(tx, ctx, ENRICH_SCOPE, "issues-engagement", true);
      return n;
    };
  } else if (list === "runs") {
    const day = state.day ?? null;
    // The part of the day to read: the whole day, or a smaller window (see below).
    const dayStart = day ? Date.parse(`${day}T00:00:00Z`) : 0;
    const dayEnd = dayStart + DAY - 1000;
    const from = state.from ? Date.parse(state.from) : dayStart;
    const to = state.to ? Date.parse(state.to) : dayEnd;
    const whole = from === dayStart && to === dayEnd;
    const created = !day ? null : whole ? day : `${searchTime(from)}..${searchTime(to)}`;
    const answer = await client.runs(repoId, state.page, created, signal);
    rejected = answer.rejected;
    const tooMany = day !== null && state.page === 1 && answer.total > RUNS_CAP;
    if (tooMany && to > from) {
      // GitHub lists only 1,000 runs per query: read the first half of the window
      // first, and the rest of the day after it (halved again while still too many).
      const half = from + Math.floor((to - from) / 2000) * 1000;
      next = { ...state, page: 1, from: searchTime(from), to: searchTime(half) };
    } else {
      if (tooMany)
        skip(ctx, `runs: GitHub lists only 1,000 of ${answer.total} runs at ${searchTime(from)}`);
      if (answer.hasNext) next = { ...state, page: state.page + 1 };
      else if (day && to < dayEnd)
        next = { ...state, page: 1, from: searchTime(to + 1000), to: searchTime(dayEnd) };
      else if (day && day < today(ctx))
        next = { ...state, page: 1, day: addDays(day, 1), from: null, to: null };
    }
    write = (tx) =>
      upsert(
        tx,
        githubRuns,
        [githubRuns.connectorId, githubRuns.runId],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
  } else {
    const direction = pass.mode === "history" ? "ASC" : "DESC";
    const answer = await client.discussions(
      ctx.config.repo,
      state.after ?? null,
      direction,
      signal,
    );
    rejected = answer.rejected;
    const stopAt = state.stopAt ? Date.parse(state.stopAt) : null;
    const reachedOld = stopAt !== null && answer.rows.some((r) => r.updatedAt.getTime() < stopAt);
    if (answer.enabled && answer.hasNext && !reachedOld)
      next = { ...state, page: state.page + 1, after: answer.endCursor };
    write = (tx) =>
      upsert(
        tx,
        githubDiscussions,
        [githubDiscussions.connectorId, githubDiscussions.number],
        answer.rows.map((r) => ({ ...base(ctx), ...r })),
      );
  }

  await ctx.db.transaction(async (tx) => {
    counted(ctx, await write(tx));
    await saveRejects(tx, ctx, rejected);
    if (next) await saveWork(tx, ctx, WORK_SCOPE, key, next);
    else await dropWork(tx, ctx, key);
  });
}
