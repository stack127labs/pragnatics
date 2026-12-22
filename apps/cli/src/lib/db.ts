// The database connection, the tables commands read, and the key that decrypts connector keys.
import { createDb, requireEnv, schema } from "@pragnatics/db";

export const {
  projects,
  connectors,
  syncState,
  syncRuns,
  syncChecks,
  syncRejects,
  pageviews,
  visits,
  visitors,
  events,
  eventProperties,
} = schema;

export function db() {
  return createDb(requireEnv("DATABASE_URL"));
}

export type Conn = ReturnType<typeof createDb>;

export const secretKey = () => requireEnv("PRAGNATICS_SECRET_KEY");
