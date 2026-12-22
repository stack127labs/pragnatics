// GA4's own hours: which are read, the today job, and the hours of the whole history.
import { type Database, schema } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { setCursor } from "../bing.ts";
import {
  checkHourKind,
  cutMinutes,
  GA4_HOUR_KINDS,
  type HourItem,
  hourItems,
  linkedZones,
  runHourItem,
  zonesDiffer,
} from "../ga4-hours.ts";
import type { Ctx } from "./context.ts";
import { addDays, dayIn, earliest, latest, monthEnd, monthStart } from "./days.ts";
import {
  type HoursPlan,
  hoursFor,
  knownFirstDay,
  loadPlan,
  savePlan,
  tableItems,
  workLane,
} from "./plans.ts";
import { hoursCtx, runPlan } from "./run-item.ts";
import { connectors, HOURS_SCOPE, syncState, syncWindowWork, TODAY_SCOPE } from "./tables.ts";

// ---------------------------------------------------------------------------
// GA4's own hours of totals days (ga4-hours.ts)
// ---------------------------------------------------------------------------

/**
 * What hours are read, kept on the connector:
 *
 * - `hourCuts`: every minute a linked project's midnight falls on in the
 *   property's hour, with those kept (a project unlinked later keeps its
 *   pieces). A new minute is kept, and the hours of the whole history are
 *   read again with it: the back-fill starts over.
 * - `hourKinds`: "all" when a linked project's time zone is not the
 *   property's (its answers cut the property's days, so they need every
 *   kind, back to the first day), else "site" (hourly charts only: a few
 *   rows a day). From "site" to "all" (a project's time zone changed, or a
 *   project in another zone linked), the back-fill starts over for every
 *   kind; from "all" to "site", reads keep to `site` from then on (a
 *   back-fill under way starts over with `site` only), and the hours
 *   already stored stay.
 */
export async function hourPlanOf(
  db: Database,
  connectorId: string,
  config: Record<string, unknown>,
  /** The property's time zone on a day (a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string,
  now: Date,
): Promise<{ cuts: number[]; hourKinds: schema.HourKind[]; hoursAgain?: boolean }> {
  const kept = Array.isArray(config.hourCuts)
    ? (config.hourCuts as unknown[]).filter((m): m is number => typeof m === "number")
    : [];
  const zones = await linkedZones(db, connectorId);
  // Every day of the history and this year: zones that differ only some days count.
  const first = typeof config.firstDay === "string" ? config.firstDay : null;
  const needed = cutMinutes(zoneOn, zones, now, first);
  const all = [...new Set([...kept, ...needed])].sort((a, b) => a - b);
  const kinds = zonesDiffer(zoneOn, zones, now, first) ? "all" : "site";
  const keptKinds = config.hourKinds === "all" ? "all" : "site";
  const hourKinds: schema.HourKind[] = kinds === "all" ? GA4_HOUR_KINDS : ["site"];
  const newCut = all.length !== kept.length;
  const more = kinds === "all" && keptKinds !== "all";
  if (!newCut && kinds === config.hourKinds) return { cuts: kept, hourKinds };
  await db.transaction(async (tx) => {
    await tx
      .update(connectors)
      .set({
        config: sql`${connectors.config} || ${JSON.stringify({ hourCuts: all, hourKinds: kinds })}::jsonb`,
      })
      .where(eq(connectors.id, connectorId));
    const fewer = keptKinds === "all" && kinds === "site";
    if (!newCut && !more && !fewer) return;
    // New pieces or more kinds: the hours of the whole history are read
    // again. Fewer kinds: a back-fill under way goes on with `site` only.
    if (newCut || more)
      await tx
        .delete(syncState)
        .where(and(eq(syncState.connectorId, connectorId), eq(syncState.stream, "ga4_hours")));
    const lane = and(
      eq(syncWindowWork.connectorId, connectorId),
      eq(syncWindowWork.scope, HOURS_SCOPE),
    );
    // The replaced plan's read paused between pages: its staged pages go with it.
    const [saved] = await tx
      .select({ value: syncWindowWork.value })
      .from(syncWindowWork)
      .where(and(lane, eq(syncWindowWork.key, "plan")));
    const read = saved ? (JSON.parse(saved.value.encoded) as HoursPlan).item?.read : undefined;
    if (read)
      await tx
        .delete(schema.totalsHoursStage)
        .where(
          and(
            eq(schema.totalsHoursStage.connectorId, connectorId),
            eq(schema.totalsHoursStage.readId, read),
          ),
        );
    await tx.delete(syncWindowWork).where(lane);
  });
  // The back-fill starts over in this run already.
  return { cuts: all, hourKinds, ...(newCut || more ? { hoursAgain: true } : {}) };
}

/**
 * Yesterday's and today's hours (every kind) and day totals, every
 * GA4_TODAY_MS, so "Today" has hours and its day totals are no older than
 * them. Its plan is saved, so a stop only pauses it.
 */
export async function todayJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan(ctx, TODAY_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (!first) return true;
    const from = latest(addDays(today, -1), first);
    plan = {
      items: [...tableItems(["daily"], from, today), ...hoursFor(ctx, from, today)],
      index: 0,
    };
    await savePlan(ctx.db, ctx, TODAY_SCOPE, plan);
  }
  if (!(await runPlan(ctx, TODAY_SCOPE, plan))) return false;
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_today", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, TODAY_SCOPE));
  });
  // The first day it read again (a plan made on an earlier day keeps its days).
  ctx.todayFrom = plan.items.map((i) => i.from).sort()[0];
  return true;
}

/** Kinds of months not read yet, for the run stats. */
function hoursLeft(plan: HoursPlan) {
  let months = 0;
  for (let m = plan.month; m >= monthStart(plan.first); m = monthStart(addDays(m, -1))) months++;
  return months * (plan.kinds ?? GA4_HOUR_KINDS).length - plan.step;
}

/**
 * GA4's own hours of every totals day, after the first copy: newest month
 * first (recent days matter most, and the token budget may end the run),
 * every kind of a month, paged and saved after every page. Its stream
 * (ga4_hours) is set when done; a connector copied before hours existed
 * gets them by itself on its next sync.
 */
export async function hoursJob(ctx: Ctx): Promise<boolean> {
  const today = dayIn(ctx.config.timeZone, ctx.now());
  let plan = await loadPlan<HoursPlan>(ctx, HOURS_SCOPE);
  if (!plan) {
    const first = await knownFirstDay(ctx, today);
    if (first) {
      plan = { first, to: today, month: monthStart(today), step: 0, kinds: ctx.hourKinds };
      await savePlan(ctx.db, ctx, HOURS_SCOPE, plan);
      ctx.log(`GA4 hours: from ${first}, ${hoursLeft(plan)} kind months to read`);
    }
  }
  const current = plan;
  if (current) {
    ctx.stats.ga4.hoursLeft = hoursLeft(current);
    try {
      while (current.month >= monthStart(current.first)) {
        const from = latest(current.month, current.first);
        const to = earliest(monthEnd(current.month), current.to);
        const items = hourItems(from, to, ctx.cuts, current.kinds ?? GA4_HOUR_KINDS);
        const item = current.item ?? (items[current.step] as HourItem);
        checkHourKind(item.kind);
        const finished = await runHourItem(hoursCtx(ctx), item, async (tx, next) => {
          if (next) current.item = next;
          else {
            delete current.item;
            current.step++;
            if (current.step >= items.length) {
              current.month = monthStart(addDays(current.month, -1));
              current.step = 0;
            }
          }
          await savePlan(tx, ctx, HOURS_SCOPE, current);
        });
        if (!finished) return false;
      }
    } finally {
      ctx.stats.ga4.hoursLeft = Math.max(0, hoursLeft(current));
    }
  }
  await ctx.db.transaction(async (tx) => {
    await setCursor(tx, ctx.connectorId, "ga4_hours", ctx.now());
    await tx.delete(syncWindowWork).where(workLane(ctx, HOURS_SCOPE));
  });
  ctx.log("GA4 hours: done");
  return true;
}
