// Saves one day of raw rows as a totals day, part by part, and moves the connector past a saved day.

import { filtersBots } from "@pragnatics/core";
import { addDays } from "@pragnatics/core/range";
import { analyticsMonths, markAnalytics } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { type Conn, type Limit, OTHER, type Tx } from "./connectors.ts";
import { daySql, eventDaySql, kindDaySql, NUMBERS, type Window } from "./day-sql.ts";
import { DAY_PARTS, type Has, hasOf, KINDS } from "./kinds.ts";
import { type Period, savePeriodKind, visitorsDone } from "./periods.ts";
import { type Budget, locked, type Saved, type Steps } from "./steps.ts";

/**
 * Saves one part of a day (rows the day had before are replaced). The site's
 * day is final: the raw rows were complete. A capped breakdown's day with an
 * (other) row says so in its day state.
 */
async function saveDayPart(tx: Tx, w: Window, has: Has, part: string, exported: boolean) {
  const { connectorId: c, start: day } = w;
  const state = (kind: string) =>
    tx.execute(sql`delete from totals_day_state where connector_id = ${c} and period = 'day'
      and start = ${day}::date and kind = ${kind}`);
  if (part === "site") {
    await tx.execute(
      sql`delete from totals_days where connector_id = ${c} and date = ${day}::date`,
    );
    await state("site");
    await tx.execute(sql`
      with s as (${daySql(w, has, [], true, false)})
      insert into totals_days (connector_id, date, ${NUMBERS})
      select ${c}, d::date, ${NUMBERS} from s`);
    await tx.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, final)
      select connector_id, 'day', date, 'site', true from totals_days
      where connector_id = ${c} and date = ${day}::date`);
    return;
  }
  if (part.startsWith("day:")) {
    const kind = part.slice(4);
    await tx.execute(sql`delete from totals_period_visitors where connector_id = ${c}
      and period = 'day' and start = ${day}::date and kind = ${kind}`);
    await state(kind);
    const p: Period = { period: "day", start: day, end: w.end };
    await savePeriodKind(tx, c, w.tz, p, kind, has.newVisitors, undefined, undefined, w.filterBots);
    await visitorsDone(c, p, kind)(tx, tagOf(w.tz));
    return;
  }
  await tx.execute(sql`delete from totals_breakdowns where connector_id = ${c}
    and date = ${day}::date and kind = ${part}`);
  await state(part);
  if (part === "event") {
    await tx.execute(sql`
      insert into totals_breakdowns (connector_id, date, kind, event, visitors, visits, events, key_events, revenue)
      select ${c}, d, 'event', event, visitors, visits, events, key_events, revenue
      from (${eventDaySql(w, has)}) e`);
    return;
  }
  const kd = KINDS.find((k) => k.kind === part);
  if (!kd) throw new Error(`Unknown day part ${part}`);
  const cols = sql.raw(kd.keys.map((k) => `, ${k.col}`).join(""));
  const vals = sql.raw(kd.keys.map((_, i) => `, k${i}`).join(""));
  const page = kd.keys[0]?.col === "path";
  await tx.execute(sql`
    with s as (${kindDaySql(w, has, kd, exported)})
    insert into totals_breakdowns (connector_id, date, kind ${cols}, page_key, title, ${NUMBERS})
    select ${c}, d::date, ${kd.kind} ${vals},
      ${page ? sql`nullif(k0, '')` : sql`null`}, title, ${NUMBERS}
    from s`);
  if (kd.cap)
    await tx.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, other_rows)
      select ${c}, 'day', ${day}::date, ${kd.kind}, true
      where exists (select 1 from totals_breakdowns where connector_id = ${c} and date = ${day}::date
        and kind = ${kd.kind} and path = ${OTHER})`);
}

export const later = (a: string, b: string) => (a > b ? a : b);
export const earlier = (a: string, b: string) => (a < b ? a : b);

/** Runs of days [first, last] without the days before `day`. */
const daysFrom = (runs: [string, string][], day: string): [string, string][] =>
  runs.flatMap(([a, b]): [string, string][] => (b < day ? [] : [[later(a, day), b]]));

/**
 * A connector without a time zone of its own keeps the one its days are
 * saved in, from the first day saved: from then on its days are days there.
 */
async function pinZone(tx: Tx, connectorId: string, tz: string) {
  await tx.execute(sql`
    update connectors set config = jsonb_set(config, '{timeZone}', to_jsonb(${tz}::text))
    where id = ${connectorId} and coalesce(config ->> 'timeZone', '') = ''`);
}

/** What saved work is marked with: the time zone it was worked out in. */
export const tagOf = (tz: string) => `retention:${tz}`;

/** The connector row, locked, and whether `day` is a raw day to save (else only moved past). */
export async function dayOfConnector(tx: Tx, c: Limit, day: string) {
  const [row] = await tx.execute<{ config: Record<string, unknown>; kept: string | null }>(
    sql`select config, raw_kept_from::text as kept from connectors where id = ${c.id} for update`,
  );
  // A connector with an export: only the days copied whole are raw days.
  const bigQuery = row?.config.bigQuery as { rawDays?: [string, string][] } | null | undefined;
  const exported = bigQuery !== undefined && bigQuery !== null;
  const runs = bigQuery?.rawDays ?? [];
  return {
    passed: !!row?.kept && row.kept >= addDays(day, 1),
    exported,
    runs,
    raw: !exported || runs.some(([a, b]) => day >= a && day <= b),
  };
}

/** The parts a day saves: none for an exported day not copied whole; GA4 keeps its own visitors. */
const partsOf = (raw: boolean, exported: boolean) =>
  raw ? DAY_PARTS.filter((p) => !(exported && p.startsWith("day:"))) : [];

/**
 * Moves raw_kept_from past a saved day (its parts saved: the caller holds
 * the sync lock), keeps the connector's time zone, and drops the day checks
 * and repairs that no longer have rows to compare.
 */
export async function finishDay(tx: Tx, c: Limit, day: string, tz: string) {
  const next = addDays(day, 1);
  const d = await dayOfConnector(tx, c, day);
  if (!d.exported) await pinZone(tx, c.id, tz);
  if (d.exported)
    await tx.execute(sql`
      update connectors set config = jsonb_set(config, '{bigQuery,rawDays}',
        ${JSON.stringify(daysFrom(d.runs, next))}::jsonb)
      where id = ${c.id}`);
  await tx.execute(sql`update connectors set raw_kept_from = ${next}::date where id = ${c.id}`);
  await tx.execute(sql`delete from totals_day_state where connector_id = ${c.id}
    and period = 'day' and start = ${day}::date and kind like 'retention#%'`);
  // Day checks and repairs compare raw rows with the service, per UTC day:
  // none are left for a UTC day that has lost any of its rows.
  const [utc] = await tx.execute<{ d: string }>(sql`
    select (((${next}::timestamp at time zone ${tz}) at time zone 'UTC')
      + interval '1 day' - interval '1 microsecond')::date::text as d`);
  const kept = utc?.d ?? next;
  await tx.execute(sql`
    delete from sync_check_values where connector_id = ${c.id} and day < ${kept}::text`);
  await tx.execute(
    sql`delete from sync_checks where connector_id = ${c.id} and day < ${kept}::text`,
  );
  await tx.execute(sql`
    delete from sync_window_work where connector_id = ${c.id} and scope like 'repair:%'
      and substr(scope, 8) < ${kept}::text`);
  await tx.execute(sql`
    update sync_state set cursor = (${kept}::timestamp at time zone 'UTC')
    where connector_id = ${c.id} and stream = 'checks' and cursor < (${kept}::timestamp at time zone 'UTC')`);
  const months = analyticsMonths(day, day);
  await markAnalytics(tx, c.id, "totals_days", months);
  await markAnalytics(tx, c.id, "totals_breakdowns", months);
  await markAnalytics(tx, c.id, "totals_day_state", months);
  if (!d.exported) await markAnalytics(tx, c.id, "totals_period_visitors", months);
}

/**
 * Saves one day of a connector's raw rows as a totals day, and marks it saved
 * (`retention#day`): one step, or (split steps) one step per part, each
 * marked done, then the mark ("before": saved by an earlier run). raw_kept_from
 * moves past it only once its whole month is saved (saveMonth). A day already
 * passed is left as it is.
 */
export async function saveDay(
  conn: Conn,
  c: Limit,
  day: string,
  tz: string,
  steps: Steps,
  budget: Budget,
): Promise<Saved | "before"> {
  const has = hasOf(c);
  const w: Window = {
    connectorId: c.id,
    tz,
    start: day,
    end: addDays(day, 1),
    filterBots: filtersBots(c),
  };
  const tag = tagOf(tz);
  const marks = new Set(
    (
      await conn.db.execute<{ kind: string }>(sql`
        select kind from totals_day_state where connector_id = ${c.id} and period = 'day'
          and start = ${day}::date and kind like 'retention#%' and read_id = ${tag}`)
    ).map((m) => m.kind),
  );
  if (marks.has(DAY_SAVED)) return "before";
  const mark = (tx: Tx, kind: string) =>
    tx.execute(sql`
      insert into totals_day_state (connector_id, period, start, kind, read_id)
      values (${c.id}, 'day', ${day}::date, ${kind}, ${tag})
      on conflict (connector_id, period, start, kind) do update set read_id = excluded.read_id`);
  // Whole days in one step; split steps save one part per step.
  const groups = steps.split === 0 ? [DAY_PARTS] : DAY_PARTS.map((p) => [p]);
  for (const parts of groups) {
    if (parts.length === 1 && marks.has(`retention#${parts[0]}`)) continue;
    const ms = budget();
    if (ms <= 0) return "time";
    let passed = false;
    // A day's parts can't be cut smaller than one part per step.
    const step = {
      what: parts.length === 1 ? `day ${day} (${parts[0]})` : `day ${day}`,
      smallest: parts.length === 1,
    };
    const ok = await locked(conn, c.id, ms, step, async (tx) => {
      const d = await dayOfConnector(tx, c, day);
      passed = d.passed;
      if (passed) return;
      for (const part of parts) {
        if (partsOf(d.raw, d.exported).includes(part))
          await saveDayPart(tx, w, has, part, d.exported);
        if (parts.length === 1) await mark(tx, `retention#${part}`);
      }
      if (groups.length === 1) await mark(tx, DAY_SAVED);
    });
    if (!ok) return "busy";
    if (passed) return "done";
  }
  if (groups.length === 1) return "done";
  const ms = budget();
  if (ms <= 0) return "time";
  const ok = await locked(conn, c.id, ms, { what: `day ${day}`, smallest: true }, async (tx) => {
    if (!(await dayOfConnector(tx, c, day)).passed) await mark(tx, DAY_SAVED);
  });
  return ok ? "done" : "busy";
}

/** The mark of a day whose parts are all saved (its month not finished yet). */
const DAY_SAVED = "retention#day";
