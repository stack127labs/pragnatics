import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Database } from "./client.ts";
import { linkConnector, saveCredential } from "./connectors.ts";
import { runMigrations } from "./migrate.ts";
import { clearPartitionCache } from "./partitions.ts";
import { connectors } from "./schema.ts";

/** Test helper: wipes the database and applies all migrations. Never use on real data. */
export async function resetDatabase(db: Database): Promise<void> {
  clearPartitionCache(db);
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`drop schema public cascade`);
  await db.execute(sql`create schema public`);
  await runMigrations(db);
}

/**
 * Test helper: makes a connector, links it to a project (the first website
 * analytics connector becomes primary) and saves the project's key, if given.
 */
export async function addTestConnector(
  db: Database,
  projectId: string,
  values: Omit<typeof connectors.$inferInsert, "sourceKey"> & { sourceKey?: string },
  secretEncrypted?: string | null,
) {
  const [made] = await db
    .insert(connectors)
    .values({ sourceKey: randomUUID(), ...values })
    .returning();
  if (!made) throw new Error("Could not make the test connector");
  await linkConnector(db, projectId, made.id);
  if (secretEncrypted) await saveCredential(db, made.id, projectId, secretEncrypted);
  return made;
}
