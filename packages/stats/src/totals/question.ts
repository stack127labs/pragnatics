import type { CopyProfile } from "@pragnatics/analytics";
import type { AnalyticsConnectorRow } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import type { GroupsNeeded, PreviewGroup } from "../group-tables.ts";
import type { TotalsHours } from "../hours.ts";
import type { DateRange, WeekStart } from "../range.ts";
import type { Breakdown } from "./breakdowns.ts";

export const periodDates = (t: Pick<Totals, "range" | "prev">) => [
  t.range,
  ...(t.prev ? [t.prev] : []),
];

// ---------------------------------------------------------------------------
// The question: connector, days and the compared days
// ---------------------------------------------------------------------------

export interface Totals {
  projectId: string;
  connector: AnalyticsConnectorRow;
  /** The time zone the answer's days are counted in: the project's, or a chart's (compare-tool.ts, chartZone). */
  projectTz: string;
  /** The project's own time zone (notes say whose days `projectTz`'s are). */
  projectZone: string;
  /** The connector's time zone: every stored day is a day here. */
  tz: string;
  range: DateRange;
  prev: DateRange | null;
  /** Today in the connector's time zone. */
  day: string;
  /**
   * The day the project's weeks start on: presets and chart steps follow it.
   * Stored visitors are per ISO week (Monday to Sunday), so other weeks ask
   * the connector or give at least and at most.
   */
  weekStart: WeekStart;
  now: Date | undefined;
  profile: NonNullable<CopyProfile["totals"]>;
  stored: Breakdown[];
  /** Page groups for the counting copy, when a filter or breakdown uses them (GroupsNeeded). */
  groups: GroupsNeeded;
  /** An unsaved group counted instead of the project's groups. */
  preview?: PreviewGroup;
  /**
   * Raw data retention saved the days before this as totals days (the
   * connector's days); null for a connector whose totals days are its own (GA4).
   */
  keptFrom: string | null;
  /**
   * The connector has hours of its days (totals_hours): `range` and `prev`
   * are the project's days, and connector days are cut at the project's
   * midnight (hours.ts). Absent: days are the connector's own, as before.
   */
  hours?: TotalsHours;
  /** Resolved page keys matched by performance filters (`metric_pages` ExtraTable). */
  metricPages?: string[];
}

/**
 * The first raw day of a connector whose older days raw data retention saved
 * as totals days (its days), or null: a connector without an export whose
 * raw days start on a day (writer.ts, copiedDays).
 */
export const retentionKeptFrom = (profile: CopyProfile, connector: AnalyticsConnectorRow) =>
  connector.config.bigQuery ? null : (profile.raw.days?.[0]?.[0] ?? null);

/**
 * How a connector's totals days came to be, to open a refusal: the
 * connector's own, or saved by raw data retention (with the date).
 */
export const totalsDaysAre = (t: Pick<Totals, "keptFrom">) =>
  t.keptFrom
    ? `Raw data retention (project settings, Raw data) saved this connector's days before ${t.keptFrom} as daily totals and removed their single pageviews and events, so on those days`
    : "This connector's days are totals per day, so";

/** The connector's time zone: its days are days there. */
export const connectorTimeZone = (connector: AnalyticsConnectorRow) =>
  typeof connector.config.timeZone === "string" ? connector.config.timeZone : "UTC";

/** Rows in the asked days, or in either period when comparing. */
export const inDays = (t: Totals, col = "date") => {
  const c = sql.raw(col);
  const current = sql`(${c} >= ${t.range.start}::date and ${c} < ${t.range.end}::date)`;
  return t.prev
    ? sql`(${current} or (${c} >= ${t.prev.start}::date and ${c} < ${t.prev.end}::date))`
    : current;
};
/** 0 for the asked period, 1 for the compared one (always earlier). */
export const period = (t: Totals) =>
  t.prev ? sql`(case when date >= ${t.range.start}::date then 0 else 1 end)` : sql`0`;
