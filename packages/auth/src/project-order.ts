// Each person's own order of the projects they can see (docs/api.md,
// PUT /api/projects/order). Saved projects come first by position; the rest
// follow in the order they were given (the default: by name), so a new
// project lands at the end. A saved row never gives access: callers pass only
// the projects the person can see now.

import { asc, type Database, eq, schema } from "@pragnatics/db";
import {
  type Caller,
  Forbidden,
  requirePasswordChanged,
  requireSession,
  visibleProjectIds,
} from "./access.ts";

/** At most this many IDs in one order. */
export const MAX_ORDERED_PROJECTS = 1000;

/** The projects in the person's order. The input's own order is the default. */
export async function orderProjects<T extends { id: string }>(
  db: Database,
  userId: string,
  projects: T[],
): Promise<T[]> {
  const rows = await db
    .select({ id: schema.projectOrder.projectId })
    .from(schema.projectOrder)
    .where(eq(schema.projectOrder.userId, userId))
    .orderBy(asc(schema.projectOrder.position));
  const rank = new Map(rows.map((r, i) => [r.id, i]));
  const at = (p: T) => rank.get(p.id) ?? rows.length;
  // Array sort is stable: unsaved projects keep the default order.
  return [...projects].sort((a, b) => at(a) - at(b));
}

/**
 * Saves the person's new order (a signed-in person only, like their keys and
 * app approvals; any role): every ID must be a project they can see and
 * appear once. Projects left out follow the listed ones in the default order.
 */
export async function saveProjectOrder(db: Database, caller: Caller, ids: string[]) {
  requireSession(caller);
  requirePasswordChanged(caller);
  if (ids.length > MAX_ORDERED_PROJECTS)
    throw new Error(`Send at most ${MAX_ORDERED_PROJECTS} project IDs`);
  if (new Set(ids).size !== ids.length) throw new Error("Each project can be listed only once");
  const visible = new Set(await visibleProjectIds(db, { ...caller, projects: "all" }));
  const unknown = ids.find((id) => !visible.has(id));
  if (unknown !== undefined) throw new Forbidden(`You can't see project ${unknown}`);
  await db.transaction(async (tx) => {
    // Two saves at once take turns, so the last one wins whole.
    await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, caller.userId))
      .for("update");
    await tx.delete(schema.projectOrder).where(eq(schema.projectOrder.userId, caller.userId));
    if (ids.length)
      await tx
        .insert(schema.projectOrder)
        .values(ids.map((projectId, position) => ({ userId: caller.userId, projectId, position })));
  });
}
