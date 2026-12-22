import { checkFilters } from "../filters.ts";
import { ga4InUntil, pagesNotIn, periodIn } from "../not-in-yet.ts";
import type { DateRange } from "../range.ts";
import type { StatsQuery, StatsStores } from "../stats.ts";
import { askedVisitors, exactOf } from "./asked.ts";
import { type Breakdown, choose, numbersOf } from "./breakdowns.ts";
import { meta, missingOf, otherWindowOf, sourceNote, splitNote } from "./meta.ts";
import { blankOf, change, metricsOf, newNote, newUnknown } from "./metrics.ts";
import type { Totals } from "./question.ts";
import { coverOf, cutDays } from "./rows.ts";
import { readOr, sums, unreadEventDays } from "./sums.ts";
import {
  bothRanges,
  boundsBefore,
  periodVisitors,
  usersOf,
  visitorBook,
  widened,
} from "./visitors.ts";

// ---------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------

export async function totalsOverview(s: StatsStores, q: StatsQuery, t: Totals) {
  const filters = q.filters ?? [];
  checkFilters(filters);
  const b = choose(
    t,
    filters.map((f) => f.field),
  );
  const [rows, m, unread] = await Promise.all([
    sums(s, t, b, filters),
    meta(s, t, b, missingOf(t, b)),
    unreadEventDays(s, t, b),
  ]);
  // Days cut by hours: the stored visitors are the connector's days, so
  // asked. Until the connector answers, at least what they were before hours
  // (boundsBefore) and at most every counted hour's whole days (widened).
  const cut = cutDays(t);
  const has = numbersOf(t.profile, b);
  const exact = b.kind === null && !cut ? await visitorBook(s, t) : null;
  const periods = exact || cut ? null : await periodVisitors(s, t, b, filters, bothRanges(t));
  const before =
    cut && has.has("visitors")
      ? await boundsBefore(
          s,
          t,
          b,
          filters,
          bothRanges(t).map((r) => ({ ...r, p: Number(r.id), key: null })),
        )
      : null;
  const of = (p: number, range: DateRange) => {
    const row = rows.find((r) => r.period === p);
    return metricsOf(
      readOr(row, unread, range.start, range.end, p),
      has,
      exact
        ? usersOf(exact, range.start, range.end)
        : cut
          ? widened(before?.get(String(p)), row)
          : periods?.get(String(p))?.get(null),
      newUnknown(t, b, range),
    );
  };
  let current = of(0, t.range);
  let previous = t.prev ? of(1, t.prev) : null;
  // A period whose page reports are not copied at all yet has no stored
  // numbers, not 0s: only the connector's own visitors and visits are asked
  // (not when GA4 hasn't sent the site's numbers either: lateMarks).
  const blank = q.part ? [] : await blankPeriods(s, t, b, m, q.now);
  if (blank[0]) current = blankOf(current, periods?.get("0")?.get(null));
  if (blank[1] && previous) previous = blankOf(previous, periods?.get("1")?.get(null));
  splitNote(m, rows);
  newNote(
    m,
    [current, ...(previous ? [previous] : [])],
    [newUnknown(t, b, t.range), ...(t.prev ? [newUnknown(t, b, t.prev)] : [])],
  );
  const answered = await askedVisitors(
    s,
    t,
    filters,
    [
      {
        m: current,
        range: t.range,
        what: "",
        cover: cut ? coverOf(t, b, 0) : null,
        ...exactOf(before?.get("0")),
        ...(blank[0] ? { blank: true } : {}),
        counted: (at: string) => {
          m.countedAt = at;
        },
        other: otherWindowOf(m),
      },
      ...(previous && t.prev
        ? [
            {
              m: previous,
              range: t.prev,
              what: "Compared period: ",
              cover: cut ? coverOf(t, b, 1) : null,
              ...exactOf(before?.get("1")),
              ...(blank[1] ? { blank: true } : {}),
            },
          ]
        : []),
    ],
    m.notes,
  );
  // The breakdown has no visitors, but the connector gave them: the note on
  // what the breakdown lacks no longer names visitors.
  if (answered && !has.has("visitors")) {
    const was = sourceNote(b, missingOf(t, b));
    const i = m.notes.indexOf(was);
    if (i >= 0)
      m.notes[i] = sourceNote(
        b,
        missingOf(t, b).filter((n) => n !== "visitors"),
        "visitors",
      );
  }
  if (!previous) return { meta: m, current };
  return { meta: m, current, previous, change: change(current, previous) };
}

/**
 * Which periods (asked, compared) of a page answer have no page report
 * copied at all yet (pagesNotIn), while GA4
 * has sent the site's numbers of them: their stored numbers are not 0s.
 */
async function blankPeriods(
  s: StatsStores,
  t: Totals,
  b: Breakdown,
  m: { range: { from: string; to: string }; previous?: { from: string; to: string } },
  at: Date | undefined,
): Promise<boolean[]> {
  if (b.kind !== "page" || t.connector.type !== "ga4") return [];
  const now = (at ?? new Date()).getTime();
  const profile = await s.analytics.profile(t.connector.id);
  const pages = await pagesNotIn(s, t, profile.raw.days, now);
  if (pages === undefined) return [];
  const site = await ga4InUntil(s, t.connector, profile, now);
  return [m.range, m.previous].map((p) => {
    if (!p) return false;
    const span = { from: Date.parse(p.from), to: Date.parse(p.to) };
    if (Number.isNaN(span.from) || Number.isNaN(span.to)) return false;
    return (
      periodIn(pages, now, span) === "none" &&
      (site === undefined || periodIn(site, now, span) !== "none")
    );
  });
}
