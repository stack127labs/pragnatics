// Answers kept in totals_range_visitors: keeping one, reading one back, and whether it is still fresh.

import { today } from "@pragnatics/core/range";
import type { Database } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { addDays, totalsRangeVisitors } from "./ask.ts";
import type { RangeQuestion } from "./question.ts";

// ---------------------------------------------------------------------------
// Kept answers
// ---------------------------------------------------------------------------

export type Db = Pick<Database, "select" | "insert">;

/** GA4 changes a day for 24 to 48 hours: older days are final (as totals_day_state.final). */
export const settledRange = (lastDay: string, timeZone: string, now: Date) =>
  lastDay < addDays(today(timeZone, now), -2);

/** A kept answer: visitors and visits (none in an answer kept before visits were asked). */
export type Kept = { visitors: number; visits?: number };

/**
 * Whether a kept row can answer: it has visits, or they are not needed. A
 * row kept before visits were asked (visits null) is asked again only when
 * the caller needs visits, and never for the whole site (`site`), whose
 * visits the stored days give exactly.
 */
export const canAnswer = (visits: number | null, key: string, needVisits: boolean) =>
  visits !== null || !needVisits || key === "site";

/** A kept row as an answer: visits only when it has them. */
export const kept = (visitors: number, visits: number | null): Kept =>
  visits === null ? { visitors } : { visitors, visits };

const asDate = (v: string | Date | null) => (v ? new Date(v) : null);

/**
 * Days that could still change when an answer was read: from this many days
 * before the read's UTC day (settledRange keeps two days of the property's,
 * and its day can be a day off UTC's). Older days were final then.
 */
export const OPEN_DAYS = 3;

/**
 * What a kept answer's freshness depends on: the daily job's cursor, and the
 * latest time any of its days that could still change when it was read was
 * written again (totals_days.read_at, set by every job that reads a day:
 * the daily job, the today job, a read again).
 */
export const jobFields = (connectorId: string) => ({
  daily: sql<Date | null>`(select s.cursor from sync_state s
    where s.connector_id = ${connectorId} and s.stream = 'ga4_daily')`.mapWith(asDate),
  lastWrite: sql<Date | null>`(select max(d.read_at) from totals_days d
    where d.connector_id = ${connectorId}
      and d.date >= greatest(${totalsRangeVisitors.start},
        (${totalsRangeVisitors.readAt} at time zone 'UTC')::date - ${OPEN_DAYS}::int)
      and d.date <= ${totalsRangeVisitors.lastDay})`.mapWith(asDate),
});

/**
 * Whether a kept answer is still true: settled (its every day was final when
 * read), or read after the latest daily job (it reads every recent day
 * again) and after the latest write of each of its days that could still
 * change then (`lastWrite`). The today job rewrites yesterday and today
 * every GA4_TODAY_MS: a job planned before midnight can write a day after
 * the answer was read, whatever day the read was on, so each day's own
 * write time counts, not the read's day.
 */
export function freshAnswer(r: {
  settled: boolean;
  readAt: Date;
  daily: Date | null;
  lastWrite: Date | null;
}) {
  if (r.settled) return true;
  if (r.daily === null || r.readAt < r.daily) return false;
  return r.lastWrite === null || r.readAt >= r.lastWrite;
}

/** A kept answer still true (freshAnswer) that canAnswer. */
export async function keptAnswer(
  db: Db,
  connectorId: string,
  start: string,
  lastDay: string,
  key: string,
  needVisits: boolean,
) {
  const row = await keptRow(db, connectorId, start, lastDay, key, needVisits);
  return row?.fresh ? row.kept : null;
}

/**
 * A kept answer that canAnswer, and whether it is still true (`fresh`:
 * freshAnswer).
 */
export async function keptRow(
  db: Db,
  connectorId: string,
  start: string,
  lastDay: string,
  key: string,
  needVisits: boolean,
): Promise<{ kept: Kept; fresh: boolean; readAt: Date } | null> {
  const [row] = await db
    .select({
      visitors: totalsRangeVisitors.visitors,
      visits: totalsRangeVisitors.visits,
      settled: totalsRangeVisitors.settled,
      readAt: totalsRangeVisitors.readAt,
      ...jobFields(connectorId),
    })
    .from(totalsRangeVisitors)
    .where(
      and(
        eq(totalsRangeVisitors.connectorId, connectorId),
        eq(totalsRangeVisitors.start, start),
        eq(totalsRangeVisitors.lastDay, lastDay),
        eq(totalsRangeVisitors.question, key),
      ),
    );
  if (!row || !canAnswer(row.visits, key, needVisits)) return null;
  return {
    kept: kept(row.visitors, row.visits),
    fresh: freshAnswer(row),
    readAt: row.readAt,
  };
}

export async function keep(
  db: Db,
  connectorId: string,
  start: string,
  lastDay: string,
  q: RangeQuestion,
  { visitors, visits }: Kept,
  settled: boolean,
  now: Date,
) {
  const values = {
    connectorId,
    start,
    lastDay,
    question: q.key,
    asked: { metric: q.metric, filter: q.filter },
    visitors,
    visits,
    settled,
    readAt: now,
  };
  await db
    .insert(totalsRangeVisitors)
    .values(values)
    .onConflictDoUpdate({
      target: [
        totalsRangeVisitors.connectorId,
        totalsRangeVisitors.start,
        totalsRangeVisitors.lastDay,
        totalsRangeVisitors.question,
      ],
      set: { visitors, visits, settled, readAt: now, asked: values.asked },
    });
}
