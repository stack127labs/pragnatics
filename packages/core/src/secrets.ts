// Encrypts connector secrets (API keys, passwords) before they are stored in
// the database. Key: PRAGNATICS_SECRET_KEY, 32 random bytes in base64.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PragnaticsError } from "./errors.ts";

const VERSION = "v1";

function loadKey(keyBase64: string): Buffer {
  const key = Buffer.from(keyBase64, "base64");
  if (key.length !== 32) {
    throw new PragnaticsError(
      "PRAGNATICS_SECRET_KEY must be 32 bytes in base64 (run: openssl rand -base64 32)",
    );
  }
  return key;
}

/** Encrypts a secret with AES-256-GCM. Output: `v1.<iv>.<tag>.<ciphertext>` in base64. */
export function encryptSecret(plaintext: string, keyBase64: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", loadKey(keyBase64), iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), data.toString("base64")].join(
    ".",
  );
}

/** Decrypts a value made by `encryptSecret`. Throws if the key is wrong or the value was changed. */
export function decryptSecret(value: string, keyBase64: string): string {
  const [version, iv, tag, data] = value.split(".");
  if (version !== VERSION || !iv || !tag || !data)
    throw new PragnaticsError("Unknown secret format");
  const decipher = createDecipheriv("aes-256-gcm", loadKey(keyBase64), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  try {
    return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString(
      "utf8",
    );
  } catch {
    // Wrong key (or a changed value). Never fixes itself.
    throw new PragnaticsError(
      "Saved connector credentials cannot be read with this PRAGNATICS_SECRET_KEY. Restore the key that saved them, or save the credentials again.",
    );
  }
}
