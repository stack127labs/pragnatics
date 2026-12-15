import { type Database, sql } from "../../packages/db/src/index.ts";

const SAFE_TEST_DB_NAME = /(?:^|[_-])(test|e2e)(?:$|[_-])/i;
const DB_OVERRIDE_PARAMS = new Set(["database", "dbname"]);

export function isSafeTestDbName(dbName: string): boolean {
  return Boolean(dbName) && SAFE_TEST_DB_NAME.test(dbName);
}

/**
 * Validates TEST_DATABASE_URL before connecting: requires a postgres:// or
 * postgresql:// URL with a disposable test/e2e database name in the path and
 * rejects query-parameter overrides (?database= / ?dbname=) that postgres
 * drivers honor over the URL path.
 */
export function assertSafeTestDatabaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("TEST_DATABASE_URL must be a valid postgres:// URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `TEST_DATABASE_URL must use postgres:// or postgresql://, got ${parsed.protocol}`,
    );
  }
  for (const key of parsed.searchParams.keys()) {
    if (DB_OVERRIDE_PARAMS.has(key.toLowerCase())) {
      throw new Error(
        `Refusing TEST_DATABASE_URL with "${key}" query parameter: name the test database in the URL path instead.`,
      );
    }
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (!isSafeTestDbName(dbName)) {
    throw new Error(
      `Refusing to reset database "${dbName || "(empty)"}": TEST_DATABASE_URL must point to a disposable database whose name contains "test" or "e2e" (for example pragnatics_test).`,
    );
  }
  return dbName;
}

/**
 * Confirms the actual connected PostgreSQL database matches the validated
 * test/e2e database name before any destructive reset runs.
 */
export async function assertSafeConnectedDatabase(
  db: Pick<Database, "execute">,
  expectedDbName: string,
): Promise<void> {
  const rows = await db.execute<{ name: string }>(sql`select current_database() as name`);
  const actual = rows[0]?.name ?? "";
  if (!isSafeTestDbName(actual) || actual !== expectedDbName) {
    throw new Error(
      `Refusing to reset connected database "${actual || "(unknown)"}": expected disposable test/e2e database "${expectedDbName}".`,
    );
  }
}
