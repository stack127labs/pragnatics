// Pragnatics' own words for a failed call to a service. A service's answer text
// can repeat a key, a login token or other private details, so it never
// reaches a stored error (sync_runs.error, connector_credentials.last_error,
// sync_rejects.reason), an API answer, the audit log or a log line. What is
// kept: Pragnatics' own description of the call ("Bing GetQueryStats failed"),
// the HTTP status, a known fixed code (invalid_grant, InvalidApiKey) and a
// plain cause with what to do. Used by setup (setup.ts) and every sync.
//
// Only Pragnatics' own errors (PragnaticsError and its kinds, with messages Pragnatics
// wrote) and an HttpError's status are ever repeated. Any other error (a
// JSON parser's message, a library's error) can quote what a service sent,
// so it becomes a fixed line instead.

import { HttpError, ServiceFormatError } from "@pragnatics/connectors";
import { PragnaticsError } from "@pragnatics/core";
import { DatabaseOutdatedError } from "@pragnatics/db";

/**
 * Codes services give for a refused key, missing access or a limit. Only
 * these fixed words are ever repeated from an answer.
 */
const KNOWN_CODES = [
  // Google's token address.
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "invalid_scope",
  "access_denied",
  // Google's APIs.
  "PERMISSION_DENIED",
  "UNAUTHENTICATED",
  "INVALID_ARGUMENT",
  "FAILED_PRECONDITION",
  "RESOURCE_EXHAUSTED",
  "SERVICE_DISABLED",
  "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
  "quotaExceeded",
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  // Bing Webmaster Tools.
  "InvalidApiKey",
  "NotAuthorized",
  "ThrottleUser",
  "ThrottleHost",
];

const KNOWN_CODE_RES: [string, RegExp][] = KNOWN_CODES.map((code) => [
  code,
  new RegExp(`\\b${code}\\b`),
]);

/** The first known code in a text, or null. */
export function knownCode(text: string): string | null {
  for (let i = 0; i < KNOWN_CODE_RES.length; i++) {
    const [code, re] = KNOWN_CODE_RES[i] as [string, RegExp];
    if (re.test(text)) return code;
  }
  return null;
}

/** What an HTTP status means, in plain words, with what to do. */
export function statusCause(status: number): string {
  if (status >= 300 && status < 400)
    return "the address redirects somewhere else, and Pragnatics doesn't follow redirects. Use the address the service is at (as the browser shows it once the page has loaded)";
  if (status === 400) return "the service didn't accept the request or the key";
  if (status === 401) return "the service didn't accept the key";
  if (status === 403) return "the key doesn't have access to this";
  if (status === 404) return "the service couldn't find it";
  if (status === 429) return "too many requests right now. Try again in a few minutes";
  if (status >= 500) return "the service had a problem. Try again in a few minutes";
  return "an answer Pragnatics didn't expect";
}

/** For a stored sync error: what the person can do about a status. */
function nextStep(status: number): string {
  if (status === 401)
    return " The key may be wrong, expired or revoked: save a working key for this connection.";
  if (status === 403) return " Give the key access at the service, or save a key that has it.";
  if (status === 404) return " Check that it still exists at the service.";
  return "";
}

const seconds = (ms: number) =>
  ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`;

/**
 * One HttpError in Pragnatics' words: the text Pragnatics wrote before the status
 * ("Bing GetQueryStats failed", "GET /api/websites/ID/stats failed"), the
 * status, a known code and the cause. Everything after the status is the
 * service's own text and is dropped.
 */
export function plainHttpError(error: HttpError): string {
  const at = /HTTP \d{3}/.exec(error.message);
  const before = (at ? error.message.slice(0, at.index) : "")
    .replace(/[\s(:,]+$/, "")
    .slice(0, 200);
  const code = knownCode(error.message);
  const wait = error.retryAfter ? ` (asked to wait ${seconds(error.retryAfter)})` : "";
  return `${before ? `${before}: ` : ""}HTTP ${error.status}${code ? ` ${code}` : ""}, ${statusCause(error.status)}${wait}.${nextStep(error.status)}`;
}

/**
 * The reason a call failed, without anything the service wrote: a plain
 * cause first, then the HTTP status and a known code for whoever needs them
 * ("the key doesn't have access to this (HTTP 403 PERMISSION_DENIED)"). For
 * setup messages.
 */
export function plainReason(error: unknown): string {
  if (error instanceof HttpError) {
    const code = knownCode(error.message);
    return `${statusCause(error.status)} (HTTP ${error.status}${code ? ` ${code}` : ""})`;
  }
  if (error instanceof ServiceFormatError)
    return "its answer wasn't in the form Pragnatics expects";
  // Only Pragnatics' own messages are read: any other error's text may quote the service.
  const message = error instanceof PragnaticsError ? error.message : "";
  if (/ timed out after /.test(message)) return "it didn't answer in time";
  if (/ answered with something that is not JSON$/.test(message))
    return "its answer wasn't data Pragnatics can read. Check that this is the service's address";
  const connect = / could not connect(?:: ([A-Z][A-Z0-9_]*))?$/.exec(message);
  if (connect) return `Pragnatics couldn't connect to it${connect[1] ? ` (${connect[1]})` : ""}`;
  if (/private_key could not sign/.test(message))
    return "the key file's private key doesn't work. Check that the whole key file was pasted";
  return UNEXPECTED_ERROR;
}

/** The errors an error wraps, outermost first. */
function chain(error: unknown): unknown[] {
  const out: unknown[] = [];
  for (let e = error; e !== undefined && e !== null && out.length < 6; ) {
    out.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
}

/**
 * A message without any service's answer text. Each HttpError the error
 * wraps (its `cause`s) is replaced by its plain form wherever its message
 * appears; any other "HTTP 123 …" left (text copied from an answer without
 * keeping the error) loses what follows the status.
 */
export function withoutServiceText(error: unknown, message: string): string {
  const plain: string[] = [];
  let text = message;
  for (const e of chain(error)) {
    if (!(e instanceof HttpError) || !e.message || !text.includes(e.message)) continue;
    text = text.split(e.message).join(`\uE000${plain.length}\uE000`);
    plain.push(plainHttpError(e));
  }
  text = text.replace(
    /HTTP (\d{3})\b((?:(?!HTTP \d{3})[^\uE000])*)/g,
    (all, status: string, rest: string) =>
      isPlain(rest) ? all : `HTTP ${status}, ${statusCause(Number(status))}.`,
  );
  return text.replace(/\uE000(\d+)\uE000/g, (_, i: string) => plain[Number(i)] ?? "");
}

/** Every cause statusCause gives, so a message already in Pragnatics' words is kept as it is. */
const CAUSES = [301, 400, 401, 403, 404, 429, 500, 418].map(statusCause);

/** What follows "HTTP 123" in Pragnatics' own form: an optional known code, then a cause. */
function isPlain(rest: string): boolean {
  const m = /^(?: ([A-Za-z_]+))?, ([\s\S]*)$/.exec(rest);
  return !!m && (!m[1] || KNOWN_CODES.includes(m[1])) && CAUSES.some((c) => m[2]?.startsWith(c));
}

/** What is said for an error that is not one of Pragnatics' own: its text may quote a service. */
export const UNEXPECTED_ERROR = "an unexpected error in Pragnatics";

/** After UNEXPECTED_ERROR and the error's kind: what the person can do. */
const UNEXPECTED_NEXT = ". If it keeps happening, report it with this message";

/**
 * A short message in Pragnatics' own words, safe to store, answer and log. An
 * HttpError keeps Pragnatics' description, its status and a known code; a
 * PragnaticsError keeps its message (minus any answer text copied into it); a
 * failed database query keeps the database's reason; anything else becomes
 * UNEXPECTED_ERROR with the error's kind and what to do. `service` (for example "Umami")
 * starts a message about an HTTP status that does not name it yet.
 */
export function describeError(error: unknown, service?: string): string {
  const plain = plainMessage(error);
  return service && !plain.includes(service) && /HTTP \d{3}/.test(plain)
    ? `${service}: ${plain}`
    : plain;
}

function plainMessage(error: unknown): string {
  if (error instanceof HttpError) return plainHttpError(error);
  if (error instanceof PragnaticsError) return withoutServiceText(error, error.message);
  // Pragnatics' own words from the database package, which cannot use PragnaticsError.
  if (error instanceof DatabaseOutdatedError) return error.message;
  if (!(error instanceof Error)) return UNEXPECTED_ERROR;
  if (error.name === "DrizzleQueryError" || error.name === "PostgresError") {
    const inner = error.name === "PostgresError" ? error : error.cause;
    // The database's reason, without a quoted value it may repeat (`…: "value"`).
    if (inner instanceof Error && inner.message)
      return `database error: ${inner.message.replace(/:\s*".*$/s, "").slice(0, 200)}`;
    return "database error";
  }
  if (error.name === "AbortError") return "stopped before it finished";
  if (error.name === "TimeoutError") return "timed out";
  return /^[A-Za-z]{1,40}$/.test(error.name)
    ? `${UNEXPECTED_ERROR} (${error.name})${UNEXPECTED_NEXT}`
    : UNEXPECTED_ERROR;
}
