// A project's page rules as one set for its website connectors: showing them with their re-counts, and saving a change on every linked connector.
import {
  type Database,
  eq,
  lockPageRules,
  type PageRules,
  pageRulesOf,
  projectPageRules,
} from "@pragnatics/db";
import { and, inArray, ne, sql } from "drizzle-orm";
import { SetupProblem } from "../setup.ts";
import { eventsWithoutQuery } from "./events-without-query.ts";
import {
  checkPageRules,
  connectors,
  PAGE_RULE_KEYS,
  projectConnectors,
  sameRules,
} from "./rules.ts";

/** A re-count's state as answers show it. */
export interface RecountState {
  /** Waiting or under way since. */
  since: string;
  error: string | null;
}

/**
 * Every website connector that must keep the same page rules as this
 * project's: its own, and those of every project that shares one of them
 * (and so on), so a shared connector's pages keep matching in each project
 * that uses it. With the projects they are in.
 */
export async function linkedRuleConnectors(
  db: Pick<Database, "execute">,
  projectId: string,
): Promise<{ connectorIds: string[]; projectIds: string[] }> {
  const rows = await db.execute<{ project_id: string; connector_id: string }>(sql`
    with recursive linked(project_id) as (
      select ${projectId}::uuid
      union
      select other.project_id from linked
      join project_connectors mine on mine.project_id = linked.project_id
      join connectors c on c.id = mine.connector_id and c.type <> 'github'
      join project_connectors other on other.connector_id = mine.connector_id
    )
    select l.project_id::text as project_id, pc.connector_id::text as connector_id
    from linked l
    join project_connectors pc on pc.project_id = l.project_id
    join connectors c on c.id = pc.connector_id and c.type <> 'github'
    order by pc.created_at, pc.connector_id`);
  return {
    connectorIds: [...new Set(rows.map((r) => r.connector_id))],
    projectIds: [...new Set([projectId, ...rows.map((r) => r.project_id)])],
  };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-10-02" → "2 Oct 2026": a day people read, the same in every browser. */
export function plainDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1]} ${y}`;
}

/** "from 2 Oct 2025 to 23 Nov 2026", or "on 2 Oct 2025" for one day. */
export const dayRange = (from: string, to: string) =>
  from === to ? `on ${plainDay(from)}` : `from ${plainDay(from)} to ${plainDay(to)}`;

/** The project's page rules, its website connectors with their re-counts, and notes to show. */
export async function projectPageSettings(
  db: Pick<Database, "select" | "execute" | "delete">,
  projectId: string,
) {
  const rules = await projectPageRules(db, projectId);
  const rows = await db
    .select({
      id: connectors.id,
      name: connectors.name,
      type: connectors.type,
      recount: connectors.pageKeysRecount,
    })
    .from(projectConnectors)
    .innerJoin(connectors, eq(connectors.id, projectConnectors.connectorId))
    .where(and(eq(projectConnectors.projectId, projectId), ne(connectors.type, "github")))
    .orderBy(projectConnectors.createdAt);
  const notes: string[] = [];
  for (const r of rows.filter((c) => c.type === "ga4")) {
    // Days read before Pragnatics asked GA4 for each page's hostname (and
    // query string) keep plain paths: their pages can't be split by
    // hostname or query parameter until they are read again.
    const [old] = await db.execute<{ from: string; to: string }>(sql`
      select min(date)::text as "from", max(date)::text as "to" from totals_breakdowns
      where connector_id = ${r.id} and kind = 'page' and path like '/%'`);
    // GA4 has no history copy to run again: the note says what it means only.
    if (old?.from)
      notes.push(
        `${r.name}: ${old.from === old.to ? `${plainDay(old.from)} was` : `days ${dayRange(old.from, old.to)} were`} copied before Pragnatics kept GA4's hostnames and query strings. On those days, pages can't be split by hostname or query string; the case and slash rules still apply.`,
      );
  }
  if (rules.queryAllowlist.length)
    for (const r of rows) {
      const range = await eventsWithoutQuery(db, r.id);
      if (range)
        notes.push(
          `${r.name}: events ${dayRange(range.from, range.to)} were stored before Pragnatics kept their query strings, so they stay under the page without ${rules.queryAllowlist.map((q) => `?${q}=`).join(" or ")}.${r.type === "umami" ? " Copy its history again (its connector settings, History copy) to split them by query parameter." : ""}`,
        );
    }
  // The tag's snippet lists the kept parameters (data-keep-params), and the script sends no
  // others: a snippet copied before the list's last change, or before data-keep-params
  // existed, doesn't send them. Shown under the fields where the list is edited, while it
  // isn't empty (when it last changed is not stored).
  if (rules.queryAllowlist.length)
    for (const r of rows.filter((c) => c.type === "pragnatics"))
      notes.push(
        `${r.name}: copy its snippet again from its connector page. A snippet copied before you last changed these query parameters, or before Pragnatics started listing them in it, doesn't send them.`,
      );
  for (const r of rows)
    if (r.recount?.fillHostnames && r.recount.hostnamesRetryAt)
      notes.push(
        `${r.name}: Pragnatics could not ask the service for the site's hostnames yet; it tries again later. You can also type them above.`,
      );
  return {
    rules: pageRulesOf(rules),
    connectors: rows.map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      recount:
        r.recount && !r.recount.counted
          ? ({ since: r.recount.requestedAt, error: r.recount.error ?? null } as RecountState)
          : null,
    })),
    notes,
  };
}

/**
 * Changes the project's page rules: saved on each website connector that
 * must keep the same rules (linkedRuleConnectors: this project's, and those
 * of every project sharing one of them) whose rules differ, each asked for a
 * re-count. `check` runs with those connectors locked and can refuse (a
 * shared connector the caller may not change in every project that uses
 * it). Answers what changed and which connectors re-count.
 */
export async function changeProjectPageRules(
  db: Database,
  projectId: string,
  changes: Record<string, unknown>,
  options: { check?: (tx: Pick<Database, "select">, connectorIds: string[]) => Promise<void> } = {},
): Promise<{
  changed: Record<string, { from: unknown; to: unknown }>;
  recount: { id: string; name: string }[];
}> {
  if (!Object.keys(changes).length) throw new SetupProblem("Send at least one page rule to change");
  const wanted = checkPageRules(changes);
  return db.transaction(async (tx) => {
    const { connectorIds, projectIds } = await linkedRuleConnectors(tx, projectId);
    // Every writer of page keys in these projects waits, and none is half way
    // (lockPageRules): keys are built with the old rules or the new ones.
    await lockPageRules(tx, projectIds, "exclusive");
    const rows = connectorIds.length
      ? await tx
          .select({ connector: connectors })
          .from(connectors)
          .where(inArray(connectors.id, connectorIds))
          .orderBy(connectors.id)
          .for("update")
      : [];
    if (!rows.length)
      throw new SetupProblem(
        "This project has no website connector yet. Page rules are set when the first one is added.",
      );
    // Who uses them, read again under the locks: a project linked meanwhile counts.
    const locked = await linkedRuleConnectors(tx, projectId);
    if (
      locked.connectorIds.some((id) => !connectorIds.includes(id)) ||
      locked.projectIds.some((id) => !projectIds.includes(id))
    )
      throw new SetupProblem("The project's connectors changed meanwhile. Try again.");
    await options.check?.(tx, connectorIds);
    const current = await projectPageRules(tx, projectId);
    const next: PageRules = { ...pageRulesOf(current), ...wanted };
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of PAGE_RULE_KEYS)
      if (JSON.stringify(current[key]) !== JSON.stringify(next[key]))
        changed[key] = { from: current[key], to: next[key] };
    const recount: { id: string; name: string }[] = [];
    const requestedAt = new Date().toISOString();
    for (const { connector: c } of rows) {
      if (sameRules(c, next)) continue;
      await tx
        .update(connectors)
        .set({ ...next, pageKeysRecount: { requestedAt }, updatedAt: new Date() })
        .where(eq(connectors.id, c.id));
      recount.push({ id: c.id, name: c.name });
    }
    return { changed, recount };
  });
}
