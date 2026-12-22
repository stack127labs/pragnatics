// Chart steps: a step's days and GA4 key, and the kept answers of many spans or windows at once.
import { and, eq, sql } from "drizzle-orm";
import { addDays, type StepKind, totalsRangeVisitors } from "./ask.ts";
import {
  canAnswer,
  type Db,
  freshAnswer,
  jobFields,
  type Kept,
  kept,
  settledRange,
} from "./kept.ts";
import type { RangeQuestion } from "./question.ts";

// ---------------------------------------------------------------------------
// Chart steps
// ---------------------------------------------------------------------------

const nextMonth = (d: string) => {
  const [y = 0, m = 1] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};
const mondayOf = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));

/** GA4's time dimension for a chart step. */
export const STEP_DIMENSIONS = {
  day: "date",
  week: "isoYearIsoWeek",
  month: "yearMonth",
} as const satisfies Record<StepKind, string>;

/** A step's days in the range: [start, end), cut to the range; null when none. */
export function stepSpan(step: StepKind, first: string, range: { start: string; end: string }) {
  const end =
    step === "day" ? addDays(first, 1) : step === "week" ? addDays(first, 7) : nextMonth(first);
  // Days as text (YYYY-MM-DD sorts as dates).
  const [start = first] = [first, range.start].sort().slice(-1);
  const [stop = end] = [end, range.end].sort();
  const span = { start, end: stop };
  return span.start < span.end ? span : null;
}

/** GA4's key of a step (2025-11-15, 202547, 202511) as the step's first day, or null. */
export function stepStart(step: StepKind, key: string): string | null {
  if (step === "day") return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null;
  if (step === "month")
    return /^\d{6}$/.test(key) ? `${key.slice(0, 4)}-${key.slice(4, 6)}-01` : null;
  const m = /^(\d{4})(\d{2})$/.exec(key);
  if (!m) return null;
  // ISO week 1 is the week with 4 January in it.
  return addDays(mondayOf(`${m[1]}-01-04`), (Number(m[2]) - 1) * 7);
}

export type Span = { first: string; start: string; lastDay: string };

/**
 * The kept answers still true (freshAnswer), by "start|lastDay"; with
 * `since`, also those read since then that are no longer fresh, with when
 * GA4 counted them (`countedAt`: LONG_KEPT_MS).
 */
export async function keptAnswers(
  db: Db,
  connectorId: string,
  key: string,
  spans: Span[],
  needVisits: boolean,
  since?: Date,
) {
  const out = new Map<string, Kept & { countedAt?: Date }>();
  for (const r of await spanRows(db, connectorId, key, spans)) {
    if (!canAnswer(r.visits, key, needVisits)) continue;
    if (freshAnswer(r)) out.set(`${r.start}|${r.lastDay}`, kept(r.visitors, r.visits));
    else if (since && r.readAt >= since)
      out.set(`${r.start}|${r.lastDay}`, { ...kept(r.visitors, r.visits), countedAt: r.readAt });
  }
  return out;
}

/**
 * Whether each span's kept answer is still true (freshAnswer) and when it was
 * read, by "start|lastDay" (a span with no answer that can answer is left out).
 */
export async function keptReads(
  db: Db,
  connectorId: string,
  key: string,
  spans: Pick<Span, "start" | "lastDay">[],
  needVisits: boolean,
) {
  const out = new Map<string, { fresh: boolean; readAt: Date }>();
  for (const r of await spanRows(db, connectorId, key, spans))
    if (canAnswer(r.visits, key, needVisits))
      out.set(`${r.start}|${r.lastDay}`, { fresh: freshAnswer(r), readAt: r.readAt });
  return out;
}

async function spanRows(
  db: Db,
  connectorId: string,
  key: string,
  spans: Pick<Span, "start" | "lastDay">[],
) {
  if (!spans.length) return [];
  return db
    .select({
      start: sql<string>`${totalsRangeVisitors.start}::varchar`,
      lastDay: sql<string>`${totalsRangeVisitors.lastDay}::varchar`,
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
        eq(totalsRangeVisitors.question, key),
        sql`(${totalsRangeVisitors.start}, ${totalsRangeVisitors.lastDay}) in (${sql.join(
          spans.map((s) => sql`(${s.start}::date, ${s.lastDay}::date)`),
          sql`, `,
        )})`,
      ),
    );
}

/** Kept answers still true of questions on their own days, by key + start + lastDay. */
export async function keptWindows(
  db: Db,
  connectorId: string,
  list: { start: string; lastDay: string; q: RangeQuestion }[],
  needVisits: boolean,
) {
  const out = new Map<string, Kept>();
  if (!list.length) return out;
  const rows = await db
    .select({
      start: sql<string>`${totalsRangeVisitors.start}::varchar`,
      lastDay: sql<string>`${totalsRangeVisitors.lastDay}::varchar`,
      question: totalsRangeVisitors.question,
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
        sql`(${totalsRangeVisitors.start}, ${totalsRangeVisitors.lastDay}, ${totalsRangeVisitors.question}) in (${sql.join(
          list.map((x) => sql`(${x.start}::date, ${x.lastDay}::date, ${x.q.key})`),
          sql`, `,
        )})`,
      ),
    );
  for (const r of rows) {
    if (!canAnswer(r.visits, r.question, needVisits)) continue;
    if (freshAnswer(r)) out.set(r.question + r.start + r.lastDay, kept(r.visitors, r.visits));
  }
  return out;
}

/** Keeps each step's answer as the answer for its days (the same as a range's). */
export async function keepSteps(
  db: Db,
  connectorId: string,
  spans: Span[],
  answers: Map<string, Kept>,
  q: RangeQuestion,
  timeZone: string,
  now: Date,
) {
  const asked = { metric: q.metric, filter: q.filter };
  const values = spans.map((s) => ({
    connectorId,
    start: s.start,
    lastDay: s.lastDay,
    question: q.key,
    asked,
    visitors: answers.get(s.first)?.visitors ?? 0,
    visits: answers.get(s.first)?.visits ?? 0,
    settled: settledRange(s.lastDay, timeZone, now),
    readAt: now,
  }));
  for (let i = 0; i < values.length; i += 1000)
    await db
      .insert(totalsRangeVisitors)
      .values(values.slice(i, i + 1000))
      .onConflictDoUpdate({
        target: [
          totalsRangeVisitors.connectorId,
          totalsRangeVisitors.start,
          totalsRangeVisitors.lastDay,
          totalsRangeVisitors.question,
        ],
        set: {
          visitors: sql`excluded.visitors`,
          visits: sql`excluded.visits`,
          settled: sql`excluded.settled`,
          readAt: sql`excluded.read_at`,
          asked: sql`excluded.asked`,
        },
      });
}
