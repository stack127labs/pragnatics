// The small mark before a list row's name: a country's flag for countries,
// regions and cities, a brand logo for known referrers, browsers and
// operating systems, and a plain glyph for channels, devices and anything
// without a logo. No React here, so it is easy to test; the mark is drawn by
// components/dashboard/RowIcon.tsx. Everything is bundled: no icon is ever
// fetched from another site.
//
// Logos come from Simple Icons (`simple-icons`, CC0 1.0; the Android robot is
// CC BY 3.0 and Vivaldi's logo CC BY 4.0, credited in THIRD_PARTY_NOTICES.md), each icon's own SVG
// file imported as text, so only these are bundled, once each, and only with
// the lists (not with the app shell, as the package's index would be). They
// are their owners' trademarks, shown only to name the site or program.
// Simple Icons has no logo (any more) for Microsoft (Windows, Edge, Copilot,
// Internet Explorer), OpenAI and ChatGPT, Yahoo, Yandex, LinkedIn, Samsung
// Internet, UC Browser or Hacker News itself: those get the glyph of their
// kind (a search engine the search glyph, an AI assistant the sparkles, a
// browser a plain window, Windows a 2×2 grid). Hacker News shows Y
// Combinator's "Y", the mark it carries. Rare systems whose logos are big
// files (OpenBSD's alone is 16 KB) get the plain glyph too. Bing's "b" is the
// path from simple-icons 10.0.0 also used for the Bing connector
// (lib/bing-path.ts).
//
// Values are matched as each source spells them: Umami and Pragnatics' tag
// name browsers and systems with detect-browser ("chrome", "ios",
// "edge-chromium", "Mac OS", "Windows 10", "Android OS"), GA4 with its own
// names ("Chrome", "Safari (in-app)", "Samsung Internet", "Macintosh").

import siAndroid from "simple-icons/icons/android.svg?raw";
import siAnthropic from "simple-icons/icons/anthropic.svg?raw";
import siApple from "simple-icons/icons/apple.svg?raw";
import siBaidu from "simple-icons/icons/baidu.svg?raw";
import siBlackberry from "simple-icons/icons/blackberry.svg?raw";
import siBrave from "simple-icons/icons/brave.svg?raw";
import siClaude from "simple-icons/icons/claude.svg?raw";
import siDiscord from "simple-icons/icons/discord.svg?raw";
import siDuckduckgo from "simple-icons/icons/duckduckgo.svg?raw";
import siEcosia from "simple-icons/icons/ecosia.svg?raw";
import siFacebook from "simple-icons/icons/facebook.svg?raw";
import siFirefoxbrowser from "simple-icons/icons/firefoxbrowser.svg?raw";
import siFreebsd from "simple-icons/icons/freebsd.svg?raw";
import siGithub from "simple-icons/icons/github.svg?raw";
import siGoogle from "simple-icons/icons/google.svg?raw";
import siGooglechrome from "simple-icons/icons/googlechrome.svg?raw";
import siGooglegemini from "simple-icons/icons/googlegemini.svg?raw";
import siInstagram from "simple-icons/icons/instagram.svg?raw";
import siKaios from "simple-icons/icons/kaios.svg?raw";
import siLinux from "simple-icons/icons/linux.svg?raw";
import siMedium from "simple-icons/icons/medium.svg?raw";
import siOpera from "simple-icons/icons/opera.svg?raw";
import siPerplexity from "simple-icons/icons/perplexity.svg?raw";
import siPinterest from "simple-icons/icons/pinterest.svg?raw";
import siReddit from "simple-icons/icons/reddit.svg?raw";
import siSafari from "simple-icons/icons/safari.svg?raw";
import siSubstack from "simple-icons/icons/substack.svg?raw";
import siTelegram from "simple-icons/icons/telegram.svg?raw";
import siTiktok from "simple-icons/icons/tiktok.svg?raw";
import siTorbrowser from "simple-icons/icons/torbrowser.svg?raw";
import siUbuntu from "simple-icons/icons/ubuntu.svg?raw";
import siVivaldi from "simple-icons/icons/vivaldi.svg?raw";
import siWhatsapp from "simple-icons/icons/whatsapp.svg?raw";
import siX from "simple-icons/icons/x.svg?raw";
import siXiaomi from "simple-icons/icons/xiaomi.svg?raw";
import siYcombinator from "simple-icons/icons/ycombinator.svg?raw";
import siYoutube from "simple-icons/icons/youtube.svg?raw";
import { flag, type PageFilter } from "./analytics.ts";
import { BING_PATH } from "./bing-path.ts";

/** A plain glyph (lucide), drawn by RowIcon. */
export type Glyph =
  // Channels, and referrers of that kind without a logo.
  | "direct"
  | "search"
  | "social"
  | "referral"
  | "email"
  | "paid"
  | "ai"
  | "other"
  // An unknown referring site.
  | "site"
  // Browsers and systems without a logo.
  | "browser"
  | "windows"
  | "system"
  // Devices.
  | "desktop"
  | "laptop"
  | "mobile"
  | "tablet"
  | "tv"
  | "console"
  | "wearable"
  | "device";

/**
 * A row's mark. `id` names what was matched (for tests and debugging).
 * `space` draws nothing but keeps the names lined up in a list where other
 * rows have a mark.
 */
export type RowMark =
  | { kind: "flag"; id: string; flag: string }
  | { kind: "brand"; id: string; path: string }
  | { kind: "glyph"; id: string; glyph: Glyph }
  | { kind: "space" };

/** A Simple Icons SVG file's one path. */
const pathOf = (svg: string) => /\sd="([^"]+)"/.exec(svg)?.[1] ?? "";

const brand = (id: string, svg: string): RowMark => ({ kind: "brand", id, path: pathOf(svg) });
const glyph = (id: string, g: Glyph = id as Glyph): RowMark => ({ kind: "glyph", id, glyph: g });

export const SPACE: RowMark = { kind: "space" };

// ---------------------------------------------------------------------------
// Referrers
// ---------------------------------------------------------------------------

/**
 * A referrer as a bare hostname: lowercase, no scheme, path, port, trailing
 * dot or leading www. ("https://www.Example.com:8080/a" → "example.com").
 * An Android app referrer keeps its package name.
 */
export function referrerHost(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
      .split(/[/?#]/)[0]
      ?.replace(/:\d+$/, "")
      .replace(/\.$/, "")
      .replace(/^www\d*\./, "") ?? ""
  );
}

/** The host is one of these domains or under one of them. */
const on =
  (...domains: string[]) =>
  (host: string) =>
    domains.some((d) => host === d || host.endsWith(`.${d}`));

/** A brand on its .com and its country domains: google.de, google.co.uk, google.com.br. */
const anyTld = (name: string) => {
  const re = new RegExp(`(^|\\.)${name}\\.(com|[a-z]{2}|(co|com)\\.[a-z]{2})$`);
  return (host: string) => re.test(host);
};

type Rule = [mark: RowMark, test: (host: string) => boolean];

/** Known referring sites, most specific first (Gemini before Google). */
const REFERRERS: Rule[] = [
  // AI assistants
  [brand("gemini", siGooglegemini), on("gemini.google.com", "bard.google.com")],
  [glyph("copilot", "ai"), on("copilot.microsoft.com", "copilot.cloud.microsoft")],
  [glyph("chatgpt", "ai"), on("chatgpt.com", "openai.com")],
  [brand("perplexity", siPerplexity), on("perplexity.ai", "perplexity.com")],
  [brand("claude", siClaude), on("claude.ai", "claude.com")],
  [brand("anthropic", siAnthropic), on("anthropic.com")],
  // Search engines
  [
    brand("google", siGoogle),
    (h) => anyTld("google")(h) || h === "com.google.android.googlequicksearchbox",
  ],
  [{ kind: "brand", id: "bing", path: BING_PATH }, on("bing.com")],
  [glyph("yandex", "search"), (h) => anyTld("yandex")(h) || on("ya.ru")(h)],
  [brand("duckduckgo", siDuckduckgo), on("duckduckgo.com", "duck.ai", "duck.com")],
  [glyph("yahoo", "search"), anyTld("yahoo")],
  [brand("baidu", siBaidu), on("baidu.com")],
  [brand("brave", siBrave), on("brave.com")],
  [brand("ecosia", siEcosia), on("ecosia.org")],
  // Social and community sites
  [brand("facebook", siFacebook), on("facebook.com", "fb.com", "fb.me")],
  [brand("instagram", siInstagram), on("instagram.com")],
  [brand("x", siX), on("x.com", "twitter.com", "t.co")],
  [glyph("linkedin", "social"), on("linkedin.com", "lnkd.in")],
  [brand("reddit", siReddit), on("reddit.com", "redd.it")],
  [brand("youtube", siYoutube), on("youtube.com", "youtu.be")],
  [brand("pinterest", siPinterest), (h) => anyTld("pinterest")(h) || on("pin.it")(h)],
  [brand("tiktok", siTiktok), on("tiktok.com")],
  [brand("github", siGithub), on("github.com")],
  [brand("hackernews", siYcombinator), on("news.ycombinator.com")],
  [brand("discord", siDiscord), on("discord.com", "discord.gg", "discordapp.com")],
  [brand("telegram", siTelegram), on("t.me", "telegram.me", "telegram.org")],
  [brand("whatsapp", siWhatsapp), on("whatsapp.com", "wa.me")],
  [brand("medium", siMedium), on("medium.com")],
  [brand("substack", siSubstack), on("substack.com")],
];

/** A referrer's mark: a known site's logo, "direct" for none (typed or bookmarked), else a globe. */
export function referrerMark(value: string | null): RowMark {
  if (value === null || value.trim() === "") return glyph("direct");
  const host = referrerHost(value);
  return REFERRERS.find(([, test]) => test(host))?.[0] ?? glyph("site");
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

const CHANNELS: Record<string, Glyph> = {
  direct: "direct",
  "organic search": "search",
  "organic shopping": "search",
  social: "social",
  "organic social": "social",
  "organic video": "social",
  referral: "referral",
  affiliates: "referral",
  email: "email",
  paid: "paid",
  display: "paid",
  "cross-network": "paid",
  "ai assistants": "ai",
  "ai assistant": "ai",
};

/** A channel's glyph; Paid … (GA4's own groups) are paid, anything else "other". */
export function channelMark(value: string | null): RowMark {
  const v = value?.trim().toLowerCase() ?? "";
  const g = CHANNELS[v] ?? (v.startsWith("paid") ? "paid" : "other");
  return glyph(g);
}

// ---------------------------------------------------------------------------
// Devices, browsers, systems
// ---------------------------------------------------------------------------

const DEVICES: Record<string, Glyph> = {
  desktop: "desktop",
  laptop: "laptop",
  mobile: "mobile",
  phone: "mobile",
  smartphone: "mobile",
  tablet: "tablet",
  smarttv: "tv",
  "smart tv": "tv",
  tv: "tv",
  console: "console",
  wearable: "wearable",
};

/** A device type's glyph: desktop, laptop, mobile, tablet, smart TV, console; else a plain device. */
export function deviceMark(value: string | null): RowMark {
  return glyph(DEVICES[value?.trim().toLowerCase() ?? ""] ?? "device");
}

const BROWSERS: [RowMark, string[]][] = [
  [brand("chrome", siGooglechrome), ["chrome", "crios", "chrome mobile", "chrome mobile ios"]],
  [
    brand("safari", siSafari),
    ["safari", "ios", "ios-webview", "mobile safari", "safari (in-app)", "safari mobile"],
  ],
  [
    brand("firefox", siFirefoxbrowser),
    ["firefox", "fxios", "firefox mobile", "firefox ios", "mozilla firefox"],
  ],
  [brand("opera", siOpera), ["opera", "opera-mini", "opera mini", "opera gx", "opera touch"]],
  [brand("brave", siBrave), ["brave"]],
  [brand("duckduckgo", siDuckduckgo), ["duckduckgo", "duckduckgo browser"]],
  [brand("vivaldi", siVivaldi), ["vivaldi"]],
  [brand("tor", siTorbrowser), ["tor", "tor browser"]],
  [brand("facebook", siFacebook), ["facebook"]],
  [brand("instagram", siInstagram), ["instagram"]],
  [brand("miui", siXiaomi), ["miui", "miui browser", "mi browser"]],
  [brand("android", siAndroid), ["android", "android webview", "android browser"]],
  // No logo in Simple Icons: a plain browser window.
  [
    glyph("edge", "browser"),
    ["edge", "edge-chromium", "edge-ios", "microsoft edge", "ie", "internet explorer"],
  ],
  [glyph("samsung", "browser"), ["samsung", "samsung internet", "samsung browser"]],
  [glyph("yandex", "browser"), ["yandexbrowser", "yabrowser", "yandex browser", "yandex"]],
  [glyph("uc", "browser"), ["uc browser", "ucbrowser"]],
];
const BROWSER_BY_NAME = new Map(BROWSERS.flatMap(([m, names]) => names.map((n) => [n, m])));

/** A browser's logo, or a plain browser window. */
export function browserMark(value: string | null): RowMark {
  return BROWSER_BY_NAME.get(value?.trim().toLowerCase() ?? "") ?? glyph("browser");
}

const SYSTEMS: [RowMark, (v: string) => boolean][] = [
  [glyph("windows"), (v) => v.startsWith("windows")],
  [
    brand("apple", siApple),
    (v) => /^(mac ?os( x)?|os x|macintosh|mac|ios|ipados|iphone os)$/.test(v),
  ],
  [brand("android", siAndroid), (v) => v === "android" || v === "android os"],
  [brand("chromeos", siGooglechrome), (v) => /^(chrome ?os|chromium ?os)$/.test(v)],
  [brand("ubuntu", siUbuntu), (v) => v === "ubuntu"],
  [brand("linux", siLinux), (v) => v === "linux"],
  [brand("freebsd", siFreebsd), (v) => v === "freebsd"],
  [brand("kaios", siKaios), (v) => v === "kaios"],
  [brand("blackberry", siBlackberry), (v) => /^(blackberry( os)?|bb10)$/.test(v)],
];

/** An operating system's logo (Apple for macOS and iOS), Windows a grid, else a plain chip. */
export function osMark(value: string | null): RowMark {
  const v = value?.trim().toLowerCase() ?? "";
  return SYSTEMS.find(([, test]) => test(v))?.[0] ?? glyph("system");
}

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

/** The country of an ISO 3166-2 region code ("US-CA" → "US"); undefined for a name. */
const regionCountry = (value: string) =>
  /^[A-Za-z]{2}-[A-Za-z0-9]{1,3}$/.test(value) ? value.slice(0, 2).toUpperCase() : undefined;

const countryCode = (value: string) =>
  /^[A-Za-z]{2}$/.test(value) ? value.toUpperCase() : undefined;

/**
 * The one country every row of a list is in, from the page's filters: a
 * country filter (is) of one country, or a region filter (is) whose ISO
 * codes are all in one country. Undefined otherwise. Lets a region or city
 * named without its country (DB-IP, GA4) still show a flag.
 */
export function filterCountry(filters: PageFilter[]): string | undefined {
  for (const field of ["country", "region"] as const) {
    const f = filters.find((x) => x.field === field && !x.not);
    if (!f) continue;
    const codes = new Set(
      f.values.map((v) => (field === "country" ? countryCode(v) : regionCountry(v))),
    );
    const [only] = codes;
    if (codes.size === 1 && only) return only;
  }
  return undefined;
}

const flagMark = (code: string | undefined): RowMark | null => {
  const f = code ? flag(code) : "";
  return f && code ? { kind: "flag", id: code.slice(0, 2).toUpperCase(), flag: f } : null;
};

/**
 * A place's flag: a country's own; a region's from its ISO code (US-CA);
 * otherwise, for regions and cities, the one country the filters allow.
 * Null when the country isn't known: no flag.
 */
export function placeMark(by: string, value: string | null, country?: string): RowMark | null {
  if (by === "country") return value ? flagMark(countryCode(value)) : null;
  const own = by === "region" && value ? regionCountry(value) : undefined;
  return flagMark(own ?? (value ? country : undefined));
}

// ---------------------------------------------------------------------------
// Any list
// ---------------------------------------------------------------------------

/** Lists whose rows show a flag when their country is known. */
export const PLACE_FIELDS = new Set(["country", "region", "city"]);

/** The mark before a row of the list `by`, or null for lists without marks (pages, UTM…). */
export function rowMark(by: string, value: string | null, country?: string): RowMark | null {
  switch (by) {
    case "referrer":
      return referrerMark(value);
    case "channel":
      return channelMark(value);
    case "device":
      return deviceMark(value);
    case "browser":
      return browserMark(value);
    case "os":
      return osMark(value);
    case "country":
    case "region":
    case "city":
      return placeMark(by, value, country);
    default:
      return null;
  }
}

/**
 * A list's marks lined up: once one row has a mark, a row without one keeps
 * its place empty, so every name starts at the same x.
 */
export function lineUp(marks: (RowMark | null)[]): (RowMark | null)[] {
  return marks.some(Boolean) ? marks.map((m) => m ?? SPACE) : marks;
}
