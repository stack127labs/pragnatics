// GitHub request query string, day filling, the text for sizes, durations, percentages and gains, and safe github.com links.

import { duration, fullNumber } from "../analytics.ts";
import { isoDay, shortDay } from "../crawl.ts";
import { addDays, spanLabel } from "../date-range.ts";
import { GITHUB_MAX_DAYS } from "../github-search.ts";
import type { SeriesPoint } from "../quick-glance.ts";
import type { GithubMeta } from "./types.ts";

// ---------------------------------------------------------------------------
// Query helpers & formatters
// ---------------------------------------------------------------------------

export interface GithubRequestParams {
  repo?: string;
  from?: string;
  to?: string;
  state?: "open" | "closed";
  kind?: "issue" | "pr";
  limit?: number;
  offset?: number;
}

/** Query string for `/api/projects/:id/github/:endpoint`. */
export function githubQueryString(params: GithubRequestParams): string {
  const sp = new URLSearchParams();
  if (params.repo) sp.set("repo", params.repo);
  if (params.from) sp.set("from", params.from);
  if (params.to) sp.set("to", params.to);
  if (params.state) sp.set("state", params.state);
  if (params.kind) sp.set("kind", params.kind);
  if (params.limit !== undefined) sp.set("limit", String(params.limit));
  if (params.offset !== undefined) sp.set("offset", String(params.offset));
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

/** Every UTC day from `from` through `to`, inclusive (capped at GITHUB_MAX_DAYS). */
export function allDays(from: string, to: string): string[] {
  if (from > to) return [];
  const out: string[] = [];
  for (let d = from; d <= to && out.length < GITHUB_MAX_DAYS; d = addDays(d, 1)) {
    out.push(d);
  }
  return out;
}

/**
 * Zero-fills a sparse daily event array across `[from, to]`.
 * Returns `[]` when there are no rows (so charts show a calm empty state rather
 * than a flat 0 line for an inactive or unsynced repo).
 */
export function fillEventSeries<T extends { day: string }>(
  rows: readonly T[],
  from: string,
  to: string,
  pick: (row: T) => number,
): SeriesPoint[] {
  if (!rows.length) return [];
  const byDay = new Map<string, number>();
  for (const r of rows) byDay.set(r.day, pick(r));
  return allDays(from, to).map((day) => ({
    time: day,
    value: byDay.get(day) ?? 0,
  }));
}

/** Formats bytes cleanly: "0 B", "820 B", "42.1 KB", "4.8 MB", "1.2 GB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const rounded =
    value >= 100 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, "");
  return `${rounded} ${units[unit]}`;
}

/** GitHub repo size (API stores KB) formatted for display, or null when missing. */
export function formatRepoSizeKb(kb: number | null | undefined): string | null {
  if (kb === null || kb === undefined || !Number.isFinite(kb)) return null;
  return formatBytes(kb * 1024);
}

/** Duration in seconds ("45s", "2m 14s", "1h 4m"), or null when missing. */
export function formatDuration(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0)
    return null;
  return duration(seconds);
}

/** Pass rate percentage ("94.2%", "100%"), or null when denominator <= 0. */
export function formatPercent(numerator: number, denominator: number): string | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const pct = (numerator / denominator) * 100;
  if (pct === 0) return "0%";
  if (pct >= 99.95) return "100%";
  return `${pct.toFixed(1)}%`;
}

/** Signed gained count ("+412", "0"). */
export function formatGained(n: number): string {
  if (n > 0) return `+${fullNumber(n)}`;
  if (n < 0) return `−${fullNumber(-n)}`;
  return "0";
}

/** Period caption for GitHub pages ("15 Sep – 14 Dec 2026 · UTC days"). */
export function githubPeriodLabel(from: string, to: string): string {
  return `${spanLabel(from, to)} · UTC days`;
}

export const hasAnySync = (meta: GithubMeta | undefined) =>
  Boolean(meta?.repos.some((r) => r.lastSyncAt !== null));

const SAFE_GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SAFE_GITHUB_REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Safe `https://github.com/<login>` URL for a valid GitHub login, else undefined. */
export function githubUserUrl(login: string | null | undefined): string | undefined {
  if (!login || !SAFE_GITHUB_LOGIN.test(login)) return undefined;
  return `https://github.com/${encodeURIComponent(login)}`;
}

/** Safe `https://github.com/<owner>/<repo>` URL for a valid repo slug, else undefined. */
export function githubRepoUrl(repo: string | null | undefined): string | undefined {
  if (!repo) return undefined;
  const parts = repo.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, name] = parts as [string, string];
  if (!SAFE_GITHUB_LOGIN.test(owner)) return undefined;
  if (!SAFE_GITHUB_REPO_NAME.test(name) || name === "." || name === "..") return undefined;
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** Short UTC date helper for ISO timestamps ("14 Dec" in current year, else "14 Dec 2025"). */
export function shortIsoDay(iso: string | null | undefined, year: string): string | null {
  if (!iso || iso.length < 10) return null;
  return shortDay(isoDay(iso), year);
}

/** Label for one option in the GitHub Repo menu: connector name, adding `owner/repo` if it collides with "All repos". */
export function githubRepoOptionLabel(name: string, label: string): string {
  const trimmed = name.trim();
  if (!trimmed) return label;
  return trimmed.toLowerCase() === "all repos" ? `${trimmed} (${label})` : trimmed;
}
