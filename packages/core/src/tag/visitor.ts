// Visitor IDs of Pragnatics' tag (docs/script-tracker.md, section 3):
// a one-way hash of (connector + IP address + user agent + salt). The salt is
// a random secret kept in the database (tag_salts), one per connector and
// salt period; it is never in the script. When a period ends, its salt is
// deleted, so nobody (Pragnatics included) can make the old IDs again or
// link them to new ones. Periods are UTC days, weeks (from Monday) and
// months; `never` keeps one salt for good.

import { createHash, randomBytes } from "node:crypto";
import type { Database } from "@pragnatics/db";
import { schema } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { type TagSaltPeriod, tagConfig } from "./config.ts";

type Db = Pick<Database, "select" | "insert" | "delete" | "execute">;

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The name of the salt period a time is in: `day:2026-12-07`, `week:2026-11-30` (Monday), `month:2026-12-01`, `never`. */
export function saltPeriodKey(period: TagSaltPeriod, at: Date): string {
  if (period === "never") return "never";
  if (period === "daily") return `day:${day(at)}`;
  if (period === "monthly") return `month:${day(at).slice(0, 7)}-01`;
  const d = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return `week:${day(d)}`;
}

/**
 * Salts of periods before `key` (or of another kind of period, after the
 * connector's salt period changed). Never the current period or a later
 * one: a process whose clock runs ahead may already use the next salt.
 */
function olderThan(key: string) {
  const { tagSalts } = schema;
  const [kind = "", start = ""] = key.split(":");
  return sql`(split_part(${tagSalts.period}, ':', 1) <> ${kind} or split_part(${tagSalts.period}, ':', 2) < ${start})`;
}

/** The visitor ID: 32 hex characters of SHA-256 over the four parts. */
export function visitorHash(connectorId: string, ip: string, userAgent: string, salt: string) {
  return createHash("sha256")
    .update([connectorId, ip, userAgent, salt].join("\u0000"))
    .digest("hex")
    .slice(0, 32);
}

/**
 * The connector's salt for a period, made (randomly) when it doesn't exist
 * yet; the connector's salts of earlier periods are deleted at the same time.
 */
export async function periodSalt(db: Db, connectorId: string, period: string): Promise<string> {
  const { tagSalts } = schema;
  const [found] = await db
    .select({ salt: tagSalts.salt })
    .from(tagSalts)
    .where(and(eq(tagSalts.connectorId, connectorId), eq(tagSalts.period, period)));
  if (found) return found.salt;
  await db
    .insert(tagSalts)
    .values({ connectorId, period, salt: randomBytes(32).toString("base64") })
    .onConflictDoNothing();
  await db.delete(tagSalts).where(and(eq(tagSalts.connectorId, connectorId), olderThan(period)));
  const [made] = await db
    .select({ salt: tagSalts.salt })
    .from(tagSalts)
    .where(and(eq(tagSalts.connectorId, connectorId), eq(tagSalts.period, period)));
  if (!made) throw new Error(`Could not make a salt for connector ${connectorId}`);
  return made.salt;
}

/**
 * Deletes every salt whose period has ended (or whose connector now uses
 * another salt period); never the current period's or a later one. The
 * server does it as periods change; the worker does it each run, so a site
 * without hits keeps no old salt either. Answers how many were deleted.
 * When any were, the table is vacuumed, so the deleted rows' space is
 * reused soon (copies can still sit in the database's write-ahead log and
 * backups until those rotate).
 */
export async function deleteExpiredSalts(db: Db, now = new Date()): Promise<number> {
  const { tagSalts, connectors } = schema;
  const rows = await db
    .select({ id: connectors.id, config: connectors.config })
    .from(connectors)
    .where(eq(connectors.type, "pragnatics"));
  let deleted = 0;
  for (const c of rows) {
    let key: string;
    try {
      key = saltPeriodKey(tagConfig(c.config).saltPeriod, now);
    } catch {
      continue;
    }
    const gone = await db
      .delete(tagSalts)
      .where(and(eq(tagSalts.connectorId, c.id), olderThan(key)))
      .returning({ period: tagSalts.period });
    deleted += gone.length;
  }
  // Salts of connectors that are no longer tags (none should exist).
  const [stray] = await db.execute<{ n: number }>(sql`with gone as (
      delete from tag_salts s where not exists (
        select 1 from connectors c where c.id = s.connector_id and c.type = 'pragnatics')
      returning 1) select count(*)::int as n from gone`);
  const total = deleted + (stray?.n ?? 0);
  // Small table, quick. Not possible inside a transaction: skipped there.
  if (total) await db.execute(sql`vacuum tag_salts`).catch(() => {});
  return total;
}
