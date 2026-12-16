// The page check: opens one page of a project's site from the server, as the page report's
// live technical and SEO check (docs/api.md, "Page report"). It follows redirects and
// reads the status, time, size and headers, then the HTML's title, description, canonical,
// robots, H1s, structured data types and Open Graph tags. The page is read with fetchPage,
// so it never reaches a private address, with the tag check's limits. The body is never
// logged or kept: only what the check found in it, cut short.
//
// The HTML is read by one pass over the text (no DOM, no regex that can backtrack), so a
// hostile or broken page costs time in proportion to its size, at most TAG_CHECK_LIMITS.maxBytes.

import { normalizeHost, type Resolve } from "@pragnatics/core";
import { FetchError, failureKind, fetchPage, type Page } from "./fetcher.ts";
import {
  type Attrs,
  decodeEntities,
  readAttributes,
  TAG_CHECK_LIMITS,
  TagCheckRefused,
  tagCheckAgent,
} from "./tag-check.ts";

export interface PageCheck {
  checkedAt: string;
  /** Answered from the last 10 seconds' check (the API sets it). */
  cached: boolean;
  /** The address opened. */
  url: string;
  /** The address after redirects (the last one answered, when the check failed part way). */
  finalUrl: string;
  /** Every answer in order, redirects included, the last one too. */
  chain: { url: string; status: number }[];
  /** The last answer's HTTP status; null when nothing answered. */
  status: number | null;
  /** Milliseconds from the first request to the whole page read, redirects included. */
  responseMs: number | null;
  /** The page's size once unpacked, in bytes (UTF-8). */
  bytes: number | null;
  contentType: string | null;
  /** Why the page couldn't be read, in plain words. Absent when it was read. */
  error?: string;
  /** <link rel="canonical">, as a full address. */
  canonical: string | null;
  /** <meta name="robots"> (several joined by ", "). */
  robotsMeta: string | null;
  /** The X-Robots-Tag header (several joined by ", "). */
  xRobotsTag: string | null;
  /** <html lang>. */
  lang: string | null;
  title: string | null;
  /** <meta name="description">. */
  description: string | null;
  /** Each <h1>'s text, in page order (at most 10). */
  h1: string[];
  /** Structured data types: JSON-LD @type (in @graph and arrays too) and microdata itemtype. */
  schemaTypes: string[];
  og: { title: string | null; description: string | null; image: string | null };
}

export interface PageCheckOptions {
  /** PRAGNATICS_PUBLIC_URL, named in the user agent. */
  publicUrl: string;
  /** One request's time. Default 10 seconds. */
  timeoutMs?: number;
  /** The whole check's time, redirects included. Default 20 seconds. */
  totalMs?: number;
  resolve?: Resolve;
  /** Local testing only: origins served elsewhere (fetchPage's routes). */
  routes?: Record<string, string>;
  now?: () => Date;
}

/** Longest text kept from the page, per field. */
export const PAGE_CHECK_TEXT = {
  title: 300,
  description: 500,
  h1: 300,
  og: 500,
  robots: 300,
  lang: 35,
  url: 2000,
  type: 100,
} as const;
const MAX_H1 = 10;
const MAX_TYPES = 50;
/** JSON-LD values walked at most per page (objects, arrays and values together). */
const MAX_JSON_NODES = 20_000;
/** A JSON-LD block longer than this isn't read. */
const MAX_JSON_LD = 500_000;

/**
 * The page to open: a full http(s) address, a path (`/blog`, on the first hostname), or an
 * address without its scheme (`example.com/blog`), on one of the site's hostnames (www. or
 * not). Throws TagCheckRefused (400) for anything else.
 */
export function pageCheckUrl(given: unknown, hostnames: readonly string[]): string {
  if (typeof given !== "string" || !given.trim())
    throw new TagCheckRefused('Send "url" as text: the page to check');
  if (!hostnames.length)
    throw new TagCheckRefused(
      "This project has no domains yet. Add your site's domains in Project settings, under Page addresses, then check again.",
    );
  const text = given.trim();
  if (text.length > PAGE_CHECK_TEXT.url)
    throw new TagCheckRefused(`The address is longer than ${PAGE_CHECK_TEXT.url} characters`);
  const full = /^[a-z][a-z0-9+.-]*:/i.test(text)
    ? text
    : text.startsWith("//")
      ? `https:${text}`
      : text.startsWith("/")
        ? `https://${hostnames[0]}${text}`
        : `https://${text}`;
  let u: URL;
  try {
    u = new URL(full);
  } catch {
    throw new TagCheckRefused("Send the page as a full address, like https://example.com/blog");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw new TagCheckRefused("The page must start with https:// or http://");
  const host = normalizeHost(u.hostname);
  if (!hostnames.some((h) => normalizeHost(h) === host))
    throw new TagCheckRefused(
      `${u.hostname} isn't one of this project's sites (${hostnames.join(", ")}). Check a page on one of them.`,
    );
  u.username = "";
  u.password = "";
  u.hash = "";
  return u.toString();
}

// ---------------------------------------------------------------------------
// Reading the HTML.

/** Elements whose content is text, never tags. */
const RAW_TEXT = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "noscript",
  "iframe",
  "noembed",
  "noframes",
]);
const RAW_CLOSE_RES = new Map<string, RegExp>();

/** Text from the page: entities decoded, no control characters, spaces folded, cut short. */
export function cleanText(raw: string, max: number): string {
  const decoded = decodeEntities(raw.length > max * 8 ? raw.slice(0, max * 8) : raw);
  const clean = decoded
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters removed
    .replace(/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

const textOrNull = (raw: string | undefined, max: number) => {
  if (raw === undefined) return null;
  const t = cleanText(raw, max);
  return t || null;
};

/** A structured data type as shown: schema.org's address left off (`https://schema.org/Article` is `Article`). */
function typeName(raw: string): string | null {
  const t = raw.trim().replace(/^https?:\/\/(?:www\.)?schema\.org\//i, "");
  if (!t) return null;
  return t.length > PAGE_CHECK_TEXT.type ? t.slice(0, PAGE_CHECK_TEXT.type) : t;
}

/** Every @type in a JSON-LD value, in @graph, arrays and nested items too (walked without recursion). */
export function jsonLdTypes(value: unknown, out: Set<string>, budget = { left: MAX_JSON_NODES }) {
  const stack: unknown[] = [value];
  while (stack.length && budget.left > 0 && out.size < MAX_TYPES) {
    const v = stack.pop();
    budget.left--;
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]);
      continue;
    }
    if (!v || typeof v !== "object") continue;
    const node = v as Record<string, unknown>;
    const type = node["@type"];
    for (const t of Array.isArray(type) ? type : [type])
      if (typeof t === "string") {
        const name = typeName(t);
        if (name && out.size < MAX_TYPES) out.add(name);
      }
    for (const [k, child] of Object.entries(node))
      if (k !== "@type" && child && typeof child === "object") stack.push(child);
  }
}

const relTokens = (attrs: Attrs) =>
  (attrs.get("rel") ?? "")
    .toLowerCase()
    .split(/[\t\n\f\r ]+/)
    .filter(Boolean);

export interface PageFacts {
  canonical: string | null;
  robotsMeta: string | null;
  lang: string | null;
  title: string | null;
  description: string | null;
  h1: string[];
  schemaTypes: string[];
  og: { title: string | null; description: string | null; image: string | null };
}

/**
 * What the page says about itself, from its HTML. `pageUrl` resolves relative addresses
 * (canonical, og:image), after the page's own <base href>. Tags in comments, scripts,
 * <template> and SVG titles are not read; the first of each tag counts, as in browsers.
 */
export function readPageFacts(html: string, pageUrl: string): PageFacts {
  let title: string | undefined;
  let lang: string | undefined;
  let baseHref: string | undefined;
  let canonical: string | undefined;
  let description: string | undefined;
  const robots: string[] = [];
  const og: Record<string, string | undefined> = {};
  const h1: string[] = [];
  const types = new Set<string>();
  const budget = { left: MAX_JSON_NODES };
  /** Text of the <h1> being read (null: not in one). */
  let heading: string | null = null;
  let headingDepth = 0;
  let svg = 0;
  let template = 0;
  const n = html.length;
  const HEADING_RAW = PAGE_CHECK_TEXT.h1 * 8;

  const metaTag = (attrs: Attrs) => {
    const name = (attrs.get("name") ?? "").trim().toLowerCase();
    const property = (attrs.get("property") ?? "").trim().toLowerCase();
    const content = attrs.get("content");
    if (content === undefined) return;
    if (name === "description" && description === undefined) description = content;
    else if (name === "robots" && robots.length < 5) robots.push(content);
    const ogName = property.startsWith("og:") ? property : name.startsWith("og:") ? name : "";
    if (
      (ogName === "og:title" || ogName === "og:description" || ogName === "og:image") &&
      og[ogName] === undefined
    )
      og[ogName] = content;
  };

  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    const textEnd = lt < 0 ? n : lt;
    if (heading !== null && textEnd > i && heading.length < HEADING_RAW)
      heading += html.slice(i, Math.min(textEnd, i + HEADING_RAW - heading.length));
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      if (html.startsWith(">", lt + 4)) i = lt + 5;
      else if (html.startsWith("->", lt + 4)) i = lt + 6;
      else {
        const re = /--!?>/g;
        re.lastIndex = lt + 4;
        const m = re.exec(html);
        i = m ? m.index + m[0].length : n;
      }
      continue;
    }
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    const m = /^<(\/?)([a-zA-Z][^\t\n\f\r />]*)/.exec(html.slice(lt, lt + 64));
    if (!m) {
      // A < that starts no tag is text.
      if (heading !== null && heading.length < HEADING_RAW) heading += "<";
      i = lt + 1;
      continue;
    }
    const closing = m[1] === "/";
    const name = (m[2] as string).toLowerCase();
    const { attrs, end } = readAttributes(html, lt + m[0].length);
    i = end;
    const selfClosing = html[end - 2] === "/";
    if (closing) {
      if (name === "template" && template > 0) template--;
      else if (name === "svg" && svg > 0) svg--;
      else if (name === "h1" && heading !== null && --headingDepth <= 0) {
        if (h1.length < MAX_H1) {
          const t = cleanText(heading, PAGE_CHECK_TEXT.h1);
          if (t) h1.push(t);
        }
        heading = null;
        headingDepth = 0;
      }
      continue;
    }
    if (name === "template") {
      if (!selfClosing) template++;
      continue;
    }
    if (name === "svg" && !selfClosing) svg++;
    if (name === "br" && heading !== null) heading += " ";
    const inert = template > 0;
    if (!inert) {
      if (name === "html" && lang === undefined) lang = attrs.get("lang");
      else if (name === "base" && baseHref === undefined && attrs.get("href")?.trim())
        baseHref = attrs.get("href");
      else if (name === "meta") metaTag(attrs);
      else if (name === "link" && canonical === undefined && relTokens(attrs).includes("canonical"))
        canonical = attrs.get("href");
      else if (name === "h1" && svg === 0) {
        if (heading === null) heading = "";
        headingDepth++;
      }
      const itemtype = attrs.get("itemtype");
      if (itemtype)
        for (const t of itemtype.split(/[\t\n\f\r ]+/)) {
          const tn = typeName(t);
          if (tn && types.size < MAX_TYPES) types.add(tn);
        }
    }
    if (RAW_TEXT.has(name)) {
      let close = RAW_CLOSE_RES.get(name);
      if (!close) {
        close = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "gi");
        RAW_CLOSE_RES.set(name, close);
      }
      close.lastIndex = i;
      const stop = close.exec(html)?.index ?? n;
      if (!inert) {
        if (name === "title" && svg === 0 && title === undefined) title = html.slice(i, stop);
        if (
          name === "script" &&
          (attrs.get("type") ?? "").trim().toLowerCase() === "application/ld+json" &&
          stop - i <= MAX_JSON_LD
        ) {
          const raw = html
            .slice(i, stop)
            .trim()
            .replace(/^(?:<!--|\/\/\s*<!\[CDATA\[)/, "")
            .replace(/(?:-->|\/\/\s*\]\]>)$/, "");
          try {
            jsonLdTypes(JSON.parse(raw), types, budget);
          } catch {
            // Not JSON: Google can't read it either.
          }
        }
      }
      i = stop;
    }
  }

  let base: URL | null = null;
  try {
    base = new URL(pageUrl);
    if (baseHref) base = new URL(baseHref.trim(), base);
  } catch {}
  const absolute = (raw: string | undefined) => {
    const t = raw?.trim();
    if (!t) return null;
    try {
      const u = base ? new URL(t, base) : new URL(t);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      const s = u.toString();
      return s.length > PAGE_CHECK_TEXT.url ? null : s;
    } catch {
      return null;
    }
  };
  return {
    canonical: absolute(canonical),
    robotsMeta: robots.length ? textOrNull(robots.join(", "), PAGE_CHECK_TEXT.robots) : null,
    lang: textOrNull(lang, PAGE_CHECK_TEXT.lang),
    title: textOrNull(title, PAGE_CHECK_TEXT.title),
    description: textOrNull(description, PAGE_CHECK_TEXT.description),
    h1,
    schemaTypes: [...types],
    og: {
      title: textOrNull(og["og:title"], PAGE_CHECK_TEXT.og),
      description: textOrNull(og["og:description"], PAGE_CHECK_TEXT.og),
      image: absolute(og["og:image"]),
    },
  };
}

// ---------------------------------------------------------------------------
// The check.

const isHtml = (page: Page) => {
  const type = (page.headers["content-type"]?.[0] ?? "").toLowerCase();
  if (type) return /\b(?:text\/html|application\/xhtml\+xml)\b/.test(type);
  return /^\s*(?:<!doctype html|<html|<head|<!--)/i.test(page.body ?? "");
};

/** Why a page couldn't be read, in plain words. */
function failed(error: unknown, timeoutMs: number, totalMs: number) {
  const kind = failureKind(error);
  const code = error instanceof FetchError ? error.code : "";
  if (kind === "blocked")
    return "It is at a private or local address, which Pragnatics never opens.";
  if (kind === "tls")
    return `Its HTTPS certificate isn't valid${code ? ` (${code})` : ""}. Fix the certificate, then check again.`;
  if (code === "ETOOMANYREDIRECTS")
    return `It redirects more than ${TAG_CHECK_LIMITS.maxRedirects} times.`;
  if (code === "EBADREDIRECT") return "It redirects to an address that can't be read.";
  if (code === "EPROTOCOL") return "It redirects to an address that isn't http or https.";
  if (code === "EDEADLINE")
    return `The check took longer than ${Math.round(totalMs / 100) / 10} seconds in all.`;
  if (code === "ETOOBIG")
    return `The page is larger than ${TAG_CHECK_LIMITS.maxBytes / 1_000_000} MB, so it wasn't read.`;
  if (code === "EENCODING") return "The page is sent in an encoding Pragnatics can't read.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return "Its address isn't found (DNS). Check the address, or try again in a minute.";
  if (code === "ETIMEDOUT")
    return `No answer in ${Math.round(timeoutMs / 100) / 10} seconds. Try again in a minute.`;
  if (code === "ERESPONSETIMEOUT") return "The page took too long to arrive.";
  if (kind === "unavailable") return "The site didn't answer. Try again in a minute.";
  return "The request failed. Try again in a minute.";
}

const joined = (values: string[] | undefined, max: number) =>
  values?.length ? textOrNull(values.join(", "), max) : null;

/**
 * Opens the page (already checked with pageCheckUrl) and reads it. Never throws for the
 * page's sake: a page that can't be read is an answer with `error`.
 */
export async function checkPage(url: string, options: PageCheckOptions): Promise<PageCheck> {
  const now = options.now ?? (() => new Date());
  const totalMs = options.totalMs ?? TAG_CHECK_LIMITS.totalMs;
  const timeoutMs = options.timeoutMs ?? TAG_CHECK_LIMITS.timeoutMs;
  const chain: { url: string; status: number }[] = [];
  const empty = {
    canonical: null,
    robotsMeta: null,
    xRobotsTag: null,
    lang: null,
    title: null,
    description: null,
    h1: [],
    schemaTypes: [],
    og: { title: null, description: null, image: null },
  };
  const started = Date.now();
  let page: Page;
  try {
    page = await fetchPage(url, {
      maxBytes: TAG_CHECK_LIMITS.maxBytes,
      maxRedirects: TAG_CHECK_LIMITS.maxRedirects,
      timeoutMs,
      deadline: started + totalMs,
      userAgent: tagCheckAgent(options.publicUrl),
      resolve: options.resolve,
      routes: options.routes,
      onAnswer: (at, status) => chain.push({ url: at, status }),
    });
  } catch (error) {
    const last = chain.at(-1);
    return {
      checkedAt: now().toISOString(),
      cached: false,
      url,
      finalUrl: last?.url ?? url,
      chain,
      status: last?.status ?? null,
      responseMs: null,
      bytes: null,
      contentType: null,
      error: failed(error, timeoutMs, totalMs),
      ...empty,
    };
  }
  const responseMs = Date.now() - started;
  const contentType = textOrNull(page.headers["content-type"]?.[0], 200);
  const html = page.body !== null && isHtml(page);
  const facts = html ? readPageFacts(page.body as string, page.finalUrl) : empty;
  return {
    checkedAt: now().toISOString(),
    cached: false,
    url,
    finalUrl: page.finalUrl,
    chain,
    status: page.status,
    responseMs,
    bytes: page.body === null ? null : Buffer.byteLength(page.body, "utf8"),
    contentType,
    ...(html || page.body === null
      ? {}
      : { error: `This isn't a web page (${contentType ?? "no content type"}).` }),
    ...facts,
    xRobotsTag: joined(page.headers["x-robots-tag"], PAGE_CHECK_TEXT.robots),
  };
}
