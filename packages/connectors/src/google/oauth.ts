// "Sign in with Google" for APIs that refuse service accounts (AdSense:
// "AdSense doesn't support Service Accounts", developers.google.com/adsense/
// management/direct_requests).
//
// The self-hoster makes their own OAuth client in Google Cloud and gives its
// ID and secret in PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID and
// PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET. The owner signs in once (consent with
// offline access and PKCE); Pragnatics keeps only the refresh token,
// encrypted, as the connector's key, and asks for short access tokens with it.
// No Google library. Neither the client secret nor a token is ever put in an
// error message or a log.

import { createHash, randomBytes } from "node:crypto";
import { PragnaticsError } from "@pragnatics/core";
import { HttpError, requestJson } from "../http.ts";
import { GOOGLE_TOKEN_URL } from "./auth.ts";

export const GOOGLE_CONSENT_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_OAUTH_ENV = {
  clientId: "PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID",
  clientSecret: "PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET",
} as const;

/** The self-hoster's own Google OAuth client. */
export interface GoogleOAuthClient {
  clientId: string;
  clientSecret: string;
}

/** The OAuth client from the environment, or null when it is not set. */
export function googleOAuthClient(
  env: Record<string, string | undefined> = process.env,
): GoogleOAuthClient | null {
  const clientId = env[GOOGLE_OAUTH_ENV.clientId]?.trim();
  const clientSecret = env[GOOGLE_OAUTH_ENV.clientSecret]?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** The message when the OAuth client is missing. */
export const NO_OAUTH_CLIENT = `Sign in with Google needs your own Google OAuth client: set ${GOOGLE_OAUTH_ENV.clientId} and ${GOOGLE_OAUTH_ENV.clientSecret} on the server.`;

/** A random PKCE verifier and its S256 challenge (RFC 7636). */
export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** A random state value for one sign-in. */
export const oauthState = () => randomBytes(32).toString("base64url");

/** Google's consent address: offline access (a refresh token), consent asked every time. */
export function consentUrl(options: {
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  challenge: string;
}): string {
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope: options.scopes.join(" "),
    access_type: "offline",
    // Consent every time: Google gives a refresh token only on consent.
    prompt: "consent",
    state: options.state,
    code_challenge: options.challenge,
    code_challenge_method: "S256",
  });
  return `${GOOGLE_CONSENT_URL}?${params}`;
}

export interface GoogleOAuthOptions {
  /** Google's token address. Only tests change it. */
  tokenUrl?: string;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * Exchanges the code from Google's callback for tokens. Returns the refresh
 * token and the scopes granted. Fails when Google gives no refresh token.
 */
export async function exchangeCode(
  client: GoogleOAuthClient,
  input: { code: string; verifier: string; redirectUri: string },
  options: GoogleOAuthOptions = {},
): Promise<{ refreshToken: string; scopes: string[] }> {
  let answer: { refresh_token?: unknown; scope?: unknown };
  try {
    answer = await requestJson(options.tokenUrl ?? GOOGLE_TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        code_verifier: input.verifier,
        redirect_uri: input.redirectUri,
        client_id: client.clientId,
        client_secret: client.clientSecret,
      }),
      timeoutMs: options.timeoutMs ?? 30_000,
      retries: 1,
    });
  } catch (error) {
    throw oauthError(error, "Google refused the sign-in");
  }
  if (typeof answer.refresh_token !== "string" || !answer.refresh_token)
    throw new PragnaticsError(
      "Google gave no refresh token. Remove Pragnatics' access at myaccount.google.com/permissions and sign in again.",
    );
  return {
    refreshToken: answer.refresh_token,
    scopes: typeof answer.scope === "string" ? answer.scope.split(" ").filter(Boolean) : [],
  };
}

const RENEW_BEFORE_MS = 5 * 60_000;

/** Access tokens from one person's refresh token. */
export class GoogleUserAuth {
  private cached: { token: string; until: number } | null = null;
  private pending: Promise<string> | null = null;
  private readonly tokenUrl: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  tokenRequests = 0;

  constructor(
    private readonly client: GoogleOAuthClient,
    private readonly refreshToken: string,
    options: GoogleOAuthOptions = {},
  ) {
    this.tokenUrl = options.tokenUrl ?? GOOGLE_TOKEN_URL;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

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
    this.tokenRequests++;
    let answer: { access_token?: unknown; expires_in?: unknown };
    try {
      answer = await requestJson(this.tokenUrl, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: this.refreshToken,
          client_id: this.client.clientId,
          client_secret: this.client.clientSecret,
        }),
        timeoutMs: this.timeoutMs,
        signal,
      });
    } catch (error) {
      throw oauthError(error, "Google refused the saved sign-in");
    }
    if (typeof answer.access_token !== "string" || !answer.access_token)
      throw new PragnaticsError("Google's token answer had no access token");
    const seconds = typeof answer.expires_in === "number" ? answer.expires_in : 3600;
    this.cached = { token: answer.access_token, until: started + seconds * 1000 };
    return answer.access_token;
  }
}

/**
 * Google's token address refused: a revoked or expired sign-in (`invalid_grant`),
 * or a wrong client (`invalid_client`). Becomes HTTP 401, so the sync marks the
 * key as refused and the page asks the owner to sign in again. Only Google's
 * fixed error code is kept, never its description or a token.
 */
function oauthError(error: unknown, what: string): unknown {
  if (!(error instanceof HttpError)) return error;
  const body = error.message.replace(/^.*?failed: HTTP \d+ ?/, "");
  let code = "";
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string" && /^[a-z_]{3,40}$/.test(parsed.error))
      code = parsed.error;
  } catch {}
  const refused = error.status === 400 || error.status === 401 || error.status === 403;
  const hint =
    code === "invalid_grant"
      ? ": the sign-in was revoked or expired. Sign in with Google again"
      : code === "invalid_client" || code === "unauthorized_client"
        ? `: check ${GOOGLE_OAUTH_ENV.clientId} and ${GOOGLE_OAUTH_ENV.clientSecret}`
        : "";
  return new HttpError(
    `${what}: HTTP ${error.status}${code ? ` ${code}` : ""}${hint}`,
    refused ? 401 : error.status,
    error.retryAfter,
  );
}
