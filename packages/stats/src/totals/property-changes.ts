import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { connectorTimeZone } from "./question.ts";

interface PropertyChange {
  field?: string;
  from?: string;
  to?: string;
  day?: string;
  rereadDone?: boolean;
}

const changesOf = (config: Record<string, unknown>, field: string) =>
  (Array.isArray(config.propertyChanges) ? (config.propertyChanges as PropertyChange[]) : [])
    .filter((c) => c.field === field && c.from && c.to && c.day)
    .sort((a, b) => String(a.day).localeCompare(String(b.day)));

/**
 * The currency of a connector's stored revenue. While a change of the
 * property's currency is still read again (GA4: config.propertyChanges),
 * days not read again yet keep the old currency: the answer's currency is
 * null, with a note, until it is done.
 */
export function totalsCurrency(config: Record<string, unknown>): {
  currency: string | null;
  pending?: string[];
  notes: string[];
} {
  const current = typeof config.currency === "string" ? config.currency : null;
  const open = changesOf(config, "currency").filter((c) => !c.rereadDone);
  if (!open.length) return { currency: current, notes: [] };
  const list = [...new Set(open.flatMap((c) => [c.from as string, c.to as string]))];
  return {
    currency: null,
    pending: list,
    notes: [
      `The connector's currency changed (${open.map((c) => `${c.from} to ${c.to}, seen ${c.day}`).join("; ")}) and Pragnatics is still reading its stored days' revenue again: until that is done, some days' revenue is in ${list.join(" and ")}, so the currency is not given and revenue should not be added up.`,
    ],
  };
}

/**
 * The connector's time zone on a stored day: GA4 does not move older days, so
 * a day before a time zone change (config.propertyChanges) is a day in the
 * zone before it.
 */
export function connectorZoneOn(connector: AnalyticsConnectorRow): (day: string) => string {
  const current = connectorTimeZone(connector);
  const changes = changesOf(connector.config, "timeZone");
  if (!changes.length) return () => current;
  return (day) => {
    let zone = changes[0]?.from as string;
    for (const c of changes) if (day >= String(c.day)) zone = c.to as string;
    return zone;
  };
}

/**
 * Notes for days before a change of the connector's time zone: GA4 does not
 * move older days, so stored days before the change are days in the old zone.
 */
export function zoneChangeNotes(config: Record<string, unknown>, start: string) {
  return changesOf(config, "timeZone")
    .filter((c) => start < String(c.day))
    .map(
      (c) =>
        `The connector's time zone changed from ${c.from} to ${c.to} (seen ${c.day}). Stored days before ${c.day} are ${c.from} days and days from ${c.day} on are ${c.to} days (GA4 does not move older days), so days around the change can look short or long; their hours are converted with ${c.to}.`,
    );
}
