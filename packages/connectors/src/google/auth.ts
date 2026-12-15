// Google sign-in with a service account key, for Search Console and (later)
// GA4.
//
// The key is the JSON file Google Cloud gives for a service account. Pragnatics
// signs a short JWT with its private key (RS256, node:crypto, no Google
// library) and exchanges it at Google's token address for an access token,
// which is kept until shortly before it expires. Neither the key nor a token
// is ever put in an error message or a log. The key file's own token_uri is
// never used: a key someone pastes could point it at any address, so Pragnatics
// always signs in at Google's token address (tests pass their own tokenUrl).

import { createSign } from "node:crypto";
import { PragnaticsError } from "@pragnatics/core";
import { HttpError, requestJson } from "../http.ts";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** The fields Pragnatics uses from a service account key file. */
export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

/**
 * Reads a service account key (the JSON file's text). Throws a clear error
 * that never repeats the key.
 */
export function parseServiceAccount(text: string): ServiceAccountKey {
  let parsed: unknown;
  try {
    // An env file may wrap the value in single quotes.
    parsed = JSON.parse(text.trim().replace(/^'([\s\S]*)'$/, "$1"));
  } catch {
    throw new PragnaticsError(
      "The Google service account key is not valid JSON. Use the whole key file Google Cloud gives (Service accounts → Keys → Add key → JSON).",
    );
  }
  const key = parsed as Partial<ServiceAccountKey> & { type?: unknown };
  if (
    !key ||
    typeof key !== "object" ||
    typeof key.client_email !== "string" ||
    typeof key.private_key !== "string" ||
    !key.private_key.includes("PRIVATE KEY")
  )
    throw new PragnaticsError(
      "The Google key is not a service account key: it needs client_email and private_key. Use the JSON key file of a service account.",
    );
  // token_uri is left out on purpose: see the note at the top.
  return { client_email: key.client_email, private_key: key.private_key };
}

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** A signed JWT asking for an access token with these scopes, valid for an hour. */
export function signedAssertion(
  key: ServiceAccountKey,
  scopes: readonly string[],
  audience: string,
  nowMs: number,
): string {
  const iat = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: key.client_email,
      scope: scopes.join(" "),
      aud: audience,
      iat,
      exp: iat + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  let signature: Buffer;
  try {
    signature = createSign("RSA-SHA256").update(unsigned).sign(key.private_key);
  } catch {
    throw new PragnaticsError(
      "The Google service account key's private_key could not sign (is it cut?)",
    );
  }
  return `${unsigned}.${base64url(signature)}`;
}

/** Renew a token this long before Google says it expires. */
const RENEW_BEFORE_MS = 5 * 60_000;

export interface GoogleAuthOptions {
  /** Google's token address. Only tests change it (a local server), never a key file. */
  tokenUrl?: string;
  now?: () => number;
  timeoutMs?: number;
}

/** Access tokens for one service account and one set of scopes. */
export class GoogleAuth {
  private cached: { token: string; until: number } | null = null;
  private pending: Promise<string> | null = null;
  private readonly tokenUrl: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  /** Token requests made, for tests and run stats. */
  tokenRequests = 0;

  constructor(
    private readonly key: ServiceAccountKey,
    private readonly scopes: readonly string[],
    options: GoogleAuthOptions = {},
  ) {
    this.tokenUrl = options.tokenUrl ?? GOOGLE_TOKEN_URL;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /** The service account's email: what the owner adds as a user of the property. */
  get email() {
    return this.key.client_email;
  }

  /** A valid access token, from the cache while it has more than 5 minutes left. */
  async token(signal?: AbortSignal): Promise<string> {
    if (this.cached && this.cached.until - RENEW_BEFORE_MS > this.now()) return this.cached.token;
    this.pending ??= this.fetchToken(signal).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  /** Forget the cached token (after Google answered 401 to it). */
  reset() {
    this.cached = null;
  }

  private async fetchToken(signal?: AbortSignal): Promise<string> {
    const started = this.now();
    const assertion = signedAssertion(this.key, this.scopes, this.tokenUrl, started);
    this.tokenRequests++;
    let answer: { access_token?: unknown; expires_in?: unknown };
    try {
      answer = await requestJson(this.tokenUrl, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }),
        timeoutMs: this.timeoutMs,
        signal,
      });
    } catch (error) {
      throw tokenError(error, this.key.client_email);
    }
    if (typeof answer.access_token !== "string" || !answer.access_token)
      throw new PragnaticsError("Google's token answer had no access token");
    const seconds = typeof answer.expires_in === "number" ? answer.expires_in : 3600;
    this.cached = { token: answer.access_token, until: started + seconds * 1000 };
    return answer.access_token;
  }
}

/**
 * Google's answer to a refused key (`invalid_grant`, `invalid_client`,
 * `unauthorized_client`, a deleted or disabled key) becomes HTTP 401, so the
 * sync marks the key and tries the next one. The message has Google's reason
 * and the service account email, never the key or the signed request.
 */
function tokenError(error: unknown, email: string): unknown {
  if (!(error instanceof HttpError)) return error;
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let reason = body;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; error_description?: unknown };
    reason = [parsed.error, parsed.error_description]
      .filter((p): p is string => typeof p === "string")
      .join(": ");
  } catch {}
  const refused = error.status === 400 || error.status === 401 || error.status === 403;
  return new HttpError(
    `Google refused the service account key of ${email}: HTTP ${error.status}${reason ? ` ${reason.trim()}` : ""}`.slice(
      0,
      400,
    ),
    refused ? 401 : error.status,
    error.retryAfter,
  );
}
