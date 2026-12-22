// GA4's token budget and its reset times, and Google's error answers turned into one clear line.
import { HttpError } from "../../http.ts";

/** GA4's token budget per property (Analytics 360: ten times more). */
export function ga4Budget(serviceLevel: string) {
  const times = serviceLevel === "GOOGLE_ANALYTICS_360" ? 10 : 1;
  return { day: 200_000 * times, hour: 40_000 * times, projectHour: 14_000 * times };
}

/** Stop when this share of a budget or less is left. */
export const BUDGET_FLOOR = 0.1;
/** Stop after this many server errors in one run, and wait an hour (GA4 blocks at 10 an hour). */
export const GA4_MAX_SERVER_ERRORS = 3;
export const HOUR_MS = 3_600_000;

const PACIFIC = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** The next midnight Pacific Time, when GA4's daily tokens reset. */
export function nextPacificMidnight(now: Date): Date {
  const parts = Object.fromEntries(PACIFIC.formatToParts(now).map((p) => [p.type, p.value]));
  const tomorrow = new Date(
    Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1),
  );
  // Midnight Pacific is 07:00 or 08:00 UTC: take the one that is midnight there.
  for (const hours of [7, 8]) {
    const at = new Date(tomorrow.getTime() + hours * HOUR_MS);
    const p = Object.fromEntries(PACIFIC.formatToParts(at).map((x) => [x.type, x.value]));
    if (p.hour === "00" && p.minute === "00") return at;
  }
  return new Date(tomorrow.getTime() + 8 * HOUR_MS);
}

/** A minute past the next full hour, when GA4's hourly tokens have room again. */
export const nextHour = (now: Date) =>
  new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS + HOUR_MS + 60_000);

/** Google's reasons for "too many calls": a pause, never a refused key. */
const QUOTA_REASONS = /RESOURCE_EXHAUSTED|quota|rateLimitExceeded|exhausted/i;

/**
 * Google's error answer as one clear line, for example
 * `GA4 runReport failed: HTTP 403 User does not have sufficient permissions for this property…`.
 * Quota answers become HTTP 429 (a pause until the next hour, or as long as Google asked).
 */
export function ga4Error(what: string, error: unknown, now = new Date()): unknown {
  if (!(error instanceof HttpError)) return error;
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") message = parsed.error.message;
  } catch {
    // Error bodies are cut at 200 characters: the message may have no closing quote.
    const match = /"message":\s*"((?:[^"\\]|\\.)*)/.exec(body);
    if (match?.[1]) message = match[1];
  }
  let status = error.status;
  let retryAfter = error.retryAfter;
  if (status === 429 || QUOTA_REASONS.test(body) || QUOTA_REASONS.test(message)) {
    status = 429;
    retryAfter ??= Math.max(15 * 60_000, nextHour(now).getTime() - now.getTime());
  }
  return new HttpError(
    `GA4 ${what} failed: HTTP ${error.status}${message ? ` ${message.trim()}` : ""}`.slice(0, 400),
    status,
    retryAfter,
  );
}
