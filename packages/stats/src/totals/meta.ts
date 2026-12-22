import { analyticsWaiting, type TotalsNumber } from "@pragnatics/analytics";
import { sql } from "drizzle-orm";
import { type CopyState, copyState } from "../copy-state.ts";
import { dayStart, hourKindOf, localTime, type TotalsHours } from "../hours.ts";
import type { OtherWindow, StatsStores } from "../stats.ts";
import { type Breakdown, numbersOf } from "./breakdowns.ts";
import { isoOf, lastDay, listDays, shortDay } from "./dates.ts";
import { TOTALS_NOTES } from "./notes.ts";
import { totalsCurrency, zoneChangeNotes } from "./property-changes.ts";
import { inDays, periodDates, type Totals } from "./question.ts";
import { counted, planOf } from "./rows.ts";
import type { Sums } from "./sums.ts";

// ---------------------------------------------------------------------------
// Meta: the connector, the days, the copy and the notes
// ---------------------------------------------------------------------------

export interface TotalsMeta {
  connector: { connectorId: string; name: string; primary: boolean };
  /** Which kind of days answered: totals (one row per day). */
  days: "totals";
  /** The connector's time zone: the days of this answer are its days. */
  timeZone: string;
  range: { start: string; end: string; from: string; to: string };
  previous?: { start: string; end: string; from: string; to: string };
  copy: CopyState;
  countingWaiting: number;
  /** The stored breakdown this answer comes from. */
  breakdown: string;
  /** The currency of revenue: the connector's; null while a currency change is read again. */
  currency: string | null;
  /**
   * The connector's currency changed and its stored days are still read
   * again: their revenue is in one of these (old, new), so it is never added
   * to revenue in another currency.
   */
  pendingCurrencies?: string[];
  notes: string[];
  /** GA4's count of a little earlier (Meta countedAt): the range's, or a chart's steps' (the oldest). */
  countedAt?: string;
  /** Numbers of other instants than the range's (Meta otherWindow). */
  otherWindow?: OtherWindow[];
}

/** Marks `name` as counted over other instants than the answer's (Meta otherWindow). */
export function otherWindowOf(meta: { otherWindow?: OtherWindow[] }) {
  return (name: OtherWindow) => {
    meta.otherWindow ??= [];
    if (!meta.otherWindow.includes(name)) meta.otherWindow.push(name);
  };
}

/** The note on visits that are at least and at most, when some numbers added rows of several pages. */
export function splitNote(m: { notes: string[] }, rows: (Sums | undefined)[]) {
  if (rows.some((r) => r?.split) && !m.notes.includes(TOTALS_NOTES.split))
    m.notes.splice(Math.max(m.notes.indexOf(TOTALS_NOTES.untrusted), 0), 0, TOTALS_NOTES.split);
}

/** Which stored breakdown answers, and the numbers it lacks. */
export const sourceNote = (b: Breakdown, missing: string[], asked?: string, chart = false) =>
  `This answer comes from the connector's ${b.label}, stored per day.${missing.length ? ` They have no ${missing.join(", ")}: those are null.` : ""}${asked ? ` They have no ${asked} either: ${chart ? `the chart steps' ${asked} are the connector's own number for each step` : `the headline ${asked} are the connector's own number for the range`} (below).` : ""}`;

/** Kinds of rows the connector keeps per day only (no hours). */
const DAY_ONLY = new Set(["page_split"]);

/** Whether every period of an answer is counted as the connector's whole days (planDays' fallback). */
const allFallBack = (t: Totals, b: Pick<Breakdown, "kind">) => {
  if (!t.hours) return false;
  const plan = planOf(t, b);
  return periodDates(t).every((_, p) => plan.fallback.some((f) => f.period === p));
};

/**
 * Whose time zone `zone` (the days an answer counts) is in notes: the
 * project's, or the chart's (a tool compare chart drawn in GA4's days,
 * compare-tool.ts chartZone), never GA4's zone named as the project's.
 */
export const whoseZone = (t: Pick<Totals, "projectZone">, zone: string) =>
  zone === t.projectZone ? "the project's" : "the chart's";

/**
 * What an answer says about hours: the
 * project's days, periods counted as before because hours are not copied
 * yet, hours left out of an hourly chart. Times in the project's time zone,
 * never raw timestamps.
 */
export function hourNotes(t: Totals, b: Pick<Breakdown, "kind" | "label">): string[] {
  const h = t.hours as TotalsHours;
  const whose = whoseZone(t, h.ptz);
  const plan = planOf(t, b);
  const notes: string[] = [];
  const cut = plan.uses.filter((u) => u.mode === "cut");
  const inexact = [...new Set(plan.uses.filter((u) => u.inexact).map((u) => u.day))].sort();
  const what = (period: number) => (period === 1 ? "Compared period: " : "");
  const daily = b.kind !== null && DAY_ONLY.has(b.kind);
  // The connector reads only the site's hours (every linked project was in
  // its time zone when it last synced, ga4.ts hourPlanOf): other kinds' hours
  // may never be read, so notes promise none.
  const unread = t.connector.config.hourKinds === "site" && hourKindOf(b.kind) !== "site";
  if (h.cuts === "all")
    notes.push(
      `Hours are ${whose} hours (${h.ptz}), counted from the connector's hours (its days are in ${t.tz}).`,
    );
  else if (allFallBack(t, b))
    notes.push(
      `Days are the connector's own days in its time zone (${t.tz}); ${whose} time zone is ${h.ptz}.`,
    );
  else if (t.tz !== h.ptz)
    notes.push(
      `Days are ${whose} days (${h.ptz}). The connector's days (${t.tz}) are cut at ${whose} midnight using its hours, so a day here is the sum of its own hours.`,
    );
  if (cut.length)
    notes.push(
      "Where a day is cut by hours, visits, engaged visits, new visitors and visit time are added up per hour (a visit that crosses an hour where the day is cut counts on both sides), and visits, engaged visits and visit time are never more than the whole day's.",
    );
  // Periods counted as before hours existed: the connector's whole days on their own dates.
  for (const f of plan.fallback) {
    const days = f.missing.map(shortDay).join(" and ");
    const counted = f.days
      ? f.days[0] === f.days[1]
        ? `the connector's whole day ${shortDay(f.days[0])} (${f.tz}) on its own date`
        : `the connector's whole days ${shortDay(f.days[0])} to ${shortDay(f.days[1])} (${f.tz}) on their own dates`
      : "no day of the connector";
    const range = f.period === 1 ? "the compared period" : "this range";
    notes.push(
      daily
        ? `${what(f.period)}The page split (a page with a channel, country or device) is kept per day only, so ${range} counts ${counted}, as before hours were copied.`
        : unread
          ? `${what(f.period)}GA4's days are counted whole for this answer, so ${range} counts ${counted}.`
          : `${what(f.period)}Hours for ${days} (the connector's time zone, ${f.tz}) aren't copied yet, so ${range} counts ${counted}, as before hours were copied.`,
    );
  }
  if (inexact.length)
    notes.push(
      `${inexact.length} day(s) of the connector count whole on their own date in the chart (${inexact.map(shortDay).join(", ")}): ${daily ? "the page split (a page with a channel, country or device) is kept per day only" : unread ? "GA4's days are counted whole for this answer" : "their hours are not copied yet"}, so those chart steps can be off by the time zone difference. The range's total is exact.`,
    );
  // Hourly charts: one note per period for every stretch of hours without numbers.
  for (const period of [0, 1]) {
    const left = plan.left.filter((l) => l.period === period);
    if (!left.length) continue;
    // Stretches that touch are one.
    const runs: { from: number; to: number }[] = [];
    for (const l of [...left].sort((a, b) => a.from - b.from)) {
      const last = runs.at(-1);
      if (last && last.to >= l.from) last.to = Math.max(last.to, l.to);
      else runs.push({ from: l.from, to: l.to });
    }
    const spans = runs.map((r) => `${localTime(r.from, h.ptz)} to ${localTime(r.to, h.ptz)}`);
    const days = [...new Set(left.map((l) => l.day))];
    notes.push(
      `${what(period)}The hours from ${spans.join(", and from ")} (${h.ptz}) have no numbers: the connector's ${days.length > 1 ? "days" : "day"} ${days.map(shortDay).join(" and ")} ${daily ? "keeps the page split per day only" : `${days.length > 1 ? "have" : "has"} no hours copied yet`}.`,
    );
  }
  return notes;
}

export async function meta(s: StatsStores, t: Totals, b: Breakdown, missing: string[] = []) {
  const fIso = new Date(dayStart(t.range.start, t.tz)).toISOString();
  const tMs = dayStart(t.range.end, t.tz);
  const tIso = new Date(tMs).toISOString();
  const pfIso = t.prev ? new Date(dayStart(t.prev.start, t.tz)).toISOString() : "";
  const ptIso = t.prev ? new Date(dayStart(t.prev.end, t.tz)).toISOString() : "";
  const fromDay = t.prev?.start ?? t.range.start;
  const stateKey = `${t.connector.id}:${tMs}:${fromDay}`;
  let pair = s.sharedMeta?.get(stateKey) as
    | Promise<[Awaited<ReturnType<typeof copyState>>, number]>
    | undefined;
  if (!pair) {
    pair = Promise.all([
      copyState(s.db, t.connector.id, new Date(tMs), t.now, fromDay),
      analyticsWaiting(s, t.connector.id),
    ]);
    s.sharedMeta?.set(stateKey, pair);
  }
  const kinds = new Set<string>(["site"]);
  if (b.kind) kinds.add(b.kind);
  if (b.kind === "page_split") kinds.add("page_split_no_query");
  const cutDays =
    t.hours && b.kind !== null && !DAY_ONLY.has(b.kind)
      ? [
          ...new Set(
            planOf(t, b)
              .uses.filter((u) => u.mode === "cut")
              .map((u) => u.day),
          ),
        ]
      : [];
  const hourKind = cutDays.length ? `hours:${hourKindOf(b.kind)}` : null;
  if (hourKind) kinds.add(hourKind);
  const cutDaySet = new Set(cutDays);
  const dayFilter = cutDays.length
    ? sql`(${inDays(t, "start")} or start in (${sql.join(
        cutDays.map((d) => sql`${d}::date`),
        sql`, `,
      )}))`
    : inDays(t, "start");
  const [[copy, waiting], stateRows] = await Promise.all([
    pair,
    counted<{
      kind: string;
      day: string;
      final: boolean | null;
      other_rows: boolean | null;
      row_limit: boolean | null;
    }>(
      s,
      t,
      sql`select kind, start::varchar as day, final, other_rows, row_limit from totals_day_state
        where period = 'day'
          and kind in (${sql.join(
            [...kinds].map((k) => sql`${k}`),
            sql`, `,
          )})
          and ${dayFilter}
        order by 2`,
      false,
    ),
  ]);
  const inRange = (day: string) =>
    (day >= t.range.start && day < t.range.end) ||
    (t.prev !== null && day >= t.prev.start && day < t.prev.end);
  const fresh: string[] = [];
  const other: string[] = [];
  const limited: string[] = [];
  const noQuery: string[] = [];
  const hourOther: string[] = [];
  for (const row of stateRows) {
    if (row.kind === "site" && row.final === false && inRange(row.day)) fresh.push(row.day);
    if (b.kind && row.kind === b.kind && inRange(row.day)) {
      if (row.other_rows) other.push(row.day);
      if (row.row_limit) limited.push(row.day);
    }
    if (b.kind === "page_split" && row.kind === "page_split_no_query" && inRange(row.day))
      noQuery.push(row.day);
    if (hourKind && row.kind === hourKind && row.other_rows && cutDaySet.has(row.day))
      hourOther.push(row.day);
  }
  const utc = { f: fIso, tt: tIso, pf: pfIso || null, pt: ptIso || null };
  const iso = (v: string | null | undefined) => v ?? "";
  const has = numbersOf(t.profile, b);
  const notes: string[] = [];
  if (t.keptFrom)
    notes.push(
      `Days before ${t.keptFrom} were saved as daily totals by raw data retention (project settings, Raw data), and their single pageviews and events removed: they have no hours, event properties or visit paths, and only the filters and lists their saved breakdowns keep.`,
    );
  if (t.hours) notes.push(...hourNotes(t, b));
  else if (t.tz !== t.projectTz)
    notes.push(
      t.keptFrom
        ? `Days saved by raw data retention are days in ${t.tz} (the time zone they were saved in); ${whoseZone(t, t.projectTz)} time zone is ${t.projectTz}. Saved days are not moved between time zones.`
        : `Days are the connector's own days in its time zone (${t.tz}); ${whoseZone(t, t.projectTz)} time zone is ${t.projectTz}. Days are not moved between time zones.`,
    );
  notes.push(TOTALS_NOTES.visitors, TOTALS_NOTES.counts);
  if (has.has("engaged_visits") || has.has("visit_seconds")) notes.push(TOTALS_NOTES.engaged);
  if (b.kind) {
    notes.push(sourceNote(b, missing));
    notes.push(TOTALS_NOTES.values);
  }
  if (t.keptFrom && (b.kind === "page" || b.kind === "entry_page" || b.kind === "page_split"))
    notes.push(
      `Saved days keep the page keys they were saved with: a later change of page addresses (project settings) counts them again only from those keys, so what the earlier rules left out of a key (a query parameter, a hostname, letter case) stays out for days before ${t.keptFrom}.`,
    );
  if (fresh.length)
    notes.push(
      `The connector may still change ${fresh.length} day(s) of this range (${listDays(fresh)}). Pragnatics reads them again every day.`,
    );
  if (other.length)
    notes.push(
      t.keptFrom && (b.kind === "page" || b.kind === "entry_page" || b.kind === "page_split")
        ? `On ${other.length} day(s) (${listDays(other)}) raw data retention kept only the most viewed ${b.kind === "page_split" ? "page combinations" : "pages"} one by one and the rest in one (other) row a day (by channel, country and device for the page split): totals stay exact, but a page outside them has at least these numbers on those days, and so has a page group (the (other) row is in no group: a group filter leaves it out, a "not in group" filter keeps it).${b.kind === "page_split" ? "" : " Ranges of whole saved months list every page from the month's own rows."}`
        : `On ${other.length} day(s) the connector grouped its rarest values into one (other) row (${listDays(other)}): those values are not listed one by one.`,
    );
  if (hourOther.length)
    notes.push(
      `On ${hourOther.length} day(s) cut by hours the connector grouped its rarest values of some hours into one (other) row (${listDays(hourOther)}): those values are not listed one by one there.`,
    );
  if (limited.length)
    notes.push(
      `On ${limited.length} day(s) the ${b.label} reached the connector's row limit (${listDays(limited)}), so its rarest rows are missing.`,
    );
  if (noQuery.length)
    notes.push(
      `On ${noQuery.length} day(s) the ${b.label} is not exact for kept query parameters (${listDays(noQuery)}): the connector's kept parameters were too many to ask for, so those days list pages without their query strings.`,
    );
  const money = totalsCurrency(t.connector.config);
  notes.push(...money.notes);
  notes.push(...zoneChangeNotes(t.connector.config, t.prev?.start ?? t.range.start));
  if (!copy.mainData.ready)
    notes.push(
      `Pragnatics is still copying this connector's history${copy.completeFrom ? ` (complete from ${copy.completeFrom} on)` : ""}: older days may be missing, so do not read them as no traffic.`,
    );
  notes.push(TOTALS_NOTES.untrusted);
  const plan = t.hours ? planOf(t, b) : null;
  const fellBack = (p: number) => !!plan?.fallback.some((f) => f.period === p);
  const exactWindow = (p: number) => (t.hours && !fellBack(p) ? t.hours.windows[p] : undefined);
  const out: TotalsMeta = {
    connector: {
      connectorId: t.connector.id,
      name: t.connector.name,
      primary: t.connector.primary,
    },
    days: "totals",
    // A period counted as before hours (planDays' fallback): the connector's days.
    timeZone: t.hours && !fellBack(0) ? t.hours.ptz : t.tz,
    range: {
      start: t.range.start,
      end: lastDay(t.range.end),
      from: exactWindow(0) ? isoOf(exactWindow(0)?.from as number) : iso(utc?.f),
      to: exactWindow(0) ? isoOf(exactWindow(0)?.to as number) : iso(utc?.tt),
    },
    ...(t.prev
      ? {
          previous: {
            start: t.prev.start,
            end: lastDay(t.prev.end),
            from: exactWindow(1) ? isoOf(exactWindow(1)?.from as number) : iso(utc?.pf),
            to: exactWindow(1) ? isoOf(exactWindow(1)?.to as number) : iso(utc?.pt),
          },
        }
      : {}),
    copy,
    countingWaiting: waiting,
    breakdown: b.label,
    currency: money.currency,
    ...(money.pending ? { pendingCurrencies: money.pending } : {}),
    notes,
  };
  return out;
}

const METRIC_OF: Partial<Record<TotalsNumber, string>> = {
  visitors: "visitors",
  visits: "visits",
  pageviews: "pageviews",
  engaged_visits: "bounceRate, engagedVisits, engagementRate",
  visit_seconds: "avgVisitDuration",
  events: "events",
  new_visitors: "newVisitors",
  key_events: "keyEvents",
  revenue: "revenue",
};

/** The numbers a breakdown does not have, in plain words. */
export const missingOf = (t: Totals, b: Breakdown) => {
  const has = numbersOf(t.profile, b);
  return Object.entries(METRIC_OF)
    .filter(([n]) => !has.has(n as TotalsNumber))
    .map(([, name]) => name as string);
};
