// The server and the worker must count from one folder (PRAGNATICS_ANALYTICS_DIR):
// the worker writes the counting copy and the server reads it. When they
// run as different users, in different containers without a shared volume,
// or with differently spelled database addresses, the default folders
// differ, and every question answers "still building" forever. This finds
// that case, so the server can say so at start.

import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { createDb } from "@pragnatics/db";
import { ANALYTICS_TYPES } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { analyticsDir, checkConnectorId } from "./layout.ts";

/**
 * Website analytics connectors whose copy the worker has finished (it has
 * rows and nothing waits to be rewritten) but that have no folder at all in
 * `dir`: the worker writes another folder. A copy that is still building, or
 * one of an older layout, has its folder, so it is never listed.
 */
export async function checkCopyFolder(
  conn: { db: Pick<ReturnType<typeof createDb>["db"], "execute"> },
  dir = analyticsDir(),
): Promise<string[]> {
  const rows = await conn.db.execute<{ id: string }>(sql`
    select c.id::text as id from connectors c
    where c.type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )})
      and not exists (select 1 from analytics_dirty d where d.connector_id = c.id)
      and (exists (select 1 from pageviews p where p.connector_id = c.id)
        or exists (select 1 from totals_days t where t.connector_id = c.id))
    order by c.created_at`);
  const missing: string[] = [];
  for (const { id } of rows)
    if (!(await stat(join(dir, checkConnectorId(id))).catch(() => null))) missing.push(id);
  return missing;
}
