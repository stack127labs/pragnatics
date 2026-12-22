// Hostnames, origins, page keys and sitemap file addresses, each in one spelling.
import { buildPageKey } from "@pragnatics/core";
import { sitemapFileUrl } from "@pragnatics/db";
import type { Settings } from "./types.ts";

/**
 * The page key for an absolute URL, or null when it's on another site. The
 * path and query go to the page-key builder as the URL spells them (`/café`
 * or `/caf%C3%A9`), so the builder makes the one spelling pageviews get.
 */
export function keyFor(url: string, settings: Settings) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const raw = /^[a-z][a-z\d+.-]*:\/\/[^/?#]*([^?#]*)(?:\?([^#]*))?/i.exec(url.trim());
  const path = raw?.[1] || parsed.pathname;
  const query = raw ? raw[2] || null : parsed.search.slice(1) || null;
  const result = buildPageKey({ hostname: parsed.hostname, path, query }, settings);
  return result.matched ? result.pageKey : null;
}

/**
 * The URL to read for a page key: a key starting with `/` is on the site's
 * first hostname (`origin`); a key that starts with a hostname
 * (`docs.example.com/help`) is on that hostname, when it is one of the
 * site's. Null for a key on another site.
 */
export function urlForKey(pageKey: string, rules: Settings, origin: string) {
  if (pageKey.startsWith("/")) return `${origin}${pageKey}`;
  const at = pageKey.search(/[/?]/);
  const host = (at < 0 ? pageKey : pageKey.slice(0, at)).toLowerCase();
  if (!host || !rules.hostnames.some((h) => bareHost(h) === bareHost(host))) return null;
  const rest = at < 0 ? "/" : pageKey.slice(at);
  return `https://${host}${rest.startsWith("/") ? rest : `/${rest}`}`;
}

export const bareHost = (host: string) =>
  host
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "")
    .replace(/^www\./, "");

/** A URL's hostname and port, in one spelling (lower case, no final dot: `example.com.` is `example.com`). */
export const hostKey = (u: URL) =>
  `${u.hostname.toLowerCase().replace(/\.+$/, "")}${u.port ? `:${u.port}` : ""}`;
/** A URL's scheme, hostname and port, in one spelling (hostKey). */
export const originKey = (u: URL) => `${u.protocol}//${hostKey(u)}`;

/**
 * A hostname Pragnatics never reads sitemap files from when the site points
 * elsewhere: local names and IP addresses (private networks, the machine itself).
 */
export const privateHost = (name: string) => {
  const host = name.replace(/\.+$/, "");
  return (
    /^(?:localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i.test(host) ||
    /^\[.*\]$/.test(host) ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
    !host.includes(".")
  );
};

/** Where a project's site is served: `https://` and the first hostname of its page rules. */
export function siteOrigin(rules: Settings) {
  const host = rules.hostnames[0];
  return host ? `https://${host.replace(/^https?:\/\//, "").replace(/\/+$/, "")}` : null;
}

/**
 * A sitemap file's address as one spelling (sitemapFileUrl in @pragnatics/db): no
 * fragment, the host in lower case, `.` and `..` resolved, escapes in upper
 * case (`https://SITE.com/a/../café.xml#x` is `https://site.com/caf%C3%A9.xml`).
 * Text that isn't a URL is left as it is.
 */
export const normalFileUrl = sitemapFileUrl;
