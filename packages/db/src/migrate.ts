import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import type { createDb, Database } from "./client.ts";

export const MAINTENANCE_LOCK = "pragnatics:database-maintenance";

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url));

/**
 * CHECK constraints a migration adds NOT VALID because they only allow more
 * values than the ones they replace (so no table is read under the lock the
 * migrations hold until they end), as [table, constraint]. Validated after
 * the migrations, one at a time: VALIDATE CONSTRAINT lets reads and writes
 * go on meanwhile. Each is in the schema as before, validated.
 */
export const VALIDATE_AFTER: readonly (readonly [string, string])[] = [
  ["totals_period_visitors", "totals_period_visitors_period_check"], // 0039
  ["totals_breakdowns", "totals_breakdowns_kind_check"], // 0039
];

/** Applies all pending migrations. Safe to run repeatedly. */
export async function runMigrations(
  db: Database,
  log: (message: string) => void = () => {},
): Promise<void> {
  const started = performance.now();
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  for (const [table, name] of VALIDATE_AFTER) {
    const [row] = await db.execute<{ valid: boolean }>(sql`
      select convalidated as valid from pg_constraint
      where conname = ${name} and conrelid = to_regclass(${`public.${table}`})`);
    if (row && !row.valid)
      await db.execute(
        sql`alter table ${sql.identifier(table)} validate constraint ${sql.identifier(name)}`,
      );
  }
  log(
    `Schema migrations including index builds: ${((performance.now() - started) / 1000).toFixed(2)} s.`,
  );
}

export async function withDatabaseMaintenance<T>(
  conn: ReturnType<typeof createDb>,
  run: () => Promise<T>,
): Promise<T> {
  const lock = await conn.sql.reserve();
  try {
    try {
      await lock`set lock_timeout = '60s'`;
      await lock`select pg_advisory_lock(hashtextextended(${MAINTENANCE_LOCK}, 0))`;
    } catch (error) {
      if ((error as { code?: string }).code === "55P03")
        throw new Error(
          "Database upgrade waited 60 seconds for active sync or maintenance. Run pnpm db:migrate again after it finishes.",
        );
      throw error;
    }
    try {
      return await run();
    } catch (error) {
      for (let cause: unknown = error; cause; cause = (cause as { cause?: unknown }).cause) {
        if ((cause as { code?: string }).code === "55P03")
          throw new Error(
            "Database upgrade could not lock a table within 15 seconds. Close long-running database queries and rerun pnpm db:migrate.",
          );
      }
      throw error;
    }
  } finally {
    await lock`select pg_advisory_unlock(hashtextextended(${MAINTENANCE_LOCK}, 0))`.catch(() => {});
    await lock`reset lock_timeout`.catch(() => {});
    lock.release();
  }
}

/** Thrown when the database is older than this version of Pragnatics. Never fixes itself. */
export class DatabaseOutdatedError extends Error {
  constructor(applied: number, expected: number) {
    super(
      `Database needs updating: ${applied} of ${expected} migrations applied. Run: pnpm db:migrate`,
    );
    this.name = "DatabaseOutdatedError";
  }
}

/** Fails fast when migrations are missing, instead of failing later with odd SQL errors. */
export async function assertDatabaseCurrent(db: Database): Promise<void> {
  const journal = JSON.parse(readFileSync(`${MIGRATIONS_FOLDER}/meta/_journal.json`, "utf8")) as {
    entries: unknown[];
  };
  const expected = journal.entries.length;
  let applied = 0;
  try {
    const rows = await db.execute<{ n: number }>(
      sql`select count(*)::int as n from drizzle.__drizzle_migrations`,
    );
    applied = rows[0]?.n ?? 0;
  } catch (error) {
    const failure = error as { code?: string; cause?: { code?: string } };
    if ((failure.cause?.code ?? failure.code) !== "42P01") throw error;
  }
  if (applied < expected) throw new DatabaseOutdatedError(applied, expected);
}
