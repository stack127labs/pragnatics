/**
 * An error whose message is in Pragnatics' own words: never a service's answer
 * text, so it is safe to store, show and log. Sync errors keep only these
 * (and an HttpError's status); any other error is stored as a fixed
 * "unexpected error" line (packages/sync/src/errors.ts). Never put text a
 * service sent in one.
 */
export class PragnaticsError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PragnaticsError";
  }
}
