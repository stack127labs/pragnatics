// Asking ahead in the sync: the preset ranges with no fresh answer, after a daily or today job.

import type { Ga4Client, Ga4Config } from "@pragnatics/connectors";
import { compareRange, PRESETS, presetRange, today, type WeekStart } from "@pragnatics/core/range";
import { projectDaysAsk } from "@pragnatics/core/zone-ask";
import { type Database, schema } from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { describeError } from "../engine.ts";
import { inSpans } from "../ga4-bigquery.ts";
import { addDays, lowBudget, RANGE_AHEAD_MAX } from "./ask.ts";
import { hourFilter, windowed } from "./exact-hours.ts";
import { keep, keptAnswer, settledRange } from "./kept.ts";
import type { RangeQuestion } from "./question.ts";

// ---------------------------------------------------------------------------
// Asking ahead in the sync
// ---------------------------------------------------------------------------

/** A range that one stored day, ISO week or month already answers exactly. */
export function storedExactly(start: string, end: string) {
  if (end === addDays(start, 1)) return true;
  if (new Date(`${start}T00:00:00Z`).getUTCDay() === 1 && end === addDays(start, 7)) return true;
  if (!start.endsWith("-01")) return false;
  const [y = 0, m = 1] = start.split("-").map(Number);
  return end === new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
}

/** A preset range asked ahead; `plain`: the same dates as whole property days, asked when its exact hours come back incomplete. */
export interface AheadRange {
  start: string;
  end: string;
  window?: { from: string; to: string };
  plain?: { start: string; end: string };
}

/**
 * The whole-site ranges the app and the MCP offer: every preset, in the
 * connector's time zone (totals ranges) and in each project's (mixed ranges),
 * with their previous period and the same period a year before. Ranges a
 * stored day, week or month answers, ranges of raw days only (counted from
 * single visits) and ranges before the property's first day are left out.
 * With `periods` (after a today job), a stored week or month is asked too:
 * the today job writes its days again but not the week or month, so the
 * stats layer no longer uses the stored one (it asks the range instead).
 * As a function (after a daily job), only the stored ones it says are not
 * fresh (staleSitePeriods): a today job of the same run may have written one
 * of their days after the daily job read them.
 */
export function aheadRanges(
  timeZones: (string | { tz: string; weekStart: WeekStart })[],
  now: Date,
  firstDay: string | null,
  copied: [string, string][],
  /**
   * The property has hours of its days: a
   * project in another time zone asks its dates as the stats layer does
   * (projectDaysAsk in @pragnatics/core, shared with it): exact hours (`window`,
   * in the property's days that hold them), or the dates as the property's
   * whole days when a day at the edges the dates hold only part of has no
   * hours (`hasHours`; left out: every day has them).
   */
  exact?: {
    propertyTz: string;
    zoneOn: (day: string) => string;
    hasHours?: (day: string) => boolean;
  },
  periods: boolean | ((start: string, end: string) => boolean) = false,
): AheadRange[] {
  const out = new Map<string, AheadRange>();
  const zones = new Map(
    timeZones.map((z) => {
      const { tz, weekStart } = typeof z === "string" ? { tz: z, weekStart: 1 as const } : z;
      return [`${tz}|${weekStart}`, { tz, weekStart }];
    }),
  );
  /** A range the stored rows answer exactly: a day always; a week or month unless `periods`. */
  const stored = (r: { start: string; end: string }) =>
    storedExactly(r.start, r.end) &&
    !(
      r.end !== addDays(r.start, 1) &&
      (typeof periods === "function" ? periods(r.start, r.end) : periods)
    );
  for (const { tz, weekStart } of zones.values()) {
    const day = today(tz, now);
    for (const preset of PRESETS) {
      const range = presetRange(preset, day, firstDay ?? undefined, weekStart);
      const all = [range];
      for (const compare of ["previous", "year"] as const) {
        try {
          const prev = compareRange(range, compare, preset);
          if (prev) all.push(prev);
        } catch {
          // A year earlier needs a range of a year or less.
        }
      }
      for (const asked of all) {
        let r: AheadRange = asked;
        if (exact && tz !== exact.propertyTz) {
          const ask = projectDaysAsk(
            asked,
            tz,
            exact.zoneOn,
            exact.hasHours ?? (() => true),
            now.getTime(),
          );
          r = ask.window
            ? {
                ...ask,
                // GA4 may leave data out of a long range's exact hours: the
                // stats layer then asks the dates as the property's whole days.
                ...(storedExactly(asked.start, asked.end) || (firstDay && asked.end <= firstDay)
                  ? {}
                  : { plain: { start: asked.start, end: asked.end } }),
              }
            : { start: ask.start, end: ask.end };
          if (!ask.window && stored(r)) continue;
        } else if (stored(r)) continue;
        if (firstDay && r.end <= firstDay) continue;
        let totalsDay = false;
        for (let d = r.start; d < r.end && !totalsDay; d = addDays(d, 1))
          totalsDay = !inSpans(copied, d);
        if (totalsDay) out.set(`${r.start}|${r.end}|${r.window?.from ?? ""}`, r);
      }
    }
  }
  return [...out.values()];
}

/**
 * The site's stored weeks and months ("2026-11-30|2026-12-07") the stats layer
 * does not use: read (totals_day_state, kind site, read_at) before a later
 * write of one of their days that could still change then (totals_days.read_at,
 * from 3 days before the read's UTC day), as stalePeriods in packages/stats.
 */
export async function staleSitePeriods(db: Database, connectorId: string): Promise<Set<string>> {
  const rows = await db.execute<{ start: string; end: string }>(sql`
    select st.start::varchar as start, (case when st.period = 'week' then st.start + 7
        else (st.start + interval '1 month')::date end)::varchar as end
    from totals_day_state st
    where st.connector_id = ${connectorId} and st.kind = 'site' and st.period in ('week', 'month')
      and exists (select 1 from totals_days d where d.connector_id = st.connector_id
        and d.date >= greatest(st.start, (st.read_at at time zone 'UTC')::date - 3)
        and d.date < (case when st.period = 'week' then st.start + 7
          else (st.start + interval '1 month')::date end)
        and d.read_at > st.read_at)`);
  return new Set([...rows].map((r) => `${r.start}|${r.end}`));
}

/**
 * The property's days with hours as the stats layer counts them (the copy
 * profile, packages/analytics): `any` when some day has them; `lacking`, the
 * stored days that don't (no complete hours read, or traffic but no hour
 * rows: GA4 can answer an hourly read with no rows for an older day).
 */
export async function hourDays(db: Pick<Database, "execute">, connectorId: string) {
  // A day with hours: read complete, with hour rows or no traffic that day.
  const rows = await db.execute<{ day: string; hours: boolean }>(sql`
    with done as (
      select s.start from totals_day_state s
      where s.connector_id = ${connectorId} and s.period = 'day' and s.kind = 'hours:site'
        and s.complete
        and (exists (select 1 from totals_hours h
              where h.connector_id = s.connector_id and h.date = s.start and h.kind = 'site')
          or not exists (select 1 from totals_days d
            where d.connector_id = s.connector_id and d.date = s.start
              and (coalesce(d.visits, 0) > 0 or coalesce(d.pageviews, 0) > 0
                or coalesce(d.events, 0) > 0 or coalesce(d.key_events, 0) > 0))))
    select start::varchar as day, true as hours from done
    union all
    select d.date::varchar, false from totals_days d
    where d.connector_id = ${connectorId} and d.date not in (select start from done)`);
  const list = [...rows];
  return {
    any: list.some((r) => r.hours),
    lacking: new Set(list.filter((r) => !r.hours).map((r) => r.day)),
  };
}

/**
 * Asks GA4 ahead for the whole site's visitors of the preset ranges that have
 * no fresh answer: after a daily job, with the sync's client, and after a
 * today job only the ranges that hold its days (`from`). Stops at
 * RANGE_AHEAD_MAX asks, when half of a token budget is used, or at the run's
 * end. Never throws: a failure only leaves those ranges to be asked live.
 */
export async function askRangeVisitorsAhead(ctx: {
  db: Database;
  connectorId: string;
  config: Ga4Config;
  /** The property's time zone on a day (ga4ZoneOn); left out: its time zone now. */
  zoneOn?: (day: string) => string;
  client: Ga4Client;
  firstDay: string | null;
  copied: [string, string][];
  now: () => Date;
  timeLeft: () => boolean;
  log: (message: string) => void;
  signal?: AbortSignal;
  /** After a today job: only ranges whose last property day is this day or later. */
  from?: string;
}): Promise<{ asked: number; kept: number }> {
  const out = { asked: 0, kept: 0 };
  /** Checked before every request: the latest quota GA4 gave the sync's client. */
  const low = () => {
    if (!lowBudget(ctx.client.quota, ctx.config.serviceLevel, ctx.now())) return false;
    if (out.asked)
      ctx.log("GA4 range visitors: half of a token budget is used; the rest are asked later");
    return true;
  };
  try {
    if (low()) return out;
    const hours = await hourDays(ctx.db, ctx.connectorId);
    // After a daily job: a today job of the same run may have written days
    // of a stored week or month again since (Monday's run, Sunday).
    const stale = ctx.from ? null : await staleSitePeriods(ctx.db, ctx.connectorId);
    const zones = await ctx.db
      .select({ tz: schema.projects.timeZone, weekStart: schema.projects.weekStart })
      .from(schema.projectConnectors)
      .innerJoin(schema.projects, eq(schema.projects.id, schema.projectConnectors.projectId))
      .where(eq(schema.projectConnectors.connectorId, ctx.connectorId));
    const ranges = aheadRanges(
      [
        ctx.config.timeZone,
        ...zones.map((z) => ({ tz: z.tz, weekStart: z.weekStart as WeekStart })),
      ],
      ctx.now(),
      ctx.firstDay,
      ctx.copied,
      hours.any
        ? {
            propertyTz: ctx.config.timeZone,
            zoneOn: ctx.zoneOn ?? (() => ctx.config.timeZone),
            hasHours: (day) => !hours.lacking.has(day),
          }
        : undefined,
      stale ? (start, end) => stale.has(`${start}|${end}`) : true,
    );
    const site: RangeQuestion = { metric: "activeUsers", filter: null, key: "site", never: false };
    for (const r of ranges) {
      if (out.asked >= RANGE_AHEAD_MAX || !ctx.timeLeft()) break;
      const lastDay = addDays(r.end, -1);
      if (ctx.from && lastDay < ctx.from) continue;
      const q = r.window
        ? windowed(
            site,
            hourFilter(r.start, r.end, r.window, ctx.zoneOn ?? (() => ctx.config.timeZone)),
          )
        : site;
      if ((await keptAnswer(ctx.db, ctx.connectorId, r.start, lastDay, q.key, false)) !== null) {
        out.kept++;
        continue;
      }
      if (low()) break;
      const answer = await ctx.client.rangeUsers(
        ctx.config.propertyId,
        r.start,
        lastDay,
        q.metric,
        q.filter,
        ctx.signal,
      );
      out.asked++;
      const at = ctx.now();
      // GA4 held data back from the exact hours: the dates as whole property
      // days, the answer the stats layer falls back to.
      if (answer.incomplete && r.plain && out.asked < RANGE_AHEAD_MAX) {
        const p = r.plain;
        const pLast = addDays(p.end, -1);
        if (
          (await keptAnswer(ctx.db, ctx.connectorId, p.start, pLast, site.key, false)) === null &&
          !low()
        ) {
          const whole = await ctx.client.rangeUsers(
            ctx.config.propertyId,
            p.start,
            pLast,
            site.metric,
            site.filter,
            ctx.signal,
          );
          out.asked++;
          if (!whole.incomplete)
            await keep(
              ctx.db,
              ctx.connectorId,
              p.start,
              pLast,
              site,
              { visitors: Math.round(whole.users), visits: Math.round(whole.sessions) },
              settledRange(pLast, ctx.config.timeZone, at),
              at,
            );
        }
      }
      // GA4 held data back: not exact, not kept (a read asks again).
      if (!answer.incomplete)
        await keep(
          ctx.db,
          ctx.connectorId,
          r.start,
          lastDay,
          q,
          { visitors: Math.round(answer.users), visits: Math.round(answer.sessions) },
          settledRange(lastDay, ctx.config.timeZone, at),
          at,
        );
    }
  } catch (error) {
    ctx.log(`GA4 range visitors: stopped asking ahead (${describeError(error).slice(0, 200)})`);
  }
  if (out.asked) ctx.log(`GA4 range visitors: asked ${out.asked} preset ranges ahead`);
  return out;
}
