// The one plain page Pragnatics still serves: sign out (POST /sign-out), which
// calls Better Auth with its checks. Every other address is the app (app.ts):
// sign in, setup, changing a starting password, your account and the AI app
// approve screen (/approve, on GET and POST /api/approve in approve.ts) are its
// screens (sign-in.ts has their endpoints). An account with a starting password is
// sent to change it first.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type Auth, callerFromSession, Forbidden } from "@pragnatics/auth";
import type { Database } from "@pragnatics/db";
import { ICON_TAGS, LOGO_SVG } from "./brand.ts";
import { authCaller, SCREENS } from "./sign-in.ts";
import { readRaw, sendResponse, toRequest } from "./web.ts";

/** Headers on every answer: no framing (clickjacking), no sniffing, no referrer leaks. */
export function securityHeaders(publicUrl: string): Record<string, string> {
  return {
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    // Not "no-referrer": with it browsers send `Origin: null` on form posts, and
    // every form fails the same-origin check. same-origin still sends nothing
    // to other sites.
    "referrer-policy": "same-origin",
    ...(publicUrl.startsWith("https://")
      ? { "strict-transport-security": "max-age=31536000; includeSubDomains" }
      : {}),
  };
}

const esc = (s: unknown) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c,
  );

const STYLE = `
:root{color-scheme:light dark;--bg:#f4f2ec;--fg:#141414;--muted:#5f5d57;--line:rgba(20,20,20,.14);--card:#fdfcf9;--accent:#0b7a6a;--on-accent:#ffffff;--dot:#149f8b;--ink:#1c1c1c;--bad:#b91c1c;--good:#15803d}
@media (prefers-color-scheme:dark){:root{--bg:#101010;--fg:#f2f2ee;--muted:#9d9c95;--line:rgba(242,242,238,.14);--card:#191919;--accent:#5ee6d0;--on-accent:#0b0b0b;--dot:#5ee6d0;--ink:#f2f2ee;--bad:#f87171;--good:#4ade80}}
.logo{display:block;height:28px;width:auto;margin:0 0 24px}.logo .ink{stroke:var(--ink)}.logo .dot{fill:var(--dot)}.logo .prag{fill:var(--accent)}.logo .name{fill:var(--ink)}a{color:var(--accent)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 16px}h1{font-size:24px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 8px}
p{margin:8px 0}.muted{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:12px 0}
label{display:block;margin:12px 0 4px;font-weight:600}input[type=text],input[type=email],input[type=password],input[type=number],select{width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit}
.check{font-weight:400;display:flex;gap:8px;align-items:center;margin:6px 0}
button{margin-top:16px;padding:8px 16px;border:0;border-radius:6px;background:var(--accent);color:var(--on-accent);font:inherit;font-weight:600;cursor:pointer}
button.plain{background:transparent;color:var(--accent);border:1px solid var(--line)}button.danger{background:transparent;color:var(--bad);border:1px solid var(--line);margin-top:0;padding:4px 10px}
.error{color:var(--bad);font-weight:600}.ok{color:var(--good);font-weight:600}code,.key{font-family:ui-monospace,monospace;word-break:break-all}
.key{display:block;padding:12px;background:var(--bg);border:1px solid var(--line);border-radius:6px;margin:8px 0}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 4px;border-bottom:1px solid var(--line);vertical-align:top;font-size:14px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}`;

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · Pragnatics</title>${ICON_TAGS}<style>${STYLE}</style></head>
<body><main>${LOGO_SVG}${body}</main></body></html>`;

const SIGN_OUT = "/sign-out";

/** True for the addresses these pages answer; every other one is the app's. */
export const isPagePath = (path: string) => path === SIGN_OUT;

export function createPages(options: { db: Database; auth: Auth; publicUrl: string }) {
  const { db, auth, publicUrl } = options;
  const origin = new URL(publicUrl).origin;
  const secret = async () => (await auth.$context).secret;

  const _html = (res: ServerResponse, status: number, body: string) => {
    res.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  };
  const redirect = (res: ServerResponse, to: string, cookies: string[] = []) => {
    if (cookies.length) res.setHeader("set-cookie", cookies);
    res.writeHead(303, { location: to, "cache-control": "no-store" });
    res.end();
  };
  /** A form token tied to the session, so other sites can't post forms as the person. */
  const csrf = async (sessionId: string) =>
    createHmac("sha256", await secret())
      .update(`csrf:${sessionId}`)
      .digest("base64url");
  const form = async (req: IncomingMessage) =>
    new URLSearchParams((await readRaw(req)).toString("utf8"));
  const sameOrigin = (req: IncomingMessage) => req.headers.origin === origin;

  const callAuth = authCaller(auth, publicUrl);
  const session = async (req: IncomingMessage) => {
    const headers = toRequest(req, publicUrl).headers;
    const s = await auth.api.getSession({ headers });
    if (!s) return null;
    const caller = await callerFromSession(db, auth, headers);
    return caller ? { caller, sessionId: s.session.id } : null;
  };

  /** Checks a signed-in form post: same site, and the session's form token. */
  const checkPost = async (req: IncomingMessage, f: URLSearchParams, sessionId: string) => {
    const given = Buffer.from(f.get("csrf") ?? "");
    const want = Buffer.from(await csrf(sessionId));
    if (!sameOrigin(req) || given.length !== want.length || !timingSafeEqual(given, want))
      throw new Forbidden("This form expired. Go back, reload the page and try again");
  };

  // -------------------------------------------------------------------------
  // Sign out
  // -------------------------------------------------------------------------

  const signOut = async (req: IncomingMessage, res: ServerResponse) => {
    const s = await session(req);
    if (!s) return redirect(res, SCREENS.signIn);
    await checkPost(req, await form(req), s.sessionId);
    const result = await callAuth(req, "/sign-out", {});
    return redirect(res, SCREENS.signIn, result.cookies);
  };

  return async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const path = url.pathname;
    if (req.method !== "GET" && req.method !== "POST") {
      res.writeHead(405, { allow: "GET, POST" });
      return void res.end();
    }
    if (path === SIGN_OUT && req.method === "POST") return signOut(req, res);
    return sendResponse(
      res,
      new Response(page("Not found", `<h1>Not found</h1><p><a href="/">Go to Pragnatics</a></p>`), {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );
  };
}
