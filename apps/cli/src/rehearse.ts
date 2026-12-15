import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillVisitSummaries } from "@pragnatics/core";
import { createDb, requireEnv, runMigrations, withDatabaseMaintenance } from "@pragnatics/db";

const liveUrl = new URL(requireEnv("DATABASE_URL"));
const live = createDb(liveUrl.href, { max: 1 });
const adminUrl = new URL(liveUrl);
adminUrl.pathname = "/postgres";
const admin = createDb(adminUrl.href, { max: 1 });
const copyName = `pragnatics_rehearsal_${randomUUID().replaceAll("-", "")}`;
const copyUrl = new URL(liveUrl);
copyUrl.pathname = `/${copyName}`;
const dumpDir = mkdtempSync(join(tmpdir(), "pragnatics-rehearsal-"));
const dumpPath = join(dumpDir, "pragnatics.dump");
const env = {
  ...process.env,
  PGHOST:
    liveUrl.searchParams.get("host") ??
    (liveUrl.hostname.replace(/^\[|\]$/g, "") || process.env.PGHOST),
  PGPORT: liveUrl.searchParams.get("port") || liveUrl.port || process.env.PGPORT,
  PGUSER: decodeURIComponent(liveUrl.username) || process.env.PGUSERNAME || process.env.PGUSER,
  PGPASSWORD: decodeURIComponent(liveUrl.password) || process.env.PGPASSWORD,
  PGSSLMODE: liveUrl.searchParams.get("sslmode") ?? process.env.PGSSLMODE,
  PGTZ: "UTC",
};

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { env, stdio: "inherit" });
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} failed (${result.error?.message ?? result.status ?? result.signal})`,
    );
}

async function counts(conn: typeof live) {
  const tables = [
    "projects",
    "connectors",
    "visitors",
    "visits",
    "pageviews",
    "events",
    "event_properties",
    "sync_runs",
    "sync_checks",
    "sync_rejects",
    "sync_state",
  ];
  const out: Record<string, string> = {};
  for (const table of tables) {
    const [row] = await conn.sql<{ count: string }[]>`select count(*) from ${conn.sql(table)}`;
    if (!row) throw new Error(`No count returned for ${table}`);
    out[table] = row.count;
  }
  return out;
}

async function sanity(conn: typeof live) {
  const [row] = await conn.sql`
    select
      (select count(*) from drizzle.__drizzle_migrations) as migrations,
      (select count(*) from events where has_properties and properties_fetched_at is null) as pending_properties,
      (select count(*) from events where has_properties and properties_fetched_at is null
        and occurred_at < now() - interval '90 days') as pending_older_than_90_days,
      (select count(*) from visits where summary_updated_at is null) as missing_summaries,
      (select count(*) from visits where utm_source is not null or utm_medium is not null
         or utm_campaign is not null or utm_term is not null or utm_content is not null
         or click_id_type is not null) as campaign_visits`;
  return row;
}

let created = false;
try {
  const [dbInfo] = await live.sql<{ name: string }[]>`select current_database() as name`;
  if (!dbInfo || dbInfo.name === copyName) throw new Error("Could not identify the live database");
  console.log(`Rehearsing ${dbInfo.name} on ${copyName}`);
  run("pg_dump", ["--format=custom", "--no-password", "--file", dumpPath, "--dbname", dbInfo.name]);
  await admin.sql`create database ${admin.sql(copyName)}`;
  created = true;
  run("pg_restore", [
    "--exit-on-error",
    "--no-owner",
    "--no-privileges",
    "--no-password",
    "--dbname",
    copyName,
    dumpPath,
  ]);

  const copy = createDb(copyUrl.href, { max: 2, lockTimeoutMs: 15_000 });
  try {
    const [info] = await copy.sql`select current_database() as name`;
    if (info?.name !== copyName)
      throw new Error("Refusing to migrate a database other than the rehearsal copy");
    const before = await counts(copy);
    const beforeSanity = await sanity(copy);
    console.log("Before rows", JSON.stringify(before));
    console.log("Before checks", JSON.stringify(beforeSanity));
    await withDatabaseMaintenance(copy, () => runMigrations(copy.db, console.log));
    const summaryStarted = performance.now();
    const updated = await backfillVisitSummaries(copy.db);
    console.log(
      `Visit summary backfill: ${((performance.now() - summaryStarted) / 1000).toFixed(2)} s.`,
    );
    const after = await counts(copy);
    const afterSanity = await sanity(copy);
    const [derived] = await copy.sql`
      select coalesce(sum(pageview_count), 0) as summary_pageviews,
        coalesce(sum(event_count), 0) as summary_events,
        count(*) filter (where not engaged) as summary_bounces,
        coalesce(sum(duration_seconds), 0) as summary_seconds,
        -- Pragnatics' engaged visit: 10 seconds or more,
        -- 2 pageviews or more, or a key event. A visit that meets the rule must be engaged.
        count(*) filter (where not engaged and (duration_seconds >= 10 or pageview_count >= 2))
          as invalid_engaged_flags,
        count(*) filter (where campaign_query_at_source_limit) as campaigns_at_umami_limit,
        (select count(*) from events where not engagement_only) as imported_events,
        (select count(*) from visitors
          where num_nonnulls(device, browser, os, screen, language, country, region, city) > 0)
          as visitors_with_attributes
      from visits`;
    console.log("After rows", JSON.stringify(after));
    console.log(
      "After checks",
      JSON.stringify({ ...afterSanity, backfilled_visits: updated, ...derived }),
    );
    for (const [table, count] of Object.entries(before)) {
      // Migrations may reset cursors; raw rows and check history must survive.
      if (table !== "sync_state" && after[table] !== count)
        throw new Error(`${table} row count changed from ${count} to ${after[table]}`);
    }
    if (
      afterSanity?.pending_properties !== beforeSanity?.pending_properties ||
      afterSanity?.missing_summaries !== "0" ||
      derived?.summary_pageviews !== after.pageviews ||
      derived?.summary_events !== derived?.imported_events ||
      derived?.invalid_engaged_flags !== "0"
    )
      throw new Error("Rehearsal sanity checks did not pass");
  } finally {
    await copy.close();
  }
} catch (error) {
  console.error(
    `Rehearsal failed: ${(error as { cause?: Error }).cause?.message ?? (error as Error).message}`,
  );
  process.exitCode = 1;
} finally {
  try {
    if (created) {
      await admin.sql`drop database ${admin.sql(copyName)}`;
      console.log(`Dropped ${copyName}`);
    }
  } finally {
    await Promise.all([live.close(), admin.close()]);
    rmSync(dumpDir, { recursive: true, force: true });
  }
}
