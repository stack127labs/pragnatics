// Short steps under the connector's sync lock with a time limit, their size, and the pause when a step is too large.
import { type SQL, sql } from "drizzle-orm";
import { type Conn, type Db, type Exec, type Limit, MAX_SPLIT, type Tx } from "./connectors.ts";

/** What a step saves, in words, and whether it is as small as steps get. */
interface Step {
  what: string;
  smallest: boolean;
}

/**
 * A step ran out of its time (`ms`): the next run makes steps smaller, or
 * retention pauses for the connector when this step can't be made smaller.
 */
export class StepTimeout extends Error {
  constructor(
    message: string,
    readonly step: Step,
    readonly ms: number,
  ) {
    super(message);
  }
}

const codeOf = (error: unknown) => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e?.code ?? e?.cause?.code;
};
export const timedOut = (error: unknown) => codeOf(error) === "57014";
/** A lock not free within lock_timeout. */
export const lockWaited = (error: unknown) => codeOf(error) === "55P03";

/** For tests: runs at the start of every step, inside its transaction. */
export const retentionTestHooks: {
  beforeStep?: (tx: Tx, step: Step) => Promise<unknown>;
  /** For tests: runs in a month's last step once its limit is read again (its locks held). */
  afterLimit?: () => Promise<unknown>;
  /** For tests: runs after an emptied partition is vacuumed, before its indexes are built again. */
  beforeReindex?: (partition: string) => Promise<unknown>;
} = {};

/** How long the next step may take: STEP_LIMIT_MS, or less near the deadline (0: no time). */
export type Budget = () => number;

/**
 * Runs `work` in one transaction while holding the connector's sync lock (so
 * no import writes meanwhile), the whole transaction limited to `budget` ms:
 * before each statement the statement timeout is set to the step's time
 * left, so many statements together can't run past it either. False when the
 * sync is running: nothing done. Throws StepTimeout when the step ran out of
 * time (the transaction is rolled back).
 */
export async function locked(
  conn: Conn,
  connectorId: string,
  budget: number,
  step: Step,
  work: (tx: Tx) => Promise<void>,
) {
  const until = Date.now() + budget;
  const outOfTime = (message: string) => new StepTimeout(message, step, budget);
  try {
    return await conn.db.transaction(async (raw) => {
      let lastSetMs = Number.POSITIVE_INFINITY;
      const limit = async () => {
        const ms = Math.floor(until - Date.now());
        if (ms <= 0) throw outOfTime(`${step.what}: out of its ${budget} ms`);
        // Avoid sending an extra SET LOCAL roundtrip before every fast statement:
        // update only on the first query or once remaining budget shrinks noticeably.
        if (
          lastSetMs === Number.POSITIVE_INFINITY ||
          lastSetMs - ms >= 100 ||
          ms < lastSetMs * 0.8
        ) {
          lastSetMs = ms;
          await raw.execute(sql.raw(`set local statement_timeout = ${ms}`));
        }
      };
      // Every statement of the step goes through `limit` first.
      const tx = new Proxy(raw, {
        get(target, prop) {
          if (prop === "execute")
            return async (query: SQL) => {
              await limit();
              return target.execute(query);
            };
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as Tx;
      const [lock] = await tx.execute<{ ok: boolean }>(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${`pragnatics-sync:${connectorId}`}, 0)) as ok`,
      );
      if (!lock?.ok) return false;
      await retentionTestHooks.beforeStep?.(tx, step);
      await work(tx);
      return true;
    });
  } catch (error) {
    if (error instanceof StepTimeout) throw error;
    if (timedOut(error)) throw outOfTime((error as Error).message);
    // The raw-write lock was not free within RAW_LOCK_MS: busy, as with the sync lock.
    if (lockWaited(error)) return false;
    throw error;
  }
}

/** How a step or a month's saving ended: whole, out of time, or the connector's sync was running. */
export type Saved = "done" | "time" | "busy";

/** The connector's step size: 0 (whole) to MAX_SPLIT (smallest). */
export interface Steps {
  split: number;
}

/** The longest a step waits for the raw-write lock, so imports never wait behind it longer. */
export const RAW_LOCK_MS = 1000;

/**
 * Takes the connector's raw-write lock (`pragnatics-raw:<id>`) for the rest of
 * the step. Every statement that writes raw rows takes it shared, in its
 * transaction (migration 0040's triggers), so once this has it no write is
 * still running: each one is either seen by every later step or counted in
 * raw_changes. Waits at most RAW_LOCK_MS (then the step is "busy").
 */
export async function rawLock(tx: Tx, connectorId: string) {
  await tx.execute(sql.raw(`set local lock_timeout = ${RAW_LOCK_MS}`));
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`pragnatics-raw:${connectorId}`}, 0))`,
  );
}

/** The connector's saved step size, and whether a run was stopped during a step. */
export async function stepsOf(db: Db, c: Limit, log?: (m: string) => void): Promise<Steps> {
  const saved = (c.config.retention ?? {}) as { split?: number; running?: boolean };
  let split = Math.min(Math.max(Math.trunc(Number(saved.split ?? 0)) || 0, 0), MAX_SPLIT);
  if (saved.running && split < MAX_SPLIT) {
    split++;
    log?.(
      `${c.name}: the last run was stopped while saving raw rows as totals; steps are smaller from now on (level ${split} of ${MAX_SPLIT}).`,
    );
  }
  await setSteps(db, c.id, { split, running: true });
  return { split };
}

/** Keeps the step size (other retention settings, such as a pause, stay). */
export const setSteps = (db: Exec, id: string, steps: { split: number; running: boolean }) =>
  db.execute(sql`
    update connectors set config = jsonb_set(config, '{retention}',
      coalesce(config -> 'retention', '{}'::jsonb) || ${JSON.stringify(steps)}::jsonb)
    where id = ${id}`);

/** How long saving waits after a pause before it tries again by itself. */
export const PAUSE_DAYS = 7;

/**
 * Saving raw rows as totals paused for a connector: one step was too large
 * to save within the step's time limit even at the smallest steps. `until`:
 * when it is tried again by itself (or sooner: resumeRetention).
 */
export interface RetentionPause {
  reason: string;
  at: string;
  until: string;
}

/** The connector's pause, or null (none, or not well formed). */
export function retentionPause(config: Record<string, unknown>): RetentionPause | null {
  const p = (config.retention as { paused?: Partial<RetentionPause> } | null | undefined)?.paused;
  return p && typeof p.reason === "string" && typeof p.until === "string"
    ? { reason: p.reason, at: String(p.at ?? ""), until: p.until }
    : null;
}

/** The pause in words, with how to go on. */
export const pauseText = (p: RetentionPause, connectorId: string) =>
  `retention paused: ${p.reason}. Tried again by itself from ${p.until.slice(0, 10)}, or now with: pnpm cli retention resume --connector ${connectorId}`;

export const setPause = (db: Exec, id: string, pause: RetentionPause | null) =>
  db.execute(
    pause
      ? sql`update connectors set config = jsonb_set(config, '{retention}',
          coalesce(config -> 'retention', '{}'::jsonb) || jsonb_build_object('paused', ${JSON.stringify(pause)}::jsonb))
        where id = ${id}`
      : sql`update connectors set config = config #- '{retention,paused}' where id = ${id}`,
  );

/**
 * Takes away a connector's pause, so the worker's next run tries saving its
 * raw rows as totals again. False when it was not paused.
 */
export async function resumeRetention(db: Exec, connectorId: string): Promise<boolean> {
  const [row] = await db.execute<{ config: Record<string, unknown> }>(
    sql`select config from connectors where id = ${connectorId}`,
  );
  if (!row) throw new Error(`No connector ${connectorId}`);
  if (!retentionPause(row.config)) return false;
  await setPause(db, connectorId, null);
  return true;
}
