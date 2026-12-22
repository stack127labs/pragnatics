// The meta of a mixed answer: its parts, notes, and the days a part could not answer.
import type { Meta } from "../stats.ts";
import { otherWindowOf } from "../totals.ts";
import { currencies, currencyNote } from "./add-parts.ts";
import { type Answered, lastDay, leftOutPlain, oks } from "./answer-parts.ts";
import { leftOutMeta, type Split } from "./split-range.ts";

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------

const MIXED_NOTE =
  "This range has totals days (the connector's own totals per day) and raw days (one row per pageview). visits, pageviews, events, engaged visits, new visitors, key events and revenue are added across the parts; visitors are never added (a person can be in two parts). The headline visitors are the connector's own number for the whole range when it can give one (a note says which days it covers), and chart steps with totals days its own number for each step; otherwise, and in top list rows, visitors is null with visitorsAtLeast (the biggest part) and visitorsAtMost (all parts together). Rates and averages are worked out from the added numbers.";

type MetaPart = NonNullable<Meta["parts"]>[number];

/**
 * The answer's meta: the first raw part's (connector, copy state, time zone),
 * the whole range, every part, and the totals parts' notes.
 */
export function mixedMeta(
  split: Split,
  answers: Answered<{ meta: Meta }>[],
): { meta: Meta; clash: boolean } {
  const metas = oks(answers).map((a) => a.meta);
  const raw = metas.find((m) => m.days === "raw") ?? (metas[0] as Meta);
  const parts: MetaPart[] = split.parts.map((p, i) => {
    const a = answers[i] as Answered<{ meta: Meta }>;
    if ("reason" in a)
      return { days: p.days, start: p.start, end: lastDay(p.end), unavailable: a.reason };
    const r = a.ok.meta.range;
    return {
      days: p.days,
      start: r.start,
      end: r.end,
      from: r.from,
      to: r.to,
      timeZone: a.ok.meta.timeZone,
    };
  });
  // Plain words for people (reason), the technical why for the API (detail).
  const rawShown = parts.filter((p) => p.days === "raw" && !p.unavailable);
  const unavailable: NonNullable<Meta["unavailable"]> = parts.flatMap((p, i) => {
    const a = answers[i] as Answered<{ meta: Meta }>;
    if (!p.unavailable || !("reason" in a)) return [];
    const reason = leftOutPlain(a, rawShown);
    return [
      {
        start: p.start,
        end: p.end,
        reason,
        ...(reason !== p.unavailable ? { detail: a.detail ?? p.unavailable } : {}),
      },
    ];
  });
  const edges = leftOutMeta(split.parts.flatMap((p) => p.leftOut ?? []));
  const notes = [MIXED_NOTE];
  const shown = parts.filter((p) => !p.unavailable);
  for (const u of unavailable)
    notes.unshift(
      `Days ${u.start} to ${u.end} are left out of these numbers (they cover ${shown.map((p) => `${p.start} to ${p.end}`).join(", ")}): ${u.reason}${u.detail ? ` Why: ${u.detail}` : ""}`,
    );
  const totals = metas.find((m) => m.days === "totals");
  for (const n of totals?.notes ?? []) notes.push(`Totals days: ${n}`);
  if (totals && totals.timeZone !== raw.timeZone)
    notes.push(
      `Totals days are the connector's days in ${totals.timeZone}; raw days are counted in ${raw.timeZone}. Each raw part reads the exact times between the totals days next to it (parts[].from and parts[].to), so no hour is counted twice or missed.`,
    );
  const money = currencies(metas);
  if (money.length > 1) notes.push(currencyNote(money));
  notes.unshift(...edges.notes);
  unavailable.push(...edges.unavailable);
  const meta: Meta = {
    ...raw,
    days: "mixed",
    range: {
      start: split.range.start,
      end: lastDay(split.range.end),
      from: metas[0]?.range.from ?? raw.range.from,
      to: metas.at(-1)?.range.to ?? raw.range.to,
    },
    parts,
    ...(unavailable.length ? { unavailable } : {}),
    currency: money.length === 1 ? (money[0] as string) : null,
    notes,
  };
  delete meta.otherWindow;
  for (const m of metas) for (const n of m.otherWindow ?? []) otherWindowOf(meta)(n);
  return { meta, clash: money.length > 1 };
}
