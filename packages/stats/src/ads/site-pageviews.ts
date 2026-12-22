// The primary analytics connector's pageviews for the same pages and days, used for Pragnatics RPM.

import { type CopyProfile, CountingCopyNotReady } from "@pragnatics/analytics";
import { filtersBots } from "@pragnatics/core";
import { type AnalyticsConnectorRow, analyticsConnector, ConnectorNotFound } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { groupTables } from "../group-tables.ts";
import { dayStart, localTime } from "../hours.ts";
import { type DayStart, type LeftOut, leftOutMeta, rawEdges } from "../mixed.ts";
import { addDays, today as todayIn } from "../range.ts";
import { firstRawAt, type StatsStores } from "../stats.ts";
import { connectorZoneOn } from "../totals.ts";
import { type AdsPragnaticsRpm, PRAGNATICS_RPM_PAGE_NOTE, RPM_PAGE_NOTE } from "./question.ts";
import { addNote, both, groupTest, type Resolved } from "./resolve.ts";

// ---------------------------------------------------------------------------
// The primary analytics connector's pageviews (for Pragnatics RPM)
// ---------------------------------------------------------------------------

/**
 * Why Pragnatics RPM is null (or that it is not), for scripts in
 * meta.pragnaticsRpm and for people in meta.pageNotes (just before the RPM
 * note), once.
 */
function rpmState(r: Pick<Resolved, "meta">, reason: AdsPragnaticsRpm["reason"]) {
  // A reason already given (one period of a compare) is kept.
  if (reason === null && r.meta.pragnaticsRpm?.reason) return;
  r.meta.pragnaticsRpm = { available: reason === null, reason };
  if (reason === null) return;
  const text =
    reason === "no_primary"
      ? "Pragnatics RPM and your site's pageviews are empty: this project has no primary analytics connector to count them."
      : reason === "not_covered"
        ? NOT_COVERED_PAGE_NOTE
        : reason === "incomplete_hours"
          ? "Some hours of site traffic are missing, so Pragnatics RPM is unavailable."
          : "Pragnatics RPM and your site's pageviews are empty for now: your site's pageview copy is not ready yet for these days.";
  const notes = r.meta.pageNotes;
  if (notes.includes(text)) return;
  const at = notes.findIndex((n) => n === RPM_PAGE_NOTE || n === PRAGNATICS_RPM_PAGE_NOTE);
  notes.splice(at < 0 ? notes.length : at, 0, text);
}

/** The page note when the range starts before the primary's first day of data. */
const NOT_COVERED_PAGE_NOTE =
  "Pragnatics RPM is empty for this range: your site's pageviews start partway through it.";

export interface Views {
  total: number | null;
  byDay: Map<string, number> | null;
  byKey: Map<string, number> | null;
  /** The primary's first day of data (firstViewDay), when known. */
  firstDay?: string | null;
  incompleteDays?: Set<string>;
}

/**
 * A day's pageviews: null without per-day pageviews or before the primary's
 * first day of data (missing, not 0), else its count.
 */
export const dayViews = (views: Views, day: string) =>
  !views.byDay || views.incompleteDays?.has(day) || (views.firstDay && day < views.firstDay)
    ? null
    : (views.byDay.get(day) ?? 0);

/**
 * The primary's first day with data, in the sense its pageviews are read
 * (primaryViews): totals days by the connector's own dates; days copied from
 * an export by the first day `viewRuns` reads as raw AND whose hours in `tz`
 * all fall in the copied days, so the later of the first copied day and the
 * day in `tz` it starts on (in the zone that applied to it, `zoneOn`); raw
 * pageviews without an export by the day of the first one in `tz`. Null
 * when it has none.
 */
export async function firstViewDay(
  s: Pick<StatsStores, "analytics">,
  primary: Pick<AnalyticsConnectorRow, "id" | "type" | "config">,
  profile: CopyProfile,
  tz: string,
  /** The connector's time zone on one of its days (its export's dates). */
  zoneOn: (day: string) => string,
): Promise<string | null> {
  const copied = profile.raw.days?.[0]?.[0];
  // viewRuns reads the first copied day as raw (earlier days as totals), and
  // its raw hours start where that day starts in the connector's zone.
  const days = [
    copied
      ? [copied, todayIn(tz, new Date(dayStart(copied, zoneOn(copied))))].sort()[1]
      : undefined,
    profile.totals?.firstData ?? undefined,
  ].filter((d): d is string => Boolean(d));
  if (!profile.raw.days) {
    const at = await firstRawAt(s, primary.id, profile, filtersBots(primary));
    if (at !== undefined) days.push(todayIn(tz, new Date(at)));
  }
  return days.sort()[0] ?? null;
}

/**
 * The days from..to (both included) as runs of one kind, as `splitRange`
 * (mixed.ts) routes them: a connector without an export is all totals when
 * it has totals days, else all raw; with an export, the days copied whole
 * are raw and every other day is totals.
 */
export function viewRuns(
  profile: CopyProfile,
  from: string,
  to: string,
): { days: "raw" | "totals"; start: string; end: string }[] {
  const copied = profile.raw.days;
  if (!copied) return [{ days: profile.totals ? "totals" : "raw", start: from, end: to }];
  if (!profile.raw.from) return [{ days: "totals", start: from, end: to }];
  const runs: { days: "raw" | "totals"; start: string; end: string }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const days = copied.some(([a, b]) => d >= a && d <= b) ? "raw" : "totals";
    const last = runs.at(-1);
    if (last?.days === days) last.end = d;
    else runs.push({ days, start: d, end: d });
  }
  return runs;
}

/**
 * Pageviews of the project's primary analytics connector over from..to,
 * days cut in `tz` (raw days) or the connector's own days (totals days). A
 * range with both kinds adds the pageviews of each part (`viewRuns`).
 * `keys`: only these page keys (and per key). Null when there is no primary
 * or its counting copy is not ready (meta.notes says why), and the totals
 * (total, byKey) are null when from is before the primary's first day of
 * data: revenue of the days before would be divided by no pageviews.
 */
export async function primaryViews(
  s: StatsStores,
  r: Resolved,
  projectId: string,
  options: { keys?: string[]; byDay?: boolean; compared?: boolean },
): Promise<Views> {
  const none: Views = { total: null, byDay: null, byKey: null };
  let primary: AnalyticsConnectorRow;
  try {
    primary = await analyticsConnector(s.db, projectId);
  } catch (error) {
    if (error instanceof ConnectorNotFound) {
      addNote(
        r,
        "The project has no primary analytics connector, so pageviews and pragnaticsRpm are null.",
      );
      rpmState(r, "no_primary");
      return none;
    }
    throw error;
  }
  r.meta.primary = { id: primary.id, name: primary.name };
  const { from, to } = r;
  const tz = r.meta.pageviewsTimeZone;
  const keyList = options.keys
    ? sql.join(
        options.keys.map((k) => sql`${k}`),
        sql`, `,
      )
    : null;
  try {
    const profile = await s.analytics.profile(primary.id);
    // No pages asked: only whether the copy is ready (profile refuses it while not).
    if (options.keys && !options.keys.length) {
      rpmState(r, null);
      return { total: 0, byDay: new Map(), byKey: new Map() };
    }
    const connectorTz =
      typeof primary.config.timeZone === "string" ? primary.config.timeZone : "UTC";
    // A range that starts before the primary's first day of data would divide
    // the revenue of days without pageviews by the later days' pageviews.
    const zoneOn = connectorZoneOn(primary);
    const firstDay = await firstViewDay(s, primary, profile, tz, zoneOn);
    const covered = !firstDay || from >= firstDay;
    const runs = viewRuns(profile, from, to);
    // A group filter (and no pages asked): the group's pages only, matched in
    // the counting copy with the group's tables.
    const grouped = r.grouped && !keyList;
    // Qualified: inside the group test's subqueries a bare page_key is the group's own.
    const inGroup = (table: string) =>
      grouped ? groupTest(r.filters, r.projectId, sql.raw(`${table}.page_key`)) : sql`true`;
    const tables = grouped
      ? s.sharedGroups
        ? await s.sharedGroups
        : await groupTables(s.db, r.projectId, undefined, [
            ...new Set(r.filters.flatMap((f) => f.values)),
          ])
      : undefined;
    // At the range's edges a raw run never reads hours of a primary's day
    // that is not copied whole (an export day not committed yet): it stops
    // where the copied days stop, and a note names the hours left out
    // (mixed.ts, rawEdges, as the analytics answers do).
    const edges = rawEdges(
      profile.raw.days,
      { start: from, end: addDays(to, 1) },
      tz,
      connectorTz,
      zoneOn,
    );
    const incompleteDays = new Set<string>();
    let rangeIncomplete = false;
    const markDays = (fromMs: number, toMs: number) => {
      if (toMs <= fromMs) return;
      // A time-zone offset can exceed 24 hours. Mark every affected local day.
      const lastDay = todayIn(tz, new Date(toMs - 1));
      for (let d = todayIn(tz, new Date(fromMs)); d <= lastDay; d = addDays(d, 1))
        incompleteDays.add(d);
    };
    const notePrefix = `${options.compared ? "Compared period, " : ""}Pragnatics RPM's site pageviews, `;
    const recordLeftOut = (l: LeftOut) => {
      markDays(Date.parse(l.from), Date.parse(l.to));
      for (const note of leftOutMeta([l], notePrefix).notes) addNote(r, note);
    };
    let rows: { day: string | null; key: string | null; views: number }[] = [];
    for (const [i, run] of runs.entries()) {
      if (run.days === "totals") {
        // Totals days: the connector's own days, its own time zone.
        rows = rows.concat(
          await s.analytics.query(
            primary.id,
            keyList
              ? sql`select ${options.byDay ? sql`date::varchar` : sql`null`} as day, page_key as key,
                  sum(pageviews)::float8 as views from totals_breakdowns
                  where kind = 'page' and date between ${run.start}::date and ${run.end}::date
                    and page_key in (${keyList})
                  group by 1, 2`
              : grouped
                ? sql`select ${options.byDay ? sql`date::varchar` : sql`null`} as day, null as key,
                  sum(pageviews)::float8 as views from totals_breakdowns
                  where kind = 'page' and date between ${run.start}::date and ${run.end}::date
                    and page_key is not null and ${inGroup("totals_breakdowns")}
                  group by 1`
                : sql`select ${options.byDay ? sql`date::varchar` : sql`null`} as day, null as key,
                  sum(pageviews)::float8 as views from totals_days
                  where date between ${run.start}::date and ${run.end}::date group by 1`,
            { tables },
          ),
        );
        continue;
      }
      // Raw days, cut in `tz` at the range's edges (`edges`). Next to a
      // totals day a raw run starts or ends where that day does (the
      // connector's time zone), so no hour is counted in both (as mixed.ts does).
      const first = i === 0;
      const last = i === runs.length - 1;
      const afterEnd = addDays(run.end, 1);
      const bounds: { start: DayStart; end: DayStart } = {
        start: first ? edges.start : { day: run.start, tz: zoneOn(run.start) },
        end: last ? edges.end : { day: afterEnd, tz: zoneOn(afterEnd) },
      };
      for (const l of [first && edges.leftOut.start, last && edges.leftOut.end]) {
        if (!l) continue;
        rangeIncomplete = true;
        recordLeftOut(l);
      }
      const [range] = await s.db.execute<{ start: string; end: string }>(sql`
        select (${bounds.start.day}::date::timestamp at time zone ${bounds.start.tz})::text as start,
          (${bounds.end.day}::date::timestamp at time zone ${bounds.end.tz})::text as end`);
      const start = new Date(range?.start ?? `${run.start}T00:00:00Z`);
      const end = new Date(range?.end ?? `${afterEnd}T00:00:00Z`);
      const startMs = start.getTime();
      const endMs = end.getTime();
      const localStartMs = dayStart(run.start, tz);
      const localEndMs = dayStart(afterEnd, tz);
      // At an internal raw/totals boundary in different time zones, the raw
      // run either leaves out hours of its boundary day (they sit in the
      // neighbouring totals day) or spills extra raw hours onto that totals day.
      if (!first) {
        const prev = addDays(run.start, -1);
        if (startMs > localStartMs) {
          const toMs = Math.min(startMs, localEndMs);
          if (endMs <= startMs) {
            markDays(localStartMs, toMs);
            addNote(
              r,
              `${notePrefix}${run.start}: all hours from ${localTime(localStartMs, tz)} to ${localTime(toMs, tz)} (${tz}) belong to totals day ${prev}, so that day's pageviews and pragnaticsRpm are null.`,
            );
          } else {
            recordLeftOut({
              from: new Date(localStartMs).toISOString(),
              to: new Date(toMs).toISOString(),
              day: prev,
              tz: zoneOn(prev),
              asked: run.start,
              projectTz: tz,
            });
          }
        } else if (startMs < localStartMs && endMs > startMs) {
          const toMs = Math.min(localStartMs, endMs);
          markDays(startMs, toMs);
          addNote(
            r,
            `${notePrefix}${prev}: raw pageviews from ${localTime(startMs, tz)} to ${localTime(toMs, tz)} (${tz}) overlap with totals day ${prev}, so that day's pageviews and pragnaticsRpm are null.`,
          );
        }
      }
      if (!last) {
        if (endMs < localEndMs) {
          const fromMs = Math.max(endMs, localStartMs);
          if (endMs <= startMs) {
            markDays(fromMs, localEndMs);
            addNote(
              r,
              `${notePrefix}${run.end}: all hours from ${localTime(fromMs, tz)} to ${localTime(localEndMs, tz)} (${tz}) belong to totals day ${afterEnd}, so that day's pageviews and pragnaticsRpm are null.`,
            );
          } else {
            recordLeftOut({
              from: new Date(fromMs).toISOString(),
              to: new Date(localEndMs).toISOString(),
              day: afterEnd,
              tz: zoneOn(afterEnd),
              asked: run.end,
              projectTz: tz,
            });
          }
        } else if (endMs > localEndMs && endMs > startMs) {
          const fromMs = Math.max(localEndMs, startMs);
          markDays(fromMs, endMs);
          addNote(
            r,
            `${notePrefix}${afterEnd}: raw pageviews from ${localTime(fromMs, tz)} to ${localTime(endMs, tz)} (${tz}) overlap with totals day ${afterEnd}, so that day's pageviews and pragnaticsRpm are null.`,
          );
        }
      }
      if (end <= start) continue;
      const hideBots = filtersBots(primary);
      rows = rows.concat(
        await s.analytics.query(
          primary.id,
          sql`select ${options.byDay ? sql`strftime(viewed_at at time zone ${tz}, '%Y-%m-%d')` : sql`null`} as day,
              ${keyList ? sql`page_key` : sql`null`} as key, count(*)::float8 as views
            from pageviews
            where viewed_at >= ${start.toISOString()}::timestamptz and viewed_at < ${end.toISOString()}::timestamptz
              ${hideBots ? sql`and not coalesce(is_bot, false)` : sql``}
              ${keyList ? sql`and page_key in (${keyList})` : sql``}
              ${grouped ? sql`and ${inGroup("pageviews")}` : sql``}
            group by 1, 2`,
          { ranges: [[start, end]], tables },
        ),
      );
    }
    // When one outer edge of a mixed range is cut in `tz` (raw) and the other
    // in the connector's time zone (totals), the combined span is short or long
    // by the zone offset whenever those midnights differ.
    const firstRun = runs[0];
    const lastRun = runs.at(-1);
    if (firstRun && lastRun && firstRun.days !== lastRun.days) {
      if (firstRun.days === "totals" && dayStart(from, zoneOn(from)) !== dayStart(from, tz))
        rangeIncomplete = true;
      const afterRange = addDays(to, 1);
      if (
        lastRun.days === "totals" &&
        dayStart(afterRange, zoneOn(afterRange)) !== dayStart(afterRange, tz)
      )
        rangeIncomplete = true;
    }
    const total = rows.reduce((n, x) => n + x.views, 0);
    const byDay = new Map<string, number>();
    const byKey = new Map<string, number>();
    for (const x of rows) {
      if (x.day) byDay.set(x.day, (byDay.get(x.day) ?? 0) + x.views);
      if (x.key) byKey.set(x.key, (byKey.get(x.key) ?? 0) + x.views);
    }
    if (rangeIncomplete && covered) {
      if (options.compared) {
        const api =
          "Previous site pageviews and pragnaticsRpm are null because export hours are missing.";
        if (r.meta.pragnaticsRpm?.reason) addNote(r, api);
        else
          both(
            r,
            api,
            "Pragnatics RPM isn't compared because some hours of earlier site traffic are missing.",
          );
      } else {
        rpmState(r, "incomplete_hours");
      }
      return {
        total: null,
        byDay: options.byDay ? byDay : null,
        byKey: null,
        firstDay,
        incompleteDays,
      };
    }
    if (!covered) {
      if (options.compared) {
        // The range's own Pragnatics RPM stands: only the change is not given
        // (a page note only when the range's own is there to compare).
        rpmState(r, null);
        const api = `The compared period starts before the primary analytics connector's first day of data (${firstDay}), so previous pageviews and pragnaticsRpm are null and not compared.`;
        if (r.meta.pragnaticsRpm?.reason) addNote(r, api);
        else
          both(
            r,
            api,
            "Pragnatics RPM isn't compared: your site's pageviews start after the earlier period begins.",
          );
      } else {
        addNote(
          r,
          `The range starts before the primary analytics connector's first day of data (${firstDay}), so pageviews and pragnaticsRpm are null (days[] have them from that day on).`,
        );
        rpmState(r, "not_covered");
      }
      return {
        total: null,
        byDay: options.byDay ? byDay : null,
        byKey: null,
        firstDay,
        incompleteDays,
      };
    }
    rpmState(r, null);
    return {
      total,
      byDay: options.byDay ? byDay : null,
      byKey: keyList ? byKey : null,
      firstDay,
      ...(incompleteDays.size ? { incompleteDays } : {}),
    };
  } catch (error) {
    if (error instanceof CountingCopyNotReady) {
      addNote(
        r,
        "The primary analytics connector's counting copy is not ready yet, so pageviews and pragnaticsRpm are null.",
      );
      rpmState(r, "copying");
      return none;
    }
    throw error;
  }
}
