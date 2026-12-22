// Asks each part its own question and keeps apart the parts the totals days cannot answer.

import type { FilterField } from "../filters.ts";
import { addDays, dayText } from "../range.ts";
import type { StatsQuery } from "../stats.ts";
import { FIELD_WORDS } from "../totals.ts";
import type { Part, Split } from "./split-range.ts";

export const lastDay = (end: string) => addDays(end, -1);
export const nextMonthStart = (d: string) => {
  const [y = 0, m = 1] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};

/** One part of the question, with no compared period. */
export const partQuery = <Q extends StatsQuery>(q: Q, p: Part): Q => ({
  ...q,
  range: { from: p.start, to: lastDay(p.end) },
  compare: "none",
  metricFilters: undefined,
  part: true,
  ...(p.bounds ? { bounds: p.bounds } : {}),
  ...(p.totalsBounds ? { totalsBounds: p.totalsBounds } : {}),
  ...(p.wholeDays ? { totalsWhole: true as const } : {}),
});

export type Answered<T> =
  | { ok: T }
  | {
      reason: string;
      /** One plain sentence for people (cannotAnswerError), and the fields no stored breakdown has. */
      plain?: string;
      detail?: string;
      fields?: string[];
      rawDays?: string;
    };

/** A part the totals days cannot answer (a plain Error with the reason), or a real failure. */
export async function answerable<T>(run: () => Promise<T>): Promise<Answered<T>> {
  try {
    return { ok: await run() };
  } catch (error) {
    if ((error as Error).constructor !== Error) throw error;
    const e = error as Error & {
      plain?: unknown;
      detail?: unknown;
      fields?: unknown;
      rawDays?: unknown;
    };
    return {
      reason: e.message,
      ...(typeof e.plain === "string" ? { plain: e.plain } : {}),
      ...(typeof e.detail === "string" ? { detail: e.detail } : {}),
      ...(Array.isArray(e.fields) ? { fields: e.fields as string[] } : {}),
      ...(typeof e.rawDays === "string" ? { rawDays: e.rawDays } : {}),
    };
  }
}

/** "9 – 10 Nov 2026", "25 Nov – 5 Dec 2026", "2 Oct 2025 – 24 Nov 2026", "6 Dec 2026". */
export function spanText(start: string, end: string) {
  const [a, b] = [dayText(start), dayText(end)];
  if (start === end) return a;
  if (start.slice(0, 7) === end.slice(0, 7)) return `${a.split(" ")[0]} – ${b}`;
  return start.slice(0, 4) === end.slice(0, 4)
    ? `${a.replace(/ \d{4}$/, "")} – ${b}`
    : `${a} – ${b}`;
}

/**
 * The plain words for days a filter or breakdown leaves out (meta.unavailable
 * reason): the refusal's own sentence, then which days do have it. "GA4's
 * daily reports have no referrers. Referrers show only for days from your
 * BigQuery export (25 Nov – 5 Dec 2026)."
 */
export function leftOutPlain(
  a: { reason: string; plain?: string; fields?: string[]; rawDays?: string },
  raw: { start: string; end: string }[],
) {
  if (!a.plain) return a.reason;
  if (!raw.length) return a.plain;
  const days = raw.map((p) => spanText(p.start, p.end)).join(", ");
  const words = (a.fields ?? []).map((f) => FIELD_WORDS[f as FilterField] ?? f);
  const what = words.length
    ? `${words.join(" and ").replace(/^./, (c) => c.toUpperCase())} show`
    : "These show";
  return `${a.plain} ${what} only for ${a.rawDays ? `days from ${a.rawDays} (${days})` : days}.`;
}

/** Every part answered: totals parts may be unavailable, raw parts must answer. */
export function answerParts<T>(split: Split, run: (p: Part) => Promise<T>): Promise<Answered<T>[]> {
  return Promise.all(
    split.parts.map((p) =>
      p.days === "totals" ? answerable(() => run(p)) : run(p).then((ok) => ({ ok })),
    ),
  );
}

export const oks = <T>(answers: Answered<T>[]) => answers.flatMap((a) => ("ok" in a ? [a.ok] : []));
