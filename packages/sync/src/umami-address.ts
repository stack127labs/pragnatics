// Umami connectors added before Pragnatics stored who may point it at an
// address (`publicOnly` for someone who isn't an admin, `privateAllowed` for
// an admin or the CLI; setup.ts, AddOptions.umamiAddress). Their sync is not
// checked for a public address, so an admin reviews them once and marks each:
// public only (checked on every connection) or private allowed.

import { and, type Database, eq, schema } from "@pragnatics/db";
import { sql } from "drizzle-orm";

type Db = Pick<Database, "select" | "update">;

export interface UmamiAddressToReview {
  id: string;
  name: string;
  baseUrl: string;
  createdAt: Date;
}

const unmarked = sql`coalesce((${schema.connectors.config} ->> 'publicOnly')::boolean, false) = false
  and not (${schema.connectors.config} ? 'privateAllowed')`;

/** The Umami connectors with neither mark, oldest first. Empty once all are reviewed. */
export async function umamiAddressReview(db: Db): Promise<UmamiAddressToReview[]> {
  const rows = await db
    .select({
      id: schema.connectors.id,
      name: schema.connectors.name,
      config: schema.connectors.config,
      createdAt: schema.connectors.createdAt,
    })
    .from(schema.connectors)
    .where(and(eq(schema.connectors.type, "umami"), unmarked))
    .orderBy(schema.connectors.createdAt);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    baseUrl: String(r.config.baseUrl ?? ""),
    createdAt: r.createdAt,
  }));
}

/**
 * Marks a Umami connector: `public-only`, its sync connects only to a public
 * address, checked on every connection; `allow-private`, it may reach a
 * private or local address, stored with who allowed it (`by`) and when.
 */
export async function setUmamiAddressAccess(
  db: Db,
  connectorId: string,
  access: "public-only" | "allow-private",
  by: string,
) {
  const mark =
    access === "public-only"
      ? { publicOnly: true }
      : { privateAllowed: { by, at: new Date().toISOString() } };
  const [row] = await db
    .update(schema.connectors)
    .set({
      config: sql`(${schema.connectors.config} - 'publicOnly' - 'privateAllowed') || ${JSON.stringify(mark)}::jsonb`,
    })
    .where(and(eq(schema.connectors.id, connectorId), eq(schema.connectors.type, "umami")))
    .returning({ id: schema.connectors.id, name: schema.connectors.name });
  if (!row) throw new Error(`No Umami connector ${connectorId}`);
  return row;
}
