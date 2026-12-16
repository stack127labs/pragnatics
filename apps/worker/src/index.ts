// Pragnatics worker: one scheduled run. The service manager starts it every
// few minutes: launchd on a Mac, a systemd timer on Linux, or the Docker
// image's loop (scripts/docker/entrypoint.sh). It re-counts page keys, syncs every connector
// that is due, reads sites, then exits; the run's time is shared as
// planRun (packages/sync/src/run-plan.ts) says. Rules followed:
//
// - Catches up on its own: each connector's cursor says where to continue.
// - Safe to kill at any line: progress is saved per window, in one transaction.
// - Never stuck: a Postgres advisory lock per connector is released if the
//   process dies; a hard time limit ends the process if anything hangs.
// - Tells the truth: exits 1 with one clear line when a sync really failed.
//   A short network or server problem gets a grace period first.

import { analyticsDir, duckSettings, refreshAllAnalytics } from "@pragnatics/analytics";
import { PRAGNATICS_VERSION, readGeoSettings } from "@pragnatics/core";
import { createDb, requireEnv } from "@pragnatics/db";
import { readableSites, readSite } from "@pragnatics/site-reader";
import {
  adsSummary,
  bingSummary,
  describeError,
  ga4Summary,
  githubSummary,
  gscSummary,
  planRun,
  runDueConnectors,
  runPageKeyRecounts,
  runRawRetention,
  storageStatus,
  tagChores,
  updateGeoDatabase,
} from "@pragnatics/sync";
import { sql as q } from "drizzle-orm";

const RUN_MINUTES = Number(process.env.PRAGNATICS_RUN_MINUTES ?? 10);
const HARD_LIMIT_MS = (RUN_MINUTES + 3) * 60_000;
const startedAt = new Date();

// Last line of defence: if anything hangs past the limit, stop the process.
setTimeout(() => {
  console.error(
    `pragnatics-worker: FAILED — run exceeded ${HARD_LIMIT_MS / 60_000} minutes and was stopped`,
  );
  process.exit(1);
}, HARD_LIMIT_MS).unref();

const stamp = () => new Date().toISOString();
let failed = false;
let summary = "";

const { db, sql, close } = createDb(requireEnv("DATABASE_URL"), { max: 8 });
try {
  const log = (m: string) => console.log(`${stamp()}   ${m}`);
  // Projects whose site is read (every website project with a hostname, for
  // internal links and page groups): the syncs leave them time.
  const sites = await readableSites(db);
  const plan = planRun({
    startedAt: startedAt.getTime(),
    runMs: RUN_MINUTES * 60_000,
    readers: sites.length > 0,
  });
  const parts: string[] = [];

  // First, re-count stored page keys whose page rules changed (and fill
  // empty hostnames from the service once), in its own share of the run, so
  // it moves on every run however long the syncs could take; a big site
  // takes several runs, each continuing where the last stopped. Before the
  // site reader, so it reads with the new rules.
  const recounts = await runPageKeyRecounts(
    { db, sql },
    { deadline: plan.recountUntil, secretKey: requireEnv("PRAGNATICS_SECRET_KEY"), log },
  );
  for (const r of recounts) {
    if (r.status === "stopped") parts.push(`${r.name} page re-count continues next run`);
    if (r.status === "failed") parts.push(`${r.name} page re-count failed (it retries next run)`);
  }

  // Then every connector that is due, leaving the site reader its share.
  const results = await runDueConnectors(
    { db, sql },
    {
      trigger: "schedule",
      deadline: plan.connectorsUntil,
      secretKey: requireEnv("PRAGNATICS_SECRET_KEY"),
      log,
    },
  );
  for (const r of results) {
    const o = r.outcome;
    if (o.status === "failed") {
      parts.push(
        `${r.name} failed${r.alarm ? "" : " (temporary, within grace period)"}: ${o.error}`,
      );
      if (r.alarm) failed = true;
    } else if (o.status === "success" || o.status === "partial") {
      parts.push(
        o.stats.bing
          ? `${r.name} ${o.status}: ${bingSummary(o.stats)}`
          : o.stats.github
            ? `${r.name} ${o.status}: ${githubSummary(o.stats)}`
            : o.stats.gsc
              ? `${r.name} ${o.status}: ${gscSummary(o.stats)}`
              : o.stats.ga4
                ? `${r.name} ${o.status}: ${ga4Summary(o.stats)}`
                : o.stats.ads
                  ? `${r.name} ${o.status}: ${adsSummary(o.stats)}`
                  : `${r.name} ${o.status}: ${o.stats.pageviews} pageviews, ${o.stats.events} events`,
      );
    } else if (o.status === "skipped") {
      parts.push(`${r.name} skipped: ${o.reason}`);
    }
  }

  // Pragnatics' own tag: delete salts whose period has ended and old hour
  // counts, and bring the location database up to date (DB-IP once a month,
  // MaxMind checked once a week; at most 3 minutes of the run; a failed
  // download is tried again 6 hours later).
  try {
    const hasTag = await db.execute<{ n: number }>(
      q`select exists(select 1 from connectors where type = 'pragnatics')::int as n`,
    );
    // Only for a server that has a tag (no clean-up or download for nothing).
    if ((hasTag[0]?.n ?? 0) > 0) {
      try {
        await tagChores(db);
      } catch (error) {
        parts.push(`tag clean-up skipped: ${describeError(error)}`);
      }
      const geoSettings = readGeoSettings(process.env);
      const geo = await updateGeoDatabase({
        settings: geoSettings,
        deadline: new Date(Math.min(Date.now() + 3 * 60_000, plan.runUntil.getTime())),
      });
      log(geo.message);
      if (geo.status === "updated" || geo.status === "failed") parts.push(geo.message);
    }
  } catch (error) {
    parts.push(`location database: ${describeError(error)}`);
  }

  // Then read sites (internal links, page groups) with the time left (at least the
  // reader's share when the syncs kept to their deadline), at most 4
  // minutes, shared between projects. Network problems stop a read without
  // failing the run; the next run continues where this one stopped.
  const deadline = plan.readerUntil(Date.now()).getTime();
  for (const [index, site] of sites.entries()) {
    const left = deadline - Date.now();
    if (left < 10_000) break;
    const read = await readSite(db, site.id, {
      deadline: new Date(Date.now() + left / (sites.length - index)),
      log: (m) => console.log(`${stamp()}   ${site.name}: ${m}`),
    });
    if (read.status === "stopped") parts.push(`${site.name} site reading paused: ${read.reason}`);
  }

  // Then remove raw rows older than a project's limit (projects.raw_keep_months;
  // none by default), at most a minute, a batch at a time: a big backlog
  // goes on next run. The counting copy below drops the same days.
  try {
    const kept = await runRawRetention(
      { db },
      { deadline: new Date(Math.min(Date.now() + 60_000, plan.runUntil.getTime())), log },
    );
    for (const r of kept)
      if (r.paused) parts.push(`${r.name}: ${r.paused}`);
      else if (r.more) parts.push(`${r.name}: older raw rows are removed next run`);
  } catch (error) {
    parts.push(`raw-row retention skipped: ${describeError(error)}`);
  }
  // Low disk space: said in the run's line (not a failure), and in the app.
  const disk = await storageStatus(db, analyticsDir());
  if (disk.warning) parts.push(disk.warning);

  // Last, bring the counting copy (what stats answers read) up to date with
  // everything this run stored. It gets at least 2 minutes, inside the hard
  // limit; what is left waits for the next run. The server reads the same
  // folder (PRAGNATICS_ANALYTICS_DIR); the log names it, to compare with the server's.
  try {
    const limits = duckSettings();
    log(
      `counting copy folder ${analyticsDir()}, DuckDB ${limits.memoryLimit} memory, ${limits.threads} threads`,
    );
    const until = Math.max(plan.runUntil.getTime(), Date.now() + 2 * 60_000);
    const counted = await refreshAllAnalytics(
      { db, sql },
      { deadline: new Date(until), log: (m) => console.log(`${stamp()}   ${m}`) },
    );
    const waiting = counted.reduce((n, r) => n + r.waiting, 0);
    if (waiting) parts.push(`counting copy: ${waiting} parts left for the next run`);
  } catch (error) {
    failed = true;
    parts.push(`counting copy failed: ${describeError(error)}`);
  }
  summary = parts.length > 0 ? parts.join("; ") : "nothing due";
} catch (error) {
  failed = true;
  summary = describeError(error);
} finally {
  await close().catch(() => {});
}

console.log(
  `${stamp()} pragnatics-worker ${PRAGNATICS_VERSION}: ${failed ? "FAILED — " : "ok — "}${summary}`,
);
process.exit(failed ? 1 : 0);
