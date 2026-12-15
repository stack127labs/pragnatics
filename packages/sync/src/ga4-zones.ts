// A GA4 property's time zone on each day (config.propertyChanges, written by
// ga4.ts): GA4 does not move older days when the property's time zone
// changes, so a day before a change is a day in the zone before it. Shared by
// the BigQuery copy (ga4-bigquery.ts) and raw data retention (retention.ts),
// so a day saved as totals is the same day the copy wrote and the stats
// layer reads (packages/stats/src/totals.ts, connectorZoneOn).

import { addDays } from "@pragnatics/core/range";

/**
 * The property's time zone on a day. GA4 does not move older days when the
 * property's time zone changes: a day before a change (config.propertyChanges,
 * from the day it was seen) is a day in the zone before it. `current` is the
 * connector's time zone now.
 */
export function ga4ZoneOn(config: Record<string, unknown>, day: string, current: string): string {
  const list = Array.isArray(config.propertyChanges) ? config.propertyChanges : [];
  const changes = (list as { field?: string; from?: string; to?: string; day?: string }[])
    .filter((c) => c.field === "timeZone" && c.from && c.to && c.day)
    .sort((a, b) => (a.day as string).localeCompare(b.day as string));
  if (!changes.length) return current;
  let zone = changes[0]?.from as string;
  for (const c of changes) if (day >= (c.day as string)) zone = c.to as string;
  return zone;
}

/**
 * Every time zone a day may have been in: ga4ZoneOn's, and around a time
 * zone change both zones. A change is kept from the day Pragnatics saw it,
 * while GA4 made it at some moment before: after the last daily read before
 * it (`since`, the day that read finished) or, without one, that day or the
 * day before. On those days either zone may have applied (after a pause in
 * syncing, every day of the pause), and the day of the change itself starts
 * in one and ends in the other.
 */
export function ga4ZonesOn(config: Record<string, unknown>, day: string, current: string) {
  const zones = new Set([ga4ZoneOn(config, day, current)]);
  const list = Array.isArray(config.propertyChanges) ? config.propertyChanges : [];
  for (const c of list as {
    field?: string;
    from?: string;
    to?: string;
    day?: string;
    since?: string;
  }[]) {
    if (c.field !== "timeZone" || !c.from || !c.to || !c.day) continue;
    const dayBefore = addDays(c.day, -1);
    const first = c.since && c.since < dayBefore ? c.since : dayBefore;
    if (day >= first && day <= c.day) zones.add(c.from).add(c.to);
  }
  return [...zones];
}
