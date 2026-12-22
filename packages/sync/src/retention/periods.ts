// Exact visitors of a day, week or month: the periods of a month, their SQL, saving them and marking them done.

import {
  addDays,
  addMonths,
  startOfWeek,
  WEEK_STARTS,
  type WeekStart,
} from "@pragnatics/core/range";
import { type SQL, sql } from "drizzle-orm";
import type { Exec, Tx } from "./connectors.ts";
import { at, inPart, joins, type Part } from "./day-sql.ts";
import { PERIOD_KINDS } from "./kinds.ts";

/** Exact visitors of a day, a week or a month: the connector's days [start, end). */
export interface Period {
  period: "day" | "week" | "month";
  start: string;
  end: string;
}

/**
 * One kind's exact visitors of a period, from every raw row of it, and its
 * new visitors (first seen in the period, as the raw answers count them; null
 * without `news` or for events): columns k, v, v2, pk, n, nn.
 */
export function periodKindSql(
  c: string,
  tz: string,
  p: Period,
  kind: string,
  part?: Part,
  news = false,
  filterBots = false,
): SQL {
  const bot = filterBots ? sql` and not x.is_bot` : sql``;
  if (kind === "event")
    return sql`select 'event', coalesce(x.name, ''), '', null::text, count(distinct x.visitor_id)::int,
        null::int
      from events x
      where x.connector_id = ${c} and x.occurred_at >= ${at(p.start, tz)} and x.occurred_at < ${at(p.end, tz)}
        and not x.engagement_only${bot}
      group by 2`;
  const k = PERIOD_KINDS.find((x) => x.kind === kind);
  if (!k) throw new Error(`Unknown period kind ${kind}`);
  const value = k.value ? `coalesce(${k.value}, '')` : "''";
  const value2 = k.value2 ? sql.raw(`coalesce(${k.value2}, '')`) : sql`''`;
  const groups = [k.value ? 2 : 0, k.value2 ? 3 : 0].filter(Boolean);
  return sql`select ${k.kind}::text, ${sql.raw(value)}::text, ${value2}::text,
      ${k.page ? sql.raw(`nullif(${value}, '')`) : sql`null::text`},
      count(distinct x.visitor_id)::int,
      ${
        news
          ? sql`(count(distinct x.visitor_id) filter (where vr.first_seen_at >= ${at(p.start, tz)}
              and vr.first_seen_at < ${at(p.end, tz)}))::int`
          : sql`null::int`
      }
    from pageviews x ${joins}
    where x.connector_id = ${c} and x.viewed_at >= ${at(p.start, tz)} and x.viewed_at < ${at(p.end, tz)}${bot}
      ${k.value ? inPart(value, part) : sql``}
    ${groups.length ? sql.raw(`group by ${groups.join(", ")}`) : sql``}`;
}

/**
 * Saves one kind's exact visitors (and new visitors) of a period (`cap`: only
 * that many values, those with the most visitors). The caller writes the
 * state row.
 */
export async function savePeriodKind(
  tx: Tx,
  c: string,
  tz: string,
  p: Period,
  kind: string,
  news: boolean,
  part?: Part,
  cap?: number,
  filterBots = false,
) {
  await tx.execute(sql`
    insert into totals_period_visitors (connector_id, kind, period, start, value, value2, page_key, visitors, new_visitors)
    select ${c}, k, ${p.period}, ${p.start}::date, v, v2, pk, n, nn
    from (${periodKindSql(c, tz, p, kind, part, news, filterBots)}) as u(k, v, v2, pk, n, nn)
    ${cap ? sql`order by n desc, v, v2 limit ${cap}` : sql``}
    on conflict do nothing`);
}

/** The week starts the connector's projects use (Monday when none says). */
export async function weekStartsOf(db: Exec, connectorId: string): Promise<WeekStart[]> {
  const rows = await db.execute<{ ws: number }>(sql`
    select distinct p.week_start::int as ws from projects p
    join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${connectorId} order by 1`);
  const starts = rows
    .map((r) => r.ws)
    .filter((ws): ws is WeekStart => (WEEK_STARTS as readonly number[]).includes(ws));
  return starts.length ? starts : [1];
}

/** The calendar month and every week (of the given starts) that overlaps it. */
export function monthPeriods(month: string, starts: readonly WeekStart[]): Period[] {
  const end = addMonths(month, 1);
  const out: Period[] = [{ period: "month", start: month, end }];
  for (const ws of starts)
    for (let w = startOfWeek(month, ws); w < end; w = addDays(w, 7))
      out.push({ period: "week", start: w, end: addDays(w, 7) });
  return out;
}

export const visitorsDone = (c: string, p: Period, kind: string) => async (tx: Tx, tag: string) => {
  await tx.execute(sql`
    insert into totals_day_state (connector_id, period, start, kind, through, complete, read_id)
    values (${c}, ${p.period}, ${p.start}::date, ${kind}, ${addDays(p.end, -1)}::date, true, ${tag})
    on conflict do nothing`);
};
