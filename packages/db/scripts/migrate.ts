import { createDb } from "../src/client.ts";
import { requireEnv } from "../src/env.ts";
import { runMigrations, withDatabaseMaintenance } from "../src/migrate.ts";

const conn = createDb(requireEnv("DATABASE_URL"), { max: 2, lockTimeoutMs: 15_000 });

try {
  await withDatabaseMaintenance(conn, () => runMigrations(conn.db, console.log));
  console.log("Migrations are up to date.");
} catch (error) {
  console.error((error as { cause?: Error }).cause?.message ?? (error as Error).message);
  process.exitCode = 1;
} finally {
  await conn.close();
}
