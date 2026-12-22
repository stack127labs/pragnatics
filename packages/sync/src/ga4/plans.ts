// Plans saved in sync_window_work so a stopped run continues, and the items a plan is built from.

import type { schema } from "@pragnatics/db";
import { and, eq, sql } from "drizzle-orm";
import { type HourItem, hourItems } from "../ga4-hours.ts";
import type { Ctx, Item, Plan, Tx } from "./context.ts";
import { addDays, earliest, latest, monthEnd, months, weekStart } from "./days.ts";
import { connectors, GA4_PERIOD_KINDS, type Ga4Table, syncWindowWork } from "./tables.ts";

// ---------------------------------------------------------------------------
// Plans (saved in sync_window_work, so a stopped run continues)
// ---------------------------------------------------------------------------

/** The first Monday on or after a day. */
const mondayFrom = (day: string) => (weekStart(day) === day ? day : addDays(weekStart(day), 7));

export const workLane = (ctx: Ctx, scope: string) =>
  and(eq(syncWindowWork.connectorId, ctx.connectorId), eq(syncWindowWork.scope, scope));

export async function loadPlan<T = Plan>(
  ctx: Ctx,
  scope: string,
  tx: Tx = ctx.db,
): Promise<T | undefined> {
  const [row] = await tx
    .select({ value: syncWindowWork.value })
    .from(syncWindowWork)
    .where(and(workLane(ctx, scope), eq(syncWindowWork.key, "plan")));
  return row ? (JSON.parse(row.value.encoded) as T) : undefined;
}

export async function savePlan(
  tx: Tx,
  ctx: Ctx,
  scope: string,
  plan: Plan | PeriodsPlan | HoursPlan,
) {
  const encoded = { encoded: JSON.stringify(plan) };
  await tx
    .insert(syncWindowWork)
    .values({ connectorId: ctx.connectorId, scope, key: "plan", value: encoded })
    .onConflictDoUpdate({
      target: [syncWindowWork.connectorId, syncWindowWork.scope, syncWindowWork.key],
      set: { value: encoded },
    });
}

export const tableItems = (tables: Ga4Table[], from: string, to: string): Item[] =>
  tables.flatMap((table) =>
    months(from, to).map(([f, t]) => ({ table, from: f, to: t, part: 0, offset: 0 })),
  );

/**
 * GA4's own users per breakdown for one month of the history, read up to
 * `today`: the month, and the ISO weeks whose Monday is in it (the week of
 * `first`, the property's first day, from its Monday; the last week to its
 * Sunday, in the next month).
 */
export function periodItems(month: string, first: string, today: string): Item[] {
  const from = latest(month, first);
  const to = earliest(monthEnd(month), today);
  const weekFrom = from === first ? weekStart(first) : mondayFrom(month);
  const weekTo = earliest(addDays(weekStart(monthEnd(month)), 6), today);
  return GA4_PERIOD_KINDS.flatMap((kind): Item[] => [
    { table: "periods", kind, period: "month", from: month, to, part: 0, offset: 0 },
    ...(weekFrom <= weekTo
      ? [
          {
            table: "periods" as const,
            kind,
            period: "week" as const,
            from: weekFrom,
            to: weekTo,
            part: 0,
            offset: 0,
          },
        ]
      : []),
  ]);
}

/** The page split is read only when its limit is above 0. */
export const wanted = (ctx: Ctx, tables: Ga4Table[]) =>
  tables.filter((t) => t !== "split" || ctx.config.splitLimit > 0);

/** The property's first day, asked once and kept on the connector. */
export async function knownFirstDay(ctx: Ctx, today: string): Promise<string | null> {
  if (ctx.firstDay) return ctx.firstDay;
  const first = await ctx.client.firstDay(ctx.config.propertyId, today, ctx.signal);
  if (first) {
    await ctx.db
      .update(connectors)
      .set({ config: sql`${connectors.config} || ${JSON.stringify({ firstDay: first })}::jsonb` })
      .where(eq(connectors.id, ctx.connectorId));
    ctx.firstDay = first;
  }
  return first;
}

/** Hour items of [from, to] (the kinds read, or those of `kinds` read), when hours are read. */
export const hoursFor = (ctx: Ctx, from: string, to: string, kinds?: schema.HourKind[]) =>
  ctx.hourly
    ? hourItems(
        from,
        to,
        ctx.cuts,
        ctx.hourKinds.filter((k) => !kinds || kinds.includes(k)),
      )
    : [];

// ---------------------------------------------------------------------------
// GA4's own users per week and month for every breakdown, over the whole
// history. Its own stream (ga4_periods): a connector copied before it existed
// gets it on its next sync, without copying anything else again.
// ---------------------------------------------------------------------------

/**
 * The place in the period users of the whole history: a month (newest
 * first), the step in that month's reports, and the report being read. Kept
 * small, as it is saved after every report page.
 */
export interface PeriodsPlan {
  first: string;
  /** The day the plan was made: the newest month ends here. */
  to: string;
  /** The month being read (its first day). */
  month: string;
  step: number;
  item?: Item;
}

/**
 * The place in the hours of the whole history: a month (newest first), the
 * kind being read, and its place. Kept small, as it is saved after every page.
 */
export interface HoursPlan {
  first: string;
  /** The kinds read (ctx.hourKinds when the plan was made); absent: every kind. */
  kinds?: schema.HourKind[];
  /** The day the plan was made: the newest month ends here. */
  to: string;
  month: string;
  step: number;
  item?: HourItem;
}
