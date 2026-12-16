import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.ts";

export type Database = ReturnType<typeof createDb>["db"];

/**
 * Opens a connection pool to Pragnatics' PostgreSQL database.
 * Always pass the URL in (from env); nothing here reads env directly.
 */
export function createDb(
  databaseUrl: string,
  options: {
    max?: number;
    lockTimeoutMs?: number;
    /** Every session starts read-only (default_transaction_read_only), reconnects too. */
    readOnly?: boolean;
  } = {},
) {
  const sql = postgres(databaseUrl, {
    max: options.max ?? 10,
    idle_timeout: 20,
    max_lifetime: 60 * 30,
    connect_timeout: 10,
    // All Pragnatics timestamps are UTC. Force the session time zone so the
    // database server's own setting can never change results.
    connection: {
      TimeZone: "UTC",
      ...(options.lockTimeoutMs === undefined ? {} : { lock_timeout: options.lockTimeoutMs }),
      ...(options.readOnly ? { default_transaction_read_only: true } : {}),
    },
    onnotice: () => {},
  });
  const db = drizzle(sql, { schema });
  return { db, sql, close: () => sql.end({ timeout: 5 }) };
}

export interface DatabaseInfo {
  serverVersion: string;
  timeZone: string;
  database: string;
}

/** Checks the connection and returns basic server details. */
export async function checkDatabase(databaseUrl: string): Promise<DatabaseInfo> {
  const { sql, close } = createDb(databaseUrl, { max: 1 });
  try {
    const [row] = await sql<
      { server_version: string; time_zone: string; database: string }[]
    >`select current_setting('server_version') as server_version,
             current_setting('TimeZone') as time_zone,
             current_database() as database`;
    if (!row) throw new Error("Database returned no rows");
    return {
      serverVersion: row.server_version,
      timeZone: row.time_zone,
      database: row.database,
    };
  } finally {
    await close();
  }
}
