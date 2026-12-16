// Serves the dashboard web app (apps/web, built into apps/web/dist) at the
// root of the address. The server's own addresses (/api, /mcp, /.well-known,
// the icons and /sign-out) are answered before this (server.ts).
// Files are answered as they are; any other address is a screen of the app,
// so it gets index.html and the app's router takes over (its not-found screen
// included).
// Hashed files (assets/) are kept by browsers for a year; index.html and the
// other files are checked again each time, so a new build shows at once.

import { readFile, realpath, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPRESS_MIN_BYTES,
  compressBuffer,
  etagMatches,
  etagOfBuffer,
  pickEncoding,
} from "./compress.ts";

const DEFAULT_DIST = fileURLToPath(new URL("../../web/dist/", import.meta.url));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
};

const COMPRESSIBLE = new Set([".html", ".js", ".css", ".json", ".webmanifest", ".svg", ".txt"]);

/**
 * The app's own scripts, styles and fonts only; calls go to this server.
 * Inline styles are allowed because Radix and ECharts set style attributes.
 */
export const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** The real path (symlinks followed), or null when it is missing. */
const real = (path: string) => realpath(path).catch(() => null);

interface CachedAsset {
  sig: string;
  raw: Buffer;
  br?: Buffer;
  gz?: Buffer;
  etag: string;
  contentType: string;
  compressible: boolean;
  hashed: boolean;
}

const MAX_CACHE_BYTES = 32 * 1024 * 1024;

/** The handler for the app's addresses. `dist` is the built app's folder. */
export function createAppHandler(dist: string = DEFAULT_DIST) {
  const root = resolve(dist);
  const assetsPrefix = resolve(root, "assets") + sep;
  const indexPath = resolve(root, "index.html");
  let realRootPromise: Promise<string | null> | null = null;
  const realRoot = () => {
    realRootPromise ??= real(root).then((r) => {
      if (r === null) realRootPromise = null;
      return r;
    });
    return realRootPromise;
  };
  // A file is served only when its real path (symlinks followed) is inside
  // the real dist folder, so a link in dist cannot reach other files.
  const within = async (path: string) => {
    const [r, p] = await Promise.all([realRoot(), real(path)]);
    return r !== null && p !== null && (p === r || p.startsWith(r + sep));
  };

  const cache = new Map<string, CachedAsset>();
  let cacheBytes = 0;

  const loadAsset = async (path: string): Promise<CachedAsset | null> => {
    const hashed = path.startsWith(assetsPrefix);
    const cached = cache.get(path);
    // Immutable hashed build assets never change in place once validated inside dist.
    if (cached && hashed) return cached;
    const st = await stat(path, { bigint: true }).catch(() => null);
    if (!st?.isFile()) {
      if (cached) {
        cache.delete(path);
        cacheBytes -= cached.raw.length;
      }
      return null;
    }
    const sig = `${st.ino}:${st.mtimeNs}:${st.size}`;
    if (cached && cached.sig === sig) return cached;
    if (!(await within(path))) return null;
    const raw = await readFile(path);
    const ext = extname(path);
    const asset: CachedAsset = {
      sig,
      raw,
      etag: etagOfBuffer(raw),
      contentType: TYPES[ext] ?? "application/octet-stream",
      compressible: COMPRESSIBLE.has(ext) && raw.length >= COMPRESS_MIN_BYTES,
      hashed,
    };
    if (raw.length <= MAX_CACHE_BYTES / 4) {
      if (cached) cacheBytes -= cached.raw.length;
      while (cacheBytes + raw.length > MAX_CACHE_BYTES && cache.size > 0) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        const dropped = cache.get(oldest);
        cache.delete(oldest);
        if (dropped) cacheBytes -= dropped.raw.length;
      }
      cache.set(path, asset);
      cacheBytes += raw.length;
    }
    return asset;
  };

  const text = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  };

  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    res.setHeader("content-security-policy", APP_CSP);
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" });
      return void res.end();
    }
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname.slice(1));
    } catch {
      return text(res, 400, "Bad address.");
    }
    const file = resolve(root, rel);
    const inside = file === root || file.startsWith(root + sep);
    let asset = inside && rel ? await loadAsset(file) : null;
    if (!asset) {
      // A missing file (a script, a font) is a 404, not the app's page.
      if (!inside || rel.startsWith("assets/") || (extname(rel) && extname(rel) in TYPES))
        return text(res, 404, "Not found.");
      asset = await loadAsset(indexPath);
      if (!asset)
        return text(
          res,
          503,
          "The dashboard is not built. Run: pnpm --filter @pragnatics/web build",
        );
    }
    const cacheControl = asset.hashed ? "public, max-age=31536000, immutable" : "no-cache";
    if (etagMatches(req, asset.etag)) {
      res.writeHead(304, {
        "cache-control": cacheControl,
        etag: asset.etag,
        ...(asset.compressible ? { vary: "Accept-Encoding" } : {}),
      });
      return void res.end();
    }
    const enc = asset.compressible ? pickEncoding(req) : null;
    let body = asset.raw;
    if (enc === "br") {
      asset.br ??= compressBuffer(asset.raw, "br", { staticAsset: true });
      body = asset.br;
    } else if (enc === "gzip") {
      asset.gz ??= compressBuffer(asset.raw, "gzip", { staticAsset: true });
      body = asset.gz;
    }
    res.writeHead(200, {
      "content-type": asset.contentType,
      "content-length": String(body.length),
      "cache-control": cacheControl,
      etag: asset.etag,
      ...(asset.compressible ? { vary: "Accept-Encoding" } : {}),
      ...(enc ? { "content-encoding": enc } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
}
