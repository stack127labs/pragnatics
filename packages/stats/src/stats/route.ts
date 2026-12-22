// Picks the connector a question reads and which path answers it: raw days, totals days, or both.

import type { CopyProfile } from "@pragnatics/analytics";
import { analyticsConnector, schema } from "@pragnatics/db";
import { eq } from "drizzle-orm";
import { type Split, splitRange } from "../mixed.ts";
import { addDays, compareRange, today, type WeekStart } from "../range.ts";
import {
  connectorTimeZone,
  connectorZoneOn,
  resolveTotals,
  retentionKeptFrom,
  type Totals,
} from "../totals.ts";
import type { StatsQuery, StatsStores } from "./question.ts";

export interface Picked {
  tz: string;
  /** The project's own time zone (`tz` is another one in a chart drawn in GA4's days), for notes. */
  projectTz: string;
  weekStart: WeekStart;
  connector: Awaited<ReturnType<typeof analyticsConnector>>;
  profile: CopyProfile;
}

/**
 * The project's time zone, the website analytics connector a question reads,
 * and what its counting copy holds.
 */
export async function pick(s: StatsStores, q: StatsQuery): Promise<Picked> {
  const cacheKey = `${q.projectId}:${q.connector ?? ""}:${q.timeZone ?? ""}`;
  const cached = s.sharedPicked?.get(cacheKey) as Promise<Picked> | undefined;
  if (cached) return cached;
  const load: Promise<Picked> = (async () => {
    const [[project], connector] = await Promise.all([
      s.db
        .select({ tz: schema.projects.timeZone, weekStart: schema.projects.weekStart })
        .from(schema.projects)
        .where(eq(schema.projects.id, q.projectId)),
      analyticsConnector(s.db, q.projectId, q.connector),
    ]);
    if (!project) throw new Error(`No project with ID ${q.projectId}`);
    return {
      tz: q.timeZone ?? project.tz,
      projectTz: project.tz,
      weekStart: project.weekStart as WeekStart,
      connector,
      profile: await s.analytics.profile(connector.id),
    };
  })();
  s.sharedPicked?.set(cacheKey, load);
  return load;
}

/**
 * Whether a question reads raw days (one row per pageview), totals days (one
 * row per day), or both (mixed.ts). A day is one or the other for a connector,
 * never both, decided per day (mixed.ts, splitRange).
 */
export function daysOf(
  profile: CopyProfile,
  q: StatsQuery,
  tz: string,
  connectorTz = tz,
  /** The connector's time zone on a day (connectorZoneOn: a day before a zone change keeps the old one). */
  zoneOn: (day: string) => string = () => connectorTz,
  weekStart?: WeekStart,
): "raw" | "totals" | "mixed" {
  if (q.bounds) return "raw";
  if (q.totalsBounds || q.totalsWhole) return "totals";
  const { parts } = splitRange(profile, q, tz, connectorTz, zoneOn, weekStart);
  return parts.length > 1 ? "mixed" : (parts[0]?.days ?? "raw");
}

/** A totals layer with no days stored. */
const noTotals = (day: string): NonNullable<CopyProfile["totals"]> => ({
  from: day,
  to: day,
  firstData: null,
  spans: [],
  numbers: [],
  kinds: {},
  periodKinds: [],
});

export type Route =
  | { days: "raw"; split?: Split }
  | { days: "totals"; totals: Totals; split: Split }
  | { days: "mixed"; split: Split };

/** Which path answers a question: raw rows, totals rows (totals.ts), or both (mixed.ts). */
export function route(q: StatsQuery, picked: Picked): Route {
  const { profile, connector, tz, weekStart } = picked;
  if (q.bounds) return { days: "raw" };
  // A totals part of a mixed range is answered by totals days only: split
  // again, its edges would read raw hours the part next to it already reads.
  if (q.totalsBounds || q.totalsWhole) {
    const totals = resolveTotals(
      q,
      connector,
      tz,
      profile.totals ?? noTotals(today(tz, q.now)),
      weekStart,
      retentionKeptFrom(profile, connector),
      picked.projectTz,
    );
    return {
      days: "totals",
      totals,
      split: { range: totals.range, parts: [{ days: "totals", ...totals.range }] },
    };
  }
  const split = splitRange(
    profile,
    q,
    tz,
    connectorTimeZone(connector),
    connectorZoneOn(connector),
    weekStart,
  );
  if (split.parts.length > 1) return { days: "mixed", split };
  if (split.parts[0]?.days === "totals")
    return {
      days: "totals",
      // A connector whose export copy began before any totals were stored: its
      // days not copied yet answer empty, never from their partial raw rows.
      totals: resolveTotals(
        q,
        connector,
        tz,
        profile.totals ?? noTotals(split.range.start),
        weekStart,
        retentionKeptFrom(profile, connector),
        picked.projectTz,
      ),
      split,
    };
  return { days: "raw", split };
}

/**
 * A compared period whose days are of another kind than the asked range's
 * (or a mixed range on either side) is answered on its own and joined
 * (mixed.ts, join*). Returns its question, or null when one path answers both.
 */
export function separateCompare(q: StatsQuery, picked: Picked, way: Route): StatsQuery | null {
  if ((q.compare ?? "none") === "none" || q.bounds || q.totalsBounds || q.totalsWhole) return null;
  const range = way.days === "totals" ? way.totals.range : way.split?.range;
  const preset = way.split?.preset;
  if (!range) return null;
  const prev = compareRange(range, q.compare ?? "none", preset);
  if (!prev) return null;
  const before: StatsQuery = {
    ...q,
    range: { from: prev.start, to: addDays(prev.end, -1) },
    compare: "none",
  };
  const other = route(before, picked);
  return way.days === "mixed" || other.days !== way.days ? before : null;
}
