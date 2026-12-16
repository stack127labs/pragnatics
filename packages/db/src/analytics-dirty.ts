// Marks parts of the counting copy (packages/analytics) as changed. Every
// write to pageviews, events, event properties, visits, visitors or the
// totals tables calls this in the same transaction, so the copy can never
// miss a change.

import { sql } from "drizzle-orm";
import type { Database } from "./client.ts";

type Tx = Pick<Database, "execute">;

export const ANALYTICS_KINDS = [
  "pageviews",
  "events",
  "event_properties",
  "visits",
  "visitors",
  "totals_days",
  "totals_breakdowns",
  "totals_period_visitors",
  "totals_day_state",
  "totals_hours",
] as const;
export type AnalyticsKind = (typeof ANALYTICS_KINDS)[number];

/** Visits and visitors are stored in blocks of this many IDs. */
export const ANALYTICS_BLOCK = 100_000;

/** The UTC day of a time, `YYYY-MM-DD`: the part for pageviews, events and properties. */
export const analyticsDay = (time: Date) => time.toISOString().slice(0, 10);

/** The month of a day, `YYYY-MM`: the part for the totals tables. */
export const analyticsMonth = (day: string) => day.slice(0, 7);

/** Every month from one day to another, `YYYY-MM`: the parts a totals write touches. */
export function analyticsMonths(from: string, to: string) {
  const out: string[] = [];
  let [y = 0, m = 1] = from.slice(0, 7).split("-").map(Number);
  const last = to.slice(0, 7);
  for (;;) {
    const month = `${y}-${String(m).padStart(2, "0")}`;
    if (month > last) break;
    out.push(month);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/** The block of an ID: the part for visits and visitors. */
export const analyticsBlock = (id: number) => String(Math.floor(id / ANALYTICS_BLOCK));

export async function markAnalytics(
  tx: Tx,
  connectorId: string,
  kind: AnalyticsKind,
  parts: Iterable<string>,
) {
  const unique = [...new Set(parts)];
  if (!unique.length) return;
  await tx.execute(sql`
    insert into analytics_dirty (connector_id, kind, part)
    select ${connectorId}::uuid, ${kind}, part from unnest(${`{${unique.join(",")}}`}::text[]) as part
    on conflict (connector_id, kind, part) do update set marked_at = now()`);
}

/** Marks multiple (kind, parts) sets for one connector in a single statement. */
export async function markAnalyticsMany(
  tx: Tx,
  connectorId: string,
  entries: readonly (readonly [AnalyticsKind, Iterable<string>])[],
) {
  const kinds: string[] = [];
  const parts: string[] = [];
  for (const [kind, raw] of entries) {
    const seen = new Set<string>();
    for (const part of raw) {
      if (seen.has(part)) continue;
      seen.add(part);
      kinds.push(kind);
      parts.push(part);
    }
  }
  if (!parts.length) return;
  await tx.execute(sql`
    insert into analytics_dirty (connector_id, kind, part)
    select ${connectorId}::uuid, kind, part
    from unnest(${`{${kinds.join(",")}}`}::text[], ${`{${parts.join(",")}}`}::text[]) as t(kind, part)
    on conflict (connector_id, kind, part) do update set marked_at = now()`);
}
