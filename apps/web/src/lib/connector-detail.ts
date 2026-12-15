// A connector's own page (/p/SLUG/settings/connectors/CONNECTOR_ID): its
// settings and its history copy (docs/api.md, "Connector settings" and
// "History copy"). The answers' types, their queries, and the small pure
// helpers the page uses (kept here so they can be tested without React).

import { queryOptions } from "@tanstack/react-query";
import { api, type Connector } from "./api.ts";
import { connectorsPath } from "./connectors.ts";
import { LOCALE } from "./locale.ts";

// ---------------------------------------------------------------------------
// Settings: GET and PATCH …/connectors/CONNECTOR/settings
// ---------------------------------------------------------------------------

/** One setting, as the API describes it for a form. */
export interface ConnectorSetting {
  key: string;
  label: string;
  help: string;
  kind: "number" | "boolean" | "choice" | "list";
  /** The value in use (the default when none was set). `null`: none (e.g. all history). */
  value: unknown;
  default: unknown;
  min?: number;
  max?: number;
  unit?: string;
  choices?: readonly string[];
  editable: boolean;
  /** Why it can't change, when it can't. */
  note?: string;
}

export interface ConnectorSettings {
  connector: { id: string; type: string; name: string };
  /** The projects using it that you can see; `others` counts the rest (never named). */
  usedBy: { projects: { id: string; name: string; primary: boolean }[]; others: number };
  /** The shared-connector rule lets you change them. A viewer still gets 403. */
  canChange: boolean;
  /** Why not, in plain words; null when canChange. */
  reason: string | null;
  settings: ConnectorSetting[];
  /** What people should know about the connector's data, in plain words (may be missing on older servers). */
  notes?: string[];
}

/**
 * GA4's "BigQuery export" row: what the last link check found, in plain
 * words, and what it means for the numbers. Undefined for other connectors
 * (and older servers that don't say).
 */
export function bigQueryLine(c: Pick<Connector, "type" | "bigQuery">): string | undefined {
  if (c.type !== "ga4" || c.bigQuery === undefined) return undefined;
  if (c.bigQuery === null) return "Not checked yet. The first sync checks it.";
  switch (c.bigQuery.status) {
    case "ready":
      return c.bigQuery.streaming
        ? "Linked, with the streaming export: each day's visits are copied from BigQuery, and today's fill in during the day."
        : "Linked: each day's visits are copied from BigQuery once Google writes the day.";
    case "no_link":
      return "Not linked, so the numbers come from GA4's reports. To copy every visit, link BigQuery in GA4 (Admin, Product links, BigQuery links) with the daily export on.";
    case "daily_off":
      return "Linked, but its daily export is off, so the numbers come from GA4's reports. Turn on the daily export in GA4's BigQuery link.";
    case "no_access":
      return "Linked, but this key can't read it, so the numbers come from GA4's reports. The sync history says which access is missing.";
    case "pending":
      return "Linked. Google hasn't written the first day yet; Pragnatics checks again every 6 hours.";
    default:
      return "Pragnatics couldn't check the BigQuery export; it tries again within 6 hours. The numbers come from GA4's reports meanwhile.";
  }
}

/** One connector: PATCH { name } renames it, DELETE removes it. */
export const connectorPath = (projectId: string, connectorId: string) =>
  `${connectorsPath(projectId)}/${encodeURIComponent(connectorId)}`;

export const settingsPath = (projectId: string, connectorId: string) =>
  `${connectorPath(projectId, connectorId)}/settings`;

export const settingsQuery = (projectId: string, connectorId: string) =>
  queryOptions({
    queryKey: ["connector-settings", projectId, connectorId],
    queryFn: () => api<ConnectorSettings>(settingsPath(projectId, connectorId)),
  });

/** A number field's text: a whole number from min to max, or the message under the field. */
export function wholeNumber(
  text: string,
  s: Pick<ConnectorSetting, "min" | "max">,
): { value: number } | { error: string } {
  const min = s.min ?? 0;
  const range =
    s.max === undefined
      ? `${min.toLocaleString(LOCALE)} or more`
      : `from ${min.toLocaleString(LOCALE)} to ${s.max.toLocaleString(LOCALE)}`;
  // Thousands separators and spaces are fine to type; nothing else.
  const clean = text.trim().replace(/[,\s_]/g, "");
  if (!clean) return { error: "Enter a number" };
  if (!/^\d+$/.test(clean)) return { error: `Enter a whole number ${range}` };
  const value = Number(clean);
  if (!Number.isSafeInteger(value) || value < min || (s.max !== undefined && value > s.max))
    return { error: `Enter a whole number ${range}` };
  return { value };
}

/** The text a number field starts with: its value, or blank for none. */
export const draftText = (s: ConnectorSetting) =>
  typeof s.value === "number" ? String(s.value) : "";

/** The starting text of each editable number field. */
export const draftOf = (settings: ConnectorSetting[]): Record<string, string> =>
  Object.fromEntries(
    settings.filter((s) => s.editable && s.kind === "number").map((s) => [s.key, draftText(s)]),
  );

/** Whether a field's text was edited: not checked yet, only told apart from its start. */
const touched = (s: ConnectorSetting, draft: Record<string, string>) =>
  s.editable && s.kind === "number" && draft[s.key] !== undefined && draft[s.key] !== draftText(s);

/** Whether any field was edited, valid or not: Save stays on so it can say what is wrong. */
export const settingsEdited = (settings: ConnectorSetting[], draft: Record<string, string>) =>
  settings.some((s) => touched(s, draft));

/** The message under an edited field whose text is not a whole number in range, or null. */
export function settingError(s: ConnectorSetting, draft: Record<string, string>): string | null {
  if (!touched(s, draft)) return null;
  const parsed = wholeNumber(draft[s.key] ?? "", s);
  return "error" in parsed ? parsed.error : null;
}

/**
 * What to send with PATCH: only the editable numbers that changed. `errors`
 * holds the message for each edited field that isn't a whole number in range.
 */
export function settingChanges(
  settings: ConnectorSetting[],
  draft: Record<string, string>,
): { changes: Record<string, number>; errors: Record<string, string> } {
  const changes: Record<string, number> = {};
  const errors: Record<string, string> = {};
  for (const s of settings) {
    if (!touched(s, draft)) continue;
    const parsed = wholeNumber(draft[s.key] ?? "", s);
    if ("error" in parsed) errors[s.key] = parsed.error;
    else if (parsed.value !== s.value) changes[s.key] = parsed.value;
  }
  return { changes, errors };
}

/** The field a PATCH refusal is about (it names the key in quotes), when one of the sent keys. */
export function fieldOfError(message: string, sent: string[]): string | null {
  const named = sent.filter((k) => message.includes(`"${k}"`));
  if (named.length === 1) return named[0] ?? null;
  return sent.length === 1 ? (sent[0] ?? null) : null;
}

// ---------------------------------------------------------------------------
// History copy: GET and POST …/history-copy, POST …/history-copy/stop
// ---------------------------------------------------------------------------

export type HistoryCopyMode = "estimate" | "copy" | "all";
export type HistoryCopyStatus =
  | "queued"
  | "running"
  | "estimated"
  | "main-ready"
  | "done"
  | "stopped";

export interface HistoryCopyState {
  mode: HistoryCopyMode;
  status: HistoryCopyStatus;
  requestedAt: string;
  requestedBy: { id: string; email: string } | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** Set while a running copy is stopping. */
  stopRequestedAt: string | null;
  turns: number;
  /** Pragnatics' own words once it finished: what is left, or why it stopped. */
  message: string | null;
}

type Stages<T> = { mainData: T; checks: T; properties: T };

export interface HistoryProgress {
  complete: boolean;
  copiedUpTo: string | null;
  /** Seconds from measuredAt: 0 ready, null not measured yet. */
  secondsLeft: Stages<number | null>;
  /** True: that time is a lower bound. */
  atLeast: Stages<boolean>;
  left: { pageviews: number | null; checkDays: number; propertyEvents: number };
  unresolvedDays: number;
  measuredAt: string | null;
}

export interface HistoryCopyAnswer {
  /** False for types whose regular sync copies their history; `note` says how. */
  available: boolean;
  note: string | null;
  copy: HistoryCopyState | null;
  /** Null until a sync has run. */
  progress: HistoryProgress | null;
}

export const historyCopyPath = (projectId: string, connectorId: string) =>
  `${connectorPath(projectId, connectorId)}/history-copy`;

export const historyCopyQuery = (projectId: string, connectorId: string) =>
  queryOptions({
    queryKey: ["history-copy", projectId, connectorId],
    queryFn: () => api<HistoryCopyAnswer>(historyCopyPath(projectId, connectorId)),
  });

/** Queued or running: the page asks again now and then, and offers Stop. */
export const copyActive = (copy: HistoryCopyState | null | undefined) =>
  copy?.status === "queued" || copy?.status === "running";

/** How often the page asks while a copy is queued or running. */
export const COPY_POLL_MS = 15_000;

/** "under a minute", "25 min", "2 h 10 min", "3 days 4 h". */
export function duration(seconds: number): string {
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest ? `${hours} h ${rest} min` : `${hours} h`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest ? `${days} days ${rest} h` : `${days} days`;
}

/**
 * The time until everything is copied, checked and has its event properties,
 * in words; null when it is done or not measured yet. Each stage's time counts
 * the stages before it, so the last one measured is the furthest: when a later
 * stage isn't measured yet, it is only a minimum.
 */
export function timeLeft(progress: HistoryProgress | null): string | null {
  if (!progress || progress.complete) return null;
  const { secondsLeft: s, atLeast: a } = progress;
  const stages: [number | null, boolean][] = [
    [s.properties, a.properties],
    [s.checks, a.checks],
    [s.mainData, a.mainData],
  ];
  const known = stages.findIndex(([seconds]) => seconds !== null);
  if (known === -1) return null;
  const [seconds, atLeast] = stages[known] as [number, boolean];
  if (seconds <= 0) return null;
  return `${atLeast || known > 0 ? "at least" : "about"} ${duration(seconds)} left`;
}

/** Whether Copy history still does something (null: nothing measured yet). */
export function canCopy(progress: HistoryProgress | null): boolean {
  if (!progress) return true;
  if (progress.complete) return false;
  const { mainData, checks, properties } = progress.secondsLeft;
  return mainData !== 0 || checks !== 0 || properties !== 0;
}

/**
 * Pragnatics' message without its sentences for the command line ("See pnpm cli
 * status …"): the CLI shows the same message, the page has no commands.
 */
const withoutCli = (message: string | null) =>
  (message ?? "")
    .split(/(?<=\.)\s+/)
    .filter((sentence) => !sentence.includes("pnpm cli"))
    .join(" ");

/**
 * Where a connector's first sync is with its history: "waiting" before it
 * has run, "copying" while it runs (or between its runs), null when done,
 * paused, failing or not known. For Umami
 * the first sync copies the history too, so the card follows it.
 */
export type FirstSyncPhase = "waiting" | "copying" | null;

export function firstSyncPhase(c: Pick<Connector, "status" | "firstSync">): FirstSyncPhase {
  if (!c.firstSync || c.firstSync.done) return null;
  if (c.status === "waiting") return "waiting";
  // Paused or failing: Status says why; the card must not look busy.
  if (c.status === "paused" || c.status === "failing") return null;
  return "copying";
}

/**
 * The card's title and, when it adds something, a plain line. While a copy is
 * queued or running, it says so. Otherwise the title follows the history as it
 * is now, not the last request: it can be copied by the CLI or the regular
 * sync too, and an old request's end (done, estimated) may no longer be true.
 * Only a stop keeps its own title while something is left, with its reason.
 * With no copy asked for, a first sync that is copying the history says so,
 * never "Not started". `busy`: the dot pulses.
 */
export function copyState(
  copy: HistoryCopyState | null,
  progress: HistoryProgress | null = null,
  firstSync: FirstSyncPhase = null,
): { title: string; line: string | null; busy?: true } {
  if (copy?.status === "queued")
    return copy.stopRequestedAt
      ? { title: "Stopping", line: "It stops before it starts." }
      : { title: "Waiting to start", line: "Starts within 5 minutes." };
  if (copy?.status === "running")
    return copy.stopRequestedAt
      ? {
          title: "Stopping",
          line: "The step that is running finishes first (up to 10 minutes), then it stops.",
        }
      : { title: "Copying", line: null };
  if (progress?.complete) return { title: "Done", line: null };
  if (copy?.status === "stopped")
    return {
      title: "Stopped",
      line: withoutCli(copy.message) || "What was copied stays. Copy again to go on from there.",
    };
  if (!copy && firstSync) {
    if (progress?.copiedUpTo)
      return { title: "Partly copied", line: "The first sync goes on copying.", busy: true };
    return firstSync === "waiting"
      ? { title: "Waiting for first sync", line: "The first sync copies it." }
      : { title: "Copying with the first sync", line: null, busy: true };
  }
  if (progress?.copiedUpTo)
    return {
      title: "Partly copied",
      line: copy?.status === "main-ready" ? "Event properties go on with the regular sync." : null,
    };
  return { title: "Not started", line: null };
}
