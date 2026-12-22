// Looks up a project, its page rules and one group, and writes under a lock on the page rules.
import {
  type Database,
  lockPageRules,
  type PageRules,
  projectPageRules,
  resolveGroupRefs,
  schema,
} from "@pragnatics/db";
import { and, eq, or, sql } from "drizzle-orm";

export const { pageGroups, pageGroupRules, pageGroupPages, projects } = schema;
export type Db = Pick<
  Database,
  "execute" | "select" | "selectDistinct" | "insert" | "delete" | "update" | "transaction"
>;
/** Enough to read groups. */
export type ReadDb = Pick<Database, "execute" | "select">;

export async function project(db: ReadDb, projectId: string) {
  const [row] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!row) throw new Error(`No project with ID ${projectId}`);
  return row;
}

/** The project's page rules (those of its primary analytics connector). */
export async function pageRules(db: ReadDb, projectId: string): Promise<PageRules> {
  await project(db, projectId);
  return projectPageRules(db, projectId);
}

/** A transaction of Db. */
export type WriteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Writes page keys or rule values built with the project's page rules, in
 * one transaction that holds them (lockPageRules, shared) and reads them
 * there: a change of the rules, or a re-count rebuilding the project's keys,
 * waits for it, so nothing built with old rules is saved after they change.
 */
export function writeWithRules<T>(
  db: Db,
  projectId: string,
  write: (tx: WriteTx, rules: PageRules) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await lockPageRules(tx, [projectId], "shared");
    return write(tx, await pageRules(tx, projectId));
  });
}

export const NO_HOSTNAMES =
  "This project has no domains set yet, so Pragnatics doesn't know which site to read. Add a domain in Project settings first.";

/** A group by its ID or exact name, as filters read it (resolveGroupRefs). */
export async function group(db: ReadDb, projectId: string, ref: string) {
  const rows = await db
    .select()
    .from(pageGroups)
    .where(
      and(
        eq(pageGroups.projectId, projectId),
        or(eq(pageGroups.name, ref), sql`${pageGroups.id}::text = ${ref}`),
      ),
    );
  const [row] = resolveGroupRefs(rows, [ref]);
  if (!row) throw new Error(`No page group with the ID or name "${ref}"`);
  return row;
}

/** A group's ID, from its ID or exact name (as filters and the API take it). */
export async function groupIdOf(db: ReadDb, projectId: string, ref: string) {
  return (await group(db, projectId, ref)).id;
}
