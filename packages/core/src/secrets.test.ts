import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "./secrets.ts";

const key = randomBytes(32).toString("base64");

describe("secrets", () => {
  it("round-trips a secret and never stores it in plain text", () => {
    const stored = encryptSecret('{"apiKey":"umami_abc"}', key);
    expect(stored).not.toContain("umami_abc");
    expect(decryptSecret(stored, key)).toBe('{"apiKey":"umami_abc"}');
  });

  it("fails with the wrong key or a changed value", () => {
    const stored = encryptSecret("secret", key);
    expect(() => decryptSecret(stored, randomBytes(32).toString("base64"))).toThrow(
      /PRAGNATICS_SECRET_KEY/,
    );
    const parts = stored.split(".");
    parts[3] = Buffer.from("tampered").toString("base64");
    expect(() => decryptSecret(parts.join("."), key)).toThrow();
  });

  it("rejects a key of the wrong size", () => {
    expect(() => encryptSecret("x", "c2hvcnQ=")).toThrow(/32 bytes/);
  });
});
