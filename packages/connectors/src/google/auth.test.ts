import { createVerify, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "../http.ts";
import { GOOGLE_TOKEN_URL, GoogleAuth, parseServiceAccount, signedAssertion } from "./auth.ts";

/** A throwaway key made for the test; never a real one. */
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const KEY = { client_email: "pragnatics@example.iam.gserviceaccount.com", private_key: PEM };

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

let server: Server;
let tokenUrl = "";
let bodies: URLSearchParams[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      bodies.push(new URLSearchParams(text));
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  tokenUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/token`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  bodies = [];
  reply = { status: 200, body: { access_token: "token-1", expires_in: 3599 } };
});

describe("service account key", () => {
  it("reads the key file, also wrapped in single quotes as an env file may have it", () => {
    const text = JSON.stringify({ type: "service_account", ...KEY, private_key_id: "x" });
    expect(parseServiceAccount(text)).toEqual(KEY);
    expect(parseServiceAccount(`'${text}'`)).toEqual(KEY);
  });

  it("refuses what is not a service account key, without repeating it", () => {
    expect(() => parseServiceAccount("not json secret-value")).toThrow(/not valid JSON/);
    const error = (() => {
      try {
        parseServiceAccount(JSON.stringify({ client_email: "a@b", private_key: "secret-value" }));
      } catch (e) {
        return e as Error;
      }
    })();
    expect(error?.message).toMatch(/needs client_email and private_key/);
    expect(error?.message).not.toContain("secret-value");
  });
});

describe("Google sign-in", () => {
  it("signs an RS256 JWT for the scopes that Google's key can check", () => {
    const jwt = signedAssertion(KEY, ["scope-a", "scope-b"], "https://aud", 1_795_000_000_000);
    const [header, claims, signature] = jwt.split(".") as [string, string, string];
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(claims)).toEqual({
      iss: KEY.client_email,
      scope: "scope-a scope-b",
      aud: "https://aud",
      iat: 1_795_000_000,
      exp: 1_795_003_600,
    });
    const ok = createVerify("RSA-SHA256")
      .update(`${header}.${claims}`)
      .verify(publicKey, Buffer.from(signature, "base64url"));
    expect(ok).toBe(true);
  });

  it("exchanges the JWT for a token and keeps it until 5 minutes before it expires", async () => {
    let now = 1_795_000_000_000;
    const auth = new GoogleAuth(KEY, ["scope-a"], { tokenUrl, now: () => now });
    expect(await auth.token()).toBe("token-1");
    expect(bodies[0]?.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(bodies[0]?.get("assertion")?.split(".")).toHaveLength(3);
    now += 50 * 60_000;
    expect(await auth.token()).toBe("token-1");
    expect(auth.tokenRequests).toBe(1);
    reply = { status: 200, body: { access_token: "token-2", expires_in: 3599 } };
    now += 6 * 60_000;
    expect(await auth.token()).toBe("token-2");
    expect(auth.tokenRequests).toBe(2);
  });

  it("signs in only at Google's token address, whatever token_uri a key file has", async () => {
    // A pasted key could point token_uri at any address, a local one included.
    const text = JSON.stringify({ type: "service_account", ...KEY, token_uri: tokenUrl });
    const key = parseServiceAccount(text);
    expect(key).toEqual(KEY);
    const asked: string[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      asked.push(String(input));
      return new Response(JSON.stringify({ access_token: "token-g", expires_in: 3599 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    try {
      // Also when the parsed key still carries it (a key read some other way).
      const withUri = { ...key, token_uri: tokenUrl } as typeof key;
      expect(await new GoogleAuth(withUri, ["scope-a"]).token()).toBe("token-g");
    } finally {
      fetch.mockRestore();
    }
    expect(asked).toEqual([GOOGLE_TOKEN_URL]);
    expect(bodies).toEqual([]);
  });

  it("asks once when several calls need a token at the same time", async () => {
    const auth = new GoogleAuth(KEY, ["scope-a"], { tokenUrl });
    await Promise.all([auth.token(), auth.token(), auth.token()]);
    expect(bodies).toHaveLength(1);
  });

  it("turns a refused key into a 401 with Google's reason, never the key or the JWT", async () => {
    reply = {
      status: 400,
      body: { error: "invalid_grant", error_description: "Invalid JWT Signature." },
    };
    const error = await new GoogleAuth(KEY, ["scope-a"], { tokenUrl })
      .token()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(401);
    expect((error as Error).message).toBe(
      `Google refused the service account key of ${KEY.client_email}: HTTP 400 invalid_grant: Invalid JWT Signature.`,
    );
    expect((error as Error).message).not.toContain("PRIVATE KEY");
    expect((error as Error).message).not.toContain(bodies[0]?.get("assertion") ?? "x");
  });
});
