// A connector's sync history (docs/api.md, "Sync history"): every run
// saved in sync_runs, newest first, with what it did in plain words. The
// words come from the run's stats only, never from the service: errors are
// already Pragnatics' own (engine.ts, describeError).

import { AD_TYPES, type Database, isAd, type schema } from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { SetupProblem } from "./setup.ts";

type SyncRunStats = schema.SyncRunStats;

/** One job a connector type runs, for the job filter. */
export interface SyncJob {
  key: string;
  label: string;
}

interface JobRule extends SyncJob {
  /** Whether a run's stats show this job ran (started) in it. */
  ran: (stats: SyncRunStats) => boolean;
  /** The same test in SQL, on `r.stats`. Keep the two the same. */
  where: SQL;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const has = (o: object | undefined, ...keys: string[]) =>
  !!o && keys.some((k) => (o as Record<string, unknown>)[k] !== undefined);

/**
 * The jobs of each connector type.
 * Umami has one regular job; its history copy is a trigger, not a job.
 */
const JOBS: Record<string, JobRule[]> = {
  gsc: [
    {
      key: "daily",
      label: "Daily",
      ran: (s) => has(s.gsc, "daily"),
      where: sql`r.stats -> 'gsc' ? 'daily'`,
    },
    {
      key: "history",
      label: "History",
      ran: (s) => has(s.gsc, "historyLeft", "historyFinished"),
      where: sql`r.stats -> 'gsc' ?| array['historyLeft', 'historyFinished']`,
    },
    {
      key: "weekly",
      label: "Weekly page checks",
      ran: (s) => has(s.gsc, "inspected", "inspectLeft", "weeklyFinished"),
      where: sql`r.stats -> 'gsc' ?| array['inspected', 'inspectLeft', 'weeklyFinished']`,
    },
  ],
  bing: [
    {
      key: "daily",
      label: "Daily",
      ran: (s) => has(s.bing, "daily"),
      where: sql`r.stats -> 'bing' ? 'daily'`,
    },
    {
      key: "weekly",
      label: "Weekly",
      ran: (s) => has(s.bing, "week"),
      where: sql`r.stats -> 'bing' ? 'week'`,
    },
  ],
  ga4: [
    {
      key: "daily",
      label: "Daily",
      ran: (s) => has(s.ga4, "daily"),
      where: sql`r.stats -> 'ga4' ? 'daily'`,
    },
    {
      key: "history",
      label: "History",
      ran: (s) => has(s.ga4, "historyLeft", "historyFinished"),
      where: sql`r.stats -> 'ga4' ?| array['historyLeft', 'historyFinished']`,
    },
    {
      // A copy: day tables copied or query jobs started. A check that found nothing new is not one.
      key: "bigquery",
      label: "BigQuery",
      ran: (s) => num(s.ga4?.bigQuery?.days) > 0 || num(s.ga4?.bigQuery?.jobs) > 0,
      where: sql`(coalesce(jsonb_typeof(r.stats #> '{ga4,bigQuery,days}') = 'number'
        and (r.stats #>> '{ga4,bigQuery,days}')::numeric > 0, false)
        or coalesce(jsonb_typeof(r.stats #> '{ga4,bigQuery,jobs}') = 'number'
        and (r.stats #>> '{ga4,bigQuery,jobs}')::numeric > 0, false))`,
    },
    {
      key: "periods",
      label: "Week and month users",
      ran: (s) => has(s.ga4, "periodsLeft", "periodsFinished"),
      where: sql`r.stats -> 'ga4' ?| array['periodsLeft', 'periodsFinished']`,
    },
  ],
  ...Object.fromEntries(
    AD_TYPES.map((type) => [
      type,
      [
        {
          key: "daily",
          label: "Daily",
          ran: (s: SyncRunStats) => has(s.ads, "daily"),
          where: sql`r.stats -> 'ads' ? 'daily'`,
        },
        {
          key: "history",
          label: "History",
          ran: (s: SyncRunStats) => has(s.ads, "historyLeft", "historyFinished"),
          where: sql`r.stats -> 'ads' ?| array['historyLeft', 'historyFinished']`,
        },
        {
          key: "reread",
          label: "New metrics",
          ran: (s: SyncRunStats) => has(s.ads, "rereadLeft", "rereadFinished"),
          where: sql`r.stats -> 'ads' ?| array['rereadLeft', 'rereadFinished']`,
        },
      ],
    ]),
  ),
  github: [
    {
      key: "daily",
      label: "Daily",
      ran: (s) => has(s.github, "daily"),
      where: sql`r.stats -> 'github' ? 'daily'`,
    },
    {
      key: "new",
      label: "New items",
      ran: (s) => s.github?.pass === "new",
      where: sql`r.stats #>> '{github,pass}' = 'new'`,
    },
    {
      key: "history",
      label: "History",
      ran: (s) => s.github?.pass === "history",
      where: sql`r.stats #>> '{github,pass}' = 'history'`,
    },
  ],
};

/** The jobs a connector type can run, for the filter (empty for Umami). */
export function syncJobs(type: string): SyncJob[] {
  return (JOBS[type] ?? []).map(({ key, label }) => ({ key, label }));
}

/** The jobs a run did, by their keys. */
export function runJobs(type: string, stats: SyncRunStats): string[] {
  return (JOBS[type] ?? []).filter((j) => j.ran(stats ?? {})).map((j) => j.key);
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const n = (v: number) => Math.round(v).toLocaleString("en-US");
const count = (v: number, one: string, many = `${one}s`) => `${n(v)} ${v === 1 ? one : many}`;
/** "a, b and c". */
const and = (parts: string[]) =>
  parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
/** "2026-11-20" → "Nov 20, 2026". */
function day(text: string | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text ?? "");
  if (!m) return null;
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}
/** An instant → "Nov 23, 2026, 07:22 UTC". */
function moment(text: string | undefined): string | null {
  const t = Date.parse(text ?? "");
  if (!Number.isFinite(t)) return null;
  const d = new Date(t).toISOString();
  return `${day(d)}, ${d.slice(11, 16)} UTC`;
}
const BIGQUERY_STATUS: Record<string, string> = {
  ready: "Ready",
  no_link: "Not linked",
  daily_off: "Daily export is off",
  no_access: "The key cannot read it",
  pending: "Waiting for Google's first day table",
  error: "The check failed",
};

/** One plain line about what a run did, from its stats; "" when there is nothing to say. */
export function runSummary(type: string, stats: SyncRunStats): string {
  const s = stats ?? {};
  const parts: string[] = [];
  switch (isAd(type) ? "ads" : type) {
    case "ads": {
      const a = s.ads;
      if (!a) break;
      if (num(a.days)) parts.push(`${count(num(a.rows), "row")} for ${count(num(a.days), "day")}`);
      if (a.historyFinished) parts.push("history copy finished");
      else if (num(a.historyLeft))
        parts.push(`history: pages of ${count(num(a.historyLeft), "day")} left`);
      if (num(a.cappedDays)) parts.push(`${count(num(a.cappedDays), "day")} at the page row limit`);
      if (num(a.incompleteDays))
        parts.push(
          `${count(num(a.incompleteDays), "day")} whose page list kept changing (kept as incomplete)`,
        );
      if (a.rereadFinished) parts.push("older days read again for new metrics");
      else if (num(a.rereadLeft))
        parts.push(`new metrics: ${count(num(a.rereadLeft), "older day")} left to read again`);
      if (!parts.length && a.daily !== undefined) parts.push("No new days");
      break;
    }
    case "umami": {
      if (!has(s, "pageviews", "visits", "events")) break;
      const copied = [
        num(s.pageviews) ? count(num(s.pageviews), "pageview") : "",
        num(s.visits) ? count(num(s.visits), "visit") : "",
        num(s.events) ? count(num(s.events), "event") : "",
      ].filter(Boolean);
      parts.push(copied.length ? `${and(copied)} copied` : "Nothing new to copy");
      break;
    }
    case "gsc": {
      const g = s.gsc;
      if (!g) break;
      if (num(g.days)) parts.push(`${count(num(g.rows), "row")} for ${count(num(g.days), "day")}`);
      if (g.historyFinished) parts.push("history copy finished");
      else if (num(g.historyLeft))
        parts.push(`${count(num(g.historyLeft), "day")} of history left`);
      if (has(g, "inspected", "inspectLeft", "weeklyFinished")) {
        const left = num(g.inspectLeft);
        parts.push(
          `${count(num(g.inspected), "page")} checked${left ? `, ${n(left)} left` : g.weeklyFinished ? ", all done" : ""}`,
        );
      }
      if (!parts.length && g.daily !== undefined) parts.push("No new days");
      break;
    }
    case "bing": {
      const b = s.bing;
      if (!b) break;
      parts.push(`${count(num(b.rows), "row")} written`);
      if (b.daily) parts.push("daily job done");
      if (b.week) {
        const done = num(b.weeklyDone);
        const left = num(b.weeklyLeft);
        parts.push(
          b.weeklyFinished
            ? `weekly read of top pages and search terms finished (${count(done, "check")})`
            : `weekly read of top pages and search terms: ${count(done, "check")} done${left ? `, ${n(left)} left for the next runs` : ""}`,
        );
      }
      break;
    }
    case "ga4": {
      const g = s.ga4;
      if (!g) break;
      if (num(g.rows)) parts.push(`${count(num(g.rows), "row")} written`);
      if (g.historyFinished) parts.push("history copy finished");
      else if (num(g.historyLeft))
        parts.push(`history: ${count(num(g.historyLeft), "table month")} left`);
      if (g.periodsFinished) parts.push("week and month users finished");
      else if (num(g.periodsLeft))
        parts.push(`week and month users: ${count(num(g.periodsLeft), "report")} left`);
      const bq = g.bigQuery;
      if (bq) {
        const days = num(bq.days);
        if (days)
          parts.push(
            `${count(days, "day")} from BigQuery: ${count(num(bq.pageviews), "pageview")}, ${count(num(bq.events), "event")}`,
          );
        else if (bq.status && bq.status !== "ready")
          parts.push(`BigQuery: ${BIGQUERY_STATUS[bq.status] ?? "not ready"}`);
        else if (!parts.length) parts.push("BigQuery checked: no new days");
        if (num(bq.tooBig))
          parts.push(
            `${count(num(bq.tooBig), "BigQuery day")} too big for the limit, kept as daily totals`,
          );
        if (typeof bq.error === "string" && bq.error)
          parts.push("BigQuery failed this time; GA4's reports went on");
      }
      if (!parts.length && g.daily !== undefined) parts.push("No new rows");
      break;
    }
    case "github": {
      const g = s.github;
      if (!g) break;
      parts.push(`${count(num(g.rows), "row")} written`);
      if (g.daily) parts.push("daily job done");
      if (g.pass) {
        const what = g.pass === "history" ? "history copy" : "new items";
        const left = g.listsLeft?.length ?? 0;
        parts.push(
          g.passFinished
            ? g.pass === "history"
              ? "history copy finished"
              : "new items read"
            : `${what}: ${count(num(g.pages), "page")} read${left ? `, ${count(left, "list")} left` : ""}`,
        );
      }
      break;
    }
  }
  const line = parts.join("; ");
  return line ? line[0]?.toUpperCase() + line.slice(1) : "";
}

export interface RunDetail {
  label: string;
  value: string;
}

/** A few useful plain facts from a run's stats, as text. */
export function runDetails(type: string, stats: SyncRunStats): RunDetail[] {
  const s = stats ?? {};
  const out: RunDetail[] = [];
  const add = (label: string, value: string | null | undefined) => {
    if (value) out.push({ label, value });
  };
  /** A number, shown when it is above zero. */
  const some = (label: string, v: unknown) => {
    if (num(v) > 0) add(label, n(num(v)));
  };
  switch (isAd(type) ? "ads" : type) {
    case "ads":
      some("Days read", s.ads?.days);
      some("Rows written", s.ads?.rows);
      some("Days of pages left to copy", s.ads?.historyLeft);
      some("Days at the page row limit", s.ads?.cappedDays);
      some(
        "Days whose page list kept changing (page revenue may be wrong or incomplete)",
        s.ads?.incompleteDays,
      );
      some("Older days left to read again for new metrics", s.ads?.rereadLeft);
      break;
    case "umami":
      some("Visitors", s.visitors);
      some("Days checked", s.checkedDays);
      some("Days that did not match", s.mismatchedDays);
      some("Days copied again", s.repairedDays);
      some("Event properties copied", s.properties);
      some("Events waiting for properties", s.pendingProperties);
      break;
    case "gsc":
      some("Days read", s.gsc?.days);
      some("Rows written", s.gsc?.rows);
      some("History days left", s.gsc?.historyLeft);
      some("Pages checked", s.gsc?.inspected);
      some("Pages left to check", s.gsc?.inspectLeft);
      break;
    case "bing":
      add("Bing week", day(s.bing?.week));
      some("Weekly items done", s.bing?.weeklyDone);
      some("Weekly items left", s.bing?.weeklyLeft);
      break;
    case "ga4": {
      const g = s.ga4 ?? {};
      some("Report pages", g.pages);
      some("GA4 tokens used", g.tokensUsed);
      if (g.tokensLeftToday !== undefined) add("GA4 tokens left today", n(num(g.tokensLeftToday)));
      some("GA4 server errors", g.serverErrors);
      some("History left (table months)", g.historyLeft);
      if (!g.historyFinished) add("Copied from", day(g.copiedFrom));
      some("Week and month reports left", g.periodsLeft);
      const bq = g.bigQuery;
      if (bq?.status) add("BigQuery link", BIGQUERY_STATUS[bq.status] ?? null);
      some("BigQuery days", bq?.days);
      some("BigQuery pageviews", bq?.pageviews);
      some("BigQuery events", bq?.events);
      some("BigQuery query jobs", bq?.jobs);
      if (num(bq?.bytes) > 0) add("BigQuery data read", `${n(num(bq?.bytes) / 1024 ** 2)} MB`);
      some("BigQuery rows skipped", bq?.skipped);
      some("BigQuery days too big for the limit", bq?.tooBig);
      some("BigQuery rows removed (no longer exported)", bq?.removed);
      if (typeof bq?.error === "string" && bq.error) add("BigQuery failure", bq.error);
      break;
    }
    case "github": {
      const g = s.github ?? {};
      some("List pages read", g.pages);
      if (g.listsLeft?.length) add("Lists left", g.listsLeft.join(", "));
      some("Calls not changed", g.notModified);
      if (typeof g.rateRemaining === "number") add("Calls left this hour", n(g.rateRemaining));
      // Pragnatics' own words (github.ts), never GitHub's.
      if (g.skipped?.length) add("Skipped", g.skipped.join("; "));
      break;
    }
  }
  some("Requests", s.requests);
  some("Rows set aside", s.rejected);
  add("Waiting until", moment(s.propertiesRetryAt));
  return out;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

export const RUN_RESULTS = ["failed", "worked"] as const;
export const RUN_TRIGGERS = ["schedule", "history-copy", "manual"] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];

export interface SyncRunFilters {
  result?: (typeof RUN_RESULTS)[number];
  from?: Date;
  to?: Date;
  job?: string;
  trigger?: RunTrigger;
  before?: { startedAt: string; id: number };
  limit: number;
}

export interface SyncRunItem {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  result: "worked" | "partial" | "failed" | "running";
  trigger: RunTrigger;
  jobs: string[];
  summary: string;
  details: RunDetail[];
  error: string | null;
}

export interface SyncRunsAnswer {
  runs: SyncRunItem[];
  next: string | null;
  jobs: SyncJob[];
  total: number;
}

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/i;
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

/**
 * Whether the cursor's time is a real one ("2026-11-27 16:20:38.427+00"): the
 * pattern alone lets month 99 or hour 25 through, which Postgres would refuse
 * with an error instead of the 400. The text itself is kept (microseconds).
 */
function realCursorTime(text: string): boolean {
  const m =
    /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?[+-](\d{2})(?::(\d{2}))?$/.exec(
      text,
    );
  if (!m) return false;
  const [y, mo, d, h, mi, sec, oh, om] = m.slice(1).map((v) => Number(v ?? 0));
  const day = new Date(Date.UTC(y ?? 0, (mo ?? 0) - 1, d ?? 0));
  return (
    day.getUTCFullYear() === y &&
    day.getUTCMonth() === (mo ?? 0) - 1 &&
    day.getUTCDate() === d &&
    (h ?? 99) < 24 &&
    (mi ?? 99) < 60 &&
    (sec ?? 99) < 60 &&
    (oh ?? 99) <= 15 &&
    (om ?? 99) < 60
  );
}

const encodeCursor = (startedAt: string, id: number) =>
  Buffer.from(JSON.stringify([startedAt, id])).toString("base64url");

function decodeCursor(text: string): { startedAt: string; id: number } {
  try {
    const v = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as unknown;
    if (
      Array.isArray(v) &&
      v.length === 2 &&
      typeof v[0] === "string" &&
      CURSOR_TIME.test(v[0]) &&
      realCursorTime(v[0]) &&
      Number.isSafeInteger(v[1]) &&
      v[1] > 0
    )
      return { startedAt: v[0], id: v[1] };
  } catch {}
  throw new SetupProblem(
    '"before" is not a cursor from this list. Send the "next" value as it came',
  );
}

/** Reads and checks the filters from a query string. Mistakes throw SetupProblem (400). */
export function syncRunFilters(type: string, q: URLSearchParams): SyncRunFilters {
  const get = (name: string) => {
    const v = q.get(name);
    return v === null || v === "" ? undefined : v;
  };
  const oneOf = <T extends string>(name: string, values: readonly T[]): T | undefined => {
    const v = get(name);
    if (v === undefined) return undefined;
    if (!(values as readonly string[]).includes(v))
      throw new SetupProblem(`Send "${name}" as one of ${values.join(", ")}`);
    return v as T;
  };
  const instant = (name: string) => {
    const v = get(name);
    if (v === undefined) return undefined;
    const t = Date.parse(v);
    if (!INSTANT.test(v) || !Number.isFinite(t))
      throw new SetupProblem(
        `Send "${name}" as a date and time with its time zone, like 2026-11-20T00:00:00Z`,
      );
    return new Date(t);
  };
  const filters: SyncRunFilters = {
    result: oneOf("result", RUN_RESULTS),
    trigger: oneOf("trigger", RUN_TRIGGERS),
    from: instant("from"),
    to: instant("to"),
    limit: 50,
  };
  if (filters.from && filters.to && filters.from >= filters.to)
    throw new SetupProblem('"from" must be before "to"');
  const job = get("job");
  if (job !== undefined) {
    const keys = syncJobs(type).map((j) => j.key);
    if (!keys.length)
      throw new SetupProblem("This connector has one regular job, so there is no job to filter by");
    if (!keys.includes(job)) throw new SetupProblem(`Send "job" as one of ${keys.join(", ")}`);
    filters.job = job;
  }
  const limit = get("limit");
  if (limit !== undefined) {
    if (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)
      throw new SetupProblem('Send "limit" as a whole number from 1 to 100');
    filters.limit = Number(limit);
  }
  const before = get("before");
  if (before !== undefined) filters.before = decodeCursor(before);
  return filters;
}

const trigger = (t: string): RunTrigger =>
  t === "schedule" || t === "history-copy" ? t : "manual";
const RESULT: Record<string, SyncRunItem["result"]> = {
  success: "worked",
  partial: "partial",
  failed: "failed",
  running: "running",
};

interface RunRow extends Record<string, unknown> {
  id: string | number;
  trigger: string;
  status: string;
  started_at: Date | string;
  /** started_at as Postgres text, exact to the microsecond, for the cursor. */
  started_text: string;
  finished_at: Date | string | null;
  stats: SyncRunStats | null;
  error: string | null;
}

const toIso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());

/**
 * One page of a connector's runs, newest first (started_at desc, id desc),
 * with the count of all runs that match the filters. The caller has checked
 * the connector is in the project.
 */
export async function listSyncRuns(
  db: Pick<Database, "execute">,
  connector: { id: string; type: string },
  filters: SyncRunFilters,
): Promise<SyncRunsAnswer> {
  const where: SQL[] = [sql`r.connector_id = ${connector.id}`];
  if (filters.result === "failed") where.push(sql`r.status = 'failed'`);
  if (filters.result === "worked") where.push(sql`r.status in ('success', 'partial')`);
  if (filters.from) where.push(sql`r.started_at >= ${filters.from.toISOString()}::timestamptz`);
  if (filters.to) where.push(sql`r.started_at < ${filters.to.toISOString()}::timestamptz`);
  if (filters.trigger === "manual") where.push(sql`r.trigger not in ('schedule', 'history-copy')`);
  else if (filters.trigger) where.push(sql`r.trigger = ${filters.trigger}`);
  if (filters.job) {
    const rule = JOBS[connector.type]?.find((j) => j.key === filters.job);
    if (rule) where.push(rule.where);
  }
  const matching = sql.join(where, sql` and `);
  const page = filters.before
    ? sql`${matching} and (r.started_at, r.id) < (${filters.before.startedAt}::timestamptz, ${filters.before.id})`
    : matching;
  const rows = await db.execute<RunRow>(sql`
    select r.id, r.trigger, r.status, r.started_at, r.started_at::text as started_text,
      r.finished_at, r.stats, r.error
    from sync_runs r
    where ${page}
    order by r.started_at desc, r.id desc
    limit ${filters.limit + 1}`);
  const [{ total } = { total: 0 }] = await db.execute<{ total: number }>(
    sql`select count(*)::int as total from sync_runs r where ${matching}`,
  );
  const list = [...rows];
  const more = list.length > filters.limit;
  const shown = list.slice(0, filters.limit);
  const last = shown.at(-1);
  return {
    runs: shown.map((r) => {
      const stats = r.stats ?? {};
      const startedAt = toIso(r.started_at) as string;
      const finishedAt = toIso(r.finished_at);
      return {
        id: String(r.id),
        startedAt,
        finishedAt,
        durationMs: finishedAt ? Date.parse(finishedAt) - Date.parse(startedAt) : null,
        result: RESULT[r.status] ?? "failed",
        trigger: trigger(r.trigger),
        jobs: runJobs(connector.type, stats),
        summary: runSummary(connector.type, stats),
        details: runDetails(connector.type, stats),
        error: r.error,
      };
    }),
    next: more && last ? encodeCursor(last.started_text, Number(last.id)) : null,
    jobs: syncJobs(connector.type),
    total: Number(total),
  };
}
