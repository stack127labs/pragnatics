// The repo's numbers as a snapshot: a new row only when something changed, and the newest one stored.
import type { GithubRepo } from "@pragnatics/connectors";
import { desc } from "drizzle-orm";
import { same, upsert } from "../bing.ts";
import { type Ctx, githubRepoDaily, type Tx } from "./context.ts";
import { base, byConnector, counted, today } from "./writes.ts";

const REPO_FIELDS = [
  "fullName",
  "stars",
  "forks",
  "watchers",
  "size",
  "defaultBranch",
  "topics",
  "archived",
  "hasDiscussions",
  "pushedAt",
  "repoCreatedAt",
  "license",
];

export async function snapshotRepo(tx: Tx, ctx: Ctx, r: GithubRepo) {
  const row = {
    ...base(ctx),
    day: today(ctx),
    fullName: r.fullName,
    stars: r.stars,
    forks: r.forks,
    watchers: r.watchers,
    size: r.size,
    defaultBranch: r.defaultBranch,
    topics: r.topics,
    archived: r.archived,
    hasDiscussions: r.hasDiscussions,
    pushedAt: r.pushedAt,
    repoCreatedAt: r.createdAt,
    license: r.license,
  };
  const [old] = await tx
    .select()
    .from(githubRepoDaily)
    .where(byConnector(ctx, githubRepoDaily))
    .orderBy(desc(githubRepoDaily.day))
    .limit(1);
  if (old && same(old, row, REPO_FIELDS)) return;
  counted(
    ctx,
    await upsert(tx, githubRepoDaily, [githubRepoDaily.connectorId, githubRepoDaily.day], [row]),
  );
}

/** The newest repo snapshot Pragnatics has. */
export async function latestRepo(ctx: Ctx) {
  const [row] = await ctx.db
    .select()
    .from(githubRepoDaily)
    .where(byConnector(ctx, githubRepoDaily))
    .orderBy(desc(githubRepoDaily.day))
    .limit(1);
  return row;
}
