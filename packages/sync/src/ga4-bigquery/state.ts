// What the connector config keeps under `bigQuery`: copied days, days still filling or too big, and when checks and reads are due.

import type { BigQueryLink, Ga4KeyEvent } from "@pragnatics/connectors";
import { type Database, schema } from "@pragnatics/db";

export const { connectors, syncState, syncWindowWork, ga4ExportRows } = schema;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;
export type SyncRunStats = schema.SyncRunStats;

export const HOUR_MS = 3_600_000;
/** The link is checked, and new day tables looked for, this often. */
export const BIGQUERY_CHECK_MS = 6 * HOUR_MS;
/** With streaming export on, this often: intraday tables are read again at each check. */
export const BIGQUERY_INTRADAY_MS = HOUR_MS;
/**
 * An intraday table whose last full read billed this much or more (bytes
 * processed, before BigQuery's 10 MB minimum) is read again every
 * BIGQUERY_INTRADAY_BIG_MS instead of every check: each read again bills the
 * whole table again and rewrites its kept rows (ga4_export_rows).
 */
export const INTRADAY_BIG_BYTES = 100 * 1024 ** 2;
/** How often a big intraday table (INTRADAY_BIG_BYTES) is read again. */
export const BIGQUERY_INTRADAY_BIG_MS = 3 * HOUR_MS;
/**
 * A read again is due this much before its interval is over: a read starts
 * a little after its check, and the next check comes an interval after the
 * check, not the read.
 */
export const INTRADAY_SLACK_MS = 15 * 60_000;
/**
 * A day still filling whose daily table is not listed this long after the
 * day ended will not get one (Google's daily export failed, or a standard
 * property went over 1 million events that day): its intraday read is final
 * (settled) or the day becomes a totals day again (not settled).
 */
export const INTRADAY_GIVE_UP_MS = 48 * HOUR_MS;
/**
 * An intraday table read that starts this long after its day ended (property
 * time zone) is its last: Google streams rows within a few minutes, and the
 * daily table, read when it appears, brings what came later.
 */
export const INTRADAY_SETTLE_MS = HOUR_MS;
/** The last day tables read again once a day (Google changes them for up to 72 hours). */
export const BIGQUERY_FRESH_TABLES = 3;
export const REREAD_MS = 24 * HOUR_MS;
/**
 * Reads of this many newest day tables keep which raw rows they wrote
 * (ga4_export_rows), so a read again can remove rows Google took out. More
 * than BIGQUERY_FRESH_TABLES: newer tables not copied yet move the window.
 */
export const KEEP_TABLES = 7;
export const BIGQUERY_SCOPE = "ga4-bigquery";
/** After a failure other than a refused key, the copy waits this long before trying again. */
export const BIGQUERY_RETRY_MS = HOUR_MS;

/** A day table bigger than the connector's limit: not read, the day stays totals. */
export interface TooBigDay {
  day: string;
  /** The limit it was refused at, in GB: a higher limit reads it again. */
  limitGb: number;
  /** What BigQuery said the query needs, in GB, when it said. */
  neededGb?: number;
}

/** What the connector config keeps under `bigQuery`. */
export interface BigQueryState extends BigQueryLink {
  /** The property's key events, from the last check that could read them. */
  keyEvents?: Ga4KeyEvent[];
  /** Days copied whole from BigQuery (raw days), as runs of days in a row [first, last]. */
  rawDays?: [string, string][];
  /** When the last day tables were last read again. */
  rereadAt?: string;
  /** Day tables too big for the connector's limit on bytes billed (bigQueryMaxGb). */
  tooBig?: TooBigDay[];
  /** The copy failed (not a refused key): no BigQuery call before this time. */
  retryAt?: string;
  /** The last failure, in Pragnatics' words, until a copy goes through again. */
  lastError?: string;
  /**
   * Raw days whose rows are from the day's intraday table (streaming
   * export), still filling: they are in `rawDays` too, and the daily table
   * replaces them when Google writes it. Oldest first.
   */
  intradayDays?: string[];
  /**
   * Each intraday table read whole, when that read started, and what it
   * billed in bytes (days kept as totals because the read had fewer
   * pageviews than GA4's totals too).
   */
  intradayReads?: IntradayRead[];
}

/** An intraday table read whole. */
export interface IntradayRead {
  day: string;
  /** When the read's query started. */
  at: string;
  /** What the read billed (bytes processed); absent on reads kept before it was. */
  bytes?: number;
}

/** How often an intraday table is read again, from its last full read's size. */
export const intradayEvery = (read: IntradayRead | undefined) =>
  (read?.bytes ?? 0) >= INTRADAY_BIG_BYTES ? BIGQUERY_INTRADAY_BIG_MS : BIGQUERY_INTRADAY_MS;

/** The raw days still filling from intraday tables (streaming export). */
export function intradayDays(state: BigQueryState | null): string[] {
  return state?.intradayDays ?? [];
}

/** The people's note about raw days still filling from the streaming export, or null. */
export function intradayNote(state: BigQueryState | null): string | null {
  const days = intradayDays(state);
  if (!days.length) return null;
  return `${days.join(" and ")} ${days.length > 1 ? "are" : "is"} read from GA4's streaming export (intraday table${days.length > 1 ? "s" : ""}) and still filling in: the numbers grow at each hourly read, and GA4's daily table replaces them when Google writes it (usually the next afternoon, property time).`;
}

/** The people's note about too-big days, or null when there are none. */
export function tooBigNote(state: BigQueryState | null): string | null {
  const days = state?.tooBig ?? [];
  if (!days.length) return null;
  const list = days.map((d) => d.day);
  const needed = Math.max(0, ...days.map((d) => d.neededGb ?? 0));
  const shown =
    list.length > 5
      ? `${list.slice(0, 5).join(", ")} and ${list.length - 5} more`
      : list.join(", ");
  return `${list.length} BigQuery day table(s) are bigger than the limit of ${days[0]?.limitGb} GB a query may bill (${shown})${needed ? `; the biggest needs about ${needed} GB` : ""}. Those days are not read from BigQuery: GA4's daily totals answer for them (a day copied before has its raw rows removed and its totals read from GA4's reports again). Raise "BigQuery GB per day table" in the connector's settings to read them.`;
}

/** The stored state, or null when the connector was never checked. */
export function bigQueryState(config: Record<string, unknown>): BigQueryState | null {
  const state = config.bigQuery;
  return state && typeof state === "object" ? (state as BigQueryState) : null;
}

/** The copied (raw) days of a state, as runs of days in a row. */
export function copiedSpans(state: BigQueryState | null): [string, string][] {
  return state?.rawDays ?? [];
}

/** Whether a day is in the runs. */
export const inSpans = (spans: [string, string][], day: string) =>
  spans.some(([a, b]) => day >= a && day <= b);

/** Whether every day of [from, to] is in the runs. */
export const allInSpans = (spans: [string, string][], from: string, to: string) =>
  spans.some(([a, b]) => from >= a && to <= b);

/** The runs with one more day, merged with its neighbours. */
export function withSpanDay(spans: [string, string][], day: string): [string, string][] {
  if (inSpans(spans, day)) return spans;
  const out: [string, string][] = [];
  for (const run of [...spans, [day, day] as [string, string]].sort((x, y) =>
    x[0].localeCompare(y[0]),
  )) {
    const last = out.at(-1);
    if (last && addDays(last[1], 1) >= run[0]) {
      if (run[1] > last[1]) last[1] = run[1];
    } else out.push([run[0], run[1]]);
  }
  return out;
}

/** The runs without one day (a run it is inside is cut in two). */
export function withoutSpanDay(spans: [string, string][], day: string): [string, string][] {
  const out: [string, string][] = [];
  for (const [a, b] of spans) {
    if (day < a || day > b) {
      out.push([a, b]);
      continue;
    }
    if (a < day) out.push([a, addDays(day, -1)]);
    if (day < b) out.push([addDays(day, 1), b]);
  }
  return out;
}

/** Whether the copy waits after a failure. */
export function bigQueryWaiting(state: BigQueryState | null, now: Date) {
  const at = state?.retryAt ? Date.parse(state.retryAt) : Number.NaN;
  return Number.isFinite(at) && at > now.getTime();
}

/**
 * Whether the link check (and the look for new day tables) is due: every 6
 * hours, or every hour while the link is ready and the streaming export is on
 * (the intraday tables are read again at checks) or a day is still filling.
 */
export function bigQueryCheckDue(state: BigQueryState | null, now: Date) {
  if (bigQueryWaiting(state, now)) return false;
  const at = state?.checkedAt ? Date.parse(state.checkedAt) : Number.NaN;
  // Days still filling wait for their daily table: looked for hourly too.
  // Not while the link is not ready: those days went back to totals or
  // wait for INTRADAY_GIVE_UP_MS, which the 6-hourly check sees.
  const hourly = state?.status === "ready" && (state.streaming || intradayDays(state).length > 0);
  const every = hourly ? BIGQUERY_INTRADAY_MS : BIGQUERY_CHECK_MS;
  return !Number.isFinite(at) || now.getTime() - at >= every;
}

/** The limit on bytes billed per day table query, in bytes. */
export const limitBytes = (gb: number) => gb * 1024 ** 3;
export const asGb = (bytes: number) => Math.ceil((bytes / 1024 ** 3) * 10) / 10;

/** A too-big day that the current limit may now read (it is higher than the one it was refused at). */
export const tooBigFor = (state: BigQueryState | null, maxGb: number, day: string) =>
  (state?.tooBig ?? []).some((d) => d.day === day && d.limitGb >= maxGb);

export const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 24 * HOUR_MS).toISOString().slice(0, 10);

/** Whether a state ever kept an intraday read (else its intraday fields are left out). */
export const streamed = (state: BigQueryState | null) =>
  Boolean(state?.intradayDays || state?.intradayReads);

/** The kept intraday reads without one day, plus that day's new read when given. */
export function readsWith(
  state: BigQueryState | null,
  day: string,
  read?: Omit<IntradayRead, "day">,
) {
  const reads = (state?.intradayReads ?? []).filter((r) => r.day !== day);
  if (read) reads.push({ day, ...read });
  return reads.sort((a, b) => a.day.localeCompare(b.day));
}
