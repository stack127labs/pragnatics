// The worker's turn: every waiting re-count under the connector's sync lock (runPageKeyRecounts), and whether one is waiting.

import { assertDatabaseCurrent, type Database, eq, MAINTENANCE_LOCK } from "@pragnatics/db";
import { and, inArray, sql } from "drizzle-orm";
import { describeError } from "../errors.ts";
import { type SetupClients, serviceClients } from "../setup.ts";
import { fillHostnames, hostnameRetryWait } from "./hostnames.ts";
import { recountPageKeys } from "./recount.ts";
import { type Conn, connectors } from "./rules.ts";

export type RecountStatus = "done" | "stopped" | "none" | "busy" | "failed";

/**
 * The worker's turn (and the CLI's, for some connectors): every connector
 * with a waiting re-count, oldest first, each under the maintenance lock
 * (shared) and its sync lock (a running sync is left alone: `busy`; the next
 * run continues), until the deadline. Empty hostnames are filled from the
 * service first; when the service can't be asked, the re-count goes on and
 * the hostnames are asked again later (1 hour, doubling, at most a week), and
 * once they are found, stored keys are counted again with them.
 */
export async function runPageKeyRecounts(
  conn: Conn,
  options: {
    deadline: Date;
    secretKey?: string;
    clients?: SetupClients;
    log?: (message: string) => void;
    now?: () => Date;
    /** Only these connectors (the CLI's project). */
    connectorIds?: string[];
  },
): Promise<{ connectorId: string; name: string; status: RecountStatus; rows: number }[]> {
  const { db } = conn;
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => new Date());
  const waiting = await db
    .select({ id: connectors.id, name: connectors.name })
    .from(connectors)
    .where(
      and(
        sql`${connectors.pageKeysRecount} is not null`,
        options.connectorIds ? inArray(connectors.id, options.connectorIds) : undefined,
      ),
    )
    .orderBy(sql`${connectors.pageKeysRecount}->>'requestedAt'`);
  const out: { connectorId: string; name: string; status: RecountStatus; rows: number }[] = [];
  for (const [i, w] of waiting.entries()) {
    if (now() >= options.deadline) break;
    const lock = await conn.sql.reserve();
    let maintenance = false;
    let held = false;
    try {
      const [m] = await lock<{ locked: boolean }[]>`
        select pg_try_advisory_lock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0)) as locked`;
      if (!m?.locked) {
        // Database maintenance (an upgrade) is under way: everything waits.
        for (const rest of waiting.slice(i))
          out.push({ connectorId: rest.id, name: rest.name, status: "busy", rows: 0 });
        break;
      }
      maintenance = true;
      await assertDatabaseCurrent(db);
      const [l] = await lock<{ locked: boolean }[]>`
        select pg_try_advisory_lock(hashtextextended(${`pragnatics-sync:${w.id}`}, 0)) as locked`;
      if (!l?.locked) {
        out.push({ connectorId: w.id, name: w.name, status: "busy", rows: 0 });
        continue;
      }
      held = true;
      const [c] = await db.select().from(connectors).where(eq(connectors.id, w.id));
      const r = c?.pageKeysRecount;
      if (!c || !r) continue;
      if (r.fillHostnames && (!r.hostnamesRetryAt || now().toISOString() >= r.hostnamesRetryAt)) {
        const before = c.hostnames.length;
        const { hosts, failed } = before
          ? { hosts: c.hostnames, failed: false }
          : await fillHostnames(db, c, options.secretKey, options.clients ?? serviceClients, log);
        if (failed) {
          // Asked again later; the re-count goes on with what is known.
          const tries = (r.hostnameTries ?? 0) + 1;
          const retryAt = new Date(now().getTime() + hostnameRetryWait(tries)).toISOString();
          await db
            .update(connectors)
            .set({
              pageKeysRecount: sql`${connectors.pageKeysRecount} || ${JSON.stringify({ hostnameTries: tries, hostnamesRetryAt: retryAt })}::jsonb`,
            })
            .where(eq(connectors.id, c.id));
          log(`${c.name}: hostnames asked again after ${retryAt}`);
          if (r.counted) {
            out.push({ connectorId: c.id, name: c.name, status: "none", rows: 0 });
            continue;
          }
        } else {
          if (!before && hosts.length)
            log(`${c.name}: hostnames filled from its service: ${hosts.join(", ")}`);
          const {
            fillHostnames: _f,
            hostnameTries: _t,
            hostnamesRetryAt: _r,
            counted,
            ...rest
          } = r;
          // Hostnames found after the keys were counted without them: count again.
          const again = counted && !before && hosts.length > 0;
          await db
            .update(connectors)
            .set({
              pageKeysRecount: counted
                ? again
                  ? { requestedAt: now().toISOString() }
                  : null
                : rest,
            })
            .where(eq(connectors.id, c.id));
          if (counted && !again) {
            out.push({ connectorId: c.id, name: c.name, status: "done", rows: 0 });
            continue;
          }
        }
      } else if (r.counted) continue;
      const result = await recountPageKeys(db, c.id, { deadline: options.deadline, log, now });
      out.push({ connectorId: c.id, name: c.name, status: result.status, rows: result.rows });
    } catch (error) {
      const message = describeError(error).slice(0, 500);
      log(`${w.name}: page key re-count stopped: ${message}`);
      await db
        .update(connectors)
        .set({
          pageKeysRecount: sql`${connectors.pageKeysRecount} || ${JSON.stringify({ error: message })}::jsonb`,
        })
        .where(and(eq(connectors.id, w.id), sql`${connectors.pageKeysRecount} is not null`))
        .catch(() => {});
      out.push({ connectorId: w.id, name: w.name, status: "failed", rows: 0 });
    } finally {
      if (held)
        await lock`select pg_advisory_unlock(hashtextextended(${`pragnatics-sync:${w.id}`}, 0))`.catch(
          () => {},
        );
      if (maintenance)
        await lock`select pg_advisory_unlock_shared(hashtextextended(${MAINTENANCE_LOCK}, 0))`.catch(
          () => {},
        );
      lock.release();
    }
  }
  return out;
}

/** Whether any of these connectors has a re-count waiting or under way. */
export async function recountWaiting(db: Pick<Database, "select">, connectorIds: string[]) {
  if (!connectorIds.length) return false;
  const rows = await db
    .select({ id: connectors.id })
    .from(connectors)
    .where(
      and(
        inArray(connectors.id, connectorIds),
        sql`${connectors.pageKeysRecount} is not null`,
        sql`not coalesce((${connectors.pageKeysRecount}->>'counted')::boolean, false)`,
      ),
    );
  return rows.length > 0;
}
