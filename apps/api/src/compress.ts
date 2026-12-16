import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

export type Encoding = "br" | "gzip" | null;

/** Minimum payload size worth compressing over HTTP. */
export const COMPRESS_MIN_BYTES = 1024;

/** Picks the best encoding the client accepts (`br` over `gzip`). */
export function pickEncoding(req: IncomingMessage): Encoding {
  const header = req.headers["accept-encoding"];
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (raw.includes("br")) return "br";
  if (raw.includes("gzip")) return "gzip";
  return null;
}

/** Compresses a buffer using Brotli (fast dynamic quality 4 by default) or Gzip. */
export function compressBuffer(
  buf: Buffer,
  encoding: Exclude<Encoding, null>,
  options: { staticAsset?: boolean } = {},
): Buffer {
  if (encoding === "br") {
    return brotliCompressSync(buf, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: options.staticAsset ? 6 : 4,
        [constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    });
  }
  return gzipSync(buf, { level: options.staticAsset ? 7 : 5 });
}

/** Computes a short strong ETag from content bytes. */
export function etagOfBuffer(buf: Buffer): string {
  return `"${createHash("sha256").update(buf).digest("base64url").slice(0, 22)}"`;
}

/** Returns true when the request's `If-None-Match` header matches `etag`. */
export function etagMatches(req: IncomingMessage, etag: string): boolean {
  const header = req.headers["if-none-match"];
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (raw.trim() === "*") return true;
  return raw.split(",").some((t) => {
    const trimmed = t.trim();
    return trimmed === etag || trimmed === `W/${etag}`;
  });
}

/** Sends a JSON buffer with optional Brotli/Gzip compression and ETag/304 support. */
export function sendJsonBuffer(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  entry: { json: Buffer; br?: Buffer; gz?: Buffer; etag?: string },
  headers: Record<string, string>,
) {
  if (entry.etag && status === 200 && etagMatches(req, entry.etag)) {
    res.writeHead(304, {
      ...headers,
      etag: entry.etag,
      vary: "Accept-Encoding",
    });
    res.end();
    return;
  }
  const enc = entry.json.length >= COMPRESS_MIN_BYTES ? pickEncoding(req) : null;
  let body = entry.json;
  if (enc === "br") {
    entry.br ??= compressBuffer(entry.json, "br");
    body = entry.br;
  } else if (enc === "gzip") {
    entry.gz ??= compressBuffer(entry.json, "gzip");
    body = entry.gz;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...headers,
    ...(entry.etag ? { etag: entry.etag } : {}),
    ...(enc ? { "content-encoding": enc, vary: "Accept-Encoding" } : {}),
    "content-length": String(body.length),
  });
  res.end(req.method === "HEAD" ? undefined : body);
}
