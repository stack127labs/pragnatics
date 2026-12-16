// What one connector's counting copy holds, so the stats layer can tell, without
// knowing the service, which days are raw (one row per pageview) and which are
// totals (one row per day), and which numbers and breakdowns exist. Written
// as profile.json after every refresh that changed a part; read by every
// question.

import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AnalyticsKind } from "@pragnatics/db";
import { acquirePooled, literal, releasePooled } from "./duck.ts";
import { liveFiles, TOTALS_NUMBERS } from "./layout.ts";

export type TotalsNumber = (typeof TOTALS_NUMBERS)[number];

export interface CopyProfile {
  /** Raw days: one row per pageview and event. UTC days of the first and last pageview file. */
  raw: {
    from: string | null;
    to: string | null;
    /** Earliest non-bot pageview or event instant (ISO 8601), or null when none exist. */
    firstRawAt?: string | null;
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

export interface ComputeProfileOptions {
  /** Prior profile when refreshing a subset of table kinds incrementally. */
  previous?: CopyProfile | null;
  /** Table kinds written in this refresh; untouched sections reuse `previous`. */
  touchedKinds?: Set<AnalyticsKind>;
}

const RAW_PROFILE_KINDS = new Set<AnalyticsKind>(["pageviews", "events"]);
const TOTALS_PROFILE_KINDS = new Set<AnalyticsKind>([
  "totals_days",
  "totals_breakdowns",
  "totals_period_visitors",
  "totals_day_state",
  "totals_hours",
]);

/** Earliest non-bot instant across sorted day files (scans only the earliest day file with a match). */
async function earliestNonBotAt(
  rows: (query: string) => Promise<Record<string, unknown>[]>,
  files: string[],
  col: "viewed_at" | "occurred_at",
): Promise<number | null> {
  if (!files.length) return null;
  const schemaRows = await rows(
    `select distinct name from parquet_schema([${literal(files[0] as string)}])
      where name in (${literal(col)}, 'is_bot')`,
  );
  const cols = new Set(schemaRows.map((r) => String(r.name)));
  if (!cols.has(col)) return null;
  const filter = cols.has("is_bot") ? "where not coalesce(is_bot, false)" : "";
  // Fast path: the earliest day file almost always contains a non-bot row.
  const [first] = await rows(
    `select epoch_ms(min(${col}))::double as t from ${read([files[0] as string])} ${filter}`,
  );
  if (first?.t != null) return Number(first.t);
  if (files.length === 1) return null;
  // Fallback when the first day only had bots (or older files lacked is_bot):
  const allSchema = await rows(
    `select file_name, name from parquet_schema([${files.map(literal).join(", ")}])
      where name = 'is_bot'`,
  );
  const withBot = new Set(allSchema.map((r) => String(r.file_name)));
  const parts: string[] = [];
  const has = files.filter((f) => withBot.has(f));
  const lacks = files.filter((f) => !withBot.has(f));
  if (has.length)
    parts.push(`select min(${col}) as t from ${read(has)} where not coalesce(is_bot, false)`);
  if (lacks.length) parts.push(`select min(${col}) as t from ${read(lacks)}`);
  if (!parts.length) return null;
  const [row] = await rows(
    `select epoch_ms(min(t))::double as t from (${parts.join(" union all ")})`,
  );
  return row?.t == null ? null : Number(row.t);
}

/**
 * Works out a copy's profile from its files, with the copied days of a connector
 * that copies raw days from an export (read from Postgres by the writer).
 */
export async function computeProfile(
  copyDir: string,
  rawDays?: [string, string][],
  /** The raw days are copied from an export (default: when rawDays are given). */
  fromExport = rawDays !== undefined,
  options: ComputeProfileOptions = {},
): Promise<CopyProfile> {
  const prev = options.previous ?? null;
  const touched = options.touchedKinds;
  const touchedList = touched ? [...touched] : null;
  const reuseRaw =
    Boolean(prev && touchedList && prev.raw.firstRawAt !== undefined) &&
    !touchedList?.some((k) => RAW_PROFILE_KINDS.has(k));
  const reuseTotals =
    Boolean(prev && touchedList) && !touchedList?.some((k) => TOTALS_PROFILE_KINDS.has(k));
  const onlyHoursTouched =
    !reuseTotals &&
    Boolean(prev?.totals && touchedList) &&
    Boolean(
      touchedList?.every(
        (k) => !TOTALS_PROFILE_KINDS.has(k) || k === "totals_hours" || k === "totals_day_state",
      ),
    );

  const [pvFiles, evFiles, totalsDays, breakdowns, periods, states, hourFiles] = await Promise.all([
    reuseRaw ? Promise.resolve([]) : parquet(copyDir, "pageviews"),
    reuseRaw ? Promise.resolve([]) : parquet(copyDir, "events"),
    reuseTotals ? Promise.resolve([]) : parquet(copyDir, "totals_days"),
    reuseTotals ? Promise.resolve([]) : parquet(copyDir, "totals_breakdowns"),
    reuseTotals || onlyHoursTouched
      ? Promise.resolve([])
      : parquet(copyDir, "totals_period_visitors"),
    reuseTotals ? Promise.resolve([]) : parquet(copyDir, "totals_day_state"),
    reuseTotals ? Promise.resolve([]) : parquet(copyDir, "totals_hours"),
  ]);

  const pooled = await acquirePooled({ withFunctions: false });
  let healthy = true;
  try {
    const db = pooled.db;
    const rows = async (query: string) =>
      (await db.runAndReadAll(query)).getRowObjectsJson() as Record<string, unknown>[];
    const present = (row: Record<string, unknown> | undefined) =>
      TOTALS_NUMBERS.filter((n) => Number(row?.[n] ?? 0) > 0);
    const counts = TOTALS_NUMBERS.map((n) => `count(${n}) as ${n}`).join(", ");

    let raw: CopyProfile["raw"];
    if (reuseRaw && prev) {
      raw = {
        ...prev.raw,
        revenue: prev.raw.revenue || fromExport,
        ...(rawDays ? { days: rawDays } : {}),
      };
      if (!rawDays) delete raw.days;
    } else {
      const days = [...new Set(pvFiles.map((f) => f.part))];
      const pvPaths = pvFiles.map((f) => f.path);
      const events = evFiles.map((f) => f.path);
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
      const [firstPv, firstEv] = await Promise.all([
        earliestNonBotAt(rows, pvPaths, "viewed_at"),
        earliestNonBotAt(rows, events, "occurred_at"),
      ]);
      const rawTimes = [firstPv, firstEv].filter((t): t is number => t !== null);
      const firstRawAt = rawTimes.length ? new Date(Math.min(...rawTimes)).toISOString() : null;
      raw = {
        from: days[0] ?? null,
        to: days.at(-1) ?? null,
        firstRawAt,
        keyEvents,
        // An export always carries revenue: no event with a value is 0, not unknown.
        revenue: revenue || fromExport,
        currencies,
        ...(rawDays ? { days: rawDays } : {}),
      };
    }

    let totals: CopyProfile["totals"] = null;
    if (reuseTotals && prev) {
      totals = prev.totals;
    } else {
      const totalsDayPaths = totalsDays.map((f) => f.path);
      const breakdownPaths = breakdowns.map((f) => f.path);
      const periodPaths = periods.map((f) => f.path);
      const statePaths = states.map((f) => f.path);
      const hourPaths = hourFiles.map((f) => f.path);
      if (totalsDayPaths.length) {
        const hours: Record<string, [string, string][]> = {};
        const busy = (where: string) => `(coalesce(visits, 0) > 0 or coalesce(pageviews, 0) > 0
          or coalesce(events, 0) > 0 or coalesce(key_events, 0) > 0)${where}`;
        const traffic = [
          `select distinct date, 'site' as kind from ${read(totalsDayPaths)} where ${busy("")}`,
          ...(breakdownPaths.length
            ? [`select distinct date, kind from ${read(breakdownPaths)} where ${busy("")}`]
            : []),
        ].join(" union ");
        const withRows = hourPaths.length
          ? `select distinct date, kind from ${read(hourPaths)}`
          : "select null::date as date, null::varchar as kind where false";
        if (statePaths.length)
          for (const r of await rows(
            `with done as (
              select distinct substr(kind, 7) as kind, start from ${read(statePaths)}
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

        if (onlyHoursTouched && prev?.totals) {
          const { hours: _oldHours, ...restTotals } = prev.totals;
          totals = {
            ...restTotals,
            ...(Object.keys(hours).length ? { hours } : {}),
          };
        } else {
          const [day] = await rows(
            `select min(date)::varchar as "from", max(date)::varchar as "to",
              min(date) filter (where visits > 0 or pageviews > 0)::varchar as first,
              max(date) filter (where visits > 0 or pageviews > 0)::varchar as last, ${counts}
            from ${read(totalsDayPaths)}`,
          );
          const kinds: Record<string, TotalsNumber[]> = {};
          if (breakdownPaths.length)
            for (const row of await rows(
              `select kind, ${counts} from ${read(breakdownPaths)} group by kind order by kind`,
            ))
              kinds[String(row.kind)] = present(row);
          const periodKinds = periodPaths.length
            ? (await rows(`select distinct kind from ${read(periodPaths)} order by kind`)).map(
                (r) => String(r.kind),
              )
            : [];
          const spans = (
            await rows(
              `select min(date)::varchar as a, max(date)::varchar as b from (
                select date, date - (row_number() over (order by date))::int as run
                from (select distinct date from ${read(totalsDayPaths)})) group by run order by 1`,
            )
          ).map((r) => [String(r.a), String(r.b)] as [string, string]);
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
      }
    }
    return { raw, totals };
  } catch (err) {
    healthy = false;
    throw err;
  } finally {
    releasePooled(pooled, healthy);
  }
}

/** Rewrites profile.json (to a temporary name first, so a reader never sees half of it). */
export async function writeProfile(
  copyDir: string,
  rawDays?: [string, string][],
  fromExport?: boolean,
  options?: ComputeProfileOptions,
) {
  const profile = await computeProfile(copyDir, rawDays, fromExport, options);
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
