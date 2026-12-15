// A GitHub project page's choices in the address bar
// (/p/SLUG/overview?range=30d&repo=CONNECTOR_ID, /p/SLUG/activity?state=open).
// Kept in its own small file so router.tsx can import parseGithubSearch without
// pulling the GitHub pages into the initial bundle.

import { isDay, PER_KEYS, type StepPer } from "./analytics-search.ts";
import {
  addDays,
  countDays,
  type DatePreset,
  type DateRangeValue,
  isPreset,
  resolveRange,
} from "./date-range.ts";

/** Presets offered on GitHub pages (all UTC days; matches API's 90-day default and 10-year cap). */
export const GITHUB_PRESETS: DatePreset[] = ["7d", "30d", "90d", "month", "last-month", "year"];

export const GITHUB_RANGE_KEYS = [...GITHUB_PRESETS, "custom"] as const;
export type GithubRangeKey = (typeof GITHUB_RANGE_KEYS)[number];

/** GitHub API default: the 90 UTC days ending today. */
export const DEFAULT_GITHUB_RANGE: GithubRangeKey = "90d";

/** API limit: Date.parse(to) - Date.parse(from) <= 3660 days. */
export const GITHUB_MAX_DAYS = 3660;

export const GITHUB_ISSUE_STATES = ["open", "closed"] as const;
export type GithubIssueState = (typeof GITHUB_ISSUE_STATES)[number];

export interface GithubSearch {
  /** Missing means the default (`90d`). */
  range?: GithubRangeKey;
  /** Custom range only: UTC day YYYY-MM-DD (included). */
  from?: string;
  /** Custom range only: UTC day YYYY-MM-DD (included). */
  to?: string;
  /** Custom range only: step arrows by whole calendar month or year. */
  per?: StepPer;
  /** Single repo filter (connector ID or owner/name). Missing means all repos. */
  repo?: string;
  /** Activity page issue/PR list state filter. Missing means all states. */
  state?: GithubIssueState;
}

const OWN_KEYS: readonly (keyof GithubSearch)[] = ["range", "from", "to", "per", "repo", "state"];

const oneOf = <T extends string>(v: unknown, values: readonly T[]): T | undefined =>
  typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : undefined;

/**
 * Router validateSearch for GitHub project pages: keeps only valid keys and
 * drops defaults so URLs stay clean.
 */
export function parseGithubSearch(raw: Record<string, unknown>): GithubSearch {
  const out: GithubSearch = Object.fromEntries(OWN_KEYS.map((k) => [k, undefined]));
  const range = oneOf(raw.range, GITHUB_RANGE_KEYS);
  if (range && range !== DEFAULT_GITHUB_RANGE) out.range = range;
  if (range === "custom") {
    if (isDay(raw.from)) out.from = raw.from;
    if (isDay(raw.to)) out.to = raw.to;
    const per = oneOf(raw.per, PER_KEYS);
    if (per) out.per = per;
  }
  if (typeof raw.repo === "string") {
    const trimmed = raw.repo.trim();
    if (trimmed.length > 0 && trimmed.length <= 128) out.repo = trimmed;
  }
  const state = oneOf(raw.state, GITHUB_ISSUE_STATES);
  if (state) out.state = state;
  return out;
}

/** DateRangePicker value from the URL search (defaults to 90d). */
export function githubRangeValue(
  search: Pick<GithubSearch, "range" | "from" | "to" | "per">,
  today: string,
): DateRangeValue {
  if (search.range === "custom") {
    const from = search.from ?? search.to ?? addDays(today, -89);
    const to = search.to ?? search.from ?? today;
    const ordered = from <= to ? { from, to } : { from: to, to: from };
    return search.per ? { ...ordered, per: search.per } : ordered;
  }
  return { preset: search.range ?? "90d" };
}

export interface GithubResolvedRange {
  from: string;
  to: string;
  preset: DatePreset | null;
}

/**
 * Resolved UTC days `[from, to]` (both included), clamped to `today` and the
 * API's 10-year (`GITHUB_MAX_DAYS`) limit.
 */
export function githubResolvedRange(
  search: Pick<GithubSearch, "range" | "from" | "to" | "per">,
  today: string,
): GithubResolvedRange {
  const value = githubRangeValue(search, today);
  const resolved = resolveRange(value, { today, maxDays: GITHUB_MAX_DAYS });
  const to = resolved.to;
  let from = resolved.from ?? addDays(to, -89);
  if (from > to) from = to;
  if (countDays(from, to) > GITHUB_MAX_DAYS) {
    from = addDays(to, -(GITHUB_MAX_DAYS - 1));
  }
  return { from, to, preset: resolved.preset };
}

/** Update the search object with a new DateRangePicker value (dropping default 90d). */
export function withGithubRange<S extends GithubSearch>(search: S, value: DateRangeValue): S {
  const next: GithubSearch = { ...search };
  delete next.range;
  delete next.from;
  delete next.to;
  delete next.per;
  if (isPreset(value)) {
    const preset = GITHUB_PRESETS.includes(value.preset) ? value.preset : "90d";
    if (preset !== DEFAULT_GITHUB_RANGE) next.range = preset;
  } else {
    next.range = "custom";
    next.from = value.from;
    next.to = value.to;
    if (value.per) next.per = value.per;
  }
  return next as S;
}

/** Update the search object with a selected repo connector ID (or undefined for all repos). */
export function withGithubRepo<S extends GithubSearch>(search: S, repo: string | undefined): S {
  const next: GithubSearch = { ...search };
  if (repo) next.repo = repo;
  else delete next.repo;
  return next as S;
}

/** Update the search object with an issue/PR state filter (`"all"` removes it). */
export function withGithubState<S extends GithubSearch>(
  search: S,
  state: GithubIssueState | "all",
): S {
  const next: GithubSearch = { ...search };
  if (state === "open" || state === "closed") next.state = state;
  else delete next.state;
  return next as S;
}
