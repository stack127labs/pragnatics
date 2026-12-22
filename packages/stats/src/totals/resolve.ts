import type { CopyProfile } from "@pragnatics/analytics";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { filterGroupRefs } from "../group-tables.ts";
import { dayStart, projectWindow } from "../hours.ts";
import {
  compareRange,
  customRange,
  type DateRange,
  PRESETS,
  type Preset,
  presetRange,
  today,
  type WeekStart,
} from "../range.ts";
import type { StatsQuery } from "../stats.ts";
import { storedBreakdowns } from "./breakdowns.ts";
import { connectorZoneOn } from "./property-changes.ts";
import { connectorTimeZone, type Totals } from "./question.ts";

export function resolveTotals(
  q: StatsQuery,
  connector: AnalyticsConnectorRow,
  projectTz: string,
  profile: NonNullable<CopyProfile["totals"]>,
  weekStart: WeekStart = 1,
  keptFrom: string | null = null,
  /** The project's own time zone, when `projectTz` is a chart's other zone (StatsQuery timeZone). */
  projectZone = projectTz,
): Totals {
  const tz = connectorTimeZone(connector);
  const zoneOn = connectorZoneOn(connector);
  // With hours, the project's days: when the
  // connector's days are not the project's (its time zone differs), a part
  // of a mixed range reads its own instants, or the chart asks for hours.
  const hourly = (q as { step?: string }).step === "hour";
  // A totals part of a mixed range not cut by hours (mixed.ts, wholeDays)
  // counts as before hours existed.
  const hours =
    !keptFrom &&
    !(q.totalsWhole && !hourly) &&
    profile.hours?.site?.length &&
    (q.totalsBounds || hourly || zoneOn(today(projectTz, q.now)) !== projectTz || tz !== projectTz)
      ? profile.hours
      : null;
  const day = today(hours ? projectTz : tz, q.now);
  const input = q.range ?? "last_30_days";
  let range: DateRange;
  let preset: Preset | undefined;
  if (typeof input === "string") {
    if (!PRESETS.includes(input)) throw new Error(`Unknown time range: ${input}`);
    preset = input;
    range = presetRange(input, day, profile.firstData ?? undefined, weekStart);
  } else range = customRange(input.from, input.to);
  const prev = compareRange(range, q.compare ?? "none", preset);
  const at = (d: { day: string; tz: string }) => dayStart(d.day, d.tz);
  return {
    projectId: q.projectId,
    connector,
    projectTz,
    projectZone,
    tz,
    range,
    prev,
    ...(hours
      ? {
          hours: {
            ptz: projectTz,
            zoneOn,
            spans: hours,
            now: (q.now ?? new Date()).getTime(),
            ...(profile.spans ? { stored: profile.spans } : {}),
            ...(q.totalsBounds ? { bounded: true } : {}),
            // A part of a mixed range reads its own instants (mixed.ts).
            windows: q.totalsBounds
              ? [{ from: at(q.totalsBounds.start), to: at(q.totalsBounds.end) }]
              : [
                  projectWindow(range, projectTz),
                  ...(prev ? [projectWindow(prev, projectTz)] : []),
                ],
          },
        }
      : {}),
    day: today(tz, q.now),
    weekStart,
    now: q.now,
    profile,
    stored: storedBreakdowns(profile),
    groups: filterGroupRefs(q.filters ?? []),
    preview: q.previewGroup,
    keptFrom,
    ...(q.metricPages !== undefined ? { metricPages: q.metricPages } : {}),
  };
}
