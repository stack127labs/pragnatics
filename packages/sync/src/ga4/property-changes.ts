// The property's time zone and currency: changes kept on the connector, noticed from report metadata, and the days planned to be read again.

import { type Ga4Report, ga4Config } from "@pragnatics/connectors";
import { and, eq, sql } from "drizzle-orm";
import type { HourItem } from "../ga4-hours.ts";
import { ga4ZoneOn as zoneOnDay } from "../ga4-zones.ts";
import type { Ctx, Item, Tx } from "./context.ts";
import { addDays, dayIn, latest } from "./days.ts";
import { hoursFor, loadPlan, savePlan, tableItems, wanted } from "./plans.ts";
import {
  connectors,
  GA4_PERIOD_DAYS,
  MONTH_TABLES,
  REREAD_SCOPE,
  REVENUE_TABLES,
  syncState,
} from "./tables.ts";

/** A change of the property's time zone or currency, kept on the connector (config.propertyChanges). */
export interface Ga4PropertyChange {
  field: "timeZone" | "currency";
  from: string;
  to: string;
  /** When Pragnatics saw it, and the property's day then (in the new time zone). */
  at: string;
  day: string;
  /**
   * Time zone changes: the property's day (in the old zone) when the last
   * daily read before it finished (ga4_daily), absent when there was none.
   * GA4 made the change at some moment between then and `at`: after a pause
   * in syncing, every day from this one to `day` may be in either zone
   * (ga4ZonesOn).
   */
  since?: string;
  /** The days it affects are read again: [first, last]. */
  reread: [string, string] | null;
  /** That read is done. */
  rereadDone?: boolean;
}

/** The changes kept on a connector's config, oldest first. */
export function propertyChanges(config: Record<string, unknown>): Ga4PropertyChange[] {
  const list = config.propertyChanges;
  return Array.isArray(list) ? (list as Ga4PropertyChange[]) : [];
}

/** One plain note per change, for people (connector settings, CLI). */
export function propertyChangeNotes(config: Record<string, unknown>): string[] {
  return propertyChanges(config).map((c) =>
    c.field === "currency"
      ? `GA4's currency changed from ${c.from} to ${c.to} (seen ${c.day}). ${
          c.rereadDone
            ? `GA4's daily totals' revenue was read again for every stored day, so all of it is in ${c.to}.`
            : `Pragnatics is reading GA4's daily totals' revenue again for every stored day (${c.reread?.[0]} to ${c.reread?.[1]}); until it is done, some days' revenue is still in ${c.from}, so answers give no currency for it.`
        } Raw days copied from BigQuery keep their revenue in US dollars (USD), as GA4's export gives it.`
      : `GA4's time zone changed from ${c.from} to ${c.to} (seen ${c.day}). GA4 does not move older days: days before ${c.day} are ${c.from} days, later days are ${c.to} days, so the day of the change can look short or long.${
          c.rereadDone
            ? ""
            : ` The last days (${c.reread?.[0]} to ${c.reread?.[1]}) are being read again.`
        }`,
  );
}

/** The property's time zone on a day: GA4 does not move days before a time zone change. */
export const propertyZoneOn =
  (config: Record<string, unknown>, current: string) =>
  (day: string): string =>
    zoneOnDay(config, day, current);

// ---------------------------------------------------------------------------
// The property's time zone and currency, from every report's metadata
// ---------------------------------------------------------------------------

/**
 * A report says the property's time zone or currency (GA4's response
 * metadata). When one differs from the connector's, the connector takes the
 * new one, the change is kept (config.propertyChanges), and the days it
 * affects are planned to be read again (ga4-reread), all in one transaction:
 * - currency: GA4 gives every day's revenue in the property's current
 *   currency, and Pragnatics labels stored revenue with the connector's, so
 *   every stored day of the tables with revenue is read again;
 * - time zone: GA4 does not move older days, so only the last week is read
 *   again (the days around the change).
 */
export async function noticeProperty(ctx: Ctx, report: Pick<Ga4Report, "timeZone" | "currency">) {
  const seen: Partial<Record<"timeZone" | "currency", string>> = {};
  if (report.timeZone && report.timeZone !== ctx.config.timeZone) seen.timeZone = report.timeZone;
  if (report.currency && report.currency !== ctx.config.currency) seen.currency = report.currency;
  if (!seen.timeZone && !seen.currency) return;
  if (seen.timeZone && !validZone(seen.timeZone)) delete seen.timeZone;
  if (!seen.timeZone && !seen.currency) return;
  const changes: Ga4PropertyChange[] = [];
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .select({ config: connectors.config })
      .from(connectors)
      .where(eq(connectors.id, ctx.connectorId))
      .for("update");
    if (!row) return;
    const stored = ga4Config(row.config);
    const [daily] = await tx
      .select({ cursor: syncState.cursor })
      .from(syncState)
      .where(and(eq(syncState.connectorId, ctx.connectorId), eq(syncState.stream, "ga4_daily")));
    const zone = seen.timeZone ?? stored.timeZone;
    const today = dayIn(zone, ctx.now());
    const first = ctx.firstDay ?? today;
    const items: Item[] = [];
    for (const field of ["timeZone", "currency"] as const) {
      const to = seen[field];
      if (!to || to === stored[field]) continue;
      const from =
        field === "currency" ? first : latest(addDays(today, -(GA4_PERIOD_DAYS - 1)), first);
      const tables = field === "currency" ? REVENUE_TABLES : wanted(ctx, MONTH_TABLES);
      changes.push({
        field,
        from: stored[field],
        to,
        at: ctx.now().toISOString(),
        day: today,
        ...(field === "timeZone" && daily?.cursor
          ? { since: dayIn(stored.timeZone, daily.cursor) }
          : {}),
        reread: from <= today ? [from, today] : null,
      });
      if (from <= today) items.push(...tableItems(tables, from, today));
    }
    if (!changes.length) return;
    const patch = {
      ...(seen.timeZone ? { timeZone: seen.timeZone } : {}),
      ...(seen.currency ? { currency: seen.currency } : {}),
      propertyChanges: [...propertyChanges(row.config), ...changes].slice(-20),
    };
    await tx
      .update(connectors)
      .set({ config: sql`${connectors.config} || ${JSON.stringify(patch)}::jsonb` })
      .where(eq(connectors.id, ctx.connectorId));
    // Added to a read again still waiting (the running one, when it is
    // running now), newest month first.
    items.sort((a, b) => b.from.localeCompare(a.from));
    const waiting = ctx.reread ?? (await loadPlan(ctx, REREAD_SCOPE, tx));
    if (waiting) waiting.items.push(...items);
    await savePlan(tx, ctx, REREAD_SCOPE, waiting ?? { items, index: 0 });
  });
  if (!changes.length) return;
  for (const c of changes) {
    ctx.config = { ...ctx.config, [c.field]: c.to };
    ctx.log(
      `GA4: the property's ${c.field === "timeZone" ? "time zone" : "currency"} changed from ${c.from} to ${c.to}; ${c.reread ? `days ${c.reread[0]} to ${c.reread[1]} are read again` : "nothing to read again"}`,
    );
  }
  ctx.stats.ga4.propertyChanged = changes.map((c) => `${c.field} ${c.from} → ${c.to}`);
}

/**
 * Days that were raw and are totals days again (a BigQuery table read again
 * became too big): their GA4 daily totals are read, with the days read
 * again after a property change (ga4-reread). Runs in the caller's transaction.
 */
export async function planTotalsDays(ctx: Ctx, tx: Tx, days: string[]) {
  const tables = wanted(ctx, [
    "daily",
    "pages",
    "landing",
    "sources",
    "geo",
    "tech",
    "events",
    "split",
  ]);
  const items: (Item | HourItem)[] = days.flatMap((day) => [
    ...tableItems(tables, day, day),
    ...hoursFor(ctx, day, day),
  ]);
  if (!items.length) return;
  const waiting = ctx.reread ?? (await loadPlan(ctx, REREAD_SCOPE, tx));
  if (waiting) waiting.items.push(...items);
  await savePlan(tx, ctx, REREAD_SCOPE, waiting ?? { items, index: 0 });
}

/** A time zone name this machine knows (GA4 gives IANA names). */
function validZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
