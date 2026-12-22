// Row limits, and the connectors retention works on: the months each keeps, its time zone, its first raw day and how far its import got.

import { addDays, addMonths, today } from "@pragnatics/core/range";
import { ANALYTICS_TYPES, type createDb } from "@pragnatics/db";
import { sql } from "drizzle-orm";
import { ga4ZoneOn, ga4ZonesOn } from "../ga4-zones.ts";

export type Conn = Pick<ReturnType<typeof createDb>, "db">;
export type Db = Conn["db"];
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Exec = Pick<Db, "execute">;

/** Rows removed per transaction: small enough to keep locks short on a busy site. */
export const RETENTION_BATCH = 5000;
/** Pages (and entry pages) kept one by one per saved day; the rest is one (other) row. */
export const PAGE_DAY_ROWS = 1000;
/** Page split combinations kept per saved day; the rest is kept as (other) pages. */
export const SPLIT_DAY_ROWS = 5000;
/** Pages (and entry pages) whose week visitors are kept, per week. */
export const WEEK_PAGE_ROWS = 5000;
/** The row limits in use (tests make them small). */
export const RETENTION_CAPS = {
  pageDay: PAGE_DAY_ROWS,
  splitDay: SPLIT_DAY_ROWS,
  weekPages: WEEK_PAGE_ROWS,
};
/** The longest one step may take (its statement timeout), within the run's time. */
export const STEP_LIMIT_MS = 30_000;
/** The smallest steps: page steps of a month in 4^3 = 64 parts. */
export const MAX_SPLIT = 3;
/** The value of a day's row that holds the pages not kept one by one. */
export const OTHER = "(other)";

/** The first day kept: the 1st of the month `months` back from now's month, in a time zone. */
export function retentionCutDay(months: number, now: Date, tz = "UTC"): string {
  return addMonths(`${today(tz, now).slice(0, 7)}-01`, -months);
}

/** The first instant kept, in UTC days (a UTC connector's cut). */
export function retentionCut(months: number, now: Date): Date {
  return new Date(`${retentionCutDay(months, now)}T00:00:00Z`);
}

/**
 * The first raw instant a connector keeps, or null when retention removed
 * nothing: imports, checks and repairs never bring rows before it back.
 */
export async function rawFloor(
  db: Exec,
  connectorId: string,
): Promise<{ day: string; at: Date } | null> {
  const [row] = await db.execute<{
    day: string | null;
    tz: string;
    config: Record<string, unknown>;
  }>(sql`
    select raw_kept_from::text as day, coalesce(nullif(config ->> 'timeZone', ''), 'UTC') as tz,
      config
    from connectors where id = ${connectorId}`);
  if (!row?.day) return null;
  // A GA4 day before a change of the property's time zone is a day in the
  // zone before it (ga4-zones.ts): the day starts there.
  const tz = ga4ZoneOn(row.config ?? {}, row.day, row.tz);
  const [at] = await db.execute<{ at: string }>(
    sql`select (${row.day}::timestamp at time zone ${tz})::text as at`,
  );
  return at ? { day: row.day, at: new Date(at.at) } : null;
}

/** A website analytics connector, as retention reads it. */
export const CONNECTOR_COLUMNS = sql.raw(
  "c.id, c.name, c.type, c.config, c.salt_period, c.raw_kept_from::text as raw_kept_from",
);
export type ConnectorRow = {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  salt_period: string | null;
  raw_kept_from: string | null;
};

/** Each website analytics connector with a limit, and the months it keeps. */
export async function retentionLimits(db: Db) {
  return db.execute<ConnectorRow & { months: number }>(sql`
    select ${CONNECTOR_COLUMNS}, max(p.raw_keep_months)::int as months
    from connectors c
    join project_connectors pc on pc.connector_id = c.id
    join projects p on p.id = pc.project_id
    where c.type in (${sql.join(
      ANALYTICS_TYPES.map((t) => sql`${t}`),
      sql`, `,
    )})
    group by c.id, c.name
    having bool_and(p.raw_keep_months is not null)
    order by c.name, c.id`);
}

export type Limit = ConnectorRow;

/**
 * The months a connector keeps now (null: it keeps every raw row: no
 * project, or a project that keeps everything), read under row locks that
 * hold it until the transaction ends: the connector's row (`lock`; a link
 * takes it "for no key update" in linkConnector, and a new link's foreign
 * key check "for key share", which "update" also stops) and each linked
 * project's row "for share" (a change of a project's setting takes it "for
 * update"). So a link or a change of the setting made after this waits for
 * the step, and one made before it is seen here.
 */
export async function monthsNow(tx: Exec, connectorId: string, lock: "update" | "share") {
  await tx.execute(
    sql`select 1 from connectors where id = ${connectorId} ${lock === "update" ? sql`for update` : sql`for share`}`,
  );
  await tx.execute(sql`
    select p.id from projects p join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${connectorId} for share of p`);
  const [row] = await tx.execute<{ months: number | null }>(sql`
    select case when count(*) > 0 and bool_and(p.raw_keep_months is not null)
      then max(p.raw_keep_months)::int end as months
    from projects p join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${connectorId}`);
  return row?.months ?? null;
}

/** Whether a connector still keeps `months` months such that `day` is before its cut (null: keeps everything). */
export type StillDue = (months: number | null, day: string) => boolean;

export interface RetentionResult {
  id: string;
  name: string;
  /** Months saved as totals days in this run (`YYYY-MM`). */
  saved: string[];
  /** Rows removed in this run, per table. */
  removed: { pageviews: number; events: number; visits: number };
  /** Work is left for the next run (out of time, or the connector's sync was running). */
  more: boolean;
  /** Saving is paused (a step too large to save in time), in words with how to go on. */
  paused?: string;
}

/** The first month with raw rows (the connector's days), or null with none. */
export async function firstRawMonth(db: Db, connectorId: string, tz: string) {
  const [row] = await db.execute<{ d: string | null }>(sql`
    select (least(
      (select min(viewed_at) from pageviews where connector_id = ${connectorId}),
      (select min(occurred_at) from events where connector_id = ${connectorId})
    ) at time zone ${tz})::date::text as d`);
  return row?.d ? `${row.d.slice(0, 7)}-01` : null;
}

/**
 * The first day (the connector's) the import has not finished: its data
 * cursor's day. Pragnatics' own script has no cursor (its rows arrive as they
 * happen): its newest stored day. Null when nothing was imported.
 */
export async function importedUntil(db: Db, c: Pick<Limit, "id" | "type">, tz: string) {
  const [row] = await db.execute<{ d: string | null }>(
    c.type === "pragnatics"
      ? sql`select (greatest(
          (select max(viewed_at) from pageviews where connector_id = ${c.id}),
          (select max(occurred_at) from events where connector_id = ${c.id})
        ) at time zone ${tz})::date::text as d`
      : sql`select (cursor at time zone ${tz})::date::text as d from sync_state
          where connector_id = ${c.id} and stream = 'data'`,
  );
  return row?.d ?? null;
}

/**
 * Whether the import has finished a month and every week that overlaps it
 * (a week can run up to 6 days into the next month; `weeks` false for a
 * connector that keeps its own week visitors), so its saved numbers are whole.
 */
export const monthImported = (month: string, until: string | null, weeks = true) =>
  until !== null && addDays(addMonths(month, 1), weeks ? 6 : 0) <= until;

/**
 * The one time zone every day of a GA4 export's month is in (ga4-zones.ts:
 * days before a change of the property's time zone are in the zone before
 * it), or null when its days are not all surely in one zone.
 */
export function propertyZone(
  config: Record<string, unknown>,
  month: string,
  current: string,
): string | null {
  const zone = ga4ZoneOn(config, month, current);
  for (let day = month; day < addMonths(month, 1); day = addDays(day, 1)) {
    const zones = ga4ZonesOn(config, day, current);
    if (zones.length !== 1 || zones[0] !== zone) return null;
  }
  return zone;
}

/**
 * The time zone a connector's days are saved in: its own, else (before its
 * first saved day) its projects' when they all have the same, else UTC.
 */
export async function zoneOf(db: Exec, c: Pick<Limit, "id" | "config" | "raw_kept_from">) {
  if (typeof c.config.timeZone === "string" && c.config.timeZone) return c.config.timeZone;
  if (c.raw_kept_from) return "UTC";
  const zones = await db.execute<{ tz: string }>(sql`
    select distinct p.time_zone as tz from projects p
    join project_connectors pc on pc.project_id = p.id
    where pc.connector_id = ${c.id}`);
  return zones.length === 1 ? (zones[0]?.tz ?? "UTC") : "UTC";
}
