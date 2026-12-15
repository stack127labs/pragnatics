import { describe, expect, it } from "vitest";
import { FIELD_GROUPS } from "./analytics-page.ts";
import {
  browserMark,
  channelMark,
  deviceMark,
  filterCountry,
  lineUp,
  osMark,
  placeMark,
  type RowMark,
  referrerHost,
  referrerMark,
  rowMark,
  SPACE,
} from "./source-icons.ts";

/** What a mark shows, in short: "brand:google", "glyph:search", "flag:US", "space". */
const show = (m: RowMark | null) =>
  m === null
    ? null
    : m.kind === "space"
      ? "space"
      : m.kind === "glyph"
        ? `glyph:${m.glyph}`
        : `${m.kind}:${m.id}`;

const ids = (f: (v: string | null) => RowMark, values: (string | null)[]) =>
  Object.fromEntries(values.map((v) => [String(v), show(f(v))]));

describe("referrer hosts", () => {
  it("drops the scheme, path, port, trailing dot and www, in lowercase", () => {
    expect(referrerHost("https://www.Example.com:8080/a/b?c#d")).toBe("example.com");
    expect(referrerHost("blog.example.org.")).toBe("blog.example.org");
    expect(referrerHost("www2.example.net")).toBe("example.net");
    expect(referrerHost("android-app://com.google.android.googlequicksearchbox/")).toBe(
      "com.google.android.googlequicksearchbox",
    );
  });
});

describe("referrer marks", () => {
  it("matches search engines on every country domain and subdomain", () => {
    expect(
      ids(referrerMark, [
        "google.com",
        "www.google.co.uk",
        "google.de",
        "google.com.br",
        "news.google.com",
        "android-app://com.google.android.googlequicksearchbox",
        "bing.com",
        "cn.bing.com",
        "duckduckgo.com",
        "noai.duckduckgo.com",
        "html.duckduckgo.com",
        "baidu.com",
        "m.baidu.com",
        "search.brave.com",
        "ecosia.org",
      ]),
    ).toEqual({
      "google.com": "brand:google",
      "www.google.co.uk": "brand:google",
      "google.de": "brand:google",
      "google.com.br": "brand:google",
      "news.google.com": "brand:google",
      "android-app://com.google.android.googlequicksearchbox": "brand:google",
      "bing.com": "brand:bing",
      "cn.bing.com": "brand:bing",
      "duckduckgo.com": "brand:duckduckgo",
      "noai.duckduckgo.com": "brand:duckduckgo",
      "html.duckduckgo.com": "brand:duckduckgo",
      "baidu.com": "brand:baidu",
      "m.baidu.com": "brand:baidu",
      "search.brave.com": "brand:brave",
      "ecosia.org": "brand:ecosia",
    });
  });

  it("gives search engines Simple Icons has no logo for the search glyph", () => {
    for (const host of [
      "yandex.ru",
      "yandex.com",
      "yandex.com.tr",
      "ya.ru",
      "alice.yandex.ru",
      "search.yahoo.com",
      "yahoo.co.jp",
    ])
      expect([host, show(referrerMark(host))]).toEqual([host, "glyph:search"]);
  });

  it("knows AI assistants: Gemini before Google, ChatGPT and Copilot as sparkles", () => {
    expect(
      ids(referrerMark, [
        "gemini.google.com",
        "chatgpt.com",
        "chat.openai.com",
        "perplexity.ai",
        "www.perplexity.ai",
        "claude.ai",
        "anthropic.com",
        "copilot.microsoft.com",
      ]),
    ).toEqual({
      "gemini.google.com": "brand:gemini",
      "chatgpt.com": "glyph:ai",
      "chat.openai.com": "glyph:ai",
      "perplexity.ai": "brand:perplexity",
      "www.perplexity.ai": "brand:perplexity",
      "claude.ai": "brand:claude",
      "anthropic.com": "brand:anthropic",
      "copilot.microsoft.com": "glyph:ai",
    });
  });

  it("knows social and community sites and their short links", () => {
    expect(
      ids(referrerMark, [
        "l.facebook.com",
        "m.facebook.com",
        "l.instagram.com",
        "t.co",
        "twitter.com",
        "x.com",
        "linkedin.com",
        "lnkd.in",
        "old.reddit.com",
        "youtu.be",
        "m.youtube.com",
        "pinterest.co.uk",
        "pin.it",
        "tiktok.com",
        "github.com",
        "news.ycombinator.com",
        "discord.com",
        "t.me",
        "web.whatsapp.com",
        "medium.com",
        "someone.medium.com",
        "someone.substack.com",
      ]),
    ).toEqual({
      "l.facebook.com": "brand:facebook",
      "m.facebook.com": "brand:facebook",
      "l.instagram.com": "brand:instagram",
      "t.co": "brand:x",
      "twitter.com": "brand:x",
      "x.com": "brand:x",
      "linkedin.com": "glyph:social",
      "lnkd.in": "glyph:social",
      "old.reddit.com": "brand:reddit",
      "youtu.be": "brand:youtube",
      "m.youtube.com": "brand:youtube",
      "pinterest.co.uk": "brand:pinterest",
      "pin.it": "brand:pinterest",
      "tiktok.com": "brand:tiktok",
      "github.com": "brand:github",
      "news.ycombinator.com": "brand:hackernews",
      "discord.com": "brand:discord",
      "t.me": "brand:telegram",
      "web.whatsapp.com": "brand:whatsapp",
      "medium.com": "brand:medium",
      "someone.medium.com": "brand:medium",
      "someone.substack.com": "brand:substack",
    });
  });

  it("never matches a look-alike: only the domain itself or its subdomains", () => {
    for (const host of [
      "notgoogle.com",
      "google.example.com",
      "box.com",
      "aya.ru",
      "example-bing.com",
      "googleusercontent.com",
      "ycombinator.com",
      "blog.example.org",
    ])
      expect([host, show(referrerMark(host))]).toEqual([host, "glyph:site"]);
  });

  it("shows no referrer, (none), as direct", () => {
    expect(show(referrerMark(null))).toBe("glyph:direct");
    expect(show(referrerMark(""))).toBe("glyph:direct");
  });
});

describe("channel marks", () => {
  it("has a glyph for every channel, GA4's own names too", () => {
    expect(
      ids(channelMark, [
        "Direct",
        "Organic search",
        "Social",
        "Referral",
        "Email",
        "Paid",
        "AI assistants",
        "(other)",
        "Organic Search",
        "Paid Social",
        null,
      ]),
    ).toEqual({
      Direct: "glyph:direct",
      "Organic search": "glyph:search",
      Social: "glyph:social",
      Referral: "glyph:referral",
      Email: "glyph:email",
      Paid: "glyph:paid",
      "AI assistants": "glyph:ai",
      "(other)": "glyph:other",
      "Organic Search": "glyph:search",
      "Paid Social": "glyph:paid",
      null: "glyph:other",
    });
  });
});

describe("device marks", () => {
  it("knows Umami's, the tag's and GA4's device types", () => {
    expect(
      ids(deviceMark, [
        "desktop",
        "laptop",
        "mobile",
        "tablet",
        "smarttv",
        "smart tv",
        "console",
        "wearable",
        "Desktop",
        "embedded",
        null,
      ]),
    ).toEqual({
      desktop: "glyph:desktop",
      laptop: "glyph:laptop",
      mobile: "glyph:mobile",
      tablet: "glyph:tablet",
      smarttv: "glyph:tv",
      "smart tv": "glyph:tv",
      console: "glyph:console",
      wearable: "glyph:wearable",
      Desktop: "glyph:desktop",
      embedded: "glyph:device",
      null: "glyph:device",
    });
  });
});

describe("browser marks", () => {
  it("knows detect-browser's names (Umami, the tag) and GA4's", () => {
    expect(
      ids(browserMark, [
        "chrome",
        "crios",
        "Chrome",
        "ios",
        "ios-webview",
        "Safari",
        "Safari (in-app)",
        "firefox",
        "fxios",
        "opera",
        "Opera Mini",
        "brave",
        "DuckDuckGo",
        "facebook",
        "instagram",
        "Android Webview",
      ]),
    ).toEqual({
      chrome: "brand:chrome",
      crios: "brand:chrome",
      Chrome: "brand:chrome",
      ios: "brand:safari",
      "ios-webview": "brand:safari",
      Safari: "brand:safari",
      "Safari (in-app)": "brand:safari",
      firefox: "brand:firefox",
      fxios: "brand:firefox",
      opera: "brand:opera",
      "Opera Mini": "brand:opera",
      brave: "brand:brave",
      DuckDuckGo: "brand:duckduckgo",
      facebook: "brand:facebook",
      instagram: "brand:instagram",
      "Android Webview": "brand:android",
    });
  });

  it("draws a plain window for browsers without a logo, and unknown ones", () => {
    for (const v of [
      "edge-chromium",
      "Edge",
      "ie",
      "samsung",
      "Samsung Internet",
      "yandexbrowser",
      "YaBrowser",
      "UC Browser",
      "silk",
      "curl",
      null,
    ])
      expect([v, show(browserMark(v))]).toEqual([v, "glyph:browser"]);
  });
});

describe("OS marks", () => {
  it("knows detect-browser's names (Umami, the tag) and GA4's", () => {
    expect(
      ids(osMark, [
        "Windows 10",
        "Windows XP",
        "Windows",
        "Windows Mobile",
        "Mac OS",
        "macOS",
        "Macintosh",
        "iOS",
        "Android OS",
        "Android",
        "Linux",
        "Chrome OS",
        "ChromeOS",
        "Ubuntu",
        "Open BSD",
        "BlackBerry OS",
        "Tizen",
        "Sun OS",
        null,
      ]),
    ).toEqual({
      "Windows 10": "glyph:windows",
      "Windows XP": "glyph:windows",
      Windows: "glyph:windows",
      "Windows Mobile": "glyph:windows",
      "Mac OS": "brand:apple",
      macOS: "brand:apple",
      Macintosh: "brand:apple",
      iOS: "brand:apple",
      "Android OS": "brand:android",
      Android: "brand:android",
      Linux: "brand:linux",
      "Chrome OS": "brand:chromeos",
      ChromeOS: "brand:chromeos",
      Ubuntu: "brand:ubuntu",
      "Open BSD": "glyph:system",
      "BlackBerry OS": "brand:blackberry",
      Tizen: "glyph:system",
      "Sun OS": "glyph:system",
      null: "glyph:system",
    });
  });
});

describe("place flags", () => {
  it("flags a country, and a region by its ISO code", () => {
    expect(show(placeMark("country", "US"))).toBe("flag:US");
    expect(show(placeMark("country", "gb"))).toBe("flag:GB");
    expect(show(placeMark("region", "US-CA"))).toBe("flag:US");
    expect(show(placeMark("region", "GB-ENG"))).toBe("flag:GB");
    expect(show(placeMark("region", "JP-13"))).toBe("flag:JP");
  });

  it("has no flag when the country isn't known: names, Unknown, cities", () => {
    expect(placeMark("region", "Bavaria")).toBeNull();
    expect(placeMark("city", "Springfield")).toBeNull();
    expect(placeMark("country", null)).toBeNull();
    expect(placeMark("country", "XYZ")).toBeNull();
  });

  it("takes the one country the filters allow for regions and cities named without one", () => {
    expect(show(placeMark("city", "Springfield", "US"))).toBe("flag:US");
    expect(show(placeMark("region", "Bavaria", "DE"))).toBe("flag:DE");
    // A region's own code wins.
    expect(show(placeMark("region", "FR-IDF", "DE"))).toBe("flag:FR");
    // Unknown stays without a flag.
    expect(placeMark("city", null, "US")).toBeNull();
  });

  it("finds that country in a country or region filter, never an is-not one or several", () => {
    expect(filterCountry([{ field: "country", values: ["us"] }])).toBe("US");
    expect(filterCountry([{ field: "region", values: ["US-CA", "US-NY"] }])).toBe("US");
    expect(filterCountry([{ field: "region", values: ["US-CA", "CA-ON"] }])).toBeUndefined();
    expect(filterCountry([{ field: "region", values: ["Bavaria"] }])).toBeUndefined();
    expect(filterCountry([{ field: "country", values: ["US", "CA"] }])).toBeUndefined();
    expect(filterCountry([{ field: "country", values: ["US"], not: true }])).toBeUndefined();
    expect(filterCountry([{ field: "device", values: ["mobile"] }])).toBeUndefined();
    expect(filterCountry([])).toBeUndefined();
  });
});

describe("logos", () => {
  it("reads every logo's path from its bundled Simple Icons file", () => {
    const marks = [
      ...["google.com", "bing.com", "gemini.google.com", "claude.ai", "anthropic.com"].map(
        referrerMark,
      ),
      ...["perplexity.ai", "duckduckgo.com", "baidu.com", "brave.com", "ecosia.org"].map(
        referrerMark,
      ),
      ...["facebook.com", "instagram.com", "x.com", "reddit.com", "youtube.com"].map(referrerMark),
      ...["pinterest.com", "tiktok.com", "github.com", "news.ycombinator.com"].map(referrerMark),
      ...["discord.com", "t.me", "wa.me", "medium.com", "substack.com"].map(referrerMark),
      ...["chrome", "safari", "firefox", "opera", "vivaldi", "tor"].map(browserMark),
      ...["miui", "android"].map(browserMark),
      ...["Mac OS", "Chrome OS", "Ubuntu", "Linux", "FreeBSD"].map(osMark),
      ...["KaiOS", "BlackBerry"].map(osMark),
    ];
    for (const m of marks) {
      expect(m.kind).toBe("brand");
      if (m.kind === "brand") expect([m.id, /^[Mm][\d.-]/.test(m.path)]).toEqual([m.id, true]);
    }
  });
});

describe("any list", () => {
  it("marks referrers, channels, devices, browsers, OS and places; nothing else", () => {
    const marked = FIELD_GROUPS.flatMap((g) => g.fields).filter(
      (f) => rowMark(f, "US", "US") !== null,
    );
    expect(marked).toEqual([
      "referrer",
      "channel",
      "country",
      "region",
      "city",
      "device",
      "browser",
      "os",
    ]);
  });

  it("keeps an empty place for a row without a mark once another row has one", () => {
    const us = placeMark("country", "US");
    expect(lineUp([us, null])).toEqual([us, SPACE]);
    expect(lineUp([null, null])).toEqual([null, null]);
  });
});

describe("tighter matches", () => {
  it("doesn't take another site that starts with yandex. for Yandex", () => {
    expect(referrerMark("yandex.ru")).toMatchObject({ id: "yandex" });
    expect(referrerMark("yandex.com.tr")).toMatchObject({ id: "yandex" });
    expect(referrerMark("yandex.evil.example")).not.toMatchObject({ id: "yandex" });
  });

  it("shows Fedora with the plain system glyph (its logo has its own licence)", () => {
    expect(osMark("Fedora")).toMatchObject({ kind: "glyph" });
  });
});
