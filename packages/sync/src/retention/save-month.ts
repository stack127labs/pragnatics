// Saves one month of raw rows as totals days a step at a time, and again when its raw rows changed meanwhile.

import { filtersBots } from "@pragnatics/core";
import { addDays, addMonths, WEEK_STARTS, type WeekStart } from "@pragnatics/core/range";
import { analyticsMonths, markAnalytics } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import {
  type Conn,
  type Exec,
  type Limit,
  MAX_SPLIT,
  monthsNow,
  RETENTION_CAPS,
  type StillDue,
  type Tx,
} from "./connectors.ts";
import { at, daySql, inPart, NUMBERS, type Part, type Window } from "./day-sql.ts";
import { exportedOf, hasOf, MONTH_KINDS, PAGE_PERIOD_KINDS, PERIOD_KIND_NAMES } from "./kinds.ts";
import { monthPeriods, type Period, savePeriodKind, visitorsDone } from "./periods.ts";
import { dayOfConnector, earlier, finishDay, later, saveDay, tagOf } from "./save-day.ts";
import {
  type Budget,
  locked,
  rawLock,
  retentionTestHooks,
  type Saved,
  type Steps,
} from "./steps.ts";

/**
 * One piece of a month's saving done before its days: one kind of exact
 * visitors of a week or the month, or the month's rows of a page breakdown.
 * `split`: done in parts by page once steps are split.
 */
interface MonthItem {
  period: "week" | "month";
  start: string;
  /** Its totals_day_state kind (the done mark). */
  kind: string;
  split: boolean;
  /** Removes what an unfinished earlier try saved. */
  clear: (tx: Tx) => Promise<void>;
  save: (tx: Tx, part: Part) => Promise<void>;
  /** Marks it done (a state row the answers read, for visitors). */
  done: (tx: Tx, tag: string) => Promise<void>;
}

/** The pieces of a month to save before its days, in order. */
function monthItems(c: Limit, tz: string, month: string, starts: readonly WeekStart[]) {
  const has = hasOf(c);
  const items: MonthItem[] = [];
  for (const p of monthPeriods(month, starts))
    for (const kind of PERIOD_KIND_NAMES) {
      // A month's page and entry page visitors come with its page rows (below).
      if (p.period === "month" && PAGE_PERIOD_KINDS.has(kind)) continue;
      const page = PAGE_PERIOD_KINDS.has(kind);
      items.push({
        period: p.period as "week" | "month",
        start: p.start,
        kind,
        split: page,
        clear: async (tx) => {
          await tx.execute(sql`delete from totals_period_visitors where connector_id = ${c.id}
            and kind = ${kind} and period = ${p.period} and start = ${p.start}::date`);
        },
        save: (tx, part) =>
          savePeriodKind(
            tx,
            c.id,
            tz,
            p,
            kind,
            has.newVisitors,
            part,
            page && p.period === "week" ? Math.ceil(RETENTION_CAPS.weekPages / part.n) : undefined,
            filtersBots(c),
          ),
        done: visitorsDone(c.id, p, kind),
      });
    }
  const p: Period = { period: "month", start: month, end: addMonths(month, 1) };
  for (const kd of MONTH_KINDS) {
    const kind = kd.month as string;
    items.push({
      period: "month",
      start: month,
      kind,
      split: true,
      clear: async (tx) => {
        await tx.execute(sql`delete from totals_breakdowns where connector_id = ${c.id}
          and kind = ${kind} and date = ${month}::date`);
        await tx.execute(sql`delete from totals_period_visitors where connector_id = ${c.id}
          and kind = ${kd.kind} and period = 'month' and start = ${month}::date`);
        await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
          and kind = ${kd.kind} and period = 'month' and start = ${month}::date`);
      },
      save: async (tx, part) => {
        const w: Window = {
          connectorId: c.id,
          tz,
          start: month,
          end: p.end,
          filterBots: filtersBots(c),
        };
        await tx.execute(sql`
          with s as (${daySql(w, has, kd.keys, kd.visit, kd.kind === "page", { month: true, part })})
          insert into totals_breakdowns (connector_id, date, kind, path, page_key, title, ${NUMBERS})
          select ${c.id}, d::date, ${kind}, k0, nullif(k0, ''), title, ${NUMBERS} from s`);
        // Each page's month visitors: the month rows' own.
        await tx.execute(sql`
          insert into totals_period_visitors (connector_id, kind, period, start, value, value2, page_key, visitors, new_visitors)
          select connector_id, ${kd.kind}, 'month', date, path, '', page_key, visitors, new_visitors
          from totals_breakdowns where connector_id = ${c.id} and kind = ${kind} and date = ${month}::date
            ${inPart("path", part)}
          on conflict do nothing`);
      },
      done: async (tx, tag) => {
        await visitorsDone(c.id, p, kd.kind)(tx, tag);
        await tx.execute(sql`
          insert into totals_day_state (connector_id, period, start, kind, read_id)
          values (${c.id}, 'month', ${month}::date, ${kind}, ${tag}) on conflict do nothing`);
      },
    });
  }
  return items;
}

const markMonth = async (tx: Tx, c: string, start: string, period = true) => {
  const months = analyticsMonths(start, start);
  await markAnalytics(tx, c, "totals_period_visitors", months);
  await markAnalytics(tx, c, "totals_day_state", months);
  if (period) await markAnalytics(tx, c, "totals_breakdowns", months);
};

/**
 * Saves one month item: whole, or in parts (each its own step, with a mark,
 * so a stopped run keeps the parts done). A piece saved before in another
 * time zone or another number of parts is cleared and saved again. A period
 * that starts before `kept` (the first raw day) is left as it is, saved or
 * not: some of its raw rows may be gone (a week of a week start the projects
 * took up later then gives at least and at most).
 */
async function saveItem(
  conn: Conn,
  c: Limit,
  tz: string,
  item: MonthItem,
  steps: Steps,
  budget: Budget,
  kept: string | null,
): Promise<Saved> {
  if (kept && item.start < kept) return "done";
  const tag = tagOf(tz);
  const n = item.split ? 4 ** steps.split : 1;
  const marks = await conn.db.execute<{ kind: string; read_id: string | null }>(sql`
    select kind, read_id from totals_day_state
    where connector_id = ${c.id} and period = ${item.period} and start = ${item.start}::date
      and (kind = ${item.kind} or kind like ${`${item.kind}#%`})`);
  const whole = marks.find((m) => m.kind === item.kind);
  if (whole?.read_id === tag) return "done";
  const partKind = (i: number) => `${item.kind}#${i}/${n}`;
  const stale =
    !!whole || marks.some((m) => m.read_id !== tag || !m.kind.endsWith(`/${n}`)) || n === 1;
  const doneParts = new Set(stale ? [] : marks.map((m) => m.kind));
  const clear = async (tx: Tx) => {
    await item.clear(tx);
    await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
      and period = ${item.period} and start = ${item.start}::date
      and (kind = ${item.kind} or kind like ${`${item.kind}#%`})`);
  };
  const name = `${item.period === "month" ? `${item.start.slice(0, 7)}'s` : `the week from ${item.start}: its`} ${item.kind.replace("_month", "").replaceAll("_", " ")} ${item.kind.endsWith("_month") ? "rows" : "visitors"}`;
  for (let i = 0; i < n; i++) {
    if (doneParts.has(partKind(i))) continue;
    const ms = budget();
    if (ms <= 0) return "time";
    const step = {
      what: n > 1 ? `${name} (part ${i + 1} of ${n})` : name,
      smallest: !item.split || steps.split >= MAX_SPLIT,
    };
    const ok = await locked(conn, c.id, ms, step, async (tx) => {
      if (stale && i === 0) await clear(tx);
      await item.save(tx, { i, n });
      if (n === 1) await item.done(tx, tag);
      else
        await tx.execute(sql`
          insert into totals_day_state (connector_id, period, start, kind, read_id)
          values (${c.id}, ${item.period}, ${item.start}::date, ${partKind(i)}, ${tag})`);
      await markMonth(tx, c.id, item.start);
    });
    if (!ok) return "busy";
  }
  if (n === 1) return "done";
  const ms = budget();
  if (ms <= 0) return "time";
  const ok = await locked(conn, c.id, ms, { what: name, smallest: true }, async (tx) => {
    await item.done(tx, tag);
    await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
      and period = ${item.period} and start = ${item.start}::date and kind like ${`${item.kind}#%`}`);
    await markMonth(tx, c.id, item.start);
  });
  return ok ? "done" : "busy";
}

/**
 * How many times a month is saved again because its raw rows changed while
 * it was being saved (counted over runs) before saving pauses for the
 * connector (PAUSE_DAYS), instead of saving it again every run.
 */
export const CHANGE_TRIES = 5;

/** A month's change counter (raw_changes), and whether its window is still `from` to `to` in `tz`. */
async function changesOf(
  tx: Exec,
  c: string,
  month: string,
  tz: string,
  from: string,
  to: string,
  forUpdate = false,
) {
  const [row] = await tx.execute<{ changes: number; seen: number; tries: number; same: boolean }>(
    sql`select changes::float8 as changes, seen::float8 as seen, tries,
      (time_zone = ${tz} and from_at = ${at(from, tz)} and to_at = ${at(to, tz)}) as same
    from raw_changes where connector_id = ${c} and month = ${month}::date
    ${forUpdate ? sql`for update` : sql``}`,
  );
  return row ?? null;
}

/**
 * Starts a try of saving a month: its window of raw rows (`from` to `to`,
 * the connector's days in `tz`) and the change count it starts from. The
 * caller holds the raw-write lock.
 */
async function startTry(
  tx: Tx,
  c: string,
  month: string,
  tz: string,
  from: string,
  to: string,
  tries: number,
) {
  await tx.execute(sql`
    insert into raw_changes (connector_id, month, time_zone, from_at, to_at, tries)
    values (${c}, ${month}::date, ${tz}, ${at(from, tz)}, ${at(to, tz)}, ${tries})
    on conflict (connector_id, month) do update set time_zone = excluded.time_zone,
      from_at = excluded.from_at, to_at = excluded.to_at, seen = raw_changes.changes,
      tries = excluded.tries`);
}

/**
 * Marks everything saved of a month as out of date, so it is saved again:
 * its week and month pieces (`periods`, also a week that starts in the month
 * before) and its days' marks.
 */
async function staleMonth(tx: Tx, c: string, month: string, end: string, periods: Period[]) {
  const pieces = periods.length
    ? sql`(period, start) in (${sql.join(
        periods.map((p) => sql`(${p.period}, ${p.start}::date)`),
        sql`, `,
      )})`
    : sql`false`;
  await tx.execute(sql`
    update totals_day_state set read_id = 'retention:stale'
    where connector_id = ${c} and read_id like 'retention:%' and (${pieces}
      or (period = 'day' and start >= ${month}::date and start < ${end}::date
        and kind like 'retention#%'))`);
}

/**
 * Saves one month of a connector's raw rows as totals days, a step at a
 * time: first it starts counting the changes to the raw rows its totals
 * read (raw_changes: the month's days and those of the weeks saved with it),
 * then its week and month visitors and its month page rows, then each day.
 * Steps run apart, and an import can write between them, so a last step
 * checks that no change was counted since the try started: then it moves
 * raw_kept_from past every day of the month at once; otherwise everything
 * saved of the month is saved again ("again"). A change undone before the
 * check (a visitor's country changed and changed back) still counts.
 */
export async function saveMonth(
  conn: Conn,
  c: Limit,
  month: string,
  tz: string,
  starts: readonly WeekStart[],
  steps: Steps,
  budget: Budget,
  due: StillDue,
  onDay?: (day: string) => void,
): Promise<Saved | "again" | "kept"> {
  const end = addMonths(month, 1);
  const [row] = await conn.db.execute<{ kept: string | null }>(
    sql`select raw_kept_from::text as kept from connectors where id = ${c.id}`,
  );
  const kept = row?.kept ?? null;
  const first = later(kept ?? month, month);
  const exported = exportedOf(c);
  // The week and month pieces saved with the month (saveItem leaves those
  // that start before the first raw day): its weeks can start in the month
  // before and run into the next, so the window covers their days too.
  const periods = exported
    ? []
    : monthPeriods(month, starts).filter((p) => !kept || p.start >= kept);
  const from = periods.reduce((s, p) => earlier(s, p.start), first);
  const to = periods.reduce((e, p) => later(e, p.end), end);
  // Pieces of any week start: one saved for a week start the projects no
  // longer use is out of date too.
  const pieces = exported
    ? []
    : monthPeriods(month, WEEK_STARTS).filter((p) => !kept || p.start >= kept);
  const counted = await changesOf(conn.db, c.id, month, tz, from, to);
  // The first and last steps read no raw rows: they can't be cut.
  const what = month.slice(0, 7);
  if (!counted?.same) {
    const ms = budget();
    if (ms <= 0) return "time";
    const ok = await locked(
      conn,
      c.id,
      ms,
      { what: `the start of saving ${what}`, smallest: true },
      async (tx) => {
        await rawLock(tx, c.id);
        // Changes to its rows were not counted before: anything saved of it
        // (an earlier try in another time zone or window) is saved again.
        await staleMonth(tx, c.id, month, end, pieces);
        await startTry(tx, c.id, month, tz, from, to, counted?.tries ?? 0);
        await markAnalytics(tx, c.id, "totals_day_state", analyticsMonths(month, month));
      },
    );
    if (!ok) return "busy";
  }
  if (!exported)
    for (const item of monthItems(c, tz, month, starts)) {
      const ended = await saveItem(conn, c, tz, item, steps, budget, kept);
      if (ended !== "done") return ended;
    }
  for (let day = first; day < end; day = addDays(day, 1)) {
    const ended = await saveDay(conn, c, day, tz, steps, budget);
    if (ended === "before") continue;
    if (ended !== "done") return ended;
    onDay?.(day);
  }
  const ms = budget();
  if (ms <= 0) return "time";
  let changed = false;
  let keeps = false;
  const check = { what: `the check of ${what}'s raw rows`, smallest: true };
  const ok = await locked(conn, c.id, ms, check, async (tx) => {
    await rawLock(tx, c.id);
    // The connector's limit may have changed while the month was being saved
    // (a project that keeps every raw row linked, or a setting changed to
    // keep more): read again under locks a link or a setting change waits
    // for, the month is passed only if it is still before the cut.
    if (!due(await monthsNow(tx, c.id, "update"), month)) {
      keeps = true;
      return;
    }
    await retentionTestHooks.afterLimit?.();
    const now = await changesOf(tx, c.id, month, tz, from, to, true);
    changed = !now?.same || now.changes !== now.seen;
    if (changed) {
      // Rows came in or changed (or the window moved) while the month was being saved.
      await staleMonth(tx, c.id, month, end, pieces);
      await startTry(tx, c.id, month, tz, from, to, (now?.tries ?? 0) + 1);
      await markAnalytics(tx, c.id, "totals_day_state", analyticsMonths(month, month));
      return;
    }
    for (let day = first; day < end; day = addDays(day, 1)) {
      const d = await dayOfConnector(tx, c, day);
      if (!d.passed) await finishDay(tx, c, day, tz);
    }
    await tx.execute(
      sql`delete from raw_changes where connector_id = ${c.id} and month = ${month}::date`,
    );
    await markAnalytics(tx, c.id, "totals_day_state", analyticsMonths(month, month));
  });
  if (!ok) return "busy";
  if (keeps) return "kept";
  return changed ? "again" : "done";
}
