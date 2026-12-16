// A GA4 property's time zone on each day (config.propertyChanges, written by
// ga4.ts): GA4 does not move older days when the property's time zone
// changes, so a day before a change is a day in the zone before it. Shared by
// the BigQuery copy (ga4-bigquery.ts) and raw data retention (retention.ts),
// so a day saved as totals is the same day the copy wrote and the stats
// layer reads (packages/stats/src/totals.ts, connectorZoneOn).

import { addDays } from "@pragnatics/core/range";

interface ZoneChange {
  from: string;
  to: string;
  day: string;
  first: string;
}

const sortedChangesCache = new WeakMap<unknown[], { len: number; items: ZoneChange[] }>();

function zoneChanges(config: Record<string, unknown>): ZoneChange[] {
  const list = Array.isArray(config.propertyChanges) ? config.propertyChanges : null;
  if (!list || list.length === 0) return [];
  const cached = sortedChangesCache.get(list);
  if (cached && cached.len === list.length) return cached.items;
  const items: ZoneChange[] = [];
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
    items.push({ from: c.from, to: c.to, day: c.day, first });
  }
  items.sort((a, b) => a.day.localeCompare(b.day));
  sortedChangesCache.set(list, { len: list.length, items });
  return items;
}

/**
 * The property's time zone on a day. GA4 does not move older days when the
 * property's time zone changes: a day before a change (config.propertyChanges,
 * from the day it was seen) is a day in the zone before it. `current` is the
 * connector's time zone now.
 */
export function ga4ZoneOn(config: Record<string, unknown>, day: string, current: string): string {
  const changes = zoneChanges(config);
  if (!changes.length) return current;
  let zone = (changes[0] as ZoneChange).from;
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i] as ZoneChange;
    if (day >= c.day) zone = c.to;
  }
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
  const changes = zoneChanges(config);
  const primary = ga4ZoneOn(config, day, current);
  if (!changes.length) return [primary];
  const zones = new Set([primary]);
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i] as ZoneChange;
    if (day >= c.first && day <= c.day) zones.add(c.from).add(c.to);
  }
  return [...zones];
}
