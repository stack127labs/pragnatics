// Time ranges live in @pragnatics/core (packages/core/src/range.ts), so the sync
// can work out the same preset ranges as the stats layer (GA4's own range
// visitors are asked ahead for them).
export * from "@pragnatics/core/range";

import { isWeekStart, type WeekStart } from "@pragnatics/core/range";
import type { Database } from "@pragnatics/db";
import { sql } from "drizzle-orm";

/** The day a project's weeks start on (Monday when it has none or is gone). */
export async function projectWeekStartOf(
  db: Pick<Database, "execute">,
  projectId: string,
): Promise<WeekStart> {
  const [row] = await db.execute<{ week: number }>(
    sql`select week_start as week from projects where id = ${projectId}`,
  );
  return isWeekStart(row?.week) ? row.week : 1;
}

const dayTextFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "2 Oct 2025", for notes people read. */
export const dayText = (day: string) => dayTextFmt.format(new Date(`${day}T12:00:00Z`));

/**
 * The one note, for every connector, when the compared period is wholly
 * before the connector's first day of data: unknown, not 0.
 */
export const noEarlierDataNote = (first: string) =>
  `No data before ${dayText(first)} to compare with.`;
