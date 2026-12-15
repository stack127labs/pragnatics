// Logs that could repeat for every hit (a database outage, a full queue)
// are limited to about one line a minute per kind, with a count of the
// lines left out, so a busy site never fills the log.

/** A log function that writes each kind of line at most once per `everyMs`. */
export function limitedLog(log: (message: string) => void, everyMs = 60_000, now = Date.now) {
  const kinds = new Map<string, { at: number; skipped: number }>();
  return (kind: string, message: string) => {
    const t = now();
    const k = kinds.get(kind);
    if (k && t - k.at < everyMs) {
      k.skipped++;
      return;
    }
    const more = k?.skipped
      ? ` (${k.skipped} more like this since ${new Date(k.at).toISOString()})`
      : "";
    kinds.set(kind, { at: t, skipped: 0 });
    log(`${message}${more}`);
  };
}

/**
 * A short reason for an error that never quotes a query or its values
 * (a failed query's message holds both). The server and worker pass the
 * sync package's describeError instead; this is the fallback.
 */
export function shortError(error: unknown): string {
  if (!(error instanceof Error)) return "an error Pragnatics did not expect";
  for (let e: unknown = error, i = 0; e instanceof Error && i < 6; e = e.cause, i++) {
    if (e.name === "PostgresError" && e.message)
      return `database error: ${e.message.replace(/:\s*".*$/s, "").slice(0, 200)}`;
  }
  if (error.name === "DrizzleQueryError") return "database error";
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^E[A-Z]{2,20}$/.test(code)) return `connection error (${code})`;
  return /^[A-Za-z]{1,40}$/.test(error.name)
    ? `unexpected error (${error.name})`
    : "unexpected error";
}

/** The database's error code (SQLSTATE) in an error or its causes, or null. */
export function sqlState(error: unknown): string | null {
  for (let e: unknown = error, i = 0; e && typeof e === "object" && i < 6; i++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}
