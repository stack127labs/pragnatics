// The tag check: opens a site's page from the server and says why the
// Pragnatics script (connector type `pragnatics`) may not be sending visits
// (docs/script-tracker.md, "Checking a site"). The page is read with
// fetchPage, so it never reaches a private address; the page's body is
// never logged or kept, only what the check found in it.

import { normalizeHost, type Resolve } from "@pragnatics/core";
import { FetchError, failureKind, fetchPage, type Page } from "./fetcher.ts";

export type TagCheckResult =
  | "not_found"
  | "wont_run"
  | "wrong_site_id"
  | "domain_not_allowed"
  | "csp_blocks"
  | "ok"
  | "unreachable";

export interface TagCheckDetail {
  /** HTTP status of the page. */
  status?: number;
  /** The data-site found, when it differs. */
  foundSiteId?: string;
  /**
   * For wont_run, why browsers don't run the snippet: `consent` (type="text/plain", as
   * cookie and consent tools hold scripts back), `type` (another type that isn't
   * JavaScript), `module` (type="module") or `nomodule`.
   */
  reason?: WontRunReason;
  /** For csp_blocks: loading the script, sending hits, or both. */
  blocked?: ("script" | "send")[];
  /** The CSP directive that blocks, for example "script-src". */
  directive?: string;
}

export interface TagCheck {
  checkedAt: string;
  /** The page checked (its address after redirects). */
  url: string;
  /** Its hostname, for messages. */
  domain: string;
  cached: boolean;
  result: TagCheckResult;
  /** One or two plain sentences for the site owner. */
  message: string;
  detail: TagCheckDetail;
}

export type WontRunReason = "consent" | "type" | "module" | "nomodule";

export interface TagCheckInput {
  /** The tag's public ID (data-site). */
  siteId: string;
  /** The connector's hostnames (allowed domains). */
  hostnames: readonly string[];
  /** PRAGNATICS_PUBLIC_URL + PRAGNATICS_SCRIPT_PATH. */
  scriptUrl: string;
  /** PRAGNATICS_PUBLIC_URL + PRAGNATICS_COLLECT_PATH. */
  collectUrl: string;
  /** PRAGNATICS_PUBLIC_URL, named in the user agent. */
  publicUrl: string;
  /** The page to check; checked with checkUrl first. Default: https://<first hostname>/. */
  url?: string;
}

export interface TagCheckOptions {
  /** One request's time. Default 10 seconds. */
  timeoutMs?: number;
  /** The whole check's time, redirects and the http fallback included. Default 20 seconds. */
  totalMs?: number;
  /** The DNS lookup (tests: a fake DNS). */
  resolve?: Resolve;
  /** Local testing only: origins served elsewhere (fetchPage's routes). */
  routes?: Record<string, string>;
  now?: () => Date;
}

export const TAG_CHECK_LIMITS = {
  timeoutMs: 10_000,
  totalMs: 20_000,
  maxRedirects: 5,
  maxBytes: 2_000_000,
};

/** The user agent of the check: named, and not one site firewalls block as a crawler. */
export const tagCheckAgent = (publicUrl: string) =>
  `Mozilla/5.0 (compatible; Pragnatics-check/1.0; +${publicUrl.replace(/\/+$/, "")})`;

/** Thrown for an address the check won't open (answered 400). */
export class TagCheckRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TagCheckRefused";
  }
}

const allowedHost = (host: string, hostnames: readonly string[]) => {
  const h = normalizeHost(host);
  return hostnames.some((x) => normalizeHost(x) === h);
};

/** The page to check: http(s), and on one of the tag's hostnames (www. or not). */
export function checkUrl(url: string | undefined, hostnames: readonly string[]): string {
  if (!hostnames.length)
    throw new TagCheckRefused(
      "This tag has no site address yet. Add your site's address in Project settings, then check again.",
    );
  if (url === undefined) return `https://${hostnames[0]}/`;
  let u: URL;
  try {
    if (url.length > 2000) throw new Error("too long");
    u = new URL(url);
  } catch {
    throw new TagCheckRefused(
      "Send the page to check as a full address, like https://example.com/",
    );
  }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw new TagCheckRefused("The page to check must start with https:// or http://");
  if (!allowedHost(u.hostname, hostnames))
    throw new TagCheckRefused(
      `${u.hostname} isn't one of this tag's sites (${hostnames.join(", ")}). Check a page on one of them, or add it in Project settings.`,
    );
  u.username = "";
  u.password = "";
  u.hash = "";
  return u.toString();
}

// ---------------------------------------------------------------------------
// Reading the page's HTML: script tags, CSP meta tags and <base>.

export type Attrs = Map<string, string>;

const ENTITIES: Record<string, string> = {
  amp: "&",
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  nbsp: " ",
};
export const decodeEntities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (all, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[e.toLowerCase()] ?? all;
  });

/** Elements whose content is text, never tags. */
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noscript", "iframe"]);
const RAW_CLOSE_RES = new Map<string, RegExp>();

const SPACE = new Set(["\t", "\n", "\f", "\r", " "]);

/**
 * A tag's attributes as HTML's tokenizer reads them, from just after its name; returns
 * them and where the tag ends (just past its >, or the end of the page). A quote starts
 * a quoted value only right after =; an unquoted value runs to a space or >.
 */
export function readAttributes(html: string, from: number): { attrs: Attrs; end: number } {
  const attrs: Attrs = new Map();
  let i = from;
  const n = html.length;
  while (i < n) {
    const c = html[i] as string;
    if (SPACE.has(c) || c === "/") {
      i++;
      continue;
    }
    if (c === ">") return { attrs, end: i + 1 };
    // The name: up to a space, /, > or = (an = as its first character belongs to it).
    let j = i + 1;
    while (j < n && !SPACE.has(html[j] as string) && !"/>=".includes(html[j] as string)) j++;
    const name = html.slice(i, j).toLowerCase();
    while (j < n && SPACE.has(html[j] as string)) j++;
    let value = "";
    if (html[j] === "=") {
      j++;
      while (j < n && SPACE.has(html[j] as string)) j++;
      const q = html[j];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, j + 1);
        const stop = close < 0 ? n : close;
        value = html.slice(j + 1, stop);
        j = stop + 1;
      } else {
        const k = j;
        while (j < n && !SPACE.has(html[j] as string) && html[j] !== ">") j++;
        value = html.slice(k, j);
      }
    }
    // The first of an attribute given twice counts, as in browsers.
    if (!attrs.has(name)) attrs.set(name, decodeEntities(value));
    i = j;
  }
  return { attrs, end: n };
}

/** The start tags the check needs, in page order (tags in comments and scripts are skipped). */
export function scanTags(html: string, wanted: ReadonlySet<string>) {
  const found: { name: string; attrs: Attrs }[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      // <!--> and <!---> are empty comments; a comment ends at --> or --!>.
      if (html.startsWith(">", lt + 4)) i = lt + 5;
      else if (html.startsWith("->", lt + 4)) i = lt + 6;
      else {
        const re = /--!?>/g;
        re.lastIndex = lt + 4;
        const m = re.exec(html);
        i = m ? m.index + m[0].length : html.length;
      }
      continue;
    }
    // <!DOCTYPE …>, <![CDATA[…]> and <?…>: up to the first >.
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      i = gt < 0 ? html.length : gt + 1;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][^\t\n\f\r />]*)/.exec(html.slice(lt, lt + 64));
    if (!m) {
      i = lt + 1;
      continue;
    }
    const closing = m[1] === "/";
    const name = (m[2] as string).toLowerCase();
    const { attrs, end } = readAttributes(html, lt + m[0].length);
    i = end;
    if (closing) continue;
    if (wanted.has(name)) found.push({ name, attrs });
    if (RAW_TEXT.has(name)) {
      let close = RAW_CLOSE_RES.get(name);
      if (!close) {
        close = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi");
        RAW_CLOSE_RES.set(name, close);
      }
      close.lastIndex = i;
      i = close.exec(html)?.index ?? html.length;
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Content-Security-Policy: which directive applies, and whether it allows an address.

/** A policy: each directive's sources (the first time a directive is given counts). */
export type Policy = Map<string, string[]>;

/**
 * The enforced policies: every Content-Security-Policy header (a comma separates
 * policies in one header) and every <meta http-equiv="Content-Security-Policy">.
 * Content-Security-Policy-Report-Only only reports, so it isn't read.
 */
export function parsePolicies(headers: readonly string[], metas: readonly string[]): Policy[] {
  const one = (text: string): Policy | null => {
    const policy: Policy = new Map();
    for (const part of text.split(";")) {
      const tokens = part
        .trim()
        .split(/[\t\n\f\r ]+/)
        .filter(Boolean);
      const name = tokens[0]?.toLowerCase();
      if (!name || !/^[a-z0-9-]+$/.test(name) || policy.has(name)) continue;
      policy.set(name, tokens.slice(1));
    }
    return policy.size ? policy : null;
  };
  return [...headers.flatMap((h) => h.split(",")), ...metas]
    .map(one)
    .filter((p): p is Policy => p !== null);
}

const DEFAULT_PORT: Record<string, string> = {
  "http:": "80",
  "https:": "443",
  "ws:": "80",
  "wss:": "443",
};
const portOf = (u: URL) => u.port || DEFAULT_PORT[u.protocol] || "";
/** Schemes a source's scheme also allows (CSP Level 3, "scheme-part match"). */
const SCHEME_UPGRADES: Record<string, readonly string[]> = {
  "http:": ["https:"],
  "ws:": ["wss:", "http:", "https:"],
  "wss:": ["https:"],
};
/** A source's scheme allows the address's: the same, or a secure upgrade of it. */
const schemeMatches = (source: string, url: string) =>
  source === url || (SCHEME_UPGRADES[source]?.includes(url) ?? false);

/**
 * CSP Level 3 'self': the same host and the same port (both default for their schemes, or
 * the same number), and the address is https: or wss:, or both are plain http(:/ws:).
 * So http://example.com:8080 allows https://example.com:8080.
 */
function selfMatches(url: URL, self: URL) {
  if (url.hostname !== self.hostname) return false;
  // URL leaves out a scheme's default port, so "" is "the default" on both sides.
  if (url.port !== self.port) return false;
  return (
    url.protocol === "https:" ||
    url.protocol === "wss:" ||
    (self.protocol === "http:" && (url.protocol === "http:" || url.protocol === "ws:"))
  );
}

const decodePath = (p: string) => {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
};

/** Whether one source expression allows an address (CSP Level 3, URL sources only). */
export function sourceMatches(source: string, url: URL, self: URL): boolean {
  const s = source.toLowerCase();
  if (s === "*")
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === self.protocol;
  if (s === "'self'") return selfMatches(url, self);
  if (s.startsWith("'")) return false;
  const scheme = /^([a-z][a-z0-9+.-]*:)$/.exec(s);
  if (scheme) return schemeMatches(scheme[1] as string, url.protocol);
  const m =
    /^(?:([a-z][a-z0-9+.-]*:)\/\/)?(\*|(?:\*\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?)(?::(\*|\d+))?(\/[^?#]*)?$/.exec(
      s,
    );
  if (!m) return false;
  const [, srcScheme, srcHost = "", srcPort, srcPath] = m;
  if (!schemeMatches(srcScheme ?? self.protocol, url.protocol)) return false;
  const host = srcHost.replace(/\.$/, "");
  if (host !== "*") {
    if (host.startsWith("*.")) {
      if (!url.hostname.endsWith(host.slice(1))) return false;
    } else if (url.hostname !== host) return false;
  }
  const port = portOf(url);
  if (srcPort === undefined) {
    if (port !== DEFAULT_PORT[url.protocol]) return false;
  } else if (srcPort !== "*" && srcPort !== port && !(srcPort === "80" && port === "443"))
    return false;
  if (srcPath && srcPath !== "/") {
    const want = decodePath(srcPath);
    const have = decodePath(url.pathname);
    if (want.endsWith("/") ? !have.startsWith(want) : have !== want) return false;
  }
  return true;
}

/** Whether a source list allows an address. An empty list or 'none' allows nothing. */
export const listMatches = (sources: readonly string[], url: URL, self: URL) =>
  sources.some((s) => sourceMatches(s, url, self));

/** The first of `names` the policy has: the directive that applies. */
const effective = (policy: Policy, names: readonly string[]) => {
  for (const name of names) {
    const sources = policy.get(name);
    if (sources) return { name, sources };
  }
  return null;
};

export const SCRIPT_DIRECTIVES = ["script-src-elem", "script-src", "default-src"] as const;
export const CONNECT_DIRECTIVES = ["connect-src", "default-src"] as const;

/** The hashes in an integrity value (`sha256-…`, `sha384-…`, `sha512-…`; options after ? dropped). */
const integrityHashes = (integrity: string | undefined) =>
  (integrity ?? "")
    .split(/[\t\n\f\r ]+/)
    .map((h) => h.split("?")[0] as string)
    .filter((h) => /^sha(?:256|384|512)-/i.test(h));

/**
 * Whether a policy lets the tag load. A nonce the policy lists counts, and so does an
 * integrity value whose every hash the policy lists (CSP Level 3, for scripts with a src).
 * With 'strict-dynamic' addresses don't count, so only a nonce or hash does (`strictDynamic`
 * says so, for the message); this response's nonce is the one compared, which is what
 * the browser does with this page.
 */
export function scriptAllowed(
  policy: Policy,
  url: URL,
  self: URL,
  tag: { nonce?: string; integrity?: string },
): { allowed: boolean; strictDynamic: boolean; directive: string | null } {
  const d = effective(policy, SCRIPT_DIRECTIVES);
  if (!d) return { allowed: true, strictDynamic: false, directive: null };
  const strictDynamic = d.sources.some((s) => s.toLowerCase() === "'strict-dynamic'");
  // Keywords and algorithm names are matched without case, nonce and hash values exactly.
  const nonce =
    Boolean(tag.nonce) &&
    d.sources.some((s) => /^'nonce-/i.test(s) && s.slice(7) === `${tag.nonce}'`);
  const norm = (h: string) => h.replace(/^sha\d+-/i, (a) => a.toLowerCase());
  const listed = new Set(
    d.sources.filter((s) => /^'sha(?:256|384|512)-.*'$/i.test(s)).map((s) => norm(s.slice(1, -1))),
  );
  const hashes = integrityHashes(tag.integrity);
  const hash = hashes.length > 0 && hashes.every((h) => listed.has(norm(h)));
  if (nonce || hash) return { allowed: true, strictDynamic, directive: d.name };
  if (strictDynamic) return { allowed: false, strictDynamic, directive: d.name };
  return { allowed: listMatches(d.sources, url, self), strictDynamic, directive: d.name };
}

/** Whether a policy lets the page send to an address (fetch and sendBeacon: connect-src). */
export function sendAllowed(policy: Policy, url: URL, self: URL) {
  const d = effective(policy, CONNECT_DIRECTIVES);
  if (!d) return { allowed: true, directive: null };
  return { allowed: listMatches(d.sources, url, self), directive: d.name };
}

// ---------------------------------------------------------------------------
// The check.

const sameScript = (src: URL, scriptUrl: URL) =>
  src.origin === scriptUrl.origin && src.pathname === scriptUrl.pathname;

/** HTML's JavaScript MIME types: a script with one of these types (or none) is classic. */
const JS_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);

/**
 * How a browser treats a <script src>: run as a classic script (what the tracker needs:
 * a module has no document.currentScript), or why not. As HTML says, the type is
 * matched exactly (trimmed, any case), so "text/javascript; charset=utf-8" doesn't run.
 */
function scriptKind(attrs: Attrs): "classic" | WontRunReason {
  const type = attrs.get("type")?.trim().toLowerCase() ?? "";
  if (type === "module") return "module";
  if (type && !JS_TYPES.has(type)) return type === "text/plain" ? "consent" : "type";
  return attrs.has("nomodule") ? "nomodule" : "classic";
}

/** When a classic script runs: in page order, but plain ones first, then defer, then async (order unknown, taken last). */
const runOrder = (attrs: Attrs) => (attrs.has("async") ? 2 : attrs.has("defer") ? 1 : 0);

/** Text from the page, safe to put in a message: no control characters, cut short. */
const shown = (s: string, max = 40) => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters removed
  const clean = s.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

const isHtml = (page: Page) => {
  const type = (page.headers["content-type"]?.[0] ?? "").toLowerCase();
  if (type) return /\b(?:text\/html|application\/xhtml\+xml)\b/.test(type);
  return /^\s*(?:<!doctype html|<html|<head|<!--)/i.test(page.body ?? "");
};

/**
 * A firewall's challenge page (Cloudflare's "Just a moment…" and the like). Its markers in
 * the body count only on an error status: Cloudflare adds its challenge script to ordinary
 * pages too.
 */
const isChallenge = (page: Page) =>
  (page.headers["cf-mitigated"] ?? []).some((v) => v.toLowerCase() === "challenge") ||
  ((page.status < 200 || page.status > 299) &&
    (/<title>\s*(?:just a moment|attention required|access denied)/i.test(page.body ?? "") ||
      /\/cdn-cgi\/challenge-platform\//.test(page.body ?? "")));

const AFTER_ADDING =
  "If you just added it, your site's cache or CDN may still be serving the old page. If you add it with a tag manager or your app's own code, this check can't see it; open your site and the status updates when the first visit arrives.";

const OK_TAIL =
  "If no visit shows up after you open your site, an ad blocker or privacy setting in your own browser may be stopping it: try a private window, or a different browser. A browser where localStorage has pragnatics.disabled set never sends visits.";

/**
 * Opens the page and says what stops the tag, or that it looks right. Never throws for
 * the page's sake (an unreachable page is a result); throws TagCheckRefused for an
 * address it won't open.
 */
export async function checkTag(
  input: TagCheckInput,
  options: TagCheckOptions = {},
): Promise<TagCheck> {
  const now = options.now ?? (() => new Date());
  const requested = checkUrl(input.url, input.hostnames);
  const totalMs = options.totalMs ?? TAG_CHECK_LIMITS.totalMs;
  const fetchOptions = {
    maxBytes: TAG_CHECK_LIMITS.maxBytes,
    maxRedirects: TAG_CHECK_LIMITS.maxRedirects,
    timeoutMs: options.timeoutMs ?? TAG_CHECK_LIMITS.timeoutMs,
    // One deadline for the whole check (the real clock: `now` may be a test's fixed date).
    deadline: Date.now() + totalMs,
    userAgent: tagCheckAgent(input.publicUrl),
    resolve: options.resolve,
    routes: options.routes,
  };
  const answer = (
    url: string,
    result: TagCheckResult,
    message: string,
    detail: TagCheckDetail = {},
  ): TagCheck => ({
    checkedAt: now().toISOString(),
    url,
    domain: new URL(url).hostname,
    cached: false,
    result,
    message,
    detail,
  });

  let page: Page;
  try {
    page = await fetchPage(requested, fetchOptions);
  } catch (error) {
    // No address was given and https doesn't answer at all: the site may be http only.
    const kind = failureKind(error);
    if (input.url === undefined && (kind === "unavailable" || kind === "tls")) {
      const plain = requested.replace(/^https:/, "http:");
      try {
        page = await fetchPage(plain, fetchOptions);
      } catch {
        return answer(
          requested,
          "unreachable",
          failedMessage(requested, error, fetchOptions.timeoutMs, totalMs, plain),
        );
      }
    } else
      return answer(
        requested,
        "unreachable",
        failedMessage(requested, error, fetchOptions.timeoutMs, totalMs),
      );
  }

  const finalUrl = new URL(page.finalUrl);
  const at = page.finalUrl;
  const status = page.status;
  if (isChallenge(page) || status === 403)
    return answer(
      at,
      "unreachable",
      `Your site's firewall stopped this check (HTTP ${status}), so Pragnatics couldn't look at ${at}. The script may still work for real visitors: open your site, and the status updates when the first visit arrives.`,
      { status },
    );
  if (status < 200 || status > 299)
    return answer(
      at,
      "unreachable",
      `Could not open ${at} (HTTP ${status}). Check the address, or try again in a minute.`,
      { status },
    );
  if (!isHtml(page) || page.body === null)
    return answer(
      at,
      "unreachable",
      `${at} isn't a web page (${shown(page.headers["content-type"]?.[0] ?? "no content type")}). Check a page of your site that visitors open.`,
      { status },
    );

  const domain = finalUrl.hostname;
  const offSite = !allowedHost(domain, input.hostnames);
  const tags = scanTags(page.body, new Set(["script", "meta", "base"]));
  const baseHref = tags.find((t) => t.name === "base" && t.attrs.get("href"))?.attrs.get("href");
  let base = finalUrl;
  try {
    if (baseHref) base = new URL(baseHref, finalUrl);
  } catch {}
  const scriptUrl = new URL(input.scriptUrl);
  // Pragnatics snippets: this server's script, or a copy the site serves itself with this
  // tag's site ID. A snippet without src is no snippet.
  const snippets = tags
    .filter((t) => t.name === "script")
    .map((t, index) => {
      let src: URL | null = null;
      try {
        const raw = t.attrs.get("src");
        if (raw?.trim()) src = new URL(raw.trim(), base);
      } catch {}
      return { attrs: t.attrs, src, site: t.attrs.get("data-site"), index };
    })
    .filter(
      (s): s is typeof s & { src: URL } =>
        s.src !== null && (sameScript(s.src, scriptUrl) || s.site?.trim() === input.siteId),
    );
  const right = (s: { site?: string }) => s.site === input.siteId;
  // The tracker runs once per page: the first copy to run with a data-site wins (one
  // without data-site does nothing and lets a later one run).
  const runs = snippets
    .filter((s) => scriptKind(s.attrs) === "classic")
    .sort((x, y) => runOrder(x.attrs) - runOrder(y.attrs) || x.index - y.index);
  const tag = runs.find((s) => s.site);

  // A redirect to a site that isn't the tag's: only useful to look further when the tag is
  // there (the site moved, and its new address isn't one of the tag's yet).
  if (offSite && !(tag && right(tag)))
    return answer(
      at,
      "unreachable",
      `${requested} redirects to ${at}, which isn't one of this tag's sites. Check the address, or check a page that stays on your site.`,
      { status },
    );
  if (!snippets.length)
    return answer(
      at,
      "not_found",
      `Still could not find the Pragnatics script on ${domain}. ${AFTER_ADDING}`,
      { status },
    );
  if (!tag) {
    // No copy runs with a site ID: one browsers won't run says why (the right one first).
    const held = snippets.filter((s) => scriptKind(s.attrs) !== "classic");
    const first = held.find((s) => s.site?.trim() === input.siteId) ?? held[0];
    if (first) {
      const reason = scriptKind(first.attrs) as WontRunReason;
      return answer(at, "wont_run", wontRunMessage(reason, domain, first.attrs), {
        status,
        reason,
      });
    }
    return answer(
      at,
      "wrong_site_id",
      `The script on ${domain} has no site ID (data-site). Copy the snippet again from this page.`,
      { status },
    );
  }
  if (!right(tag)) {
    const found = (tag.site as string).trim();
    const later = runs.some((s) => s !== tag && right(s));
    const message =
      found === input.siteId
        ? `The site ID (data-site) in the script on ${domain} has extra spaces. Remove them, or copy the snippet again from this page.`
        : !found
          ? `The script on ${domain} has no site ID (data-site). Copy the snippet again from this page.`
          : later
            ? `${domain} has more than one Pragnatics snippet, and only the first one runs: it has a different site ID (${shown(found, 24)}). Remove it and keep the snippet copied from this page.`
            : `The script on ${domain} has a different site ID (${shown(found, 24)}). Copy the snippet again from this page.`;
    return answer(
      at,
      "wrong_site_id",
      message,
      found && found !== input.siteId ? { status, foundSiteId: shown(found, 64) } : { status },
    );
  }
  if (offSite)
    return answer(
      at,
      "domain_not_allowed",
      `${requested} redirects to ${domain}, which isn't one of this tag's sites, so its visits aren't counted. Add ${domain} in Project settings.`,
      { status },
    );
  const bare = (h: string) =>
    h
      .trim()
      .toLowerCase()
      .replace(/^www\./, "");
  const domains = (tag.attrs.get("data-domains") ?? "").split(",").map(bare).filter(Boolean);
  if (domains.length && !domains.includes(bare(domain)))
    return answer(
      at,
      "domain_not_allowed",
      `The snippet on ${domain} has data-domains="${shown(domains.join(","), 80)}", which leaves out ${domain}, so the script sends nothing there. Add ${domain} to data-domains, or remove data-domains from the snippet.`,
      { status },
    );

  // Where the script sends: data-api, else /api/p on the script's own server (as the script does).
  const src = tag.src;
  let sendTo: URL;
  try {
    sendTo = new URL(tag.attrs.get("data-api") || "/api/p", src.origin);
  } catch {
    sendTo = new URL(input.collectUrl);
  }
  const policies = parsePolicies(
    page.headers["content-security-policy"] ?? [],
    tags
      .filter(
        (t) =>
          t.name === "meta" &&
          t.attrs.get("http-equiv")?.trim().toLowerCase() === "content-security-policy",
      )
      .map((t) => t.attrs.get("content") ?? ""),
  );
  const blocks: {
    what: "script" | "send";
    directive: string;
    origin: string;
    strictDynamic?: boolean;
  }[] = [];
  const nonce = tag.attrs.get("nonce");
  const integrity = tag.attrs.get("integrity");
  for (const policy of policies) {
    const s = scriptAllowed(policy, src, finalUrl, { nonce, integrity });
    if (!s.allowed && !blocks.some((b) => b.what === "script"))
      blocks.push({
        what: "script",
        directive: s.directive as string,
        origin: src.origin,
        strictDynamic: s.strictDynamic,
      });
    const c = sendAllowed(policy, sendTo, finalUrl);
    if (!c.allowed && !blocks.some((b) => b.what === "send"))
      blocks.push({ what: "send", directive: c.directive as string, origin: sendTo.origin });
  }
  if (blocks.length) {
    const script = blocks.find((b) => b.what === "script");
    const send = blocks.find((b) => b.what === "send");
    const what = script && send ? "load or to send visits" : script ? "load" : "send visits";
    const detail = {
      status,
      blocked: blocks.map((b) => b.what),
      directive: (script ?? send)?.directive,
    };
    const rules = "Your site's security rules (Content-Security-Policy)";
    // With 'strict-dynamic' an address in script-src is ignored: only the page's nonce or a
    // listed hash lets the script load.
    if (script?.strictDynamic)
      return answer(
        at,
        "csp_blocks",
        [
          `${rules} don't allow the script to ${what}.`,
          nonce ? "The snippet's nonce isn't the one this page allows." : "",
          `The rules use 'strict-dynamic', so the snippet needs your page's nonce: add nonce="…" with the same nonce your site's other scripts use (it changes on every page load), or an integrity hash the rules list.`,
          send ? `To send visits, add ${send.origin} to ${send.directive}.` : "",
        ]
          .filter(Boolean)
          .join(" "),
        detail,
      );
    const fixes =
      script && send && script.directive === send.directive && script.origin === send.origin
        ? `add ${script.origin} to ${script.directive}`
        : blocks.map((b) => `add ${b.origin} to ${b.directive}`).join(", and ");
    return answer(
      at,
      "csp_blocks",
      `${rules} don't allow the script to ${what}: ${fixes}.`,
      detail,
    );
  }
  return answer(at, "ok", `The script is on ${domain} and set up correctly. ${OK_TAIL}`, {
    status,
  });
}

/** Why browsers won't run the snippet, and what to do. */
function wontRunMessage(reason: WontRunReason, domain: string, attrs: Attrs) {
  if (reason === "consent")
    return `The Pragnatics script on ${domain} has type="text/plain": a cookie or consent tool is holding it back until the visitor agrees, so it runs only for visitors who accept. If that's what you want, this is expected; otherwise allow the script in your consent tool.`;
  if (reason === "module")
    return `The Pragnatics script on ${domain} has type="module", but it only works as a plain script. Remove type="module" from the snippet.`;
  if (reason === "nomodule")
    return `The Pragnatics script on ${domain} has nomodule, so current browsers skip it. Remove nomodule from the snippet.`;
  return `The Pragnatics script on ${domain} has type="${shown(attrs.get("type") ?? "")}", so browsers don't run it as JavaScript. Remove the type attribute, or copy the snippet again from this page.`;
}

/** The message for a page that couldn't be opened at all. */
function failedMessage(
  url: string,
  error: unknown,
  timeoutMs: number,
  totalMs: number,
  plain?: string,
) {
  const kind = failureKind(error);
  const code = error instanceof FetchError ? error.code : "";
  const also = plain ? ` (${plain} didn't answer either)` : "";
  if (kind === "blocked")
    return `Could not open ${url}: it is at a private or local address, which Pragnatics never opens.`;
  if (kind === "tls")
    return `Could not open ${url}: its HTTPS certificate isn't valid${code ? ` (${code})` : ""}${also}. Fix the certificate, then check again.`;
  if (code === "ETOOMANYREDIRECTS")
    return `Could not open ${url}: it redirects more than ${TAG_CHECK_LIMITS.maxRedirects} times. Check the address, or check a page that doesn't redirect.`;
  if (code === "EDEADLINE")
    return `Could not open ${url}: the check took longer than ${Math.round(totalMs / 100) / 10} seconds in all${also}. Check the address, or try again in a minute.`;
  if (code === "ETOOBIG")
    return `Could not check ${url}: the page is larger than ${TAG_CHECK_LIMITS.maxBytes / 1_000_000} MB.`;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return `Could not open ${url}: its address isn't found (DNS). Check the address, or try again in a minute.`;
  const why =
    kind === "unavailable"
      ? code === "ETIMEDOUT"
        ? `no answer in ${Math.round(timeoutMs / 100) / 10} seconds`
        : "no answer"
      : code === "ERESPONSETIMEOUT"
        ? "the page took too long"
        : "the request failed";
  return `Could not open ${url} (${why})${also}. Check the address, or try again in a minute.`;
}
