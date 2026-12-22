// The records a run keeps as it goes: each stream's cursor (read, moved forward only) and the bad rows set aside.

import type { RejectedRecord } from "@pragnatics/core";
import type { Database } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { type SyncStream, syncRejects, syncState, type Tx } from "./context.ts";

export async function getCursor(
  db: Database,
  connectorId: string,
  stream: SyncStream,
): Promise<Date | null> {
  const [row] = await db
    .select({ cursor: syncState.cursor })
    .from(syncState)
    .where(and(eq(syncState.connectorId, connectorId), eq(syncState.stream, stream)));
  return row?.cursor ?? null;
}

/** Moves a cursor forward. Never moves it back (overlap re-reads end before it). */
export async function setCursor(
  db: Database | Parameters<Parameters<Database["transaction"]>[0]>[0],
  connectorId: string,
  stream: SyncStream,
  cursor: Date,
) {
  await db
    .insert(syncState)
    .values({ connectorId, stream, cursor, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [syncState.connectorId, syncState.stream],
      set: {
        cursor: sql`greatest(${syncState.cursor}, excluded.cursor)`,
        updatedAt: sql`now()`,
      },
    });
}

/** Keeps a rejected row's raw data storable: no NUL characters, at most ~8 KB. */
function storableRaw(raw: unknown): unknown {
  let json: string;
  try {
    json = JSON.stringify(raw ?? null).replaceAll("\\u0000", "");
  } catch {
    return { unreadable: String(raw).slice(0, 2000) };
  }
  return json.length > 8000 ? { truncated: json.slice(0, 8000) } : JSON.parse(json);
}

/** Sets bad rows from the service aside. Re-seen rows update their reason and last_seen_at. */
export async function saveRejects(
  tx: Tx,
  connectorId: string,
  rejected: RejectedRecord[] | undefined,
) {
  if (!rejected || rejected.length === 0) return 0;
  const unique = [...new Map(rejected.map((r) => [`${r.kind}:${r.sourceId}`, r])).values()];
  for (let i = 0; i < unique.length; i += 500) {
    await tx
      .insert(syncRejects)
      .values(
        unique.slice(i, i + 500).map((r) => ({
          connectorId,
          kind: r.kind,
          sourceId: r.sourceId.replaceAll("\u0000", "").slice(0, 500),
          reason: r.reason.replaceAll("\u0000", "").slice(0, 500),
          raw: storableRaw(r.raw),
        })),
      )
      .onConflictDoUpdate({
        target: [syncRejects.connectorId, syncRejects.kind, syncRejects.sourceId],
        set: {
          reason: sql`excluded.reason`,
          raw: sql`excluded.raw`,
          lastSeenAt: sql`now()`,
        },
      });
  }
  return unique.length;
}
