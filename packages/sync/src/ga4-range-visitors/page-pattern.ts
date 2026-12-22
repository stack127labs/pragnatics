// Page key tests as patterns for GA4 page paths: every spelling of a key, and patterns cut to GA4's size.
import { GA4_REGEX_MAX_CHARS } from "./ask.ts";

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** ASCII the page key builder always writes encoded (canonicalPath in packages/core). */
const MUST_ENCODE = (ch: string) => {
  const code = ch.charCodeAt(0);
  return code <= 0x20 || code === 0x7f || '"<>`{}'.includes(ch);
};
/** RFC 3986 unreserved characters: the same in a key whether GA4 gives them plainly or encoded. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

/**
 * A byte written as %XX in a GA4 path: either case of hex digit (with
 * `foldCase` the whole pattern ignores case, so one is enough).
 */
const encodedByte = (byte: number, foldCase: boolean) => {
  const digits = byte.toString(16).toUpperCase().padStart(2, "0");
  return `%${foldCase ? digits : digits.replace(/[A-F]/g, (d) => `[${d}${d.toLowerCase()}]`)}`;
};

/**
 * A piece of a page key as a pattern for every spelling of it in a GA4 path
 * that the page key builder writes as this piece (canonicalPath). ASCII is
 * written as itself only: letters, digits and `-._~` are never percent-encoded
 * by browsers or GA4 in a path (a link written `/%62` is the one spelling
 * left out: its key is `/b`), and other ASCII the key keeps as it came. Any
 * other character outside ASCII is itself or its encoded UTF-8 (`é` is `é`
 * or `%C3%A9`, either case of hex); a byte the key keeps encoded is it with
 * either case of hex (`%2F` is `%2F` or `%2f`; a space `%20` also as a
 * space). With `lowercase` (the rules lowercase paths, and GA4's match
 * ignores case, so `a` also takes `A`), the encoded spellings of a
 * character's capital outside ASCII too (`é` is also `%C3%89`).
 */
export function spellings(piece: string, lowercase = false): string {
  let out = "";
  for (let i = 0; i < piece.length; ) {
    if (piece[i] === "%" && /^[0-9a-fA-F]{2}$/.test(piece.slice(i + 1, i + 3))) {
      const byte = Number.parseInt(piece.slice(i + 1, i + 3), 16);
      const ch = String.fromCharCode(byte);
      const coded = encodedByte(byte, lowercase);
      out += byte < 0x80 && MUST_ENCODE(ch) ? `(?:${coded}|${escapeRe(ch)})` : coded;
      i += 3;
      continue;
    }
    const ch = String.fromCodePoint(piece.codePointAt(i) as number);
    i += ch.length;
    const plain = escapeRe(ch);
    if (ch.length === 1 && ch.charCodeAt(0) < 0x80) {
      out += plain;
      continue;
    }
    const forms = new Set([ch]);
    const upper = ch.toUpperCase();
    if (lowercase && [...upper].length === 1) forms.add(upper);
    const coded = [...forms].map((f) =>
      [...new TextEncoder().encode(f)].map((b) => encodedByte(b, lowercase)).join(""),
    );
    out += `(?:${[plain, ...coded].join("|")})`;
  }
  return out;
}

/**
 * Any run of whole characters of a GA4 path, never starting a match inside
 * an encoded byte (`/%62` holds no `2`): plain characters or %XX.
 */
const ANY = "(?:[^%]|%[0-9A-Fa-f]{2})*";
/** The end of a GA4 path that a page key drops as /index.html. */
export const INDEX_TAIL = "/+(?i:index\\.html?)";

/**
 * The part of a GA4 page path a page key test reads, as a pattern (RE2, full
 * match), or null when no page key from a GA4 path passes the test.
 *
 * Page keys come from GA4's paths with the connector's page rules (packages/core
 * page-key.ts): runs of slashes become one, a trailing /index.html and trailing
 * slashes go, and the path is lowercased when the rule is on. So a GA4 path is
 * its core (what the key keeps: empty for /, else ending in a character that
 * is not a slash) and that tail. The pattern here is for the core; pageTest
 * adds the tail. Tests are on the key as the stats layer does them
 * (packages/stats filters.ts): `is` equal, `starts_with` whole path segments
 * (the key itself, or it followed by a slash), `ends_with`, `contains`, all
 * case-sensitive. GA4 paths have no query string or fragment, and no key of
 * one has a run of slashes or ends with a slash (except /), so a test that
 * needs one never passes. Keys that are not paths ((not set)) are kept as
 * they are.
 */
export function pageKeyPattern(op: string, key: string, lowercase = false): string | null {
  /** A page key's slashes match runs of slashes (page keys collapse them); each piece every spelling. */
  const slashes = (s: string) =>
    s
      .split("/")
      .map((p) => spellings(p, lowercase))
      .join("/+");
  if (/[?#]/.test(key)) return null;
  if (op === "is") {
    if (key === "/") return "";
    if (!key) return null;
    if (!key.startsWith("/")) return escapeRe(key);
    if (key.includes("//") || key.endsWith("/")) return null;
    return slashes(key);
  }
  if (op === "starts_with") {
    const base = key.replace(/\/+$/, "");
    if (!base) return "(?:/.*)?";
    const self = key === base ? pageKeyPattern("is", key, lowercase) : null;
    // Under it: the key followed by a slash and more.
    const under = base.includes("//") ? null : `${slashes(base)}/+.*[^/]`;
    const parts = [self, under].filter((p): p is string => p !== null);
    return parts.length ? `(?:${parts.join("|")})` : null;
  }
  if (!key) return ".*";
  // A test that may match anywhere in the key: after whole characters of the
  // path, or (since a key keeps some bytes encoded, `%2F`) starting inside
  // such an encoded byte, whose hex digits the key writes in capitals.
  const anywhere = () => {
    const HEX = "0123456789ABCDEF";
    const isHex = (ch: string) => ch.length === 1 && HEX.includes(ch);
    const digit = (ch: string) => (lowercase || /\d/.test(ch) ? ch : `[${ch}${ch.toLowerCase()}]`);
    const byteOf = (hi: string, lo: string) => Number.parseInt(hi + lo, 16);
    const kept = (byte: number) => byte < 0x80 && !UNRESERVED.test(String.fromCharCode(byte));
    /** A byte kept encoded as GA4 may write it: %XX, or the character itself (a space). */
    const forms = (byte: number) => {
      const ch = String.fromCharCode(byte);
      const hex = byte.toString(16).toUpperCase().padStart(2, "0");
      return [`%${hex[0]}${digit(hex[1] as string)}`, ...(MUST_ENCODE(ch) ? [escapeRe(ch)] : [])];
    };
    const one = (list: string[]) => (list.length === 1 ? list[0] : `(?:${list.join("|")})`);
    const parts = [`${ANY}${slashes(key)}`];
    const [a = "", b = ""] = key;
    // Only in paths (`(not set)` is kept as it is), never at their first
    // character. From the last digit of a byte kept encoded (`F` of `%2F`).
    if (isHex(a)) {
      const bytes = "01234567"
        .split("")
        .map((h) => byteOf(h, a))
        .filter(kept);
      if (bytes.length) parts.push(`/${ANY}${one(bytes.flatMap(forms))}${slashes(key.slice(1))}`);
    }
    // From its first digit (`2F`, or `2` and any second digit).
    if (isHex(a) && a < "8") {
      const bytes = (b ? (isHex(b) ? [b] : []) : HEX.split(""))
        .map((lo) => byteOf(a, lo))
        .filter(kept);
      if (bytes.length) parts.push(`/${ANY}${one(bytes.flatMap(forms))}${slashes(key.slice(2))}`);
    }
    return parts.length === 1 ? (parts[0] as string) : `(?:${parts.join("|")})`;
  };
  if (op === "ends_with") {
    if (key === "/") return "";
    if (key.endsWith("/") || key.includes("//")) return null;
    return anywhere();
  }
  // contains
  if (key === "/") return "(?:/.*)?";
  if (key.includes("//")) return null;
  return key.endsWith("/") ? `${anywhere()}.*[^/]` : `${anywhere()}(?:.*[^/])?`;
}

/** A page key that may end in what GA4 paths drop as an index end (INDEX_TAIL). */
export const INDEX_END = /\/index\.html?$/i;
/** The end of a GA4 path after a page key that can't end in an index end. */
export const ANY_TAIL = `(?:${INDEX_TAIL}|/*)`;

/**
 * Alternatives as few patterns as fit, each `(?:a|b|…)` with `tail` no longer
 * than GA4_REGEX_MAX_CHARS; a reason when one alone is too long.
 */
export function regexParts(alternatives: string[], tail: string): string[] | string {
  const room = GA4_REGEX_MAX_CHARS - tail.length - "(?:)".length;
  const out: string[] = [];
  let current: string[] = [];
  let length = 0;
  for (const a of alternatives) {
    if (a.length > room)
      return `one page test is too long to send to GA4 (${a.length + tail.length} characters; Pragnatics sends at most ${GA4_REGEX_MAX_CHARS.toLocaleString("en-US")} in one pattern)`;
    const more = current.length ? length + 1 + a.length : a.length;
    if (more > room) {
      out.push(current.length === 1 ? (current[0] as string) : `(?:${current.join("|")})`);
      current = [a];
      length = a.length;
      continue;
    }
    current.push(a);
    length = more;
  }
  if (current.length)
    out.push(current.length === 1 ? (current[0] as string) : `(?:${current.join("|")})`);
  return out;
}
