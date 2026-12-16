// URL matching: turns any URL into one page key. Every place that stores or looks up a page key builds it here
// (pageviews, events, GA4 totals, Search Console, Bing, ad networks, the site
// reader, page group lists), so two spellings of one address always meet.

export interface PageKeySettings {
  /**
   * The site's own hostnames, main one first. Empty means every hostname is
   * the site. `www.` is ignored, so `www.example.com` and `example.com` are
   * always one site.
   */
  hostnames: readonly string[];
  /** Lowercase the path, so /About and /about are one page. */
  lowercasePaths: boolean;
  /** Query parameters kept in the page key. Everything else is removed. */
  queryAllowlist: readonly string[];
  /**
   * Treat /page and /page/ as one page, and /index.html as its folder
   * (/docs/index.html is /docs). Default true.
   */
  mergeSlashes?: boolean;
  /**
   * Treat every hostname in `hostnames` as one site: keys are paths only.
   * When false, only the main (first) hostname gives plain paths; the others
   * keep their hostname (`docs.example.com/help`). Left out it is true, the
   * rule before it could be set, so a caller that doesn't pass it keeps its
   * keys. Connectors store their own value (new ones: false).
   */
  mergeHostnames?: boolean;
}

export interface PageKeyResult {
  pageKey: string;
  /** False when the hostname is not one of the site's hostnames. */
  matched: boolean;
}

/**
 * A hostname as page keys use it: lowercase, without `www.`, port and
 * trailing dot (`WWW.Example.COM.:443` is `example.com`). A hostname with
 * letters outside A-Z is written in its ASCII (punycode) form, as browsers
 * send it, so `bücher.example` and `xn--bcher-kva.example` are one site.
 */
const CLEAN_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const NON_ASCII_RE = /[^ -~]/;

export function normalizeHost(host: string): string {
  if (host.length > 0 && !host.startsWith("www.") && CLEAN_HOST_RE.test(host)) return host;
  let h = host.trim().toLowerCase().replace(/:\d+$/, "").replace(/\.+$/, "");
  if (NON_ASCII_RE.test(h))
    try {
      h = new URL(`http://${h}/`).hostname;
    } catch {
      // Not a hostname URL accepts: kept as written.
    }
  return h.replace(/^www\./, "");
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const UTF8_ENCODER = new TextEncoder();

interface CompiledSettings {
  hostRef: readonly string[];
  hostLen: number;
  allowRef: readonly string[];
  allowLen: number;
  siteHosts: string[];
  hostSet: Set<string>;
  allowlist: Set<string> | null;
}

const compiledSettingsCache = new WeakMap<PageKeySettings, CompiledSettings>();

function compileSettings(settings: PageKeySettings): CompiledSettings {
  const cached = compiledSettingsCache.get(settings);
  if (
    cached &&
    cached.hostRef === settings.hostnames &&
    cached.hostLen === settings.hostnames.length &&
    cached.allowRef === settings.queryAllowlist &&
    cached.allowLen === settings.queryAllowlist.length
  )
    return cached;
  const siteHosts = settings.hostnames.map(normalizeHost).filter(Boolean);
  const compiled: CompiledSettings = {
    hostRef: settings.hostnames,
    hostLen: settings.hostnames.length,
    allowRef: settings.queryAllowlist,
    allowLen: settings.queryAllowlist.length,
    siteHosts,
    hostSet: new Set(siteHosts),
    allowlist: settings.queryAllowlist.length > 0 ? new Set(settings.queryAllowlist) : null,
  };
  compiledSettingsCache.set(settings, compiled);
  return compiled;
}

/** RFC 3986 unreserved characters: the same whether written plainly or encoded. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
/**
 * ASCII a path can't hold as it is (the WHATWG path percent-encode set, less
 * `#` and `?`, which end the path before this): always written encoded.
 */
const mustEncode = (ch: string) => {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || code === 0x7f || '"<>`{}'.includes(ch);
};

const hex = (byte: number) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;

/** How many bytes a UTF-8 sequence takes, from its first byte (0: not a first byte). */
const utf8Length = (byte: number) =>
  byte >= 0xc2 && byte <= 0xdf
    ? 2
    : byte >= 0xe0 && byte <= 0xef
      ? 3
      : byte >= 0xf0 && byte <= 0xf4
        ? 4
        : 0;

/**
 * One spelling of a path:
 * - encoded letters, digits and `-._~` are decoded (`%41` is `A`)
 * - encoded UTF-8 is decoded (`/caf%C3%A9` is `/café`)
 * - other encoded ASCII stays encoded, hex in capitals (`%2f` is `%2F`), since
 *   `/a%2Fb` and `/a/b` can be different pages
 * - spaces, quotes, `<>`, backticks, `{}` and control characters are encoded
 *   (`/my page` is `/my%20page`)
 * - an encoded byte that isn't part of valid UTF-8 stays encoded
 *
 * With `lowercase`, the letters are lowercased, never the hex of what stays encoded.
 */
export function canonicalPath(path: string, lowercase = false): string {
  if (!path.includes("%") && !/[^\x21-\x7e]|["<>`{}]/.test(path))
    return lowercase ? path.toLowerCase() : path;
  // Tokens: a literal character, or a byte written as %XX.
  const tokens: (string | number)[] = [];
  for (let i = 0; i < path.length; ) {
    if (path[i] === "%" && /^[0-9a-fA-F]{2}$/.test(path.slice(i + 1, i + 3))) {
      tokens.push(Number.parseInt(path.slice(i + 1, i + 3), 16));
      i += 3;
    } else {
      const ch = String.fromCodePoint(path.codePointAt(i) as number);
      tokens.push(ch);
      i += ch.length;
    }
  }
  let out = "";
  const literal = (text: string) => {
    out += lowercase ? text.toLowerCase() : text;
  };
  for (let i = 0; i < tokens.length; ) {
    const t = tokens[i] as string | number;
    if (typeof t === "string") {
      if (t.length === 1 && mustEncode(t)) out += hex(t.charCodeAt(0));
      else literal(t);
      i++;
      continue;
    }
    if (t < 0x80) {
      const ch = String.fromCharCode(t);
      if (UNRESERVED.test(ch)) literal(ch);
      else out += hex(t);
      i++;
      continue;
    }
    // Encoded UTF-8: decoded only when the whole sequence is there and valid.
    const length = utf8Length(t);
    const bytes = tokens.slice(i, i + length);
    if (length > 0 && bytes.length === length && bytes.every((b) => typeof b === "number")) {
      try {
        // ignoreBOM: an encoded U+FEFF is a character of the path, not a byte order mark.
        const text = UTF8_DECODER.decode(Uint8Array.from(bytes as number[]));
        literal(text);
        i += length;
        continue;
      } catch {
        // Not valid UTF-8: kept encoded below.
      }
    }
    out += hex(t);
    i++;
  }
  return out;
}

/**
 * Builds the page key for a URL.
 *
 * - keeps only the path, without `#fragment`; a `?` in `path` starts the query
 * - writes the path one way (canonicalPath): `/café` and `/caf%C3%A9` are one key
 * - removes query parameters, except allowlisted ones (kept in sorted order)
 * - with mergeSlashes (the default), removes the trailing slash and treats
 *   `/index.html` as its folder
 * - lowercases the path when lowercasePaths is on
 * - `www.example.com` is `example.com`. With several hostnames and
 *   mergeHostnames off, pages on a hostname after the first keep it:
 *   `docs.example.com/help`.
 * - URLs on hostnames that aren't the site's get a key that starts with the
 *   hostname (`other.com/path`) and `matched: false`, so they never mix with
 *   the site's own pages.
 */
export function buildPageKey(
  url: { hostname?: string | null; path: string; query?: string | null },
  settings: PageKeySettings,
): PageKeyResult {
  const hash = url.path.indexOf("#");
  let path = hash >= 0 ? url.path.slice(0, hash) : url.path;
  let query = url.query;
  const mark = path.indexOf("?");
  if (mark >= 0) {
    query ??= path.slice(mark + 1);
    path = path.slice(0, mark);
  }
  if (!path.startsWith("/")) path = `/${path}`;
  path = canonicalPath(path, settings.lowercasePaths);
  if (path.includes("//")) path = path.replace(/\/{2,}/g, "/");
  if (settings.mergeSlashes !== false) {
    if (
      path.length >= 10 &&
      (path.endsWith("l") || path.endsWith("L") || path.endsWith("m") || path.endsWith("M"))
    )
      path = path.replace(/\/index\.html?$/i, "/");
    if (path.length > 1 && path.endsWith("/")) path = path.replace(/\/+$/, "");
  }

  const compiled = compileSettings(settings);
  let key = path;
  if (query && compiled.allowlist) {
    const allowed = compiled.allowlist;
    const raw = query.startsWith("?") ? query.slice(1) : query;
    const params = new URLSearchParams(raw);
    const kept: [string, string][] = [];
    for (const entry of params.entries()) if (allowed.has(entry[0])) kept.push(entry);
    if (kept.length > 1) kept.sort(([a], [b]) => a.localeCompare(b));
    if (kept.length > 0) key += `?${new URLSearchParams(kept).toString()}`;
  }

  const host = url.hostname ? normalizeHost(url.hostname) : "";
  const { siteHosts, hostSet } = compiled;
  if (siteHosts.length === 0 || host === "") return { pageKey: key, matched: true };
  if (!hostSet.has(host)) return { pageKey: `${host}${key}`, matched: false };
  const merged = settings.mergeHostnames !== false || host === siteHosts[0];
  return { pageKey: merged ? key : `${host}${key}`, matched: true };
}

/**
 * The page key of a page as a service gives it: a full URL
 * (`https://www.example.com/blog/`) or a path (`/blog?id=1`). Text that is
 * neither is kept as it is (for example GA4's `(not set)`).
 */
export function pageKeyOf(page: string, settings: PageKeySettings): string {
  if (/^https?:\/\//i.test(page)) {
    try {
      const url = new URL(page);
      return buildPageKey(
        { hostname: url.hostname, path: url.pathname, query: url.search },
        settings,
      ).pageKey;
    } catch {
      return page;
    }
  }
  return page.startsWith("/") ? buildPageKey({ path: page }, settings).pageKey : page;
}

/**
 * The page key of an ad network's page (the ad sync stores it, the re-count
 * builds it again, so both must be this one function). A full `http(s)://`
 * URL keeps its hostname; anything else is read as an address on the site,
 * the way a browser reads a link: `//example.com/z` is on example.com,
 * `example.com/x` and `slug/x` are paths (`/example.com/x`, `/slug/x`), dot
 * segments are resolved (`/a/../b` is `/b`) and spaces encoded. Text no URL
 * parser accepts is kept as it is.
 */
export function adPageKey(page: string, settings: PageKeySettings): string {
  try {
    const url = /^https?:\/\//i.test(page) ? new URL(page) : new URL(page, "http://path.invalid");
    return buildPageKey(
      {
        hostname: url.hostname === "path.invalid" ? null : url.hostname,
        path: url.pathname,
        query: url.search,
      },
      settings,
    ).pageKey;
  } catch {
    return page;
  }
}

/**
 * A stored page key built again with other page rules, for what keeps only
 * the key (page group lists and rules): `/Guide` is `/guide` once paths are
 * lowercased, `/caf%c3%a9` is `/café`, and `docs.example.com/help` is `/help`
 * once hostnames are merged. Text that is not a key (`(not set)`) is kept.
 */
export function storedPageKey(key: string, settings: PageKeySettings): string {
  if (key.startsWith("/")) return buildPageKey({ path: key }, settings).pageKey;
  const slash = key.indexOf("/");
  const host = slash > 0 ? key.slice(0, slash) : "";
  if (!/^[^\s/?#@]+\.[^\s/?#@]+$/.test(host)) return key;
  return buildPageKey({ hostname: host, path: key.slice(slash) }, settings).pageKey;
}

/** A hex digit as a regular expression: both cases of a letter. */
const hexDigit = (d: string) => (/[a-f]/i.test(d) ? `[${d.toUpperCase()}${d.toLowerCase()}]` : d);

/**
 * The kept query parameter names (`queryAllowlist`) as one regular
 * expression, in every spelling buildPageKey reads as that name: each
 * character as itself or percent-encoded (`id`, `%69d`, `%49`… for `I`),
 * hex in either case; a `+` only encoded (a bare `+` is a space). A `%` in
 * a name is itself when the two characters after it are not both hex digits,
 * as URLSearchParams reads it: `q%4%31` is the name `q%41`, while `q%41` is
 * `qA`. Written so RE2 (GA4), JavaScript and PostgreSQL read it alike (no
 * look-ahead). Match it at a parameter's start and before its `=`, `&` or
 * end: `[?&]` + this + `(=|&|$)`. Names are well formed (checkPageRules):
 * a name with U+FFFD would also be any broken UTF-8, which no pattern says.
 *
 * Node's URLSearchParams reads a name with an encoded byte and a bare `%`
 * byte by byte, each character as one byte: `é%4%31` is `\uFFFD%41`, not
 * `é%41`. So a name with both a `%` and a character past ASCII is matched
 * only in the spellings read as the name: no bare `%` (each `%` written
 * `%25`), or nothing past ASCII written plainly, or nothing encoded at all.
 */
export function keptParamNames(allowlist: readonly string[]): string {
  const encoded = (ch: string) =>
    [...UTF8_ENCODER.encode(ch)]
      .map((b) => {
        const hex = b.toString(16).padStart(2, "0");
        return `%${hexDigit(hex[0] as string)}${hexDigit(hex[1] as string)}`;
      })
      .join("");
  const escapeRe = (ch: string) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  /** A character other than `%`: itself (not `+`) or encoded. */
  const any = (ch: string) => (ch === "+" ? encoded(ch) : `(?:${escapeRe(ch)}|${encoded(ch)})`);
  const isHex = (ch: string | undefined) => ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
  /**
   * The name's spellings; `bare`: a `%` may be written bare; `plain`: a
   * character past ASCII may be written as itself.
   */
  const spell = (name: string, bare: boolean, plain: boolean) => {
    const chars = [...name];
    let out = "";
    for (let i = 0; i < chars.length; ) {
      const ch = chars[i] as string;
      if (ch !== "%") {
        out += plain || ch.charCodeAt(0) < 0x80 ? any(ch) : encoded(ch);
        i++;
        continue;
      }
      const [a, b] = [chars[i + 1], chars[i + 2]];
      if (!isHex(a) || !isHex(b)) {
        // Whatever follows, a bare % is read as itself.
        out += bare ? "(?:%|%25)" : "%25";
        i++;
        continue;
      }
      // The next two are hex digits: a bare % only when they are not both
      // written plainly (`%4%31`, `%%341`).
      const [x, y] = [a as string, b as string];
      out += bare
        ? `(?:%25${any(x)}${any(y)}|%(?:${encoded(x)}${any(y)}|${escapeRe(x)}${encoded(y)}))`
        : `%25${any(x)}${any(y)}`;
      i += 3;
    }
    return out;
  };
  const names = (name: string) => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII is U+0000–U+007F.
    if (!name.includes("%") || /^[\u0000-\u007f]*$/.test(name)) return spell(name, true, true);
    const ways = [spell(name, false, true), spell(name, true, false)];
    // Nothing encoded: read as written (no `+`, which is a space, and no `%`
    // before two hex digits, which is a byte).
    if (!name.includes("+") && !/%[0-9a-fA-F]{2}/.test(name))
      ways.push([...name].map(escapeRe).join(""));
    return `(?:${ways.join("|")})`;
  };
  return `(?:${allowlist.map(names).join("|")})`;
}

/** Path rule kinds (page group rules) whose value is part of a page key. */
const STARTS_WITH_RULES = new Set(["starts_with", "exclude_starts_with"]);

/**
 * A page group path rule's value (`starts_with`, `ends_with`, `contains` and
 * their `exclude_` kinds) as stored: written like page keys (canonicalPath,
 * lowercased when the rules lowercase paths), so `/caf%C3%A9/` matches the
 * key `/café`; a `starts_with` value without its trailing slash.
 */
export function pathRuleValue(kind: string, value: string, settings: PageKeySettings): string {
  let clean = canonicalPath(value.trim(), settings.lowercasePaths);
  if (STARTS_WITH_RULES.has(kind) && clean.length > 1) clean = clean.replace(/\/+$/, "");
  return clean;
}

/**
 * A search for pages, lowercased, in each spelling a stored page key may
 * hold it: as typed, and written as page keys write paths (canonicalPath),
 * so `99 nights` also finds `/99%20nights` and `caf%C3%A9` finds `/café`.
 * Match a key (lowercased) that holds any of them.
 */
export function searchSpellings(search: string): string[] {
  const typed = search.toLowerCase();
  const keyed = canonicalPath(search).toLowerCase();
  return keyed === typed ? [typed] : [typed, keyed];
}

/** The rules a new site starts with, before its own data says otherwise. */
export const DEFAULT_PAGE_KEY_SETTINGS = {
  hostnames: [] as string[],
  lowercasePaths: true,
  queryAllowlist: [] as string[],
  mergeSlashes: true,
  mergeHostnames: false,
} satisfies Required<PageKeySettings>;

/**
 * Whether paths look case-sensitive: the same path in two spellings that
 * differ only in case (`/About` and `/about`). Used to suggest
 * lowercasePaths when a site is added. Answers the first such pair, or null.
 */
export function caseVariants(paths: Iterable<string>): [string, string] | null {
  const seen = new Map<string, string>();
  for (const raw of paths) {
    if (!raw.startsWith("/")) continue;
    const path = canonicalPath(raw.split(/[?#]/)[0] ?? "/");
    const lower = path.toLowerCase();
    const other = seen.get(lower);
    if (other !== undefined && other !== path) return [other, path];
    seen.set(lower, path);
  }
  return null;
}
