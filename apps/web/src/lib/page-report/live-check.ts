// The live check: its problem and error text, its states, and the text for times, sizes, canonicals and redirects.
import { ApiError } from "../api.ts";
import type { LiveCheck, SiteReaderInfo } from "./answers.ts";

// ---------------------------------------------------------------------------
// The live check
// ---------------------------------------------------------------------------

/** The line for a page over the size limit (the server's check stops reading it). */
export const TOO_BIG_TEXT = "The page is larger than 2 MB, so it wasn't read in full.";

/**
 * What went wrong with a check, if anything. `unread`: the page itself gave
 * no answer to read (no status, or only a redirect's), so its status isn't
 * known. `tooBig`: it was over the size limit.
 */
export function checkProblem(
  c: LiveCheck,
): { text: string; unread: boolean; tooBig: boolean } | null {
  if (!c.error) return null;
  const tooBig = /larger than [\d.]+ ?MB/i.test(c.error);
  const unread = c.status === null || (c.status >= 300 && c.status < 400);
  return { text: tooBig ? TOO_BIG_TEXT : c.error, unread, tooBig };
}

export type CheckView =
  | { state: "checking" }
  | { state: "done"; check: LiveCheck }
  | { state: "failed"; message: string }
  | { state: "idle" };

/** The server's text for a refused check (429: checked too often), else a plain line. */
export function checkErrorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 429)
    return error.message || "Checked too often. Try again in a minute.";
  if (error instanceof ApiError && error.message) return error.message;
  return "The page couldn't be checked just now.";
}

export function checkView(m: {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  data: LiveCheck | undefined;
}): CheckView {
  if (m.isPending) return { state: "checking" };
  if (m.isError) return { state: "failed", message: checkErrorText(m.error) };
  if (m.data) return { state: "done", check: m.data };
  return { state: "idle" };
}

/** "14:03" in the project's time zone (24-hour). */
export function clockText(at: string, timeZone: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(d);
  } catch {
    return d.toISOString().slice(11, 16);
  }
}

/** "3 Dec 2026" for a day or a time (null: "—"). */
export function dayText(at: string | null | undefined): string {
  if (!at) return "—";
  const d = new Date(at.length === 10 ? `${at}T12:00:00Z` : at);
  if (Number.isNaN(d.getTime())) return at;
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(d);
}

/** "84 KB", "1.2 MB". */
export function sizeText(bytes: number | null | undefined): string {
  if (typeof bytes !== "number") return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The address without the scheme and the last slash: what a person reads. */
export const shortUrl = (url: string) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "") || url;

/** "Self", "Another page: /x", or "None". */
export function canonicalText(canonical: string | null | undefined, url: string | null): string {
  if (!canonical) return "None";
  const strip = (u: string) => shortUrl(u).replace(/[?#].*$/, "");
  if (url && strip(canonical) === strip(url)) return "Self";
  return shortUrl(canonical);
}

/** Old addresses (page keys) that land here (the site reader's), each once. */
export const redirectRows = (reader: SiteReaderInfo | null): string[] => [
  ...new Set((reader?.redirectsHere ?? []).filter((k) => typeof k === "string" && k)),
];
