// The spellings of a page key a pasted URL or path can stand for.

import { buildPageKey } from "@pragnatics/core";
import type { PageRules } from "@pragnatics/db";

const safeDecode = (text: string) => {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
};

/**
 * Page keys for a URL or path, using the connector's page rules.
 * The first is the page as written. Stored pageviews keep the path the way
 * the browser sent it, which is sometimes percent-encoded (`/caf%C3%A9`) and
 * sometimes not (`/café`), so the other forms are returned too.
 */
export function pageKeyForms(settings: PageRules, page: string): string[] {
  const text = page.trim();
  if (!text) throw new Error("A page can't be empty");
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(text);
  if (!absolute && !text.startsWith("/")) throw new Error(`Not a page URL or path: ${text}`);
  const host = absolute ? (absolute[1] ?? "").replace(/^[^@]*@/, "") : null;
  const path = (absolute ? absolute[2] || "/" : text.split(/[?#]/)[0]) ?? "/";
  const query = absolute ? (absolute[3] ?? null) : (/\?([^#]*)/.exec(text)?.[1] ?? null);
  const decoded = safeDecode(path);
  const forms = [path, decoded, encodeURI(decoded)];
  return [
    ...new Set(
      forms.map(
        (p) => buildPageKey({ hostname: host, path: p, query: query || null }, settings).pageKey,
      ),
    ),
  ];
}

/** The main page key for each page (as written), without repeats. */
export function pageKeysFor(settings: PageRules, pages: string[]) {
  return [...new Set(pages.map((page) => pageKeyForms(settings, page)[0] as string))];
}

/** A listed key of another host (`other.com/café`): its other spellings, when it reads as one. */
export function otherSpellings(p: PageRules, key: string): string[] {
  try {
    const forms = pageKeyForms(p, `https://${key}`);
    return forms[0] === key ? forms.slice(1) : [];
  } catch {
    return [];
  }
}
