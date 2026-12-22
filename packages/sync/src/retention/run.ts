// The worker's retention run: saves each connector's old months as totals days, then removes their raw rows.

import { addDays, addMonths } from "@pragnatics/core/range";
import { sql } from "drizzle-orm";
import {
  type Conn,
  firstRawMonth,
  importedUntil,
  MAX_SPLIT,
  monthImported,
  propertyZone,
  type RetentionResult,
  rawFloor,
  retentionCutDay,
  retentionLimits,
  STEP_LIMIT_MS,
  type StillDue,
  zoneOf,
} from "./connectors.ts";
import { exportedOf } from "./kinds.ts";
import { weekStartsOf } from "./periods.ts";
import { batch, reclaimPartitions } from "./remove.ts";
import { CHANGE_TRIES, saveMonth } from "./save-month.ts";
import {
  type Budget,
  lockWaited,
  PAUSE_DAYS,
  pauseText,
  type RetentionPause,
  retentionPause,
  type Steps,
  StepTimeout,
  setPause,
  setSteps,
  stepsOf,
} from "./steps.ts";

/**
 * Saves each connector's months older than its limit as totals days, then
 * removes their raw rows, until `deadline`. Never throws for one connector: a
 * failure is logged and the next goes on.
 */
export async function runRawRetention(
  conn: Conn,
  options: {
    deadline: Date;
    now?: Date;
    log?: (m: string) => void;
    /** Called after each day is saved in this run (raw_kept_from moves past the month once all of it is). */
    onDay?: (connectorId: string, day: string) => void;
    /** Whether there is time for the next step; by default, before the deadline. */
    timeLeft?: () => boolean;
    /** The longest one step may take (its statement timeout); STEP_LIMIT_MS by default. */
    stepLimitMs?: number;
  },
): Promise<RetentionResult[]> {
  const now = options.now ?? new Date();
  const out: RetentionResult[] = [];
  const timeLeft = options.timeLeft ?? (() => Date.now() < options.deadline.getTime());
  const stepLimit = options.stepLimitMs ?? STEP_LIMIT_MS;
  // A step gets STEP_LIMIT_MS, or what is left before the deadline (a second
  // kept for the step's own commit); none once out of time.
  const budget: Budget = () => {
    if (!timeLeft()) return 0;
    const left = options.deadline.getTime() - Date.now() - 1000;
    return left < 1000 ? 0 : Math.min(stepLimit, left);
  };
  const limits = await retentionLimits(conn.db);
  // Change counters of connectors that keep every raw row again (or are gone).
  await conn.db.execute(
    limits.length
      ? sql`delete from raw_changes where connector_id not in (${sql.join(
          limits.map((c) => sql`${c.id}::uuid`),
          sql`, `,
        )})`
      : sql`delete from raw_changes`,
  );
  for (const c of limits) {
    const tz = await zoneOf(conn.db, c);
    const cutDay = retentionCutDay(c.months, now, tz);
    // Read again under locks where a month is passed and where rows are
    // removed: still a limit, and `day` still before its cut.
    const due: StillDue = (months, day) =>
      months !== null && day < retentionCutDay(months, now, tz);
    let keeps = false;
    const result: RetentionResult = {
      id: c.id,
      name: c.name,
      saved: [],
      removed: { pageviews: 0, events: 0, visits: 0 },
      more: false,
    };
    let steps: Steps | null = null;
    let again = 0;
    // A pause stops saving (not removing what is saved) until it ends.
    const pause = retentionPause(c.config);
    const paused = pause !== null && now.getTime() < new Date(pause.until).getTime();
    if (pause && !paused) await setPause(conn.db, c.id, null);
    if (pause && paused) {
      result.paused = pauseText(pause, c.id);
      options.log?.(`${c.name}: ${result.paused}`);
    }
    try {
      // 1. Save each month before the cut as totals days, oldest first, but
      // only months the import has finished (never one it has not read yet).
      const until = paused ? null : await importedUntil(conn.db, c, tz);
      let month = c.raw_kept_from
        ? `${c.raw_kept_from.slice(0, 7)}-01`
        : await firstRawMonth(conn.db, c.id, tz);
      if (month && month < cutDay && !until && !paused)
        options.log?.(
          c.type === "pragnatics"
            ? `${c.name}: no raw rows stored yet; nothing to save.`
            : `${c.name}: its import has not finished ${month.slice(0, 7)} yet (nothing imported); older raw rows are saved and removed once it has.`,
        );
      while (month && month < cutDay && until) {
        if (!monthImported(month, until, !exportedOf(c))) {
          options.log?.(
            `${c.name}: its import has not finished ${month.slice(0, 7)} yet (done up to ${until}); older raw rows are saved and removed once it has.`,
          );
          break;
        }
        // A GA4 export's days are in the zone the property had on them
        // (ga4-zones.ts): a month is saved in it, and only when all its days
        // are surely in one zone. A month with a change of the property's
        // time zone (or days that may be in either zone) is not saved:
        // saving pauses, with the reason, as for a step too large.
        const monthTz = exportedOf(c) ? propertyZone(c.config, month, tz) : tz;
        if (monthTz === null) {
          result.more = true;
          const p: RetentionPause = {
            reason: `the GA4 property's time zone changed during ${month.slice(0, 7)}, so its days are not all in one time zone and it is not saved as totals (its raw rows, and newer ones, are kept)`,
            at: now.toISOString(),
            until: new Date(now.getTime() + PAUSE_DAYS * 86_400_000).toISOString(),
          };
          await setPause(conn.db, c.id, p);
          result.paused = pauseText(p, c.id);
          options.log?.(`${c.name}: ${result.paused}`);
          break;
        }
        steps ??= await stepsOf(conn.db, c, options.log);
        const starts = await weekStartsOf(conn.db, c.id);
        const ended = await saveMonth(conn, c, month, monthTz, starts, steps, budget, due, (day) =>
          options.onDay?.(c.id, day),
        );
        if (ended === "kept") {
          keeps = true;
          break;
        }
        if (ended === "again") {
          // Rows came in or changed while it was being saved: saved again
          // from the start, a few times, then paused (they keep changing).
          const [row] = await conn.db.execute<{ tries: number }>(sql`
            select tries from raw_changes where connector_id = ${c.id} and month = ${month}::date`);
          const tries = row?.tries ?? 0;
          if (tries >= CHANGE_TRIES) {
            result.more = true;
            const p: RetentionPause = {
              reason: `the raw rows of ${month.slice(0, 7)} changed while it was being saved, ${tries} times in a row`,
              at: now.toISOString(),
              until: new Date(now.getTime() + PAUSE_DAYS * 86_400_000).toISOString(),
            };
            await setPause(conn.db, c.id, p);
            await conn.db.execute(sql`
              update raw_changes set tries = 0 where connector_id = ${c.id} and month = ${month}::date`);
            result.paused = pauseText(p, c.id);
            options.log?.(`${c.name}: ${result.paused}`);
            break;
          }
          options.log?.(
            `${c.name}: ${month.slice(0, 7)}'s raw rows changed while it was being saved; it is saved again.`,
          );
          if (++again < 3) continue;
          result.more = true;
          break;
        }
        if (ended === "busy")
          options.log?.(
            `${c.name}: its sync is running (or raw rows are being written); months are saved on the next run.`,
          );
        if (ended !== "done") {
          result.more = true;
          break;
        }
        result.saved.push(month.slice(0, 7));
        month = addMonths(month, 1);
      }
    } catch (error) {
      result.more = true;
      if (error instanceof StepTimeout && steps) {
        const { what, smallest } = error.step;
        if (error.ms < stepLimit)
          // Cut short by the run's own deadline, not too large: goes on next run.
          options.log?.(
            `${c.name}: saving ${what} as totals ran out of this run's time; it goes on next run.`,
          );
        else if (!smallest && steps.split < MAX_SPLIT) {
          steps.split++;
          options.log?.(
            `${c.name}: a step of saving raw rows as totals (${what}) ran out of time; steps are smaller from the next run (level ${steps.split} of ${MAX_SPLIT}).`,
          );
        } else {
          // As small as it gets and still too large: retrying every run
          // would only load the database again. Paused, and said where seen.
          const p: RetentionPause = {
            reason: `${what} is too large to save within the time limit (${stepLimit >= 1000 ? `${Math.round(stepLimit / 1000)} s` : `${stepLimit} ms`})`,
            at: now.toISOString(),
            until: new Date(now.getTime() + PAUSE_DAYS * 86_400_000).toISOString(),
          };
          await setPause(conn.db, c.id, p);
          result.paused = pauseText(p, c.id);
          options.log?.(`${c.name}: ${result.paused}`);
        }
      } else {
        const cause = (error as Error & { cause?: Error }).cause?.message;
        options.log?.(`${c.name}: months were not saved (${cause ?? (error as Error).message})`);
      }
    }
    // Saving stopped between steps (a kill during one leaves `running` set).
    if (steps)
      await setSteps(conn.db, c.id, { split: steps.split, running: false }).catch(() => {});
    try {
      // 2. Remove the raw rows of the saved days.
      const floor = keeps ? null : await rawFloor(conn.db, c.id);
      for (;;) {
        if (!floor) break;
        if (!timeLeft()) {
          result.more = true;
          break;
        }
        // Rows before the first day kept (raw_kept_from): the floor itself
        // is the first day of a month, so it is "before the cut" when the
        // cut is at it or later.
        const n = await batch(conn, c.id, floor, (m, day) => due(m, addDays(day, -1)));
        if (!n) {
          keeps = true;
          break;
        }
        result.removed.pageviews += n.pageviews;
        result.removed.events += n.events;
        result.removed.visits += n.visits;
        if (!n.pageviews && !n.events && !n.visits) break;
      }
    } catch (error) {
      result.more = true;
      const cause = (error as Error & { cause?: Error }).cause?.message;
      if (lockWaited(error))
        options.log?.(
          `${c.name}: the connector or its projects were being changed; raw rows are removed on the next run.`,
        );
      else
        options.log?.(
          `${c.name}: raw rows were not removed (${cause ?? (error as Error).message})`,
        );
    }
    if (keeps)
      options.log?.(
        `${c.name}: its projects keep more raw rows now (a project keeps every raw row, or more months), so no more months are saved and no raw rows removed in this run.`,
      );
    const { pageviews, events, visits } = result.removed;
    if (result.saved.length)
      options.log?.(
        `${c.name}: saved ${result.saved.join(", ")} as daily totals (keeps ${c.months} months of raw rows)`,
      );
    if (pageviews || events || visits)
      options.log?.(
        `${c.name}: removed raw rows before ${cutDay} (keeps ${c.months} months): ${pageviews} pageviews, ${events} events, ${visits} visits${result.more ? "; more next run" : ""}`,
      );
    out.push(result);
  }
  // 3. Months whose raw partitions are now empty give their disk space back.
  if (out.length && timeLeft()) await reclaimPartitions(conn, { timeLeft, log: options.log });
  return out;
}
