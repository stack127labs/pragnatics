// What one connector's counting copy holds, so the stats layer can tell, without
// knowing the service, which days are raw (one row per pageview) and which are
// totals (one row per day), and which numbers and breakdowns exist. Written
// as profile.json after every refresh that changed a part; read by every
// question.

import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connect, literal } from "./duck.ts";
import { liveFiles, TOTALS_NUMBERS } from "./layout.ts";

export type TotalsNumber = (typeof TOTALS_NUMBERS)[number];

export interface CopyProfile {
  /** Raw days: one row per pageview and event. UTC days of the first and last pageview file. */
  raw: {
    from: string | null;
    to: string | null;
    /** Some event says whether it is a key event (a service without key events leaves it null). */
    keyEvents: boolean;
    /**
     * The raw days have revenue: some event has revenue, or the raw days are
     * copied from an export (`days`), whose events always carry their value
     * (GA4's `event_value_in_usd`), so a day without one has revenue 0.
     */
    revenue: boolean;
    /** The currencies of the events' revenue (a service that does not say: none). */
    currencies?: string[];
    /**
     * For a connector whose raw days are copied from an export (GA4's BigQuery
     * export): the days copied whole, as committed on the connector config
     * (`bigQuery.rawDays`), runs of the service's days [first, last]. These
     * days are raw and every other day is totals, so the rows of a day whose
     * copy is not finished are never counted. For a connector whose oldest
     * months raw retention saved as totals days: one run from its first raw
     * day kept (`connectors.raw_kept_from`) to RAW_DAYS_OPEN. Absent for any
     * other connector: all its days are raw, or (no raw rows) all totals.
     */
    days?: [string, string][];
  };
  /** Totals days: one row per day, in the service's own days. Null when there are none. */
  totals: {
    from: string;
    to: string;
    /** The first day with any visit or pageview. */
    firstData: string | null;
    /** The last day with any visit or pageview. Older profiles lack it. */
    lastData?: string | null;
    /** The stored days as runs of days in a row, [first, last]. Older profiles lack it. */
    spans?: [string, string][];
    /** The numbers the day totals have (a number the service lacks is null on every day). */
    numbers: TotalsNumber[];
    /** The breakdown kinds stored, each with the numbers its rows have. */
    kinds: Record<string, TotalsNumber[]>;
    /** The kinds of exact week and month visitors stored (`site` for the whole site). */
    periodKinds: string[];
    /**
     * The days with hours (totals_hours), as
     * runs [first, last] per kind (`site` and breakdown kinds): days whose
     * hours of that kind are all stored. Absent: no day has hours.
     */
    hours?: Record<string, [string, string][]>;
  } | null;
}

/** The last day of an open run of raw days (every day from its first on). */
export const RAW_DAYS_OPEN = "9999-12-31";

/** The files readers use (liveFiles), by part. */
const parquet = async (copyDir: string, kind: string) =>
  liveFiles(await readdir(join(copyDir, kind)).catch(() => [] as string[])).map((f) => ({
    part: f.part,
    path: join(copyDir, kind, f.name),
  }));

const read = (files: string[]) => `read_parquet([${files.map(literal).join(", ")}])`;

/**
 * Works out a copy's profile from its files, with the copied days of a connector
 * that copies raw days from an export (read from Postgres by the writer).
 */
export async function computeProfile(
  copyDir: string,
  rawDays?: [string, string][],
  /** The raw days are copied from an export (default: when rawDays are given). */
  fromExport = rawDays !== undefined,
): Promise<CopyProfile> {
  const days = [...new Set((await parquet(copyDir, "pageviews")).map((f) => f.part))];
  const paths = async (kind: string) => (await parquet(copyDir, kind)).map((f) => f.path);
  const events = await paths("events");
  const totalsDays = await paths("totals_days");
  const breakdowns = await paths("totals_breakdowns");
  const periods = await paths("totals_period_visitors");
  const states = await paths("totals_day_state");
  const hourFiles = await paths("totals_hours");
  const db = await connect();
  try {
    const rows = async (query: string) =>
      (await db.runAndReadAll(query)).getRowObjectsJson() as Record<string, unknown>[];
    const present = (row: Record<string, unknown> | undefined) =>
      TOTALS_NUMBERS.filter((n) => Number(row?.[n] ?? 0) > 0);
    const counts = TOTALS_NUMBERS.map((n) => `count(${n}) as ${n}`).join(", ");
    let keyEvents = false;
    let revenue = false;
    let currencies: string[] = [];
    if (events.length) {
      const [row] = await rows(
        `select count(is_key_event) as k, count(revenue) as r from ${read(events)}`,
      );
      keyEvents = Number(row?.k ?? 0) > 0;
      revenue = Number(row?.r ?? 0) > 0;
      if (revenue)
        currencies = (
          await rows(
            `select distinct currency from ${read(events)}
            where revenue is not null and currency is not null order by 1`,
          )
        ).map((r) => String(r.currency));
    }
    let totals: CopyProfile["totals"] = null;
    if (totalsDays.length) {
      const [day] = await rows(
        `select min(date)::varchar as "from", max(date)::varchar as "to",
          min(date) filter (where visits > 0 or pageviews > 0)::varchar as first,
          max(date) filter (where visits > 0 or pageviews > 0)::varchar as last, ${counts}
        from ${read(totalsDays)}`,
      );
      const kinds: Record<string, TotalsNumber[]> = {};
      if (breakdowns.length)
        for (const row of await rows(
          `select kind, ${counts} from ${read(breakdowns)} group by kind order by kind`,
        ))
          kinds[String(row.kind)] = present(row);
      const periodKinds = periods.length
        ? (await rows(`select distinct kind from ${read(periods)} order by kind`)).map((r) =>
            String(r.kind),
          )
        : [];
      // Runs of days in a row: a day minus its rank is the same within a run.
      const spans = (
        await rows(
          `select min(date)::varchar as a, max(date)::varchar as b from (
            select date, date - (row_number() over (order by date))::int as run
            from (select distinct date from ${read(totalsDays)})) group by run order by 1`,
        )
      ).map((r) => [String(r.a), String(r.b)] as [string, string]);
      // Days with hours per kind, as runs (a day minus its rank, per kind).
      // A day read complete counts only when it has hour rows of the kind, or
      // no numbers of the kind that day: GA4 may answer an hourly read with
      // no rows for days its daily rows have (older days), and such a day cut
      // by hours would count 0 instead of its whole day.
      const hours: Record<string, [string, string][]> = {};
      const busy = (where: string) => `(coalesce(visits, 0) > 0 or coalesce(pageviews, 0) > 0
        or coalesce(events, 0) > 0 or coalesce(key_events, 0) > 0)${where}`;
      const traffic = [
        `select distinct date, 'site' as kind from ${read(totalsDays)} where ${busy("")}`,
        ...(breakdowns.length
          ? [`select distinct date, kind from ${read(breakdowns)} where ${busy("")}`]
          : []),
      ].join(" union ");
      const withRows = hourFiles.length
        ? `select distinct date, kind from ${read(hourFiles)}`
        : "select null::date as date, null::varchar as kind where false";
      if (states.length)
        for (const r of await rows(
          `with done as (
            select distinct substr(kind, 7) as kind, start from ${read(states)}
            where period = 'day' and kind like 'hours:%' and complete),
          kept as (
            select d.kind, d.start from done d
            where exists (select 1 from (${withRows}) h where h.date = d.start and h.kind = d.kind)
              or not exists (select 1 from (${traffic}) t where t.date = d.start and t.kind = d.kind))
          select kind, min(start)::varchar as a, max(start)::varchar as b from (
            select kind, start,
              start - (row_number() over (partition by kind order by start))::int as run
            from kept)
          group by kind, run order by kind, a`,
        )) {
          const list = hours[String(r.kind)] ?? [];
          list.push([String(r.a), String(r.b)]);
          hours[String(r.kind)] = list;
        }
      if (day?.from)
        totals = {
          from: String(day.from),
          to: String(day.to),
          firstData: day.first ? String(day.first) : null,
          lastData: day.last ? String(day.last) : null,
          spans,
          numbers: present(day),
          kinds,
          periodKinds,
          ...(Object.keys(hours).length ? { hours } : {}),
        };
    }
    return {
      raw: {
        from: days[0] ?? null,
        to: days.at(-1) ?? null,
        keyEvents,
        // An export always carries revenue: no event with a value is 0, not unknown.
        revenue: revenue || fromExport,
        currencies,
        ...(rawDays ? { days: rawDays } : {}),
      },
      totals,
    };
  } finally {
    db.closeSync();
  }
}

/** Rewrites profile.json (to a temporary name first, so a reader never sees half of it). */
export async function writeProfile(
  copyDir: string,
  rawDays?: [string, string][],
  fromExport?: boolean,
) {
  const profile = await computeProfile(copyDir, rawDays, fromExport);
  const file = join(copyDir, "profile.json");
  await writeFile(`${file}.tmp`, JSON.stringify(profile));
  await rename(`${file}.tmp`, file);
  return profile;
}

/** The saved profile, or one worked out now when none is saved yet. */
export async function readProfile(copyDir: string): Promise<CopyProfile> {
  const text = await readFile(join(copyDir, "profile.json"), "utf8").catch(() => null);
  if (text)
    try {
      return JSON.parse(text) as CopyProfile;
    } catch {
      // A broken file: work it out again.
    }
  return computeProfile(copyDir);
}
