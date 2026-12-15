// The connector page's Syncs row: how often a connector syncs and when the
// next regular sync is due, so "Synced 7 hours ago" doesn't look broken
// (docs/brand-and-design.md, the connector page).

import type { Connector } from "./api.ts";
import { connectorStatus } from "./connectors.ts";

export interface ScheduleLine {
  /** "Every 15 minutes · next in about 6 min", "Once a day · paused". */
  text: string;
  /** The exact local time of the next sync, for a tooltip; only when there is one. */
  title?: string;
}

const UNIT = { m: ["minute", "minutes"], h: ["hour", "hours"], d: ["day", "days"] } as const;

/** "15m" → "Every 15 minutes", "1d" → "Once a day", "6h" → "Every 6 hours". */
export function cadence(every: string): string {
  const match = /^(\d+)([mhd])$/.exec(every);
  if (!match) return `Every ${every}`;
  const count = Number(match[1]);
  const [one, many] = UNIT[match[2] as keyof typeof UNIT];
  return count === 1 ? `Once ${one === "hour" ? "an" : "a"} ${one}` : `Every ${count} ${many}`;
}

/** "in a few minutes", "in about 6 min", "in about 17 hours", "in about 2 days". */
export function nextIn(iso: string, now = Date.now()): string {
  const minutes = Math.round((new Date(iso).getTime() - now) / 60_000);
  if (minutes <= 1) return "in a few minutes";
  if (minutes < 60) return `in about ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours} ${hours === 1 ? "hour" : "hours"}`;
  return `in about ${Math.round(hours / 24)} days`;
}

const exactTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });

/**
 * The Syncs row; null when the API gave no schedule (an older answer). When
 * Status already says the connector is paused, syncing, on its first sync or
 * needs a new key, the row says only the cadence, so the two never disagree.
 */
export function syncSchedule(c: Connector, now = Date.now()): ScheduleLine | null {
  if (!c.schedule) return null;
  // GA4 asks for today's numbers every 15 minutes; `every` and `nextAt` are
  // its whole-day job's (schedule.ts, ga4Due).
  const every =
    c.type === "ga4" ? "Today every 15 minutes, whole days once a day" : cadence(c.schedule.every);
  const status = connectorStatus(c, now);
  const statusSaysIt =
    c.status === "paused" ||
    c.status === "syncing" ||
    status.tone === "busy" ||
    status.needsKey === true;
  const { nextAt } = c.schedule;
  if (statusSaysIt || !nextAt) return { text: every };
  return {
    text:
      c.type === "ga4"
        ? `${every} · next whole-day sync ${nextIn(nextAt, now)}`
        : `${every} · next ${nextIn(nextAt, now)}`,
    title: `Next ${c.type === "ga4" ? "whole-day sync" : "sync"} ${exactTime(nextAt)}`,
  };
}
