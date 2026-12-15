// Turns thrown errors into one plain sentence for people, with any raw
// message kept apart for a collapsible "Technical details" block. Used by
// RouteError (routes/error.tsx) and Failed (components/dashboard/Failed.tsx).

import { PREPARING } from "./analytics.ts";
import { ApiError } from "./api.ts";

export interface DescribedError {
  /** One or two short plain sentences shown directly on the page. */
  summary: string;
  /** Raw technical text kept behind a disclosure, or null when nothing adds detail. */
  detail: string | null;
}

const CHUNK_LOAD =
  /failed to fetch dynamically imported module|importing a module script failed|loading (?:css )?chunk|unable to preload css/i;

const NETWORK =
  /^(?:failed to fetch|load failed|networkerror\b|network request failed\b|the internet connection appears to be offline)/i;

const TECHNICAL_MESSAGE =
  /cannot read propert|cannot set propert|undefined is not an object|null is not an object|is not a function|is not defined|is not iterable|unexpected token|unexpected end of json|json\.parse|maximum call stack|converting circular structure/i;

const isJsRuntimeError = (error: Error) =>
  error instanceof TypeError ||
  error instanceof ReferenceError ||
  error instanceof SyntaxError ||
  error instanceof RangeError ||
  error instanceof URIError ||
  error instanceof EvalError;

function formatApiDetail(error: ApiError): string | null {
  const parts = [`HTTP ${error.status}`];
  if (error.code) parts.push(`(${error.code})`);
  const msg = error.message.trim();
  return msg ? `${parts.join(" ")}: ${msg}` : parts.join(" ");
}

function formatErrorDetail(error: Error): string | null {
  const msg = error.message.trim();
  if (!msg) return error.name && error.name !== "Error" ? error.name : null;
  return error.name && error.name !== "Error" ? `${error.name}: ${msg}` : msg;
}

/**
 * Plain human summary + optional technical detail for any thrown error.
 * Never exposes raw JavaScript runtime exceptions directly in `summary`.
 */
export function describeError(error: unknown): DescribedError {
  if (error instanceof ApiError) {
    if (error.status === 503) return { summary: PREPARING, detail: null };
    if (error.plain) {
      const raw = error.message.trim();
      return {
        summary: error.plain,
        detail: raw && raw !== error.plain ? formatApiDetail(error) : null,
      };
    }
    if (error.status >= 500) {
      return {
        summary: "The server hit a problem. Try again in a moment.",
        detail: formatApiDetail(error),
      };
    }
    const msg = error.message.trim();
    if (error.status === 403 && (!msg || TECHNICAL_MESSAGE.test(msg))) {
      return {
        summary: "You don't have access to this page.",
        detail: formatApiDetail(error),
      };
    }
    if (error.status === 404 && (!msg || TECHNICAL_MESSAGE.test(msg))) {
      return {
        summary: "This page could not be found.",
        detail: formatApiDetail(error),
      };
    }
    if (msg && !TECHNICAL_MESSAGE.test(msg)) {
      return { summary: msg, detail: null };
    }
    return {
      summary: "The server could not answer this request. Try again.",
      detail: formatApiDetail(error),
    };
  }

  if (error instanceof Error) {
    const raw = error.message.trim();
    const detail = formatErrorDetail(error);
    if (CHUNK_LOAD.test(raw)) {
      return {
        summary: "A newer version of Pragnatics may be available. Reload the page to try again.",
        detail,
      };
    }
    if (error.name === "AbortError" || NETWORK.test(raw)) {
      return {
        summary: "Could not reach the server. Check your connection and try again.",
        detail,
      };
    }
    if (isJsRuntimeError(error) || TECHNICAL_MESSAGE.test(raw)) {
      return {
        summary: "Something unexpected happened while showing this page. Try again, or reload.",
        detail,
      };
    }
    return {
      summary: "Something went wrong. Try again, or reload the page.",
      detail,
    };
  }

  if (typeof error === "string" && error.trim()) {
    return {
      summary: "Something went wrong. Try again, or reload the page.",
      detail: error.trim(),
    };
  }

  return {
    summary: "Something went wrong. Try again, or reload the page.",
    detail: null,
  };
}
