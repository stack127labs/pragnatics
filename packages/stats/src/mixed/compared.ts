// Joins an asked range and a compared period that were each answered on their own.
import {
  change,
  type Meta,
  type OverTime,
  type Overview,
  type TopList,
  type TopRow,
} from "../stats.ts";
import type { Answered } from "./answer-parts.ts";

// ---------------------------------------------------------------------------
// 5. A compared period answered on its own
// ---------------------------------------------------------------------------

/**
 * The compared period's meta and notes, added to the asked range's answer.
 * Revenue in two currencies has no change.
 */
function comparedMeta(now: Meta, before: Answered<{ meta: Meta }>): Meta {
  const notes = [...(now.notes ?? [])];
  if ("reason" in before) {
    notes.unshift(`The compared period cannot be answered for this question: ${before.reason}`);
    return { ...now, notes };
  }
  const b = before.ok.meta;
  notes.push(
    `The compared period (${b.range.start} to ${b.range.end}) has ${b.days} days, answered on its own.`,
  );
  for (const n of b.notes ?? []) if (!notes.includes(n)) notes.push(`Compared period: ${n}`);
  if (now.currency && b.currency && now.currency !== b.currency)
    notes.push(
      `The change in revenue is null: the asked period's revenue is in ${now.currency} and the compared period's in ${b.currency}.`,
    );
  // Days (or hours) the compared period leaves out, marked as its own.
  const unavailable = [
    ...(now.unavailable ?? []),
    ...(b.unavailable ?? []).map((u) => ({
      ...u,
      reason: `Compared period: ${u.reason}`,
      ...(u.detail ? { detail: `Compared period, ${u.detail}` } : {}),
    })),
  ];
  return { ...now, previous: b.range, notes, ...(unavailable.length ? { unavailable } : {}) };
}

const revenueComparable = (now: Meta, before: Meta) =>
  !(now.currency && before.currency && now.currency !== before.currency);

export function joinOverview(now: Overview, before: Answered<Overview>): Overview {
  const meta = comparedMeta(now.meta, before);
  if ("reason" in before) return { ...now, meta };
  const changes = change(now.current, before.ok.current);
  if (!revenueComparable(now.meta, before.ok.meta)) changes.revenue = null;
  return { meta, current: now.current, previous: before.ok.current, change: changes };
}

export function joinOverTime(now: OverTime, before: Answered<OverTime>): OverTime {
  const meta = comparedMeta(now.meta, before);
  if ("reason" in before) return { ...now, meta };
  // Compared steps line up by position.
  return {
    meta,
    step: now.step,
    points: now.points.map((p, i) => {
      const was = before.ok.points[i];
      if (!was) return p;
      return {
        ...p,
        previousTime: was.time,
        previous: was.current,
        ...(was.seam ? { previousSeam: was.seam } : {}),
      };
    }),
  };
}

export function joinTop(now: TopList, before: Answered<TopList>): TopList {
  const meta = comparedMeta(now.meta, before);
  if ("reason" in before) return { ...now, meta };
  const comparable = revenueComparable(now.meta, before.ok.meta);
  const earlier = new Map(before.ok.rows.map((r) => [r.value, r]));
  const rows = now.rows.map((row) => {
    const {
      value: _v,
      previous: _p,
      change: _c,
      ...was
    } = earlier.get(row.value) ??
    (Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, typeof v === "number" ? 0 : v]),
    ) as unknown as TopRow);
    const { value: _w, previous: _q, change: _d, ...current } = row;
    const changes = change(current, was);
    if (!comparable) changes.revenue = null;
    return { ...row, previous: was, change: changes };
  });
  return { ...now, meta, rows };
}
