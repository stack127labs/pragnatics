// The daily job: repo numbers, languages, weekly code churn, contributors and releases (traffic is in traffic.ts), then the start of a new list pass.
import {
  type GithubReject,
  type GithubRelease,
  HttpError,
  stableJson,
} from "@pragnatics/connectors";
import { and, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import { setCursor, upsert } from "../bing.ts";
import { KeyRefused } from "../credentials.ts";
import { describeError } from "../engine.ts";
import {
  type Ctx,
  connectors,
  ENRICH_SCOPE,
  ETAG_SCOPE,
  githubCodeFrequency,
  githubContributors,
  githubLanguages,
  githubReleaseAssets,
  githubReleases,
  MAX_CONTRIBUTOR_PAGES,
  RELEASES_SCOPE,
  syncWindowWork,
  type Tx,
} from "./context.ts";
import { startPass } from "./list-pass.ts";
import { latestRepo, snapshotRepo } from "./repo-snapshot.ts";
import { trafficJob } from "./traffic.ts";
import {
  base,
  byConnector,
  counted,
  isRefusal,
  loadWork,
  saveRejects,
  saveWork,
  skip,
  today,
} from "./writes.ts";

// ---------------------------------------------------------------------------
// Daily job: snapshots, traffic, contributors, releases
// ---------------------------------------------------------------------------

export async function dailyJob(ctx: Ctx) {
  const { client, signal, db } = ctx;
  const { repoId } = ctx.config;
  const etag = (key: string) => loadWork<string>(ctx, ETAG_SCOPE, key);
  const keepEtag = (tx: Tx, key: string, value: string | null) =>
    value && client.hasToken ? saveWork(tx, ctx, ETAG_SCOPE, key, value) : Promise.resolve();

  // The repo. Its new name (after a rename or move) is saved in the settings.
  // GitHub answers 404 when a token lost access to a private repo: that key
  // is refused, so the sync tries the next one.
  // Bypass the cached ETag at most once when an older snapshot predates migration 0054.
  const previousRepo = await latestRepo(ctx);
  const repoMetaDone = (await loadWork<boolean>(ctx, ENRICH_SCOPE, "repo-meta")) === true;
  const needRepoMeta =
    !repoMetaDone && previousRepo !== undefined && previousRepo.repoCreatedAt === null;
  const repoEtag = needRepoMeta ? undefined : await etag("repo");
  const repo = await client.repo(repoId, repoEtag, signal).catch((error: unknown) => {
    if (client.hasToken && error instanceof HttpError && error.status === 404)
      throw new KeyRefused(`${describeError(error)} (this token cannot see the repo)`, error);
    throw error;
  });
  if (repo.repo) {
    const r = repo.repo;
    await db.transaction(async (tx) => {
      await snapshotRepo(tx, ctx, r);
      if (r.fullName !== ctx.config.repo) {
        ctx.log(`GitHub: ${ctx.config.repo} is now ${r.fullName}`);
        ctx.config = { ...ctx.config, repo: r.fullName };
        await tx
          .update(connectors)
          // Merged: the connector's other fields (commitsHead) stay.
          .set({
            config: sql`${connectors.config} || ${JSON.stringify({ repo: r.fullName })}::jsonb`,
            updatedAt: new Date(),
          })
          .where(eq(connectors.id, ctx.connectorId));
      }
      if (!repoMetaDone) await saveWork(tx, ctx, ENRICH_SCOPE, "repo-meta", true);
      await keepEtag(tx, "repo", repo.etag);
    });
  }

  const languages = await client.languages(repoId, await etag("languages"), signal);
  if (languages.languages) {
    const bytes = languages.languages;
    await db.transaction(async (tx) => {
      const [old] = await tx
        .select({ bytes: githubLanguages.bytes })
        .from(githubLanguages)
        .where(byConnector(ctx, githubLanguages))
        .orderBy(desc(githubLanguages.day))
        .limit(1);
      if (!old || stableJson(old.bytes) !== stableJson(bytes))
        counted(
          ctx,
          await upsert(
            tx,
            githubLanguages,
            [githubLanguages.connectorId, githubLanguages.day],
            [{ ...base(ctx), day: today(ctx), bytes }],
          ),
        );
      await keepEtag(tx, "languages", languages.etag);
    });
  }

  await codeFrequencyJob(ctx, etag, keepEtag);
  await trafficJob(ctx, etag, keepEtag);
  await contributorsJob(ctx);
  await releasesJob(ctx);
  await startPass(ctx);
  await setCursor(db, ctx.connectorId, "github_daily", ctx.now());
  ctx.log(`GitHub daily: ${ctx.config.repo} done`);
}

/**
 * Weekly code churn (/stats/code_frequency): lines added and deleted per UTC
 * Sunday week. 202 (still computing) and 422 (>10,000 commits) are normal
 * GitHub states, recorded honestly without failing the run.
 */
async function codeFrequencyJob(
  ctx: Ctx,
  etag: (key: string) => Promise<string | undefined>,
  keepEtag: (tx: Tx, key: string, value: string | null) => Promise<void>,
) {
  const answer = await ctx.client.codeFrequency(
    ctx.config.repoId,
    await etag("code_frequency"),
    ctx.signal,
  );
  if (answer.status === "not_modified") {
    ctx.stats.github.codeFrequencyStatus = "ok";
    return;
  }
  if (answer.status === "computing") {
    ctx.stats.github.codeFrequencyStatus = "computing";
    skip(ctx, "code frequency: GitHub is still computing it; will retry next sync");
    return;
  }
  if (answer.status === "unavailable") {
    ctx.stats.github.codeFrequencyStatus = "unavailable";
    skip(ctx, "code frequency: GitHub skips repos with over 10,000 commits");
    return;
  }
  const weeks = answer.weeks;
  ctx.stats.github.codeFrequencyStatus = "ok";
  if (!weeks) return;
  await ctx.db.transaction(async (tx) => {
    // Replace the saved week set atomically when GitHub returned a complete,
    // valid list (so removed/rewritten weeks never linger as stale counts).
    if (weeks.rejected.length === 0) {
      const keepWeeks = weeks.rows.map((w) => w.week);
      if (keepWeeks.length === 0) {
        await tx.delete(githubCodeFrequency).where(byConnector(ctx, githubCodeFrequency));
      } else {
        await tx
          .delete(githubCodeFrequency)
          .where(
            and(
              byConnector(ctx, githubCodeFrequency),
              notInArray(githubCodeFrequency.week, keepWeeks),
            ),
          );
      }
    }
    counted(
      ctx,
      await upsert(
        tx,
        githubCodeFrequency,
        [githubCodeFrequency.connectorId, githubCodeFrequency.week],
        weeks.rows.map((w) => ({ ...base(ctx), ...w })),
      ),
    );
    await saveRejects(tx, ctx, weeks.rejected);
    await keepEtag(tx, "code_frequency", answer.etag);
  });
}

/** Contributors and their commit counts: a new row only when a count changed. */
async function contributorsJob(ctx: Ctx) {
  const { client, signal } = ctx;
  const found = new Map<string, number>();
  const rejected: GithubReject[] = [];
  let complete = false;
  try {
    for (let page = 1; page <= MAX_CONTRIBUTOR_PAGES; page++) {
      const answer = await client.contributors(ctx.config.repoId, page, signal);
      for (const c of answer.rows) found.set(c.login, c.commits);
      rejected.push(...answer.rejected);
      if (!answer.hasNext) {
        complete = true;
        break;
      }
    }
  } catch (error) {
    // Very large repos: GitHub refuses ("too large"). Keep what Pragnatics has and say so.
    if (!isRefusal(error)) throw error;
    skip(ctx, `contributors: ${describeError(error)}`);
    return;
  }
  if (!complete) skip(ctx, "contributors: GitHub lists only the top 500");
  await ctx.db.transaction(async (tx) => {
    const latest = await tx
      .selectDistinctOn([githubContributors.login])
      .from(githubContributors)
      .where(byConnector(ctx, githubContributors))
      .orderBy(githubContributors.login, desc(githubContributors.day));
    const before = new Map(latest.map((r) => [r.login, r]));
    const day = today(ctx);
    const changed = [
      ...[...found]
        .filter(([login, commits]) => {
          const old = before.get(login);
          return !old || old.gone || old.commits !== commits;
        })
        .map(([login, commits]) => ({ ...base(ctx), login, day, commits, gone: false })),
      ...latest
        .filter((r) => complete && !r.gone && !found.has(r.login))
        .map((r) => ({ ...base(ctx), login: r.login, day, commits: r.commits, gone: true })),
    ];
    counted(
      ctx,
      await upsert(
        tx,
        githubContributors,
        [githubContributors.connectorId, githubContributors.login, githubContributors.day],
        changed,
      ),
    );
    await saveRejects(tx, ctx, rejected);
  });
}

/**
 * Every release, and a download count row for each file whose count changed.
 * Saved page by page: the next page is kept in `sync_window_work` (scope
 * `github-releases`), so a stop continues there when the daily job runs again.
 */
async function releasesJob(ctx: Ctx) {
  const { client, signal } = ctx;
  for (let page = (await loadWork<number>(ctx, RELEASES_SCOPE, "page")) ?? 1; ; page++) {
    const answer = await client.releases(ctx.config.repoId, page, signal);
    await ctx.db.transaction(async (tx) => {
      await saveReleases(tx, ctx, answer.rows, answer.rejected);
      if (answer.hasNext) await saveWork(tx, ctx, RELEASES_SCOPE, "page", page + 1);
      else
        await tx
          .delete(syncWindowWork)
          .where(
            and(
              eq(syncWindowWork.connectorId, ctx.connectorId),
              eq(syncWindowWork.scope, RELEASES_SCOPE),
            ),
          );
    });
    if (!answer.hasNext) {
      ctx.stats.github.releasesCheckedDay = today(ctx);
      break;
    }
  }
}

async function saveReleases(tx: Tx, ctx: Ctx, releases: GithubRelease[], rejected: GithubReject[]) {
  counted(
    ctx,
    await upsert(
      tx,
      githubReleases,
      [githubReleases.connectorId, githubReleases.releaseId],
      releases.map(({ assets: _, ...r }) => ({ ...base(ctx), ...r })),
    ),
  );
  const assetIds = releases.flatMap((r) => r.assets.map((a) => a.assetId));
  const latest = assetIds.length
    ? await tx
        .selectDistinctOn([githubReleaseAssets.assetId])
        .from(githubReleaseAssets)
        .where(
          and(
            byConnector(ctx, githubReleaseAssets),
            inArray(githubReleaseAssets.assetId, assetIds),
          ),
        )
        .orderBy(githubReleaseAssets.assetId, desc(githubReleaseAssets.day))
    : [];
  const before = new Map(latest.map((r) => [r.assetId, r]));
  const day = today(ctx);
  const changed = releases.flatMap((r) =>
    r.assets
      .filter((a) => {
        const old = before.get(a.assetId);
        return !old || old.downloads !== a.downloads || old.name !== a.name;
      })
      .map((a) => ({ ...base(ctx), ...a, day, releaseId: r.releaseId })),
  );
  counted(
    ctx,
    await upsert(
      tx,
      githubReleaseAssets,
      [githubReleaseAssets.connectorId, githubReleaseAssets.assetId, githubReleaseAssets.day],
      changed,
    ),
  );
  await saveRejects(tx, ctx, rejected);
}
