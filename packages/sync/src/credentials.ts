// A connector's keys. Each
// project that added a shared connector added its own key. A sync uses the
// newest key that last worked; when the service refuses a key (wrong,
// revoked, no access), the key is marked and the next one is tried. The run
// fails only when no key works, and says which keys failed.

import { HttpError } from "@pragnatics/connectors";
import { decryptSecret, PragnaticsError } from "@pragnatics/core";
import { and, type Database, desc, eq, schema, sql } from "@pragnatics/db";
import { describeError } from "./errors.ts";

const { connectorCredentials, projectConnectors, projects } = schema;

/** The errors an error wraps, outermost first (Drizzle wraps PostgreSQL's errors). */
export function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let e = error; e !== undefined && e !== null && chain.length < 6; ) {
    chain.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return chain;
}

/**
 * A refusal the service does not answer with 401 or 403: for example GitHub
 * answers 404 when a valid token lost access to a private repo.
 */
export class KeyRefused extends PragnaticsError {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "KeyRefused";
  }
}

/** The service refused the key: wrong, revoked, or without access to this connector. */
export function keyRefused(error: unknown): boolean {
  return causeChain(error).some(
    (e) =>
      e instanceof KeyRefused ||
      (e instanceof HttpError &&
        (e.status === 401 ||
          e.status === 403 ||
          (e.status === 400 && /InvalidApiKey|NotAuthorized/i.test(e.message)))),
  );
}

/** No key worked. Its cause is the last refusal, so the run counts as a permanent failure. */
export class NoKeyWorks extends PragnaticsError {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "NoKeyWorks";
  }
}

type Db = Pick<Database, "select" | "update">;

/**
 * A connector's keys in the order the sync tries them: keys without an error
 * first, then (GitHub) keys whose project can read traffic, then the newest
 * that last worked.
 */
export function connectorKeys(db: Pick<Database, "select">, connectorId: string) {
  return db
    .select({
      projectId: connectorCredentials.projectId,
      project: projects.name,
      secretEncrypted: connectorCredentials.secretEncrypted,
    })
    .from(connectorCredentials)
    .innerJoin(projects, eq(projects.id, connectorCredentials.projectId))
    .leftJoin(
      projectConnectors,
      and(
        eq(projectConnectors.connectorId, connectorCredentials.connectorId),
        eq(projectConnectors.projectId, connectorCredentials.projectId),
      ),
    )
    .where(eq(connectorCredentials.connectorId, connectorId))
    .orderBy(
      sql`${connectorCredentials.lastError} is null desc`,
      sql`${projectConnectors.trafficAccess} is true desc`,
      sql`${connectorCredentials.lastOkAt} desc nulls last`,
      desc(connectorCredentials.createdAt),
    );
}

/**
 * Runs `attempt` with the connector's keys (in connectorKeys order) until one
 * is not refused. `attempt` gets the key and the project that added it. A
 * GitHub repo without keys runs once without one (public repos). Any other
 * failure ends the run as before.
 */
export async function withKeys<T>(
  db: Db,
  connector: { id: string; type: string; name: string },
  secretKey: string,
  log: (message: string) => void,
  /** `stored` is the encrypted key as saved, so later writes can check it is still the current key. */
  attempt: (secret: string | null, projectId: string | null, stored: string | null) => Promise<T>,
): Promise<T> {
  const keys = await connectorKeys(db, connector.id);
  if (!keys.length) {
    if (connector.type === "github") return attempt(null, null, null);
    throw new PragnaticsError(
      `${connector.name} has no saved credentials: no project that uses it has a key. Add one with the connector's set command.`,
    );
  }
  // Only the key that was tried: a key replaced while the attempt ran is left alone.
  const mark = (projectId: string, stored: string, error: string | null) =>
    db
      .update(connectorCredentials)
      .set(error === null ? { lastOkAt: new Date(), lastError: null } : { lastError: error })
      .where(
        and(
          eq(connectorCredentials.connectorId, connector.id),
          eq(connectorCredentials.projectId, projectId),
          eq(connectorCredentials.secretEncrypted, stored),
        ),
      );
  const refused: string[] = [];
  let lastRefusal: unknown;
  for (const key of keys) {
    try {
      const result = await attempt(
        decryptSecret(key.secretEncrypted, secretKey),
        key.projectId,
        key.secretEncrypted,
      );
      await mark(key.projectId, key.secretEncrypted, null);
      return result;
    } catch (error) {
      if (!keyRefused(error)) throw error;
      // Pragnatics' own words only: a service's answer can repeat the key (errors.ts).
      const message = describeError(error).slice(0, 500);
      await mark(key.projectId, key.secretEncrypted, message);
      refused.push(`the key from "${key.project}" (${message})`);
      lastRefusal = error;
      if (refused.length < keys.length)
        log(`${connector.name}: the key from "${key.project}" was refused; trying the next key`);
    }
  }
  throw new NoKeyWorks(`No key works for ${connector.name}: ${refused.join("; ")}`, lastRefusal);
}
