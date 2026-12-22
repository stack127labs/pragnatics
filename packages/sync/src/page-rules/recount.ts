// The whole re-count of one connector (recountPageKeys), step by step from where the last run stopped.
import { type Database, eq, lockPageRules, pageRulesOf } from "@pragnatics/db";
import { and, sql } from "drizzle-orm";
import { noteEventsWithoutQuery } from "./events-without-query.ts";
import {
  forgetOldSitemapReads,
  rebuildProjectKeys,
  rebuildProjectRules,
} from "./recount-project.ts";
import { tableBatch, visitsBatch } from "./recount-rows.ts";
import {
  type BatchResult,
  EVENTS_NOTE_STEP,
  isStatementTimeout,
  monthsOf,
  RECOUNT_BATCH,
  RECOUNT_GRACE_MS,
  RECOUNT_MIN_BATCH,
  recountBatchSize,
  referencesStep,
  rulesStep,
  stepId,
  TABLES,
} from "./recount-steps.ts";
import { connectors, projectConnectors, type Tx } from "./rules.ts";

/**
 * Builds every stored page key of a connector again with its current page
 * rules, from where the last run stopped; then, for each project that uses
 * it, the page group lists and rules and site pages (rebuildProjectKeys).
 * Each batch (up to RECOUNT_BATCH sources of a table's month, fewer when
 * time is short: recountBatchSize) is its own transaction and can run again
 * safely; a statement still running RECOUNT_GRACE_MS after the deadline is
 * stopped (the run stops, and the next starts with half the batch). Answers `done`, or `stopped` when
 * the deadline came first (progress is kept). Rows a sync writes meanwhile
 * already get the current rules.
 *
 * Run it through runPageKeyRecounts, which holds the connector's sync lock.
 */
export async function recountPageKeys(
  db: Database,
  connectorId: string,
  options: {
    deadline?: Date;
    log?: (message: string) => void;
    now?: () => Date;
    /** Sources per batch at most (tests): RECOUNT_BATCH. */
    batchSize?: number;
    /** How far past the deadline one statement may run (tests): RECOUNT_GRACE_MS. */
    graceMs?: number;
  } = {},
): Promise<{ status: "done" | "stopped" | "none"; rows: number }> {
  const now = options.now ?? (() => new Date());
  const full = options.batchSize ?? RECOUNT_BATCH;
  const graceMs = options.graceMs ?? RECOUNT_GRACE_MS;
  const [c] = await db.select().from(connectors).where(eq(connectors.id, connectorId));
  if (!c?.pageKeysRecount || c.pageKeysRecount.counted) return { status: "none", rows: 0 };
  const { requestedAt } = c.pageKeysRecount;
  const rules = pageRulesOf(c);
  const mine = and(
    eq(connectors.id, c.id),
    sql`${connectors.pageKeysRecount}->>'requestedAt' = ${requestedAt}`,
  );
  // How long a source took in this run's last batch: the next batch takes
  // only as many as fit in the time left (recountBatchSize). The first one
  // starts at the size a batch that ran out of time last left (batchSize).
  let msPerSource: number | null = null;
  /** Runs one batch of a step with the state as saved; null when a newer change came or time is up. */
  const batch = async (
    id: string,
    work: (tx: Tx, after: string[] | null, size: number) => Promise<BatchResult>,
  ): Promise<BatchResult | null> => {
    const [state] = await db
      .select({ recount: connectors.pageKeysRecount })
      .from(connectors)
      .where(eq(connectors.id, c.id));
    const r = state?.recount;
    // A newer change started it again, with other rules: the next run does it.
    if (!r || r.requestedAt !== requestedAt) return null;
    if (r.done && id <= r.done) return { rows: 0, next: null };
    const at = now().getTime();
    if (options.deadline && at >= options.deadline.getTime()) return null;
    const after = r.cursor?.step === id ? r.cursor.after : null;
    const left = options.deadline ? options.deadline.getTime() - at : null;
    const size = recountBatchSize({ full, hint: r.batchSize, left, msPerSource });
    const started = performance.now();
    try {
      const result = await db.transaction(async (tx) => {
        // No statement of the batch runs long past the deadline: one that
        // would is stopped, and the batch is done again, smaller, next time.
        if (left !== null)
          await tx.execute(
            sql.raw(
              `set local statement_timeout = ${Math.min(2 ** 31 - 1, Math.max(1000, Math.ceil(left + graceMs)))}`,
            ),
          );
        const result = await work(tx, after, size);
        const { cursor: _, ...rest } = r;
        await tx
          .update(connectors)
          .set({
            pageKeysRecount: result.next
              ? { ...r, cursor: { step: id, after: result.next } }
              : { ...rest, done: id },
          })
          .where(mine);
        return result;
      });
      msPerSource = (performance.now() - started) / size;
      return result;
    } catch (error) {
      if (!isStatementTimeout(error)) throw error;
      const smaller = Math.max(RECOUNT_MIN_BATCH, Math.floor(size / 2));
      await db
        .update(connectors)
        .set({
          pageKeysRecount: sql`${connectors.pageKeysRecount} || ${JSON.stringify({ batchSize: smaller })}::jsonb`,
        })
        .where(mine);
      options.log?.(
        `${c.name}: a re-count batch of ${size} ran out of time; the next run goes on with ${smaller}`,
      );
      return null;
    }
  };
  let rows = 0;
  for (const [index, t] of TABLES.entries()) {
    const months = await monthsOf(db, t, c.id);
    for (const month of months) {
      const id = stepId(index, month);
      for (;;) {
        const result = await batch(id, (tx, after, size) =>
          t.source === "visits"
            ? visitsBatch(tx, c.id, month, after, size)
            : tableBatch(tx, t, { id: c.id, rules }, month, after, size),
        );
        if (!result) return { status: "stopped", rows };
        rows += result.rows;
        if (!result.next) break;
      }
    }
  }
  // Page group lists and rules, and site pages, of each project that uses
  // it: each project its own step, in batches of keys, each its own
  // transaction under the project's page rules (exclusive), so no writer
  // saves a key built with the old rules or read before the move, and none
  // waits longer than a batch. A stop goes on from the last batch done.
  const projectIds = await db
    .select({ id: projectConnectors.projectId })
    .from(projectConnectors)
    .where(eq(projectConnectors.connectorId, c.id))
    .orderBy(projectConnectors.projectId);
  for (const p of projectIds)
    for (const [id, rebuild] of [
      [
        referencesStep(p.id),
        (tx: Tx, after: string[] | null, size: number) =>
          rebuildProjectKeys(tx, p.id, after?.[0] ?? null, size),
      ],
      [
        rulesStep(p.id),
        (tx: Tx, after: string[] | null, size: number) =>
          rebuildProjectRules(tx, p.id, after, size),
      ],
    ] as const)
      for (;;) {
        const refs = await batch(id, async (tx, after, size) => {
          await lockPageRules(tx, [p.id], "exclusive");
          return rebuild(tx, after, size);
        });
        if (!refs) return { status: "stopped", rows };
        rows += refs.rows;
        if (!refs.next) break;
      }
  const note = await batch(EVENTS_NOTE_STEP, async (tx) => {
    await noteEventsWithoutQuery(tx, c.id);
    return { rows: 0, next: null };
  });
  if (!note) return { status: "stopped", rows };
  // Done: only hostnames still to ask (the service could not be reached) keep a state.
  const [last] = await db
    .select({ recount: connectors.pageKeysRecount })
    .from(connectors)
    .where(eq(connectors.id, c.id));
  const waitForHosts = last?.recount?.fillHostnames && last.recount.hostnamesRetryAt;
  await db
    .update(connectors)
    .set({
      pageKeysRecount: waitForHosts
        ? {
            requestedAt,
            counted: true,
            fillHostnames: true,
            hostnameTries: last.recount?.hostnameTries,
            hostnamesRetryAt: last.recount?.hostnamesRetryAt,
          }
        : null,
    })
    .where(mine);
  // Sitemap reads made with the old rules: read again soon, from the start,
  // with the new ones (a read under way with the old rules saves no state:
  // holdPageRules in the reader).
  for (const p of projectIds) await forgetOldSitemapReads(db, p.id, requestedAt);
  options.log?.(`${c.name}: page keys re-counted with its page rules (${rows} rows changed)`);
  return { status: "done", rows };
}
