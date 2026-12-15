import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTracker } from "../scripts/build.ts";
import { TRACKER_JS, TRACKER_SRI } from "./index.ts";

type Hit = Record<string, unknown> & { props?: Record<string, unknown> };
type Api = {
  track: (name: unknown, props?: unknown) => void;
  pageview: (props?: unknown) => void;
};

type Options = {
  url?: string;
  src?: string;
  attrs?: Record<string, string>;
  referrer?: string;
  readyState?: DocumentReadyState;
  title?: string;
  fetch?: (...args: unknown[]) => unknown;
  noFetch?: boolean;
  currentScript?: boolean;
  prerendering?: boolean;
  /** The page starts hidden (a tab opened in the background). */
  hidden?: boolean;
  setup?: (win: Window) => void;
};

const windows: Window[] = [];

/** Runs the built TRACKER_JS against a fresh window, with fetch and sendBeacon mocked. */
function load(options: Options = {}) {
  const win = new Window({
    url: options.url ?? "https://example.com/start?utm_source=news#top",
    width: 640,
    height: 480,
    settings: {
      disableJavaScriptFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
      navigation: { disableMainFrameNavigation: true },
    },
  });
  windows.push(win);
  const doc = win.document;
  doc.title = options.title ?? "Start page";

  const script = doc.createElement("script");
  script.setAttribute("src", options.src ?? "https://stats.example.net/p.js");
  for (const [key, value] of Object.entries({ "data-site": "site-1", ...options.attrs })) {
    script.setAttribute(key, value);
  }
  doc.head.appendChild(script);
  if (options.currentScript !== false) {
    Object.defineProperty(doc, "currentScript", { configurable: true, value: script });
  }
  Object.defineProperty(doc, "referrer", { configurable: true, value: options.referrer ?? "" });
  let readyState: DocumentReadyState = options.readyState ?? "interactive";
  Object.defineProperty(doc, "readyState", { configurable: true, get: () => readyState });
  let prerendering = options.prerendering ?? false;
  Object.defineProperty(doc, "prerendering", { configurable: true, get: () => prerendering });
  let visibility: DocumentVisibilityState = options.hidden ? "hidden" : "visible";
  Object.defineProperty(doc, "visibilityState", { configurable: true, get: () => visibility });

  const fetch = vi.fn(options.fetch ?? (() => Promise.resolve(new win.Response(null))));
  const sendBeacon = vi.fn(() => true);
  Object.defineProperty(win, "fetch", {
    configurable: true,
    value: options.noFetch ? undefined : fetch,
  });
  Object.defineProperty(win.navigator, "sendBeacon", { configurable: true, value: sendBeacon });
  // The device screen, which differs from the 640x480 window: only screen.width/height are sent.
  Object.defineProperty(win, "screen", { configurable: true, value: { width: 1280, height: 800 } });
  options.setup?.(win);

  const rawReplace = win.history.replaceState.bind(win.history);
  new Function("window", TRACKER_JS)(win);

  const bodies = () => [
    ...fetch.mock.calls.map((call) => String((call[1] as RequestInit).body)),
    ...sendBeacon.mock.calls.map((call) => String((call as unknown[])[1])),
  ];
  const all = (): Hit[] => bodies().map((body) => JSON.parse(body));
  return {
    win,
    doc,
    fetch,
    sendBeacon,
    api: (win as unknown as { pragnatics: Api }).pragnatics,
    /** Pageviews and events, in order (engagement pings left out: see pings and all). */
    hits: (): Hit[] => all().filter((hit) => hit.type !== "engage"),
    /** Engagement pings only. */
    pings: (): Hit[] => all().filter((hit) => hit.type === "engage"),
    /** Every body sent, pings included. */
    all,
    setReadyState: (state: DocumentReadyState) => {
      readyState = state;
    },
    /** Hides or shows the tab, firing visibilitychange as the browser does. */
    setVisible: (shown: boolean) => {
      visibility = shown ? "visible" : "hidden";
      doc.dispatchEvent(new win.Event("visibilitychange"));
    },
    /** Shows a prerendered page, the way the browser does when the visitor opens it. */
    activate: () => {
      prerendering = false;
      doc.dispatchEvent(new win.Event("prerenderingchange"));
    },
    /** Changes the URL the way the browser's back button does, then fires popstate. */
    back: (url: string) => {
      rawReplace(null, "", url);
      win.dispatchEvent(new win.PopStateEvent("popstate"));
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const win of windows.splice(0)) await win.happyDOM.close();
});

describe("hit shape", () => {
  it("sends one pageview on load with the full contract shape", () => {
    const t = load({ referrer: "https://search.example.org/results" });
    expect(t.hits()).toEqual([
      {
        v: 1,
        site: "site-1",
        type: "pageview",
        url: "https://example.com/start?utm_source=news",
        title: "Start page",
        referrer: "https://search.example.org/results",
        screen: "1280x800",
        lang: t.win.navigator.language,
      },
    ]);
  });

  it("posts text/plain JSON with keepalive to the script origin's /api/p", () => {
    const t = load();
    expect(t.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = t.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://stats.example.net/api/p");
    expect(init).toMatchObject({
      method: "POST",
      keepalive: true,
      mode: "no-cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    expect(typeof init.body).toBe("string");
    expect(init.headers).toBeUndefined();
    expect(t.sendBeacon).not.toHaveBeenCalled();
  });

  it("never sends cookies, ids or extra fingerprinting fields", () => {
    const t = load();
    t.api.track("signup", { plan: "pro" });
    expect(t.hits()).toHaveLength(2);
    for (const hit of t.hits()) {
      for (const key of Object.keys(hit)) expect(ALLOWED).toContain(key);
    }
    expect(t.doc.cookie).toBe("");
  });

  it("waits for DOMContentLoaded when the page is still loading", () => {
    const t = load({ readyState: "loading" });
    expect(t.hits()).toEqual([]);
    t.setReadyState("interactive");
    t.doc.dispatchEvent(new t.win.Event("DOMContentLoaded"));
    expect(t.hits()).toHaveLength(1);
  });

  it("does nothing when document.currentScript is missing, even with a data-site tag", () => {
    const t = load({ currentScript: false });
    expect(t.hits()).toEqual([]);
    expect(t.api).toBeUndefined();
  });

  it("only installs once when the tag is added twice", () => {
    const t = load();
    new Function("window", TRACKER_JS)(t.win);
    expect(t.hits()).toHaveLength(1);
  });
});

const ALLOWED = [
  "v",
  "site",
  "type",
  "url",
  "title",
  "referrer",
  "screen",
  "lang",
  "name",
  "props",
];

describe("limits", () => {
  it("cuts the event name to 50 characters and drops events without a name", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.track("x".repeat(80));
    t.api.track("");
    t.api.track(42);
    expect(t.hits().map((h) => h.name)).toEqual(["x".repeat(50)]);
  });

  it("keeps at most 30 props, cuts keys to 50 and strings to 500, and drops other types", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    const props: Record<string, unknown> = {
      long: "y".repeat(900),
      [`k${"e".repeat(70)}`]: "key",
      num: 3.5,
      yes: true,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      nothing: null,
      undef: undefined,
      obj: { a: 1 },
      list: [1, 2],
      fn: () => 1,
    };
    for (let i = 0; i < 60; i++) props[`p${i}`] = i;
    t.api.track("big", props);
    const sent = t.hits()[0]?.props as Record<string, unknown>;
    expect(Object.keys(sent)).toHaveLength(30);
    expect(sent.long).toBe("y".repeat(500));
    expect(sent[`k${"e".repeat(49)}`]).toBe("key");
    expect(sent.num).toBe(3.5);
    expect(sent.yes).toBe(true);
    for (const key of ["nan", "inf", "nothing", "undef", "obj", "list", "fn"]) {
      expect(sent).not.toHaveProperty(key);
    }
    expect(sent.p25).toBe(25);
    expect(sent).not.toHaveProperty("p26");
  });

  it("leaves props out when none are valid", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.track("empty", { a: null });
    t.api.track("string", "not an object");
    for (const hit of t.hits()) expect(hit).not.toHaveProperty("props");
  });
});

describe("attributes", () => {
  it("does nothing without data-site, but still exposes the API", () => {
    const t = load({ attrs: { "data-site": "" } });
    t.api.track("x");
    t.api.pageview();
    expect(t.hits()).toEqual([]);
  });

  it("data-exclude-search drops the query string", () => {
    const t = load({ attrs: { "data-exclude-search": "true" } });
    expect(t.hits()[0]?.url).toBe("https://example.com/start");
  });

  it("data-exclude-hash drops the #hash", () => {
    const t = load({ attrs: { "data-exclude-hash": "true" } });
    expect(t.hits()[0]?.url).toBe("https://example.com/start?utm_source=news");
  });

  it("both exclusions together leave only the path", () => {
    const t = load({ attrs: { "data-exclude-search": "true", "data-exclude-hash": "true" } });
    expect(t.hits()[0]?.url).toBe("https://example.com/start");
  });

  it("exclusions also apply to an external referrer", () => {
    const t = load({
      attrs: { "data-exclude-search": "true" },
      referrer: "https://search.example.org/results?q=private",
    });
    expect(t.hits()[0]?.referrer).toBe("https://search.example.org/results");
  });

  it('data-auto-track="false" sends no automatic pageviews but keeps the API and clicks', () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.win.history.pushState(null, "", "/next");
    vi.advanceTimersByTime(1000);
    expect(t.hits()).toEqual([]);
    t.api.pageview();
    const button = t.doc.createElement("button");
    button.setAttribute("data-pragnatics-event", "clicked");
    t.doc.body.appendChild(button);
    button.click();
    expect(t.hits().map((h) => h.type)).toEqual(["pageview", "event"]);
  });

  describe("data-api", () => {
    it("accepts an absolute URL", () => {
      const t = load({ attrs: { "data-api": "https://example.com/proxy/hit" } });
      expect(t.fetch.mock.calls[0]?.[0]).toBe("https://example.com/proxy/hit");
    });

    it("resolves a relative path against the script origin", () => {
      const t = load({
        src: "https://stats.example.net/assets/p.js",
        attrs: { "data-api": "/custom/collect" },
      });
      expect(t.fetch.mock.calls[0]?.[0]).toBe("https://stats.example.net/custom/collect");
    });

    it("resolves a path without a leading slash against the script origin too", () => {
      const t = load({
        src: "https://stats.example.net/assets/p.js",
        attrs: { "data-api": "custom/collect" },
      });
      expect(t.fetch.mock.calls[0]?.[0]).toBe("https://stats.example.net/custom/collect");
    });

    it("defaults to the script origin even when the script lives in a sub-folder", () => {
      const t = load({ src: "https://stats.example.net/assets/p.js" });
      expect(t.fetch.mock.calls[0]?.[0]).toBe("https://stats.example.net/api/p");
    });
  });
});

describe("domains", () => {
  it("tracks when the hostname is in the list, ignoring www. and spaces", () => {
    const t = load({
      url: "https://www.example.com/",
      attrs: { "data-domains": "other.example, Example.com" },
    });
    expect(t.hits()).toHaveLength(1);
  });

  it("matches a www. entry against the bare hostname", () => {
    const t = load({ url: "https://example.com/", attrs: { "data-domains": "www.example.com" } });
    expect(t.hits()).toHaveLength(1);
  });

  it("sends nothing on other hostnames", () => {
    const t = load({
      url: "https://staging.example.com/",
      attrs: { "data-domains": "example.com" },
    });
    t.api.track("x");
    t.api.pageview();
    expect(t.hits()).toEqual([]);
  });
});

describe("referrer", () => {
  it("is left out when it is this site", () => {
    const t = load({ referrer: "https://example.com/previous" });
    expect(t.hits()[0]).not.toHaveProperty("referrer");
  });

  it("is left out when it is this site with or without www.", () => {
    const t = load({ url: "https://www.example.com/", referrer: "https://example.com/a" });
    expect(t.hits()[0]).not.toHaveProperty("referrer");
  });

  it("is left out when it is one of the owner's data-domains", () => {
    const t = load({
      url: "https://example.com/",
      referrer: "https://blog.example.com/post",
      attrs: { "data-domains": "example.com,blog.example.com" },
    });
    expect(t.hits()[0]).not.toHaveProperty("referrer");
  });

  it("is kept for another subdomain that is not in data-domains", () => {
    const t = load({ referrer: "https://blog.example.com/post" });
    expect(t.hits()[0]?.referrer).toBe("https://blog.example.com/post");
  });

  it("is left out for non-web referrers", () => {
    const t = load({ referrer: "android-app://com.example.app/" });
    expect(t.hits()[0]).not.toHaveProperty("referrer");
  });

  it("is left out on single-page-app pageviews, and on every event", () => {
    const t = load({ referrer: "https://search.example.org/" });
    t.api.track("before");
    t.win.history.pushState(null, "", "/next");
    vi.advanceTimersByTime(300);
    t.api.track("after");
    const hits = t.hits();
    expect(hits.map((h) => [h.type, h.referrer])).toEqual([
      ["pageview", "https://search.example.org/"],
      ["event", undefined],
      ["pageview", undefined],
      ["event", undefined],
    ]);
  });
});

describe("single-page-app navigation", () => {
  it("sends a pageview after pushState, with the new URL and title", () => {
    const t = load({ attrs: { "data-keep-params": "id" } });
    t.win.history.pushState({}, "", "/products?id=7");
    t.doc.title = "Products";
    vi.advanceTimersByTime(299);
    expect(t.hits()).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(t.hits()[1]).toMatchObject({
      type: "pageview",
      url: "https://example.com/products?id=7",
      title: "Products",
    });
  });

  it("sends a pageview after replaceState to a new URL", () => {
    const t = load();
    t.win.history.replaceState(null, "", "/other");
    vi.advanceTimersByTime(300);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/other",
    ]);
  });

  it("does not send when the URL did not change", () => {
    const t = load();
    t.win.history.replaceState({ scroll: 10 }, "");
    t.win.history.pushState({ x: 1 }, "", t.win.location.href);
    vi.advanceTimersByTime(1000);
    expect(t.hits()).toHaveLength(1);
  });

  it("collapses changes fired within a moment into one pageview", () => {
    const t = load();
    t.win.history.pushState(null, "", "/a");
    vi.advanceTimersByTime(100);
    t.win.history.replaceState(null, "", "/a/");
    vi.advanceTimersByTime(100);
    t.win.history.pushState(null, "", "/b");
    vi.advanceTimersByTime(300);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/b",
    ]);
  });

  it("drops a quick round trip back to the same page", () => {
    const t = load({ url: "https://example.com/home" });
    t.win.history.pushState(null, "", "/login");
    t.win.history.replaceState(null, "", "/home");
    vi.advanceTimersByTime(1000);
    expect(t.hits()).toHaveLength(1);
  });

  it("ignores a change only to an excluded query string", () => {
    const t = load({ attrs: { "data-exclude-search": "true" } });
    t.win.history.pushState(null, "", "/start?utm_source=mail#top");
    vi.advanceTimersByTime(1000);
    expect(t.hits()).toHaveLength(1);
  });

  it("sends a pageview on back and forward (popstate)", () => {
    const t = load();
    t.win.history.pushState(null, "", "/two");
    vi.advanceTimersByTime(300);
    t.back("/start?utm_source=news");
    vi.advanceTimersByTime(300);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/two",
      "https://example.com/start?utm_source=news",
    ]);
  });

  it("ignores popstate for a hash-only change (in-page anchors)", () => {
    const t = load();
    t.back("/start?utm_source=news#section-2");
    vi.advanceTimersByTime(1000);
    expect(t.hits()).toHaveLength(1);
  });

  it("does not double count when a router calls replaceState during popstate", () => {
    const t = load();
    t.win.history.pushState(null, "", "/two");
    vi.advanceTimersByTime(300);
    t.back("/three");
    t.win.history.replaceState({ restored: true }, "", "/three");
    vi.advanceTimersByTime(1000);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/two",
      "https://example.com/three",
    ]);
  });

  it("does not repeat a manual pageview for the same URL", () => {
    const t = load();
    t.win.history.pushState(null, "", "/manual");
    t.api.pageview({ source: "router" });
    vi.advanceTimersByTime(1000);
    expect(t.hits().map((h) => [h.url, h.props])).toEqual([
      ["https://example.com/start?utm_source=news", undefined],
      ["https://example.com/manual", { source: "router" }],
    ]);
  });

  it("keeps pushState and replaceState working and returning their result", () => {
    const t = load();
    expect(t.win.history.pushState({ a: 1 }, "", "/kept")).toBeUndefined();
    expect(t.win.location.pathname).toBe("/kept");
    expect(t.win.history.state).toEqual({ a: 1 });
  });
});

describe("custom events", () => {
  it("track(name, props) sends an event with the page context", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.track("signup", { plan: "pro", seats: 3, trial: false });
    expect(t.hits()).toEqual([
      {
        v: 1,
        site: "site-1",
        type: "event",
        url: "https://example.com/start?utm_source=news",
        title: "Start page",
        screen: "1280x800",
        lang: t.win.navigator.language,
        name: "signup",
        props: { plan: "pro", seats: 3, trial: false },
      },
    ]);
  });

  it("pageview(props) sends a manual pageview with props", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.pageview({ section: "docs" });
    expect(t.hits()[0]).toMatchObject({ type: "pageview", props: { section: "docs" } });
    expect(t.hits()[0]).not.toHaveProperty("name");
  });

  it("sends a click event from data-pragnatics-event with its props", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML =
      '<button data-pragnatics-event="cta-click" data-pragnatics-event-place="hero" data-pragnatics-event-variant-name="b" data-other="x">Go</button>';
    t.doc.querySelector("button")?.click();
    expect(t.hits()).toEqual([
      expect.objectContaining({
        type: "event",
        name: "cta-click",
        props: { place: "hero", "variant-name": "b" },
      }),
    ]);
  });

  it("finds the event on an ancestor when a nested element is clicked", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML =
      '<a href="#x" data-pragnatics-event="nav" data-pragnatics-event-to="docs"><span><b id="inner">Docs</b></span></a>';
    (t.doc.getElementById("inner") as HTMLElement | null)?.click();
    expect(t.hits()).toEqual([expect.objectContaining({ name: "nav", props: { to: "docs" } })]);
  });

  it("still records clicks that page code stops from bubbling", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML = '<button data-pragnatics-event="stopped">Go</button>';
    const button = t.doc.querySelector("button");
    button?.addEventListener("click", (e) => e.stopPropagation());
    button?.click();
    expect(t.hits()).toHaveLength(1);
  });

  it("ignores clicks outside tagged elements and empty event names", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML = '<p id="plain">x</p><button data-pragnatics-event="">y</button>';
    (t.doc.getElementById("plain") as HTMLElement | null)?.click();
    t.doc.querySelector("button")?.click();
    expect(t.hits()).toEqual([]);
  });

  it("does not delay or block an outbound link", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML =
      '<a href="https://partner.example.org/" data-pragnatics-event="outbound">Partner</a>';
    const link = t.doc.querySelector("a");
    let prevented: boolean | undefined;
    t.doc.addEventListener("click", (e) => {
      prevented = e.defaultPrevented;
      e.preventDefault(); // keep the test window from navigating
    });
    link?.click();
    expect(prevented).toBe(false);
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect((t.fetch.mock.calls[0]?.[1] as RequestInit | undefined)?.keepalive).toBe(true);
  });
});

describe("beforeSend", () => {
  it("can change the payload", () => {
    const t = load({
      attrs: { "data-before-send": "changeHit" },
      setup: (win) => {
        Object.assign(win, {
          changeHit: (type: string, payload: Hit) => ({
            ...payload,
            url: String(payload.url).replace(/\?.*$/, ""),
            title: `${type}: redacted`,
            props: { added: "yes" },
            extra: "not in contract",
            site: "other-site",
            v: 9,
          }),
        });
      },
    });
    expect(t.hits()).toEqual([
      expect.objectContaining({
        v: 1,
        site: "site-1",
        type: "pageview",
        url: "https://example.com/start",
        title: "pageview: redacted",
        props: { added: "yes" },
      }),
    ]);
    expect(t.hits()[0]).not.toHaveProperty("extra");
  });

  it("gets the type and a payload in the contract shape", () => {
    const seen: unknown[] = [];
    const t = load({
      attrs: { "data-before-send": "spy", "data-auto-track": "false" },
      setup: (win) => {
        Object.assign(win, {
          spy: (type: string, payload: Hit) => {
            seen.push([type, payload]);
            return payload;
          },
        });
      },
    });
    t.api.track("e", { a: 1 });
    expect(seen).toEqual([
      [
        "event",
        expect.objectContaining({
          v: 1,
          site: "site-1",
          type: "event",
          name: "e",
          props: { a: 1 },
        }),
      ],
    ]);
    expect(t.hits()).toHaveLength(1);
  });

  it("drops the hit when it returns a falsy value", () => {
    const t = load({
      attrs: { "data-before-send": "dropAll" },
      setup: (win) => Object.assign(win, { dropAll: () => null }),
    });
    t.api.track("x");
    expect(t.hits()).toEqual([]);
  });

  it("drops the hit, without throwing, when it throws", () => {
    const t = load({
      attrs: { "data-before-send": "broken" },
      setup: (win) =>
        Object.assign(win, {
          broken: () => {
            throw new Error("boom");
          },
        }),
    });
    expect(() => t.api.track("x")).not.toThrow();
    expect(t.hits()).toEqual([]);
  });

  it("re-applies the limits to what it returns", () => {
    const t = load({
      attrs: { "data-before-send": "grow", "data-auto-track": "false" },
      setup: (win) =>
        Object.assign(win, {
          grow: (_type: string, payload: Hit) => ({
            ...payload,
            name: "n".repeat(70),
            props: { s: "s".repeat(600), o: { deep: true } },
          }),
        }),
    });
    t.api.track("x");
    expect(t.hits()[0]).toMatchObject({ name: "n".repeat(50), props: { s: "s".repeat(500) } });
  });

  it("waits for an async hook, and drops the hit when it resolves falsy or rejects", async () => {
    const results = [
      Promise.resolve({ url: "https://example.com/async", name: "kept" }),
      Promise.resolve(null),
      Promise.reject(new Error("no")),
    ];
    const t = load({
      attrs: { "data-before-send": "asyncHook", "data-auto-track": "false" },
      setup: (win) => Object.assign(win, { asyncHook: () => results.shift() }),
    });
    t.api.track("a");
    t.api.track("b");
    t.api.track("c");
    expect(t.hits()).toEqual([]);
    await vi.waitFor(() => expect(t.hits()).toHaveLength(1));
    expect(t.hits()[0]).toMatchObject({
      type: "event",
      name: "kept",
      url: "https://example.com/async",
    });
  });

  it("is looked up when sending, so it may be defined after the script", () => {
    const t = load({ attrs: { "data-before-send": "later", "data-auto-track": "false" } });
    Object.assign(t.win, { later: () => false });
    t.api.track("x");
    expect(t.hits()).toEqual([]);
  });

  it("drops hits until the configured filter exists", () => {
    const t = load({ attrs: { "data-before-send": "missing" } });
    expect(t.hits()).toEqual([]);
    Object.assign(t.win, { missing: (_type: string, hit: unknown) => hit });
    t.api.track("allowed");
    expect(t.hits()).toHaveLength(1);
  });

  it("honours opt-out while an asynchronous filter is pending", async () => {
    const t = load({
      attrs: { "data-before-send": "filter" },
      setup: (win) => Object.assign(win, { filter: async (_type: string, hit: unknown) => hit }),
    });
    t.api.track("pending");
    t.win.localStorage.setItem("pragnatics.disabled", "1");
    await Promise.resolve();
    expect(t.hits()).toEqual([]);
  });
});

describe("opt-out", () => {
  it("sends nothing when pragnatics.disabled is set in localStorage", () => {
    const t = load({ setup: (win) => win.localStorage.setItem("pragnatics.disabled", "1") });
    t.api.track("x");
    t.win.history.pushState(null, "", "/next");
    vi.advanceTimersByTime(1000);
    expect(t.hits()).toEqual([]);
  });

  it("is read on every hit, so turning it on stops tracking right away", () => {
    const t = load();
    t.win.localStorage.setItem("pragnatics.disabled", "true");
    t.api.track("x");
    expect(t.hits()).toHaveLength(1);
  });

  it("still tracks when localStorage throws", () => {
    const t = load({
      setup: (win) =>
        Object.defineProperty(win, "localStorage", {
          configurable: true,
          get() {
            throw new Error("SecurityError");
          },
        }),
    });
    expect(t.hits()).toHaveLength(1);
  });

  it("writes nothing to storage or cookies", () => {
    const t = load();
    t.api.track("x");
    expect(t.win.localStorage.length).toBe(0);
    expect(t.win.sessionStorage.length).toBe(0);
    expect(t.doc.cookie).toBe("");
  });
});

describe("failures never reach the page", () => {
  it("does not resend through sendBeacon when fetch rejects, and swallows the rejection", async () => {
    const t = load({ fetch: () => Promise.reject(new TypeError("Failed to fetch")) });
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.fetch).toHaveBeenCalledTimes(1);
    expect(t.sendBeacon).not.toHaveBeenCalled();
  });

  it("never falls back to a request that can expose the page address", () => {
    for (const t of [
      load({ noFetch: true }),
      load({
        fetch: () => {
          throw new Error("blocked");
        },
      }),
    ]) {
      expect(() => t.api.track("x")).not.toThrow();
      expect(t.sendBeacon).not.toHaveBeenCalled();
      t.win.dispatchEvent(new t.win.Event("pagehide"));
      expect(t.pings()).toEqual([]);
    }
  });

  it("does not throw when the setup is broken", () => {
    const win = new Window({ url: "https://example.com/" });
    windows.push(win);
    Object.defineProperty(win, "screen", { configurable: true, value: undefined });
    expect(() => new Function("window", TRACKER_JS)(win)).not.toThrow();
  });
});

describe("generated module", () => {
  it("matches the tracker source (run `pnpm --filter @pragnatics/tracker build` if this fails)", async () => {
    vi.useRealTimers();
    expect(TRACKER_JS).toBe(await buildTracker());
  });

  it("has a correct SRI value", () => {
    const hash = createHash("sha384").update(TRACKER_JS, "utf8").digest("base64");
    expect(TRACKER_SRI).toBe(`sha384-${hash}`);
  });

  it("is ASCII only, has no eval, and stays under 3 KB gzipped", async () => {
    const { gzipSync } = await import("node:zlib");
    expect(/^[\x20-\x7e\n]*$/.test(TRACKER_JS)).toBe(true);
    expect(TRACKER_JS).not.toMatch(/\beval\(|new Function|document\.cookie|setAttribute\("on/);
    expect(gzipSync(TRACKER_JS).length).toBeLessThanOrEqual(3072);
  });

  it("links the Umami license text from the shipped banner", () => {
    expect(TRACKER_JS.split("\n")[0]).toContain(
      "https://github.com/umami-software/umami/blob/v3.5.1/LICENSE",
    );
  });

  it("keeps every code fence in NOTICE.md on a line of its own", () => {
    const notice = readFileSync(new URL("../NOTICE.md", import.meta.url), "utf8");
    const lines = notice.split("\n").filter((line) => line.includes("```"));
    expect(lines.length % 2).toBe(0);
    for (const line of lines) expect(line).toMatch(/^```\w*$/);
  });

  it("keeps Umami's copyright notice in the shipped script and the source", () => {
    expect(TRACKER_JS).toContain("Copyright (c) 2022 Umami Software, Inc.");
    const source = readFileSync(new URL("./tracker.ts", import.meta.url), "utf8");
    expect(source).toContain("Copyright (c) 2022 Umami Software, Inc.");
  });
});

/** Fires an event on the window, with extra read-only fields (happy-dom lacks some event types). */
function fire(win: Window, type: string, fields: Record<string, unknown> = {}) {
  const event = new win.Event(type);
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(event, key, { value });
  }
  win.dispatchEvent(event);
}

const utf8 = (body: string) => new TextEncoder().encode(body).length;

describe("prerendering", () => {
  it("waits until a prerendered page is shown before the first pageview", () => {
    const t = load({ prerendering: true, referrer: "https://search.example.org/" });
    t.win.history.pushState(null, "", "/routed");
    vi.advanceTimersByTime(1000);
    expect(t.hits()).toEqual([]);
    t.activate();
    t.activate();
    expect(t.hits()).toEqual([
      expect.objectContaining({
        type: "pageview",
        url: "https://example.com/routed",
        referrer: "https://search.example.org/",
      }),
    ]);
  });

  it("holds direct API calls until a prerendered page is shown", () => {
    const ref = "https://search.example.org/";
    const t = load({ prerendering: true, referrer: ref, attrs: { "data-auto-track": "false" } });
    t.api.pageview();
    t.api.track("signup_view");
    vi.advanceTimersByTime(60_000);
    expect(t.hits()).toEqual([]);
    t.activate();
    expect(t.hits().map((h) => [h.type, h.name, h.referrer])).toEqual([
      ["pageview", undefined, ref],
      ["event", "signup_view", undefined],
    ]);
  });

  it("sends nothing for direct calls on a prerendered page that is never opened", () => {
    const t = load({ prerendering: true, attrs: { "data-auto-track": "false" } });
    t.api.pageview();
    t.api.track("signup_view");
    vi.advanceTimersByTime(60_000);
    expect(t.hits()).toEqual([]);
  });

  it("never counts a prerendered page that is not opened", () => {
    const t = load({ prerendering: true });
    vi.advanceTimersByTime(60_000);
    expect(t.hits()).toEqual([]);
  });

  it("still waits for DOMContentLoaded after the page is shown", () => {
    const t = load({ prerendering: true, readyState: "loading" });
    t.activate();
    expect(t.hits()).toEqual([]);
    t.setReadyState("interactive");
    t.doc.dispatchEvent(new t.win.Event("DOMContentLoaded"));
    expect(t.hits()).toHaveLength(1);
  });
});

describe("event names", () => {
  it("sends no event whose name is only spaces or control characters", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.track("   ");
    t.api.track("\u0001\u0002");
    t.api.track("  signup  ");
    expect(t.hits().map((h) => h.name)).toEqual(["signup"]);
  });
});

describe("a tag without data-site", () => {
  it("installs nothing, so a correct tag after it still works", () => {
    const t = load({ attrs: { "data-site": "" } });
    expect(t.hits()).toEqual([]);
    expect((t.win as unknown as Record<symbol, unknown>)[Symbol.for("pragnatics")]).toBeUndefined();
  });
});

describe("the outside referrer goes on the first pageview only", () => {
  const ref = "https://search.example.org/";

  it("is not repeated on later manual pageviews, for a new URL or the same one", () => {
    const t = load({ referrer: ref, attrs: { "data-auto-track": "false" } });
    t.api.pageview();
    t.api.pageview();
    t.win.history.pushState(null, "", "/two");
    t.api.pageview();
    expect(t.hits().map((h) => [h.url, h.referrer])).toEqual([
      ["https://example.com/start?utm_source=news", ref],
      ["https://example.com/start?utm_source=news", undefined],
      ["https://example.com/two", undefined],
    ]);
  });

  it("is not repeated when a manual pageview comes before the route-change wait ends", () => {
    const t = load({ referrer: ref });
    t.win.history.pushState(null, "", "/two");
    t.api.pageview();
    vi.advanceTimersByTime(1000);
    expect(t.hits().map((h) => [h.url, h.referrer])).toEqual([
      ["https://example.com/start?utm_source=news", ref],
      ["https://example.com/two", undefined],
    ]);
  });

  it("goes on a manual pageview sent before the automatic one, which is then skipped", () => {
    const t = load({ referrer: ref, readyState: "loading" });
    t.api.pageview({ early: true });
    t.setReadyState("interactive");
    t.doc.dispatchEvent(new t.win.Event("DOMContentLoaded"));
    expect(t.hits().map((h) => [h.type, h.referrer, h.props])).toEqual([
      ["pageview", ref, { early: true }],
    ]);
  });

  it("is never on an event, even when beforeSend adds one", () => {
    const t = load({
      referrer: ref,
      attrs: { "data-before-send": "addRef", "data-auto-track": "false" },
      setup: (win) =>
        Object.assign(win, {
          addRef: (_type: string, payload: Hit) => ({ ...payload, referrer: ref }),
        }),
    });
    t.api.track("first");
    t.api.pageview();
    expect(t.hits().map((h) => [h.type, h.referrer])).toEqual([
      ["event", undefined],
      ["pageview", ref],
    ]);
  });
});

describe("size limits", () => {
  it("cuts the url and referrer to 2,000 characters and the title to 500, keeping the hit", () => {
    const t = load({
      url: `https://example.com/${"a".repeat(2600)}`,
      title: "t".repeat(600),
      referrer: `https://search.example.org/${"r".repeat(3000)}`,
    });
    const hit = t.hits()[0] as Hit;
    expect(hit.url).toBe(`https://example.com/${"a".repeat(1980)}`);
    expect(hit.title).toBe("t".repeat(500));
    expect(hit.referrer).toBe(`https://search.example.org/${"r".repeat(1973)}`);
  });

  it("never leaves half of an emoji at the end of a cut", () => {
    const t = load({ title: `a${"\u{1F600}".repeat(300)}` });
    const title = String(t.hits()[0]?.title);
    expect(title).toHaveLength(499);
    expect(title.endsWith("\u{1F600}")).toBe(true);
  });

  it("drops oversized props first, keeping the title and url", () => {
    const props: Record<string, string> = {};
    for (let i = 0; i < 30; i++) props[`${i}`.padStart(50, "k")] = "v".repeat(500);
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.track("big", props);
    const [body] = t.fetch.mock.calls.map((c) => String((c[1] as RequestInit).body));
    expect(utf8(String(body))).toBeLessThanOrEqual(16384);
    expect(JSON.parse(String(body))).toMatchObject({ name: "big", title: "Start page" });
    expect(JSON.parse(String(body))).not.toHaveProperty("props");
  });

  it("keeps props when the body fits", () => {
    const props: Record<string, string> = {};
    for (let i = 0; i < 30; i++) props[`p${i}`] = "v".repeat(400);
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.track("fits", props);
    expect(Object.keys(t.hits()[0]?.props ?? {})).toHaveLength(30);
  });

  // Every field at its limit, filled with 1-byte, 3-byte and 6-byte (JSON-escaped) characters.
  for (const [label, ch] of [
    ["ASCII", "a"],
    ["CJK", "日"],
    ["control characters", "\u0001"],
  ] as const) {
    it(`never sends more than 16,384 bytes: worst case with ${label}`, () => {
      const huge = (type: string, payload: Hit) => {
        const props: Record<string, string> = {};
        for (let i = 0; i < 30; i++) props[`${i}`.padStart(50, ch)] = ch.repeat(500);
        return {
          ...payload,
          // A letter at the end: an address parser trims control characters at either end.
          url: `https://example.com/${ch.repeat(2500)}z`,
          title: ch.repeat(600),
          referrer: type === "pageview" ? `https://r.example.org/${ch.repeat(2500)}z` : undefined,
          // One visible letter: a name of only control characters is no name, and isn't sent.
          name: `e${ch.repeat(59)}`,
          props,
        };
      };
      const t = load({
        attrs: { "data-before-send": "huge" },
        setup: (win) => Object.assign(win, { huge }),
      });
      t.api.track("e");
      const bodies = t.fetch.mock.calls.map((c) => String((c[1] as RequestInit).body));
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        const size = utf8(body);
        expect(size).toBeLessThanOrEqual(16384);
        const hit = JSON.parse(body) as Hit;
        expect(hit).not.toHaveProperty("props");
        expect(String(hit.url).startsWith("https://example.com/")).toBe(true);
        expect(String(hit.name ?? "").length).toBeLessThanOrEqual(50);
        // The url and referrer are cleaned as addresses, so control characters in them are
        // percent-encoded (3 bytes each); only the title keeps them (6 bytes each, escaped).
        expect(String(hit.title)).toHaveLength(500);
        expect(String(hit.url)).toHaveLength(2000);
      }
      const pageview = JSON.parse(String(bodies[0])) as Hit;
      expect(String(pageview.referrer)).toHaveLength(2000);
    });
  }

  it("drops a hit that can never fit (beforeSend made lang huge)", () => {
    const t = load({
      attrs: { "data-before-send": "hugeLang" },
      setup: (win) =>
        Object.assign(win, {
          hugeLang: (_type: string, payload: Hit) => ({ ...payload, lang: "x".repeat(20000) }),
        }),
    });
    expect(t.hits()).toEqual([]);
  });
});

describe("back-forward cache", () => {
  it("counts a page restored from the cache as a pageview without a referrer", () => {
    const t = load({ referrer: "https://search.example.org/" });
    fire(t.win, "pageshow", { persisted: false });
    fire(t.win, "pageshow", { persisted: true });
    expect(t.hits().map((h) => [h.type, h.url, h.referrer])).toEqual([
      ["pageview", "https://example.com/start?utm_source=news", "https://search.example.org/"],
      ["pageview", "https://example.com/start?utm_source=news", undefined],
    ]);
  });

  it('does nothing with data-auto-track="false"', () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    fire(t.win, "pageshow", { persisted: true });
    expect(t.hits()).toEqual([]);
  });
});

describe("history patching", () => {
  it("still sends the first pageview and back/forward pageviews when pushState is locked", () => {
    const t = load({
      setup: (win) =>
        Object.defineProperty(win.history, "pushState", {
          configurable: true,
          writable: false,
          value: win.history.pushState,
        }),
    });
    expect(t.hits()).toHaveLength(1);
    t.win.history.replaceState(null, "", "/replaced");
    vi.advanceTimersByTime(300);
    t.back("/back");
    vi.advanceTimersByTime(300);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/replaced",
      "https://example.com/back",
    ]);
  });

  it("works with a library that patched pushState before it", () => {
    const seen: unknown[] = [];
    const t = load({
      setup: (win) => {
        const original = win.history.pushState;
        win.history.pushState = function (this: unknown, ...args: unknown[]) {
          seen.push(args[2]);
          return original.apply(this, args as Parameters<typeof original>);
        };
      },
    });
    t.win.history.pushState(null, "", "/lib");
    vi.advanceTimersByTime(300);
    expect(seen).toEqual(["/lib"]);
    expect(t.hits().map((h) => h.url)).toContain("https://example.com/lib");
  });

  it("works with a library that patches pushState after it, counting once", () => {
    const t = load();
    const ours = t.win.history.pushState;
    t.win.history.pushState = function (this: unknown, ...args: unknown[]) {
      return ours.apply(this, args as Parameters<typeof ours>);
    };
    t.win.history.pushState(null, "", "/after");
    vi.advanceTimersByTime(300);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/after",
    ]);
  });

  it("does not wrap a method it already patched", () => {
    const marked = Object.assign(() => undefined, { [Symbol.for("pragnatics")]: 1 });
    let original: unknown;
    const t = load({
      setup: (win) => {
        win.history.pushState = marked;
        original = win.history.replaceState;
      },
    });
    expect(t.hits()).toHaveLength(1);
    expect(t.win.history.pushState).toBe(marked);
    expect(t.win.history.replaceState).not.toBe(original);
  });
});

describe("install guard", () => {
  it('installs on a page with an element id="pragnatics"', () => {
    const t = load({
      setup: (win) => {
        win.document.body.innerHTML = '<div id="pragnatics"></div>';
      },
    });
    expect(t.hits()).toHaveLength(1);
    expect(typeof t.api.track).toBe("function");
  });

  it("replaces a placeholder object and sends its queued calls", () => {
    const t = load({
      referrer: "https://search.example.org/",
      setup: (win) =>
        Object.assign(win, {
          pragnatics: {
            q: [
              ["track", "early", { a: 1 }],
              null,
              "track",
              ["unknown", 1],
              ["pageview", { from: "queue" }],
            ],
          },
        }),
    });
    expect(typeof t.api.track).toBe("function");
    expect(t.hits().map((h) => [h.type, h.name, h.props, h.referrer])).toEqual([
      ["pageview", undefined, { from: "queue" }, "https://search.example.org/"],
      ["event", "early", { a: 1 }, undefined],
    ]);
  });

  it("replaces a placeholder without a queue", () => {
    const t = load({ setup: (win) => Object.assign(win, { pragnatics: { track: 1 } }) });
    expect(typeof t.api.track).toBe("function");
    expect(t.hits()).toHaveLength(1);
  });

  it("marks itself with a property that is not enumerable", () => {
    const t = load();
    const mark = Object.getOwnPropertyDescriptor(t.win, Symbol.for("pragnatics"));
    expect(mark?.enumerable).toBe(false);
    expect(Object.keys(t.win)).not.toContain("pragnatics-installed");
  });
});

describe("click events, more cases", () => {
  it("counts a click on a label once, though the browser also clicks its input", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML =
      '<label data-pragnatics-event="optin"><input type="checkbox"> Yes</label>' +
      '<div data-pragnatics-event="wrap"><label for="c2">No</label><input id="c2" type="checkbox"></div>';
    t.doc.querySelector("label")?.click();
    vi.advanceTimersByTime(0);
    (t.doc.querySelector('label[for="c2"]') as HTMLElement | null)?.click();
    expect(t.hits().map((h) => h.name)).toEqual(["optin", "wrap"]);
  });

  it("counts two clicks on the same element in separate tasks", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML = '<button data-pragnatics-event="again">Go</button>';
    t.doc.querySelector("button")?.click();
    vi.advanceTimersByTime(0);
    t.doc.querySelector("button")?.click();
    expect(t.hits()).toHaveLength(2);
  });

  it("counts a middle-click on a link, and no other auxclick", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.doc.body.innerHTML =
      '<a href="/docs" data-pragnatics-event="docs"><span id="in">Docs</span></a>' +
      '<button data-pragnatics-event="button">B</button>';
    const aux = (el: { dispatchEvent: (e: never) => boolean } | null, button: number) =>
      el?.dispatchEvent(new t.win.MouseEvent("auxclick", { bubbles: true, button }) as never);
    aux(t.doc.getElementById("in"), 1);
    vi.advanceTimersByTime(0);
    aux(t.doc.getElementById("in"), 2);
    aux(t.doc.querySelector("button"), 1);
    expect(t.hits().map((h) => h.name)).toEqual(["docs"]);
  });
});

describe("prop names that match Object methods", () => {
  it("keeps constructor, toString, hasOwnProperty and __proto__", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    const props = JSON.parse(
      '{"constructor":"a","toString":"b","hasOwnProperty":"c","__proto__":"d"}',
    );
    t.api.track("e", props);
    t.doc.body.innerHTML =
      '<button data-pragnatics-event="b" data-pragnatics-event-constructor="x">B</button>';
    t.doc.querySelector("button")?.click();
    const expected: unknown[] = [
      JSON.parse('{"constructor":"a","toString":"b","hasOwnProperty":"c","__proto__":"d"}'),
      { constructor: "x" },
    ];
    expect(t.hits().map((h) => h.props)).toEqual(expected);
  });
});

describe("hash routing", () => {
  it("ignores hash-only changes by default, from pushState, replaceState, back and hashchange", () => {
    const t = load();
    t.win.history.pushState(null, "", "#one");
    vi.advanceTimersByTime(300);
    t.win.history.replaceState(null, "", "#two");
    vi.advanceTimersByTime(300);
    t.back("/start?utm_source=news#three");
    fire(t.win, "hashchange");
    vi.advanceTimersByTime(300);
    t.win.history.pushState(null, "", "/page#four");
    vi.advanceTimersByTime(300);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/page",
    ]);
  });

  it('counts hash changes with data-hash="true", from every source, once each, never sending the hash', () => {
    const t = load({ url: "https://example.com/app#/home", attrs: { "data-hash": "true" } });
    t.win.history.pushState(null, "", "#/a");
    vi.advanceTimersByTime(300);
    t.win.history.replaceState(null, "", "#/b");
    vi.advanceTimersByTime(300);
    t.back("#/c");
    fire(t.win, "hashchange");
    vi.advanceTimersByTime(300);
    t.back("#/d");
    fire(t.win, "hashchange");
    vi.advanceTimersByTime(300);
    expect(t.hits().map((h) => h.url)).toEqual(Array(5).fill("https://example.com/app"));
    expect(
      t.fetch.mock.calls.map((c) => String((c[1] as RequestInit).body)).join(""),
    ).not.toContain("#");
  });

  it('a change back to the same hash with data-hash="true" is a new page only once', () => {
    const t = load({ url: "https://example.com/app#/home", attrs: { "data-hash": "true" } });
    t.win.history.replaceState(null, "", "#/home");
    vi.advanceTimersByTime(300);
    t.win.history.pushState(null, "", "#/a");
    t.win.history.pushState(null, "", "#/home");
    vi.advanceTimersByTime(300);
    expect(t.hits()).toHaveLength(1);
  });

  it('never sends the hash, even with data-hash="true" or from beforeSend', () => {
    const t = load({
      attrs: { "data-hash": "true", "data-before-send": "hook" },
      setup: (win) => {
        (win as unknown as Record<string, unknown>).hook = (_type: string, payload: Hit) => ({
          ...payload,
          url: `${payload.url}#/added`,
        });
      },
    });
    expect(t.hits()[0]?.url).toBe("https://example.com/start?utm_source=news");
  });
});

describe("route changes when the page goes away", () => {
  it("sends a waiting route-change pageview on pagehide, once", () => {
    const t = load();
    t.win.history.pushState(null, "", "/quick");
    fire(t.win, "pagehide");
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/quick",
    ]);
    vi.advanceTimersByTime(1000);
    fire(t.win, "pagehide");
    expect(t.hits()).toHaveLength(2);
  });

  it("does not restart the wait for a replaceState to the same URL", () => {
    const t = load();
    t.win.history.pushState(null, "", "/a");
    vi.advanceTimersByTime(200);
    t.win.history.replaceState({ scroll: 1 }, "");
    vi.advanceTimersByTime(100);
    expect(t.hits().map((h) => h.url)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/a",
    ]);
  });
});

describe("only what the server keeps leaves the browser", () => {
  const urls = (t: ReturnType<typeof load>) => t.hits().map((h) => h.url);

  it("removes other query parameters and the #hash, keeping UTM tags", () => {
    const t = load({
      url: "https://example.com/tool?site=private.example&utm_source=news&email=a%40b.example&utm_campaign=spring+sale#done",
    });
    expect(urls(t)).toEqual(["https://example.com/tool?utm_source=news&utm_campaign=spring+sale"]);
  });

  it("a replaceState that changes only removed parameters is not a new pageview", () => {
    const t = load({ url: "https://example.com/tool" });
    t.win.history.replaceState(null, "", "/tool?site=one.example");
    vi.advanceTimersByTime(1000);
    t.win.history.replaceState(null, "", "/tool?site=two.example#x");
    vi.advanceTimersByTime(1000);
    t.win.history.pushState(null, "", "/tool?site=three.example&token=secret");
    vi.advanceTimersByTime(1000);
    expect(urls(t)).toEqual(["https://example.com/tool"]);
    expect(t.fetch.mock.calls.map((c) => String((c[1] as RequestInit).body)).join("")).not.toMatch(
      /site=|token|example\b(?!\.com)/,
    );
  });

  it("a change to a UTM tag or the path is a new pageview", () => {
    const t = load({ url: "https://example.com/tool?site=one" });
    t.win.history.pushState(null, "", "/tool?site=one&utm_source=mail");
    vi.advanceTimersByTime(1000);
    t.win.history.pushState(null, "", "/other?site=one&utm_source=mail");
    vi.advanceTimersByTime(1000);
    expect(urls(t)).toEqual([
      "https://example.com/tool",
      "https://example.com/tool?utm_source=mail",
      "https://example.com/other?utm_source=mail",
    ]);
  });

  it('sends each click ID present as "1", never its value', () => {
    const t = load({
      url: "https://example.com/?gclid=Cj0KCQ-secret&fbclid=IwAR-secret&msclkid=&gclid=again",
    });
    expect(urls(t)).toEqual(["https://example.com/?gclid=1&fbclid=1"]);
  });

  it("a new click ID value is not a new pageview", () => {
    const t = load({ url: "https://example.com/?gclid=a" });
    t.win.history.replaceState(null, "", "/?gclid=b");
    vi.advanceTimersByTime(1000);
    expect(urls(t)).toEqual(["https://example.com/?gclid=1"]);
  });

  it("never sends a kept click ID value, even with old snippets and duplicate keys", () => {
    for (const key of "gclid dclid gbraid wbraid msclkid ttclid li_fat_id twclid fbclid".split(
      " ",
    )) {
      const attrs = { "data-keep-params": `${key},id,GCLID` };
      for (const [value, expected] of [
        ["raw", `&${key}=1`],
        ["", ""],
      ]) {
        const t = load({
          attrs,
          url: `https://example.com/?${key}=${value}&${key}=second&GCLID=raw&id=5`,
        });
        expect(urls(t)).toEqual([`https://example.com/?id=5${expected}`]);
      }
    }
  });

  it("keeps the data-keep-params parameters with their values, and a change to one is a new page", () => {
    const t = load({
      url: "https://example.com/product?id=1&page=2&ref=x&a%2Cb=y",
      attrs: { "data-keep-params": " id , page,a%2Cb" },
    });
    t.win.history.replaceState(null, "", "/product?id=1&page=2&ref=z&a%2Cb=y");
    vi.advanceTimersByTime(1000);
    t.win.history.replaceState(null, "", "/product?id=2&page=2&ref=z&a%2Cb=y");
    vi.advanceTimersByTime(1000);
    expect(urls(t)).toEqual([
      "https://example.com/product?id=1&page=2&a%2Cb=y",
      "https://example.com/product?id=2&page=2&a%2Cb=y",
    ]);
  });

  it("data-exclude-search still drops the whole query string, UTM tags and click IDs too", () => {
    const t = load({
      url: "https://example.com/p?utm_source=news&gclid=x&id=1",
      attrs: { "data-exclude-search": "true", "data-keep-params": "id" },
    });
    expect(urls(t)).toEqual(["https://example.com/p"]);
  });

  it("removes other parameters and the #hash in hash mode too", () => {
    const t = load({
      url: "https://example.com/app?token=x&utm_medium=cpc#/home",
      attrs: { "data-hash": "true" },
    });
    expect(urls(t)).toEqual(["https://example.com/app?utm_medium=cpc"]);
  });

  it("removes a user name and password from the address, also one from beforeSend", () => {
    const t = load({ url: "https://user:secret@example.com/start?utm_source=news" });
    t.api.pageview();
    expect(urls(t)).toEqual([
      "https://example.com/start?utm_source=news",
      "https://example.com/start?utm_source=news",
    ]);
    const hooked = load({
      attrs: { "data-before-send": "hook" },
      setup: (win) => {
        (win as unknown as Record<string, unknown>).hook = (_type: string, payload: Hit) => ({
          ...payload,
          url: "https://only-user@example.com/a",
        });
      },
    });
    expect(urls(hooked)).toEqual(["https://example.com/a"]);
    expect(
      [...t.fetch.mock.calls, ...hooked.fetch.mock.calls]
        .map((c) => String((c[1] as RequestInit).body))
        .join(""),
    ).not.toMatch(/user|secret|@/);
  });

  it("drops a hit whose address can't be read, never sending it as it is", () => {
    const t = load({
      attrs: { "data-before-send": "hook" },
      setup: (win) => {
        (win as unknown as Record<string, unknown>).hook = (type: string, payload: Hit) =>
          type === "event" ? { ...payload, url: "https://[bad?token=secret" } : payload;
      },
    });
    t.api.track("signup");
    expect(t.hits().map((h) => h.type)).toEqual(["pageview"]);
    expect(
      t.fetch.mock.calls.map((c) => String((c[1] as RequestInit).body)).join(""),
    ).not.toContain("secret");
  });

  it("sends only the referrer's origin and path", () => {
    const t = load({ referrer: "https://user:pw@search.example.org:8443/results?q=private#frag" });
    expect(t.hits()[0]?.referrer).toBe("https://search.example.org:8443/results");
  });

  it("beforeSend sees the cleaned hit, and what it returns is cleaned the same way", () => {
    const seen: Hit[] = [];
    const t = load({
      url: "https://example.com/tool?site=private",
      referrer: "https://search.example.org/r?q=private",
      attrs: { "data-before-send": "hook" },
      setup: (win) => {
        (win as unknown as Record<string, unknown>).hook = (_type: string, payload: Hit) => {
          seen.push({ ...payload });
          return {
            ...payload,
            url: `${payload.url}?email=a@b.example&utm_term=x#frag`,
            referrer: "https://other.example/x?token=1",
          };
        };
      },
    });
    expect(seen.map((h) => [h.url, h.referrer])).toEqual([
      ["https://example.com/tool", "https://search.example.org/r"],
    ]);
    expect(t.hits().map((h) => [h.url, h.referrer])).toEqual([
      ["https://example.com/tool?utm_term=x", "https://other.example/x"],
    ]);
  });
});

describe("engagement pings", () => {
  const ms = (t: ReturnType<typeof load>) => t.pings().map((h) => h.engagedMs);

  it("sends one ping after 10 seconds of visible time, and only one for the threshold", () => {
    const t = load();
    vi.advanceTimersByTime(9_999);
    expect(t.pings()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.pings()).toEqual([
      {
        v: 1,
        site: "site-1",
        type: "engage",
        url: "https://example.com/start?utm_source=news",
        screen: "1280x800",
        lang: t.win.navigator.language,
        engagedMs: 10_000,
      },
    ]);
    vi.advanceTimersByTime(60_000);
    expect(ms(t)).toEqual([10_000]);
    // Leaving sends the rest: 60 more seconds.
    fire(t.win, "pagehide");
    expect(ms(t)).toEqual([10_000, 60_000]);
  });

  it("sends the visible time when the tab is hidden, and nothing more on pagehide", () => {
    const t = load();
    vi.advanceTimersByTime(4_000);
    t.setVisible(false);
    expect(ms(t)).toEqual([4_000]);
    fire(t.win, "pagehide");
    expect(ms(t)).toEqual([4_000]);
    // Twenty minutes in the background, then closed: background time is never counted.
    vi.advanceTimersByTime(20 * 60_000);
    fire(t.win, "pagehide");
    expect(ms(t)).toEqual([4_000]);
  });

  it("pauses the 10-second clock while hidden and never counts time twice", () => {
    const t = load();
    vi.advanceTimersByTime(4_000);
    t.setVisible(false);
    vi.advanceTimersByTime(60_000);
    t.setVisible(true);
    vi.advanceTimersByTime(5_999);
    expect(ms(t)).toEqual([4_000]);
    vi.advanceTimersByTime(1);
    expect(ms(t)).toEqual([4_000, 6_000]);
    vi.advanceTimersByTime(2_000);
    t.setVisible(false);
    fire(t.win, "pagehide");
    expect(ms(t)).toEqual([4_000, 6_000, 2_000]);
  });

  it("sends nothing for less than a second of visible time", () => {
    const t = load();
    vi.advanceTimersByTime(999);
    t.setVisible(false);
    fire(t.win, "pagehide");
    expect(t.pings()).toEqual([]);
    expect(t.hits()).toHaveLength(1);
  });

  it("adds short visible stretches up until they reach a second", () => {
    const t = load();
    vi.advanceTimersByTime(600);
    t.setVisible(false);
    t.setVisible(true);
    vi.advanceTimersByTime(600);
    t.setVisible(false);
    expect(ms(t)).toEqual([1_200]);
  });

  it("sends the old page's time under the old address before a route change's pageview", () => {
    const t = load();
    vi.advanceTimersByTime(5_000);
    t.win.history.pushState(null, "", "/next");
    vi.advanceTimersByTime(300);
    expect(t.all().map((h) => [h.type, h.url, h.engagedMs])).toEqual([
      ["pageview", "https://example.com/start?utm_source=news", undefined],
      ["engage", "https://example.com/start?utm_source=news", 5_300],
      ["pageview", "https://example.com/next", undefined],
    ]);
    // The new page's clock starts at its pageview: its 10 seconds start again.
    vi.advanceTimersByTime(3_000);
    t.back("/start?utm_source=news");
    vi.advanceTimersByTime(300);
    vi.advanceTimersByTime(10_000);
    expect(t.pings().map((h) => [h.url, h.engagedMs])).toEqual([
      ["https://example.com/start?utm_source=news", 5_300],
      ["https://example.com/next", 3_300],
      ["https://example.com/start?utm_source=news", 10_000],
    ]);
  });

  it("flushes the old page on a manual pageview too", () => {
    const t = load({ attrs: { "data-auto-track": "false" } });
    t.api.pageview();
    vi.advanceTimersByTime(2_500);
    t.win.history.replaceState(null, "", "/manual");
    t.api.pageview();
    vi.advanceTimersByTime(1_500);
    t.setVisible(false);
    expect(t.pings().map((h) => [h.url, h.engagedMs])).toEqual([
      ["https://example.com/start?utm_source=news", 2_500],
      ["https://example.com/manual", 1_500],
    ]);
  });

  it("sends at most 10 pings for one pageview", () => {
    const t = load();
    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(1_500);
      t.setVisible(false);
      t.setVisible(true);
    }
    expect(t.pings()).toHaveLength(10);
    // A new page gets its own 10.
    t.api.pageview();
    vi.advanceTimersByTime(1_500);
    t.setVisible(false);
    expect(t.pings()).toHaveLength(11);
  });

  it("caps one ping at 30 minutes", () => {
    const t = load();
    vi.advanceTimersByTime(3 * 3_600_000);
    t.setVisible(false);
    expect(ms(t)).toEqual([10_000, 1_800_000]);
  });

  it("starts the clock only once the tab is shown when it opens in the background", () => {
    const t = load({ hidden: true });
    expect(t.hits()).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    fire(t.win, "pagehide");
    expect(t.pings()).toEqual([]);
    t.setVisible(true);
    vi.advanceTimersByTime(10_000);
    expect(ms(t)).toEqual([10_000]);
  });

  it("waits for a prerendered page to be shown", () => {
    const t = load({ prerendering: true });
    vi.advanceTimersByTime(30_000);
    expect(t.all()).toEqual([]);
    t.activate();
    vi.advanceTimersByTime(10_000);
    expect(ms(t)).toEqual([10_000]);
  });

  it("uses the address the pageview was sent with after beforeSend", () => {
    const t = load({
      attrs: { "data-before-send": "hook" },
      setup: (win) => {
        (win as unknown as Record<string, unknown>).hook = (_type: string, payload: Hit) => ({
          ...payload,
          url: "https://example.com/renamed",
        });
      },
    });
    vi.advanceTimersByTime(3_000);
    t.setVisible(false);
    expect(t.pings().map((h) => h.url)).toEqual(["https://example.com/renamed"]);
  });

  it("sends no pings for a pageview beforeSend dropped", () => {
    const t = load({
      attrs: { "data-before-send": "hook" },
      setup: (win) => {
        (win as unknown as Record<string, unknown>).hook = () => null;
      },
    });
    vi.advanceTimersByTime(30_000);
    t.setVisible(false);
    expect(t.all()).toEqual([]);
  });

  it("sends no pings while pragnatics.disabled is set", () => {
    const t = load();
    t.win.localStorage.setItem("pragnatics.disabled", "1");
    vi.advanceTimersByTime(30_000);
    t.setVisible(false);
    expect(t.pings()).toEqual([]);
  });

  it("carries only the ping's fields: no title, referrer, name or props", () => {
    const t = load({ referrer: "https://search.example.org/" });
    vi.advanceTimersByTime(3_000);
    t.setVisible(false);
    const [ping] = t.pings();
    expect(Object.keys(ping ?? {}).sort()).toEqual(
      ["engagedMs", "lang", "screen", "site", "type", "url", "v"].sort(),
    );
  });

  it("credits the full 10 seconds when the timer fires a few ms early or with clock jitter", () => {
    const realNow = Date.now;
    let drift = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() - drift);
    try {
      const t = load();
      // Simulate Firefox's reduced timer precision / 5 ms early firing at the 10 s mark.
      drift = 5;
      vi.advanceTimersByTime(10_000);
      expect(ms(t)).toEqual([10_000]);

      // Same after a split wait (4 s visible, hidden, then 6 s visible firing 80 ms short).
      drift = 0;
      t.api.pageview();
      vi.advanceTimersByTime(4_000);
      t.setVisible(false);
      vi.advanceTimersByTime(5_000);
      t.setVisible(true);
      drift = 80;
      vi.advanceTimersByTime(6_000);
      expect(ms(t)).toEqual([10_000, 4_000, 6_000]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("starts the visible clock once an async beforeSend finishes sending the pageview", async () => {
    let finishHook: ((h: Hit) => void) | undefined;
    const t = load({
      attrs: { "data-before-send": "hook" },
      setup: (win) => {
        (win as unknown as Record<string, unknown>).hook = (_type: string, payload: Hit) =>
          new Promise<Hit>((resolve) => {
            finishHook = () => resolve({ ...payload, url: "https://example.com/async" });
          });
      },
    });
    vi.advanceTimersByTime(5_000);
    expect(t.all()).toEqual([]);
    finishHook?.(undefined as unknown as Hit);
    await Promise.resolve();
    expect(t.hits().map((h) => h.url)).toEqual(["https://example.com/async"]);
    // Full 10 seconds from when the pageview actually went out, not 5 seconds earlier.
    vi.advanceTimersByTime(9_999);
    expect(t.pings()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.pings().map((h) => [h.url, h.engagedMs])).toEqual([
      ["https://example.com/async", 10_000],
    ]);
  });
});
