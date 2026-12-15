// The sync history page's filters as they live in the address
// (?result=failed&time=7d&job=KEY&by=manual). Its own small file: the router
// reads it for validateSearch, so it stays in the first file the app loads.

export type SyncTrigger = "schedule" | "history-copy" | "manual";

export type ResultFilter = "failed" | "worked";
export type TimeFilter = "24h" | "7d" | "30d" | "custom";

/** The page's filters. A missing key is its default (all), so it stays out of the address. */
export interface SyncSearch {
  result?: ResultFilter;
  /** Missing: all time. */
  time?: TimeFilter;
  /** Custom only: days (YYYY-MM-DD) in the project's time zone, both included. */
  from?: string;
  to?: string;
  job?: string;
  by?: SyncTrigger;
}

const isDay = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};

const oneOf = <T extends string>(v: unknown, values: readonly T[]): T | undefined =>
  typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : undefined;

/**
 * The router's validateSearch: keeps only known, valid filters. The router
 * reads values as JSON, so a number-like job key comes as a number.
 */
export function parseSyncSearch(raw: Record<string, unknown>): SyncSearch {
  const out: SyncSearch = {};
  const result = oneOf(raw.result, ["failed", "worked"] as const);
  if (result) out.result = result;
  const time = oneOf(raw.time, ["24h", "7d", "30d", "custom"] as const);
  if (time) out.time = time;
  if (time === "custom") {
    if (isDay(raw.from)) out.from = raw.from;
    if (isDay(raw.to)) out.to = raw.to;
  }
  const job =
    typeof raw.job === "number" ? String(raw.job) : typeof raw.job === "string" ? raw.job : "";
  if (job.trim()) out.job = job;
  const by = oneOf(raw.by, ["schedule", "history-copy", "manual"] as const);
  if (by) out.by = by;
  return out;
}
