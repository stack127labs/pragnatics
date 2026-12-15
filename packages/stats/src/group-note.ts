// The note on group filter values that no page group of the project has as
// its ID or name (a group deleted, or renamed and linked by its old name).
// Such a value matches no pages, so its numbers are zero: the answers of the
// stats layer's entry points (index.ts: API, MCP and CLI) say why, as the web
// app's filter bar does.

import { sql } from "drizzle-orm";
import type { Filter } from "./filters.ts";
import type { StatsStores } from "./stats.ts";

/** How the note starts, so a page that shows its own note can leave this one out. */
export const UNKNOWN_GROUP_NOTE = "No page group has the ID or name";

/** The note for a question's group filters, or null when every value names a group. */
export async function unknownGroupNote(
  s: Pick<StatsStores, "db">,
  projectId: string,
  filters: Filter[],
): Promise<string | null> {
  const asked = filters.filter((f) => f.field === "group" && Array.isArray(f.values));
  if (!asked.length) return null;
  const groups = await s.db.execute<{ id: string; name: string }>(sql`
    select id::text as id, name from page_groups where project_id = ${projectId}`);
  const known = (v: string) => groups.some((g) => g.id === v || g.name === v);
  const notes: string[] = [];
  for (const f of asked) {
    const unknown = [...new Set(f.values.filter((v) => !known(v)))];
    if (!unknown.length) continue;
    const one = unknown.length === 1;
    const names = unknown.map((v) => JSON.stringify(v)).join(", ");
    const some = unknown.length < new Set(f.values).size;
    const what = f.not
      ? `so leaving ${one ? "it" : "them"} out leaves out no pages`
      : some
        ? `so ${one ? "that value matches" : "those values match"} no pages and the filter counts only the other groups named`
        : `so the filter matches no pages and its numbers are zero`;
    notes.push(
      `${UNKNOWN_GROUP_NOTE} ${names}, ${what}. ${one ? "It" : "They"} may have been renamed or deleted: list the project's page groups for their IDs.`,
    );
  }
  return notes.length ? notes.join(" ") : null;
}

/** An answer with the note added to its meta.notes (last), when there is one. */
export async function withUnknownGroupNote<T extends { meta: { notes?: string[] } }>(
  s: Pick<StatsStores, "db">,
  q: { projectId: string; filters?: Filter[]; item?: Filter },
  answer: Promise<T>,
): Promise<T> {
  const [out, note] = await Promise.all([
    answer,
    unknownGroupNote(s, q.projectId, [...(q.filters ?? []), ...(q.item ? [q.item] : [])]),
  ]);
  if (note) out.meta.notes = [...(out.meta.notes ?? []), note];
  return out;
}
