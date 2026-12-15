// One hit from Pragnatics' own tag (docs/script-tracker.md, section 10):
// what the script sends, checked field by field. The receiving end answers
// 400 for a hit that breaks the format or a limit, and 413 for a body over
// TAG_LIMITS.bodyBytes. Optional descriptive fields that are just odd (a
// screen size that isn't WxH, a language that isn't a language tag, a
// referrer that isn't a web address, or one over TAG_LIMITS.url) are left
// out instead, so an unusual browser still counts. Control characters
// (NUL and the rest of C0, except tab and newline) are removed from every
// text: the database refuses NUL, and none of them means anything here.

/** The hit format's limits. Lanes building the script use the same numbers. */
export const TAG_LIMITS = {
  /** Largest request body, in bytes. */
  bodyBytes: 16 * 1024,
  /** Properties on one event. */
  props: 30,
  /** Characters of a property key. */
  propKey: 50,
  /** Characters of a property's text value. */
  propValue: 500,
  /** Characters of an event name. */
  eventName: 50,
  /** Characters of a page title kept (longer ones are cut). */
  title: 500,
  /** Characters of the site ID. */
  siteId: 64,
  /** Characters of the page address and of the referrer (a longer referrer is left out). */
  url: 2000,
  /**
   * Most visible time one engagement ping may carry, in ms: 30 minutes, the
   * visit gap (VISIT_GAP_MS), as the script caps it.
   */
  engagedMs: 1_800_000,
} as const;

/**
 * `engage`: an engagement ping, the visible time on the page of the
 * visitor's last pageview since the previous ping (docs/script-tracker.md).
 */
export type TagHitType = "pageview" | "event" | "engage";
export type TagPropValue = string | number | boolean;

/** A hit that passed every check. */
export interface TagHit {
  site: string;
  type: TagHitType;
  /** The page, parsed (http or https only). */
  url: URL;
  title: string | null;
  /** The referring page, parsed (http or https only), or null. */
  referrer: URL | null;
  /** "1920x1080", or null. */
  screen: string | null;
  /** A language tag such as "en-US", or null. */
  lang: string | null;
  /** Events only. */
  name: string | null;
  /** Events only: in the order sent. */
  props: [string, TagPropValue][];
  /** Engagement pings only: visible time in ms, 1 to TAG_LIMITS.engagedMs. */
  engagedMs: number | null;
}

/** A hit that breaks the format (400) or is too large (413). */
export class TagHitInvalid extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
    this.name = "TagHitInvalid";
  }
}

const SCREEN = /^\d{1,5}x\d{1,5}$/;
/** BCP 47 language tag, loosely (what navigator.language gives). */
const LANG = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8}){0,4}$/;

/** C0 control characters except tab (\t) and newline (\n). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters removed
const CONTROL = /[\u0000-\u0008\u000B-\u001F]/g;

/** Text without control characters (NUL makes the database refuse the whole batch). */
export const cleanText = (text: string) => text.replace(CONTROL, "");

const optionalText = (body: Record<string, unknown>, key: string): string | null => {
  const v = body[key];
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string") throw new TagHitInvalid(`"${key}" must be text`);
  return cleanText(v) || null;
};

const webAddress = (text: string): URL | null => {
  try {
    const u = new URL(text);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
};

/**
 * The site ID out of a body, without checking the rest (to count a
 * rate-limited hit). Null for an engagement ping: pings are never counted.
 */
export function tagHitSite(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const { site, type } = parsed as Record<string, unknown>;
      if (type === "engage") return null;
      return typeof site === "string" && site.length <= TAG_LIMITS.siteId ? site : null;
    }
  } catch {
    // Not JSON: no site.
  }
  return null;
}

/** True when a raw JSON body is an engagement ping (`type: "engage"`), without full validation. */
export function isEngageHit(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as unknown;
    return (
      !!parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).type === "engage"
    );
  } catch {
    return false;
  }
}

/**
 * Reads and checks one hit body (the request's text). Throws TagHitInvalid.
 * Unknown fields are ignored, so a newer script still works with this server.
 */
export function parseTagHit(body: string | Uint8Array): TagHit {
  const bytes = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
  if (bytes > TAG_LIMITS.bodyBytes)
    throw new TagHitInvalid(`The hit is larger than ${TAG_LIMITS.bodyBytes} bytes`, 413);
  const text = typeof body === "string" ? body : Buffer.from(body).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TagHitInvalid("The hit must be JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new TagHitInvalid("The hit must be a JSON object");
  const b = parsed as Record<string, unknown>;
  if (b.v !== 1) throw new TagHitInvalid('"v" must be 1');
  const site = b.site;
  if (typeof site !== "string" || !site || site.length > TAG_LIMITS.siteId)
    throw new TagHitInvalid(`"site" must be the site ID (up to ${TAG_LIMITS.siteId} characters)`);
  const type = b.type;
  if (type !== "pageview" && type !== "event" && type !== "engage")
    throw new TagHitInvalid('"type" must be "pageview", "event" or "engage"');
  if (typeof b.url !== "string") throw new TagHitInvalid('"url" must be the full page address');
  // The raw text is checked before it is parsed: new URL could make it longer or shorter.
  if (b.url.length > TAG_LIMITS.url)
    throw new TagHitInvalid(`"url" can be at most ${TAG_LIMITS.url} characters`);
  const url = webAddress(cleanText(b.url));
  if (!url) throw new TagHitInvalid('"url" must be a full http or https address');

  const title = optionalText(b, "title");
  const referrerText = optionalText(b, "referrer");
  const screenText = optionalText(b, "screen");
  const langText = optionalText(b, "lang");

  let name: string | null = null;
  const props: [string, TagPropValue][] = [];
  let engagedMs: number | null = null;
  if (type === "engage") {
    const ms = b.engagedMs;
    if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 1 || ms > TAG_LIMITS.engagedMs)
      throw new TagHitInvalid(
        `"engagedMs" must be a whole number of milliseconds from 1 to ${TAG_LIMITS.engagedMs}`,
      );
    engagedMs = ms;
  }
  if (type === "event") {
    const n = typeof b.name === "string" ? cleanText(b.name).trim() : "";
    if (!n) throw new TagHitInvalid('An event needs "name"');
    if (n.length > TAG_LIMITS.eventName)
      throw new TagHitInvalid(`"name" can be at most ${TAG_LIMITS.eventName} characters`);
    name = n;
    if (b.props !== undefined && b.props !== null) {
      if (typeof b.props !== "object" || Array.isArray(b.props))
        throw new TagHitInvalid('"props" must be an object');
      const entries = Object.entries(b.props as Record<string, unknown>);
      if (entries.length > TAG_LIMITS.props)
        throw new TagHitInvalid(`An event can have at most ${TAG_LIMITS.props} properties`);
      for (const [rawKey, rawValue] of entries) {
        const key = cleanText(rawKey);
        // A key of only control characters is left out, not the whole event.
        if (!key) continue;
        if (key.length > TAG_LIMITS.propKey)
          throw new TagHitInvalid(`A property key must be 1 to ${TAG_LIMITS.propKey} characters`);
        let value = rawValue;
        if (typeof value === "string") {
          value = cleanText(value);
          if ((value as string).length > TAG_LIMITS.propValue)
            throw new TagHitInvalid(
              `Property "${key}" can be at most ${TAG_LIMITS.propValue} characters`,
            );
        } else if (typeof value === "number") {
          if (!Number.isFinite(value))
            throw new TagHitInvalid(`Property "${key}" must be a finite number`);
        } else if (typeof value !== "boolean")
          throw new TagHitInvalid(`Property "${key}" must be text, a number or true/false`);
        // Two keys that differ only by a removed character: the later one wins, as in JSON.
        const same = props.findIndex(([k]) => k === key);
        if (same >= 0) props.splice(same, 1);
        props.push([key, value as TagPropValue]);
      }
    }
  }

  return {
    site,
    type,
    url,
    title: title ? title.slice(0, TAG_LIMITS.title) : null,
    // Events carry no referrer; one longer than the limit is left out.
    referrer:
      type === "pageview" && referrerText && referrerText.length <= TAG_LIMITS.url
        ? webAddress(referrerText)
        : null,
    screen: screenText && SCREEN.test(screenText) ? screenText : null,
    lang: langText && LANG.test(langText) ? langText : null,
    name,
    props,
    engagedMs,
  };
}
