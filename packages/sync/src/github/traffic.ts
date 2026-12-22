// Traffic: views and clones per day from the first key that may read them, and the top 10 referrers and pages as snapshots.
import { type GithubClient, type GithubPopularRow, stableJson } from "@pragnatics/connectors";
import { type schema, setTrafficAccess } from "@pragnatics/db";
import { and, desc, eq } from "drizzle-orm";
import { upsert } from "../bing.ts";
import { describeError } from "../engine.ts";
import { type Ctx, githubPopular, githubTraffic, type OtherKey, type Tx } from "./context.ts";
import { base, byConnector, counted, noAccess, saveRejects, skip, today } from "./writes.ts";

/**
 * Views and clones per day (GitHub's whole 14-day window is written again),
 * then the top 10 referrers and pages. Traffic needs write access, which not
 * every key has: each key is asked once (this run's key first) and the first
 * that can read traffic copies it. Each project's link records whether its own
 * key can, and answers show traffic only to those projects. No key that can
 * read it is a normal "no traffic access" state.
 */
export async function trafficJob(
  ctx: Ctx,
  etag: (key: string) => Promise<string | undefined>,
  keepEtag: (tx: Tx, key: string, value: string | null) => Promise<void>,
) {
  const { signal, db } = ctx;
  const { repoId } = ctx.config;
  if (ctx.keyProject === null || ctx.keyStored === null) {
    ctx.stats.github.noTrafficAccess = true;
    skip(ctx, "traffic: needs a token with write access");
    return;
  }
  const keys: OtherKey[] = [
    { projectId: ctx.keyProject, stored: ctx.keyStored, client: ctx.client },
    ...(await ctx.otherKeys()),
  ];
  let reader: { client: GithubClient; views: GithubTraffic } | undefined;
  for (const key of keys) {
    let access: boolean;
    try {
      const views = await key.client.traffic(repoId, "views", await etag("views"), signal);
      reader ??= { client: key.client, views };
      access = true;
    } catch (error) {
      if (noAccess(error)) access = false;
      else if (key.client === ctx.client) throw error;
      else {
        // Another project's key could not be checked now (a limit, a network
        // error): its access stays as it was, and this run goes on.
        ctx.log(`GitHub: could not check traffic access of another key: ${describeError(error)}`);
        continue;
      }
    }
    await setTrafficAccess(db, ctx.connectorId, key.projectId, access, key.stored);
  }
  if (!reader) {
    ctx.stats.github.noTrafficAccess = true;
    skip(ctx, "traffic: no token can read it (it needs write access to this repo)");
    return;
  }
  const { client } = reader;
  for (const kind of ["views", "clones"] as const) {
    let answer: GithubTraffic;
    try {
      answer =
        kind === "views"
          ? reader.views
          : await client.traffic(repoId, kind, await etag(kind), signal);
    } catch (error) {
      if (!noAccess(error)) throw error;
      ctx.stats.github.noTrafficAccess = true;
      skip(ctx, "traffic: the token has no write access to this repo");
      return;
    }
    const days = answer.days;
    if (!days) continue;
    await db.transaction(async (tx) => {
      const rows = days.rows.map((d) =>
        kind === "views"
          ? { ...base(ctx), day: d.day, views: d.count, viewUniques: d.uniques }
          : { ...base(ctx), day: d.day, clones: d.count, cloneUniques: d.uniques },
      );
      counted(
        ctx,
        await upsert(tx, githubTraffic, [githubTraffic.connectorId, githubTraffic.day], rows),
      );
      await saveRejects(tx, ctx, days.rejected);
      await keepEtag(tx, kind, answer.etag);
    });
  }
  for (const kind of ["referrer", "path"] as const) {
    const answer = await client.popular(repoId, kind, await etag(kind), signal);
    const list = answer.rows;
    if (!list) continue;
    await db.transaction(async (tx) => {
      await snapshotPopular(tx, ctx, kind, list.rows);
      await saveRejects(tx, ctx, list.rejected);
      await keepEtag(tx, kind, answer.etag);
    });
  }
}

type GithubTraffic = Awaited<ReturnType<GithubClient["traffic"]>>;

/** The item of the marker row saved when a top 10 list became empty. */
export const EMPTY_LIST = "";

/** The top 10 list as one snapshot: saved only when the list changed. */
async function snapshotPopular(
  tx: Tx,
  ctx: Ctx,
  kind: schema.GithubPopularKind,
  rows: GithubPopularRow[],
) {
  const scope = and(byConnector(ctx, githubPopular), eq(githubPopular.kind, kind));
  const [newest] = await tx
    .select({ day: githubPopular.day })
    .from(githubPopular)
    .where(scope)
    .orderBy(desc(githubPopular.day))
    .limit(1);
  const key = (list: { item: string; title: string | null; count: number; uniques: number }[]) =>
    stableJson(
      list
        .map((r) => ({ item: r.item, title: r.title, count: r.count, uniques: r.uniques }))
        .sort((a, b) => a.item.localeCompare(b.item)),
    );
  if (newest) {
    const old = await tx
      .select()
      .from(githubPopular)
      .where(and(scope, eq(githubPopular.day, newest.day)));
    if (key(old.filter((r) => r.item !== EMPTY_LIST)) === key(rows)) return;
  } else if (rows.length === 0) return;
  const day = today(ctx);
  await tx.delete(githubPopular).where(and(scope, eq(githubPopular.day, day)));
  // A list that became empty is kept as one marker row, so the old list does not look current.
  const values = rows.length
    ? rows.map((r) => ({ ...base(ctx), kind, day, ...r }))
    : [{ ...base(ctx), kind, day, item: EMPTY_LIST, title: null, count: 0, uniques: 0 }];
  await tx.insert(githubPopular).values(values).onConflictDoNothing();
  counted(ctx, values.length);
}
