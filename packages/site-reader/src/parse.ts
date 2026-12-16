// Parsers for what the site reader fetches: robots.txt, sitemaps and the
// breadcrumb data (schema.org BreadcrumbList in JSON-LD) inside pages.

/** Rules from robots.txt for Pragnatics: its own group if there is one, else `*`. */
export interface Robots {
  rules: { allow: boolean; pattern: string; length: number }[];
  sitemaps: string[];
  /** Seconds between requests the site asks for, if any. */
  crawlDelay: number | null;
}

/**
 * Whether a robots.txt pattern matches the start of a path: `*` matches
 * anything and a final `$` anchors the end. A two-pointer match with no
 * regular expressions, so a hostile pattern can't take long.
 */
export function robotsMatch(pattern: string, path: string) {
  const anchored = pattern.endsWith("$");
  const p = anchored ? pattern.slice(0, -1) : pattern;
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (j < path.length) {
    if (i < p.length && p[i] !== "*" && p[i] === path[j]) {
      i++;
      j++;
    } else if (i < p.length && p[i] === "*") {
      star = i++;
      mark = j;
    } else if (i === p.length && !anchored) return true;
    else if (star >= 0) {
      i = star + 1;
      j = ++mark;
    } else return false;
  }
  while (i < p.length && p[i] === "*") i++;
  return i === p.length;
}

/** The longest Crawl-delay kept, in seconds (about 31 years): any longer is this. */
export const MAX_CRAWL_DELAY = 1e9;

/** `agent` is the user agent token Pragnatics sends (see fetcher.ts). */
export function parseRobots(text: string, agent = "pragnaticssitereader"): Robots {
  const groups: { agents: string[]; lines: [string, string][] }[] = [];
  const sitemaps: string[] = [];
  let current: { agents: string[]; lines: [string, string][] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const match = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!match) continue;
    const field = (match[1] ?? "").toLowerCase();
    const value = (match[2] ?? "").trim();
    if (field === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], lines: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    current?.lines.push([field, value]);
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && agent.includes(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  const rules: Robots["rules"] = [];
  let crawlDelay: number | null = null;
  for (const g of chosen)
    for (const [field, value] of g.lines) {
      if ((field === "allow" || field === "disallow") && value)
        rules.push({ allow: field === "allow", pattern: value, length: value.length });
      // A wait too long to keep (`1e400` is Infinity) is kept as about 31
      // years: in practice the hostname is never read again.
      if (field === "crawl-delay" && Number(value) > 0)
        crawlDelay = Math.min(Number(value), MAX_CRAWL_DELAY);
    }
  return { rules, sitemaps, crawlDelay };
}

/** Whether robots.txt lets Pragnatics read a path: the longest matching rule wins, Allow on a tie. */
export function allowed(robots: Robots, path: string) {
  let best: { allow: boolean; length: number } | null = null;
  for (const rule of robots.rules)
    if (
      robotsMatch(rule.pattern, path) &&
      (!best || rule.length > best.length || (rule.length === best.length && rule.allow))
    )
      best = rule;
  return best?.allow ?? true;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text: string) =>
  text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
      if (code[0] === "#") {
        const n =
          code[1]?.toLowerCase() === "x"
            ? Number.parseInt(code.slice(2), 16)
            : Number(code.slice(1));
        return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
      }
      return ENTITIES[code.toLowerCase()] ?? all;
    })
    .trim();

export interface SitemapEntry {
  loc: string;
  lastmod: Date | null;
}

/** An element name with any namespace prefix (`loc`, `sm:loc`, `ns-1:loc`). */
const PREFIX = "(?:[a-z_][\\w.-]*:)?";

const ELEMENT_RES = new Map<string, RegExp>();
const SITEMAP_INDEX_RE = new RegExp(`<${PREFIX}sitemapindex[\\s>/]`, "i");
const ATOM_LINK_RE = new RegExp(`<${PREFIX}link\\b([^>]*)>`, "gi");

/**
 * The text of each `name` element in `xml`, with the prefix it was written
 * with: `<loc>`, `<loc >`, `<loc xml:lang="en">`, `<sm:loc>`, `</loc >` all
 * count. Self-closing elements (`<loc/>`) have no text and are skipped.
 */
function elements(xml: string, name: string) {
  const found: { prefix: string; text: string }[] = [];
  let re = ELEMENT_RES.get(name);
  if (!re) {
    re = new RegExp(`<(${PREFIX})${name}(?:\\s[^>]*)?(?<!/)>([\\s\\S]*?)</\\1${name}\\s*>`, "gi");
    ELEMENT_RES.set(name, re);
  }
  re.lastIndex = 0;
  for (const m of xml.matchAll(re)) found.push({ prefix: m[1] ?? "", text: m[2] ?? "" });
  return found;
}

/** Sitemap extensions whose own `<loc>` sits inside a page's block. */
const EXTENSIONS = /^(?:image|video|news|xhtml|mobile|pagemap):$/i;

const dateOf = (text: string | undefined) => {
  if (!text) return null;
  const date = new Date(decode(text));
  return Number.isNaN(date.getTime()) ? null : date;
};

/**
 * A sitemap file: either a list of pages or an index of more sitemap files.
 * Reads the XML sitemap protocol however its tags are spelled (spaces,
 * attributes, namespace prefixes, CDATA, entities), image and video
 * sitemaps (their `image:loc` isn't a page), plain-text sitemaps (one URL a
 * line) and RSS or Atom feeds, which search engines take as sitemaps too.
 */
export function parseSitemap(xml: string): { kind: "index" | "pages"; entries: SitemapEntry[] } {
  const text = xml.replace(/^\uFEFF/, "");
  if (!/<[a-z?!]/i.test(text))
    return {
      kind: "pages",
      entries: text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^https?:\/\/\S+$/i.test(line))
        .map((loc) => ({ loc, lastmod: null })),
    };
  const kind = SITEMAP_INDEX_RE.test(text) ? "index" : "pages";
  const entries: SitemapEntry[] = [];
  for (const block of elements(text, kind === "index" ? "sitemap" : "url")) {
    const locs = elements(block.text, "loc");
    // The block's own <loc>, written with the block's prefix: not an
    // <image:loc> or <video:loc> inside it.
    const loc =
      locs.find((l) => l.prefix === block.prefix) ?? locs.find((l) => !EXTENSIONS.test(l.prefix));
    if (!loc) continue;
    const mod = elements(block.text, "lastmod").find((l) => l.prefix === block.prefix);
    const value = decode(loc.text);
    if (value) entries.push({ loc: value, lastmod: dateOf(mod?.text) });
  }
  if (entries.length || kind === "index") return { kind, entries };
  // RSS 2.0 (<item><link>) and Atom (<entry><link href>) feeds.
  for (const item of elements(text, "item")) {
    const link = elements(item.text, "link")[0];
    const value = link ? decode(link.text) : "";
    if (value)
      entries.push({ loc: value, lastmod: dateOf(elements(item.text, "pubDate")[0]?.text) });
  }
  for (const entry of elements(text, "entry")) {
    ATOM_LINK_RE.lastIndex = 0;
    const links = [...entry.text.matchAll(ATOM_LINK_RE)];
    const attrs = (links.find((l) => /rel\s*=\s*["']alternate["']/i.test(l[1] ?? "")) ??
      links.find((l) => !/rel\s*=/i.test(l[1] ?? "")))?.[1];
    const href = attrs ? /href\s*=\s*(["'])([\s\S]*?)\1/i.exec(attrs)?.[2] : undefined;
    const value = href ? decode(href) : "";
    if (value)
      entries.push({ loc: value, lastmod: dateOf(elements(entry.text, "updated")[0]?.text) });
  }
  return { kind, entries };
}

/**
 * Breadcrumb names by level from a page's JSON-LD: `["Home", "Docs", "Setup"]`.
 * Null when the page has no BreadcrumbList.
 */
export function parseBreadcrumbs(html: string): string[] | null {
  const scripts = html.matchAll(
    /<script[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const s of scripts) {
    let data: unknown;
    try {
      data = JSON.parse(s[1] ?? "");
    } catch {
      continue;
    }
    const list = findBreadcrumbList(data, 0);
    if (!list) continue;
    const raw: unknown[] = Array.isArray(list.itemListElement) ? list.itemListElement : [];
    const items = raw
      .map((entry, index) => {
        if (!entry || typeof entry !== "object") return { name: "", position: index + 1 };
        const item = entry as Record<string, unknown>;
        const nested =
          item.item && typeof item.item === "object" ? (item.item as Record<string, unknown>) : {};
        const name = typeof item.name === "string" ? item.name : nested.name;
        const position = Number(item.position);
        return {
          name: typeof name === "string" ? decode(name).slice(0, 200) : "",
          position: Number.isFinite(position) ? position : index + 1,
        };
      })
      .filter((i) => i.name)
      .sort((a, b) => a.position - b.position);
    if (items.length) return items.map((i) => i.name);
  }
  return null;
}

function findBreadcrumbList(value: unknown, depth: number): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || depth > 6) return null;
  if (Array.isArray(value)) {
    for (const v of value) {
      const found = findBreadcrumbList(v, depth + 1);
      if (found) return found;
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  const type = obj["@type"];
  if (type === "BreadcrumbList" || (Array.isArray(type) && type.includes("BreadcrumbList")))
    return obj;
  for (const v of Object.values(obj)) {
    const found = findBreadcrumbList(v, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * Links to the site's own pages saved for one page at most: a page with more
 * (a huge index) keeps its first ones, and the rest are counted as left out.
 * Applied to the page's internal links (reader.ts, linkKeys), never to every
 * link, so links to other sites never crowd them out.
 */
export const MAX_PAGE_LINKS = 5000;

/** Schemes that never lead to a page: `javascript:`, `mailto:`, `tel:`, `data:` and the like. */
const NOT_A_PAGE = /^(?:javascript|mailto|tel|sms|data|blob|file|ftp|about|chrome):/i;

const ATTR_RES = new Map<string, RegExp>();

/** An attribute's value from a tag's attribute text: quoted, single-quoted or bare. */
function attribute(attrs: string, name: string): string | null {
  let re = ATTR_RES.get(name);
  if (!re) {
    re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, "i");
    ATTR_RES.set(name, re);
  }
  const m = re.exec(attrs);
  if (!m) return null;
  return decode(m[1] ?? m[2] ?? m[3] ?? "");
}

/**
 * The absolute http(s) addresses a page links to: every `<a href>` and
 * `<area href>`, read against the page's `<base href>` (if any) and its own
 * address, without `#fragment`, each once, in the order they appear. Links
 * inside comments, scripts, styles and templates are not links. Other
 * schemes (mailto:, javascript:) and links to the page itself are left out.
 * Every link (the page's size is capped when it is fetched): the cap on
 * saved links applies to the site's own pages only (reader.ts, linkKeys).
 */
export function parseLinks(html: string, pageUrl: string): string[] {
  let page: URL;
  try {
    page = new URL(pageUrl);
  } catch {
    return [];
  }
  const text = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
  let base = page;
  const baseTag = /<base\b([^>]*)>/i.exec(text);
  const baseHref = baseTag ? attribute(baseTag[1] ?? "", "href") : null;
  if (baseHref)
    try {
      base = new URL(baseHref, page);
    } catch {}
  const self = `${page.origin}${page.pathname}${page.search}`;
  const found = new Set<string>();
  for (const m of text.matchAll(/<(?:a|area)\b([^>]*)>/gi)) {
    const href = attribute(m[1] ?? "", "href")?.trim();
    if (!href || href.startsWith("#") || NOT_A_PAGE.test(href)) continue;
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    const address = url.toString();
    if (address === self) continue;
    found.add(address);
  }
  return [...found];
}
