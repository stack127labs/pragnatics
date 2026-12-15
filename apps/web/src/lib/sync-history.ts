// A connector's sync history (/p/SLUG/settings/connectors/CONNECTOR_ID/syncs):
// the API's answer, its query, the filters kept in the address, and the small
// pure helpers the page uses (kept here so they can be tested without React).
//
//   GET …/connectors/CONNECTOR/syncs?result=&from=&to=&job=&trigger=&before=&limit=50
//
// Contract: docs/api.md, "Sync history".

import { infiniteQueryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";
import { connectorsPath } from "./connectors.ts";
import { LOCALE } from "./locale.ts";
import {
  parseSyncSearch,
  type ResultFilter,
  type SyncSearch,
  type SyncTrigger,
  type TimeFilter,
} from "./sync-search.ts";

export { parseSyncSearch, type ResultFilter, type SyncSearch, type SyncTrigger, type TimeFilter };

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

export type SyncResult = "worked" | "partial" | "failed" | "running";

export interface SyncRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  result: SyncResult;
  trigger: SyncTrigger;
  /** Job keys; their labels are in the answer's `jobs`. */
  jobs: string[];
  /** One line on what it did. */
  summary: string;
  details: { label: string; value: string }[];
  error: string | null;
}

export interface SyncHistory {
  /** Newest first. */
  runs: SyncRun[];
  /** The cursor for the next (older) page; null on the last. */
  next: string | null;
  /** The connector's jobs, to filter by; empty when it has one kind of sync. */
  jobs: { key: string; label: string }[];
  /** How many runs match the filters, over all pages. */
  total: number;
}

export const PAGE_SIZE = 50;

// ---------------------------------------------------------------------------
// The filters, in the address (?result=failed&time=7d&job=KEY&by=manual)
// ---------------------------------------------------------------------------

export const RESULTS: { value: ResultFilter | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "failed", label: "Failed" },
  { value: "worked", label: "Worked" },
];

export const TIMES: { value: TimeFilter | "all"; label: string }[] = [
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "all", label: "All" },
  { value: "custom", label: "Custom" },
];

export const TRIGGERS: { value: SyncTrigger | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "schedule", label: "Schedule" },
  { value: "history-copy", label: "History copy" },
  { value: "manual", label: "Manual" },
];

const HOURS: Record<Exclude<TimeFilter, "custom">, number> = { "24h": 24, "7d": 168, "30d": 720 };

/** Whether any filter is set (shows Clear filters). */
export const hasFilters = (s: SyncSearch) =>
  Boolean(s.result || s.time || s.from || s.to || s.job || s.by);

/** The message under the custom dates when From is after To; null otherwise. */
export function customError(s: SyncSearch): string | null {
  if (s.time !== "custom" || !s.from || !s.to) return null;
  return s.from > s.to ? "From must be on or before To." : null;
}

/** A change to the filters, with defaults dropped so they stay out of the address. */
export function withFilter(s: SyncSearch, change: Partial<Record<keyof SyncSearch, string>>) {
  const next: Record<string, string | undefined> = { ...s, ...change };
  for (const key of Object.keys(next)) if (!next[key] || next[key] === "all") delete next[key];
  if (next.time !== "custom") {
    delete next.from;
    delete next.to;
  }
  return parseSyncSearch(next);
}

// ---------------------------------------------------------------------------
// Days in a time zone
// ---------------------------------------------------------------------------

/** How far the zone's clock is ahead of UTC at this moment, in ms. */
function zoneOffset(timeZone: string, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(at));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return asUtc - Math.floor(at / 1000) * 1000;
}

/** The instant a day (YYYY-MM-DD) starts in a time zone, as ISO; `plus` days later. */
export function dayStart(day: string, timeZone: string, plus = 0): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d + plus);
  // Twice, so a day that starts near a clock change lands on the right side.
  let at = wall - zoneOffset(timeZone, wall);
  at = wall - zoneOffset(timeZone, at);
  // Where midnight is skipped by a clock change (America/Santiago in
  // September), that lands in the day before: the day starts at the first
  // moment that is in it. Where midnight comes twice, the first one.
  const target = new Date(wall).toISOString().slice(0, 10);
  const STEP = 15 * 60_000;
  for (let i = 0; i < 16 && today(timeZone, at) < target; i++) at += STEP;
  for (let i = 0; i < 16 && today(timeZone, at - STEP) === target; i++) at -= STEP;
  return new Date(at).toISOString();
}

/** Today (YYYY-MM-DD) in a time zone: the custom dates' latest day. */
export function today(timeZone: string, now = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(now));
}

// ---------------------------------------------------------------------------
// The query
// ---------------------------------------------------------------------------

/**
 * The API's query keys for these filters: `from` and `to` as instants (custom
 * days start in the project's time zone; To's whole day is included).
 * Null when the custom dates are the wrong way round.
 */
export function syncParams(
  s: SyncSearch,
  timeZone: string,
  now = Date.now(),
): Record<string, string> | null {
  if (customError(s)) return null;
  const params: Record<string, string> = {};
  if (s.result) params.result = s.result;
  if (s.time === "custom") {
    if (s.from) params.from = dayStart(s.from, timeZone);
    if (s.to) params.to = dayStart(s.to, timeZone, 1);
  } else if (s.time) {
    params.from = new Date(now - HOURS[s.time] * 3_600_000).toISOString();
  }
  if (s.job) params.job = s.job;
  if (s.by) params.trigger = s.by;
  return params;
}

export const syncsPath = (projectId: string, connectorId: string) =>
  `${connectorsPath(projectId)}/${encodeURIComponent(connectorId)}/syncs`;

/** The address of one page, `before` the cursor of the page above it. */
export function syncsUrl(
  projectId: string,
  connectorId: string,
  params: Record<string, string>,
  before: string | null,
): string {
  const query = new URLSearchParams(params);
  if (before) query.set("before", before);
  query.set("limit", String(PAGE_SIZE));
  return `${syncsPath(projectId, connectorId)}?${query}`;
}

/**
 * The history, 50 runs a page. The key holds the filters, not the instants,
 * so "Last 24 hours" means 24 hours before each fetch.
 */
export const syncHistoryQuery = (
  projectId: string,
  connectorId: string,
  search: SyncSearch,
  timeZone: string,
) =>
  infiniteQueryOptions({
    queryKey: ["connector-syncs", projectId, connectorId, search, timeZone],
    queryFn: ({ pageParam }) => {
      const params = syncParams(search, timeZone) ?? {};
      return api<SyncHistory>(syncsUrl(projectId, connectorId, params, pageParam));
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
    enabled: customError(search) === null,
  });

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export type SyncItem =
  | { kind: "run"; key: string; run: SyncRun }
  /** Two or more failed runs in a row with the same error, newest first. */
  | { kind: "failures"; key: string; error: string; runs: SyncRun[] };

/**
 * The list's rows: failed runs next to each other with the same error become
 * one row ("Failed 6 times · same error"). Only within the pages loaded; the
 * key is the newest run's, so a group keeps its key as older pages load.
 */
export function groupRuns(runs: SyncRun[]): SyncItem[] {
  const items: SyncItem[] = [];
  for (const run of runs) {
    const last = items.at(-1);
    const same = (r: SyncRun) => r.result === "failed" && r.error !== null && r.error === run.error;
    if (same(run) && last) {
      if (last.kind === "failures" && last.error === run.error) {
        last.runs.push(run);
        continue;
      }
      if (last.kind === "run" && same(last.run)) {
        items[items.length - 1] = {
          kind: "failures",
          key: last.key,
          error: run.error as string,
          runs: [last.run, run],
        };
        continue;
      }
    }
    items.push({ kind: "run", key: run.id, run });
  }
  return items;
}

export const RESULT_LABEL: Record<SyncResult, string> = {
  worked: "Worked",
  partial: "Part done",
  failed: "Failed",
  running: "Running",
};

export const TRIGGER_LABEL: Record<SyncTrigger, string> = {
  schedule: "Schedule",
  "history-copy": "History copy",
  manual: "Manual",
};

/** "45 s", "2 min 10 s", "1 h 5 min", "under 1 s". */
export function duration(ms: number): string {
  if (ms < 1000) return "under 1 s";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return m ? `${h} h ${m} min` : `${h} h`;
  if (m) return s ? `${m} min ${s} s` : `${m} min`;
  return `${s} s`;
}

/**
 * When a run started, in the project's time zone (the zone the Custom dates
 * use): "14:32" today, "26 Nov, 14:32", "3 Mar 2025, 09:10".
 */
export function runTime(iso: string, timeZone: string, now = Date.now()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(undefined, { timeZone, hour: "2-digit", minute: "2-digit" });
  const day = today(timeZone, at.getTime());
  const current = today(timeZone, now);
  if (day === current) return time;
  const date = at.toLocaleDateString(undefined, {
    timeZone,
    day: "numeric",
    month: "short",
    year: day.slice(0, 4) === current.slice(0, 4) ? undefined : "numeric",
  });
  return `${date}, ${time}`;
}

/** The tooltip: the full date and time in the project's time zone, with the zone. */
export const fullTime = (iso: string, timeZone: string) =>
  new Date(iso).toLocaleString(undefined, { timeZone, dateStyle: "full", timeStyle: "long" });

/** "Showing 1 sync", "Showing 1,234 syncs". */
export const showing = (total: number) =>
  `Showing ${total.toLocaleString(LOCALE)} ${total === 1 ? "sync" : "syncs"}`;
