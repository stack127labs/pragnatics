// A property day as UTC times: its end, its sure hours, and the data cursor of the newest copied day.
import { sql } from "drizzle-orm";
import { addDays, type BigQueryState, intradayDays, type Tx } from "./state.ts";

/** The end of a property day as a UTC time (the `data` cursor: raw rows are complete before it). */
export async function dayEnd(tx: Tx, day: string, timeZone: string) {
  const [row] = await tx.execute<{ at: string }>(
    sql`select ((${addDays(day, 1)}::date)::timestamp at time zone ${timeZone}) as at`,
  );
  return new Date(row?.at ?? `${addDays(day, 1)}T00:00:00Z`);
}

/**
 * The `data` cursor for the newest copied day: its end, or, for a day still
 * filling from its intraday table, when its last read started (if earlier).
 */
export async function dataCursor(
  tx: Tx,
  state: BigQueryState | null,
  day: string,
  timeZone: string,
) {
  const end = await dayEnd(tx, day, timeZone);
  if (!intradayDays(state).includes(day)) return end;
  const at = Date.parse(state?.intradayReads?.find((r) => r.day === day)?.at ?? "");
  return Number.isFinite(at) && at < end.getTime() ? new Date(at) : end;
}

/** A property day as UTC times [start, end), in the time zone that applied to it. */
export interface DayRange {
  start: Date;
  end: Date;
}

/**
 * The hours that are surely the day's and no other day's: inside the day in
 * every zone it may have been in (ga4ZonesOn), and outside every
 * neighbouring day in every zone that day may have been in. Rows no read
 * kept are removed by these hours only, so a row of a neighbouring day (one
 * no read kept) is never taken for one of this day's. Around a time zone
 * change that is less than a whole day; null when no hour is left (then
 * nothing is removed by hours, and the caller leaves a note). Days two away
 * are checked too: zones 26 hours apart can reach them.
 */
export async function dayRange(
  tx: Tx,
  day: string,
  zonesOn: (day: string) => string[],
): Promise<DayRange | null> {
  const pairs = [-2, -1, 0, 1, 2].flatMap((n) => {
    const d = addDays(day, n);
    return zonesOn(d).map((z) => ({ d, z }));
  });
  const rows = await tx.execute<{ d: string; s: number; e: number }>(sql`
    select p.d,
      extract(epoch from ((p.d::date)::timestamp at time zone p.z)) * 1000 as s,
      extract(epoch from ((p.d::date + 1)::timestamp at time zone p.z)) * 1000 as e
    from jsonb_to_recordset(${JSON.stringify(pairs)}::jsonb) as p(d text, z text)`);
  let start = Number.NEGATIVE_INFINITY;
  let end = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    const s = Number(r.s);
    const e = Number(r.e);
    if (r.d === day) {
      start = Math.max(start, s);
      end = Math.min(end, e);
    } else if (r.d < day) start = Math.max(start, e);
    else end = Math.min(end, s);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start: new Date(start), end: new Date(end) };
}

/** The run's note for a day whose rows no read kept could not be told from a neighbour's. */
export const noSureHours = (day: string) =>
  `GA4 BigQuery: ${day}'s hours all overlap a neighbouring day's around a time zone change, so its rows copied before Pragnatics kept its reads were not removed by hour`;
