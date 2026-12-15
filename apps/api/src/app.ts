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

/**
 * The app's own scripts, styles and fonts only; calls go to this server.
 * Inline styles are allowed because Radix and ECharts set style attributes.
 */
export const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const isFile = (path: string) =>
  stat(path).then(
    (s) => s.isFile(),
    () => false,
  );

/** The real path (symlinks followed), or null when it is missing. */
const real = (path: string) => realpath(path).catch(() => null);

/** The handler for the app's addresses. `dist` is the built app's folder. */
export function createAppHandler(dist: string = DEFAULT_DIST) {
  const root = resolve(dist);
  // A file is served only when its real path (symlinks followed) is inside
  // the real dist folder, so a link in dist cannot reach other files.
  const within = async (path: string) => {
    const [r, p] = await Promise.all([real(root), real(path)]);
    return r !== null && p !== null && (p === r || p.startsWith(r + sep));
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
    let path = inside && rel && (await isFile(file)) && (await within(file)) ? file : null;
    if (!path) {
      // A missing file (a script, a font) is a 404, not the app's page.
      if (!inside || rel.startsWith("assets/") || (extname(rel) && extname(rel) in TYPES))
        return text(res, 404, "Not found.");
      path = resolve(root, "index.html");
      if (!(await isFile(path)) || !(await within(path)))
        return text(
          res,
          503,
          "The dashboard is not built. Run: pnpm --filter @pragnatics/web build",
        );
    }
    const body = await readFile(path);
    const hashed = path.startsWith(resolve(root, "assets") + sep);
    res.writeHead(200, {
      "content-type": TYPES[extname(path)] ?? "application/octet-stream",
      "content-length": body.length,
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };
}
