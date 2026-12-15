/*
 * Pragnatics browser tracker. Built into the minified `TRACKER_JS` by scripts/build.ts.
 *
 * Copyright (C) Pragnatics contributors. Licensed under AGPL-3.0-only.
 *
 * Parts of this file are adapted from Umami's tracker, umami-software/umami v3.5.1,
 * src/tracker/index.ts (MIT License,
 * Copyright (c) 2022 Umami Software, Inc. <hello@umami.is>).
 * The adapted pieces are marked "From Umami v3.5.1" below. See ../NOTICE.md for the
 * full MIT license text and the list of changes.
 *
 * This file must only use `window` (never the bare globals `document`, `location`,
 * `history`, `navigator`, `screen`, `fetch`, `localStorage` or `TextEncoder`), so tests can
 * run the built script against a fresh window each time.
 */

type Props = Record<string, string | number | boolean>;
type Hit = {
  v: 1;
  site: string;
  type: "pageview" | "event" | "engage";
  url: string;
  title?: string;
  referrer?: string;
  screen?: string;
  lang?: string;
  name?: string;
  props?: Props;
  /** Engagement pings only: visible time on the page since the last ping, in ms. */
  engagedMs?: number;
};
type BeforeSend = (type: string, payload: Hit) => unknown;
type Api = {
  track: (name: string, props?: Record<string, unknown>) => void;
  pageview: (props?: Record<string, unknown>) => void;
};

export {};

declare global {
  interface Window {
    pragnatics?: Api;
  }
}

const MAX_PROPS = 30;
const MAX_KEY = 50;
const MAX_VALUE = 500;
const MAX_NAME = 50;
const MAX_URL = 2000;
const MAX_TITLE = 500;
// The largest body sent, in UTF-8 bytes. The server refuses anything bigger.
const MAX_BODY = 16384;
// From Umami v3.5.1: wait before a single-page-app pageview, so the new page can set its title.
const NAV_DELAY = 300;
const EVENT_ATTR = "data-pragnatics-event";
// Engagement pings (type "engage"): visible time on the current page. One goes out once the
// page has been visible for ENGAGE_AFTER, so the visit counts as engaged even if the browser
// is killed later; another when the page is hidden, left or replaced by a single-page-app
// route, with the visible time since the last ping, when that is at least ENGAGE_MIN.
const ENGAGE_AFTER = 10_000;
const ENGAGE_MIN = 1000;
// One ping's most (a tab left visible all night): the server's visit gap, TAG_LIMITS.engagedMs.
const ENGAGE_MAX = 1_800_000;
// Pings per pageview at most, so a tab flipped back and forth can't flood the server.
const MAX_ENGAGE_PINGS = 10;
// Set on window (not enumerable) once the script is installed, so a second copy of the tag
// does nothing. `window.pragnatics` alone can't be trusted: an element with id="pragnatics"
// or a page's placeholder object also shows up there.
const MARK = Symbol.for("pragnatics");
// The query parameters the server keeps besides the project's own (packages/core/src/tag/
// collector.ts): UTM tags with their values, and ad click IDs, of which only the kind is kept.
const UTM = /^utm_(source|medium|campaign|content|term)$/;
const CLICK_IDS = "gclid dclid gbraid wbraid msclkid ttclid li_fat_id twclid fbclid".split(" ");

/** Cuts to `max` UTF-16 units, never leaving half of a surrogate pair at the end. */
const cut = (s: string, max: number): string =>
  s.length > max ? s.slice(0, /[\ud800-\udbff]/.test(s.charAt(max - 1)) ? max - 1 : max) : s;
const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" ? cut(value, max) : undefined;
/** Wraps a callback so an error inside it never reaches the page. */
const safe =
  <A extends unknown[]>(fn: (...args: A) => void) =>
  (...args: A): void => {
    try {
      fn(...args);
    } catch {}
  };

const cleanProps = (input: unknown): Props | undefined => {
  if (!input || typeof input !== "object") return;
  // No prototype, so props named `constructor` or `toString` are not mistaken for duplicates.
  const out: Props = Object.create(null);
  let count = 0;
  for (const key of Object.keys(input)) {
    if (count >= MAX_PROPS) break;
    let value = (input as Record<string, unknown>)[key];
    if (typeof value === "string") value = cut(value, MAX_VALUE);
    else if (typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value)))
      continue;
    const short = cut(key, MAX_KEY);
    if (!short || short in out) continue;
    out[short] = value as string | number | boolean;
    count++;
  }
  return count ? out : undefined;
};

((window) => {
  try {
    const marks = window as unknown as Record<symbol, unknown>;
    if (marks[MARK]) return;
    const { document, location, history } = window;
    // Classic and `defer` scripts always have currentScript while they run. Without it the
    // tag can't be told apart from other tools' tags, so nothing is installed.
    const script = document.currentScript as HTMLScriptElement | null;
    if (!script) return;
    const attr = (name: string) => script.getAttribute(`data-${name}`);
    const site = attr("site");
    // A tag without data-site (a typo, say) sends nothing and sets no mark, so a correct tag
    // after it still installs. Pages calling the API keep working: it does nothing.
    if (!site) {
      if (!window.pragnatics) window.pragnatics = { track() {}, pageview() {} };
      return;
    }
    Object.defineProperty(window, MARK, { value: 1 });

    // data-hash="true": a change to the #hash is a new page. The hash itself is never sent
    // (data-exclude-hash is now always the case).
    const hashMode = attr("hash") === "true";
    const excludeSearch = attr("exclude-search") === "true";
    // data-keep-params="id,page": the project's kept query parameters, sent with their values.
    // A comma or % in a name is written %2C or %25.
    const keepParams = (attr("keep-params") || "")
      .split(",")
      .map((name) => {
        try {
          return decodeURIComponent(name.trim());
        } catch {
          return name.trim();
        }
      })
      .filter(Boolean);
    const autoTrack = attr("auto-track") !== "false";
    const beforeSendName = attr("before-send");
    const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");
    const domains = (attr("domains") || "")
      .split(",")
      .map((d) => bare(d.trim()))
      .filter(Boolean);
    const endpoint = new URL(attr("api") || "/api/p", new URL(script.src || location.href).origin)
      .href;
    const screen = `${window.screen.width}x${window.screen.height}`;

    // Adapted from Umami v3.5.1 (`normalize`): the address as sent, and as compared to tell
    // whether the page changed. Only what the server keeps leaves the browser: UTM tags, the
    // data-keep-params parameters, and click IDs as "1" (the server keeps only their kind).
    // Everything else in the query string, the #hash and any user:password@ are removed here,
    // so a change to only those is not a new page. `key` keeps the hash with data-hash, for
    // telling pages apart only. An address that can't be read gives "", so nothing is sent.
    const normalize = (raw: string, key?: 1): string => {
      try {
        const u = new URL(raw, location.href);
        const kept = new URLSearchParams();
        if (!excludeSearch) {
          u.searchParams.forEach((value, key) => {
            if (
              UTM.test(key) ||
              (keepParams.indexOf(key) >= 0 && !CLICK_IDS.includes(key.toLowerCase()))
            )
              kept.append(key, value);
          });
          // As the server reads them: a click ID counts when its first value isn't empty.
          for (const key of CLICK_IDS) if (u.searchParams.get(key)) kept.append(key, "1");
        }
        u.search = `${kept}`;
        if (!(key && hashMode)) u.hash = "";
        u.username = u.password = "";
        return u.href;
      } catch {
        return "";
      }
    };
    const pageKey = () => normalize(location.href, 1);
    // A referrer as the server keeps it: an http(s) address's origin and path, nothing more.
    const referrerOf = (raw: unknown): string | undefined => {
      try {
        const u = new URL(raw as string);
        return /^https?:$/.test(u.protocol) ? u.origin + u.pathname : undefined;
      } catch {}
    };

    // A referrer is kept only when it comes from another site: never this hostname
    // (www. ignored) and never one of the owner's own domains in data-domains.
    const ownHost = (host: string) =>
      bare(host) === bare(location.hostname) || domains.indexOf(bare(host)) >= 0;
    const external = (url: string): string | undefined => {
      const ref = referrerOf(url);
      return ref && !ownHost(new URL(ref).hostname) ? ref : undefined;
    };

    const disabled = (): boolean => {
      if (domains.length && domains.indexOf(bare(location.hostname)) < 0) return true;
      try {
        return window.localStorage.getItem("pragnatics.disabled") != null;
      } catch {
        return false;
      }
    };

    const post = (body: string) => {
      try {
        // A string body is sent as text/plain, so the browser makes no preflight request.
        // The reply is never read, so `no-cors` keeps a missing CORS header from failing it.
        // A failed request is not retried: the server may already have counted it.
        window
          .fetch(endpoint, {
            method: "POST",
            body,
            keepalive: true,
            mode: "no-cors",
            credentials: "omit",
            referrerPolicy: "no-referrer",
          })
          .catch(() => {});
        return true;
      } catch {
        // sendBeacon cannot suppress credentials or the page address.
        return false;
      }
    };

    // Only the fields in the contract are sent, whatever beforeSend returns, and its url and
    // referrer are cleaned again like the page's own. Events never carry a referrer: only the
    // first pageview of a page load does.
    const shape = (type: Hit["type"], p: Record<string, unknown>): Hit | undefined => {
      const url = text(typeof p.url === "string" ? normalize(p.url) : p.url, MAX_URL);
      // Cleaned as the server cleans it (control characters out, then trimmed): a name of only
      // spaces or control characters is no name, and the event isn't sent.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters removed
      const control = /[\u0000-\u0008\u000B-\u001F]/g;
      const name =
        type === "event"
          ? text(typeof p.name === "string" ? p.name.replace(control, "").trim() : p.name, MAX_NAME)
          : undefined;
      if (!url || (type === "event" && !name)) return;
      return {
        v: 1,
        site: site as string,
        type,
        url,
        title: text(p.title, MAX_TITLE),
        referrer: type === "pageview" ? text(referrerOf(p.referrer), MAX_URL) : undefined,
        // No limit of their own: a longer value could never fit in the body anyway.
        screen: text(p.screen, MAX_BODY),
        lang: text(p.lang, MAX_BODY),
        name,
        props: cleanProps(p.props),
      };
    };

    // Whether the JSON body fits in MAX_BODY UTF-8 bytes.
    const fits = (hit: Hit) =>
      new window.TextEncoder().encode(JSON.stringify(hit)).length <= MAX_BODY;
    // Makes the body fit: drop the props, then cut the title, then the URL, each to the longest
    // length that fits (found by halving). Returns nothing when even that can't make it fit.
    const fit = (hit: Hit): string | undefined => {
      if (!fits(hit)) hit.props = undefined;
      for (const field of ["title", "url"] as const) {
        if (fits(hit)) break;
        const value = hit[field] || "";
        let low = 0;
        let high = value.length;
        while (low < high) {
          const mid = (low + high + 1) >> 1;
          hit[field] = cut(value, mid);
          if (fits(hit)) low = mid;
          else high = mid - 1;
        }
        // An empty title is left out; an empty url makes the hit invalid.
        (hit as Record<string, unknown>)[field] = cut(value, low) || undefined;
      }
      return hit.url && fits(hit) ? JSON.stringify(hit) : undefined;
    };

    // Visible time on the page of the last pageview: counted only while the page is visible
    // (paused when hidden), from the moment that pageview is sent. Pings carry the address
    // that pageview was sent with (after beforeSend), so the server files them under the
    // same page, and none goes out for a pageview that wasn't sent.
    let pageUrl: string | undefined;
    let pageNo = 0;
    let since: number | undefined;
    // Visible time not yet sent, visible time of this pageview, and pings sent for it.
    let unsent = 0;
    let seen = 0;
    let pings = 0;
    let tenTimer: ReturnType<typeof setTimeout> | undefined;
    // Pauses the clock, then sends the visible time not yet sent when it is at least `min` ms.
    // A second call right after (pagehide after visibilitychange) finds nothing new to send.
    const ping = (min: number) => {
      clearTimeout(tenTimer);
      if (since !== undefined) {
        const ms = Math.max(0, Date.now() - since);
        unsent += ms;
        seen += ms;
        since = undefined;
      }
      if (!pageUrl || unsent < min) return;
      const engagedMs = Math.min(Math.round(unsent), ENGAGE_MAX);
      unsent = 0;
      if (pings++ >= MAX_ENGAGE_PINGS || disabled()) return;
      const body = fit({
        v: 1,
        site: site as string,
        type: "engage",
        url: pageUrl,
        screen,
        lang: text(window.navigator.language, MAX_BODY),
        engagedMs,
      });
      if (body) post(body);
    };
    const leave = safe(() => ping(ENGAGE_MIN));
    const resume = safe(() => {
      if (!pageUrl || since !== undefined || document.visibilityState === "hidden") return;
      since = Date.now();
      if (seen < ENGAGE_AFTER) {
        // Credit the full scheduled wait so an early timer or browser clock
        // jitter (e.g. Firefox's 100 ms precision) can't turn a real 10 s
        // visit into a 9 s bounce.
        const need = ENGAGE_AFTER - seen;
        tenTimer = setTimeout(
          safe(() => {
            if (since !== undefined) since = Math.min(since, Date.now() - need);
            ping(1);
            seen = ENGAGE_AFTER;
            resume();
          }),
          need,
        );
      }
    });

    const send = (
      type: Hit["type"],
      extra: Record<string, unknown>,
      sent?: (url: string) => void,
    ) => {
      if (disabled()) return;
      const hit = shape(
        type,
        Object.assign(
          {
            // Cleaned in shape(), like a url from beforeSend.
            url: location.href,
            title: document.title,
            screen,
            lang: window.navigator.language,
          },
          extra,
        ),
      );
      if (!hit) return;
      const finish = safe((result: unknown) => {
        const checked =
          result && typeof result === "object"
            ? shape(type, result as Record<string, unknown>)
            : undefined;
        const body = checked && fit(checked);
        if (body && !disabled() && post(body)) {
          sent?.((checked as Hit).url);
        }
      });
      const hook = beforeSendName && (window as unknown as Record<string, unknown>)[beforeSendName];
      if (beforeSendName === null) return finish(hit);
      // A configured privacy filter may not have loaded yet.
      if (typeof hook !== "function") return;
      // beforeSend may change the hit or return a falsy value to drop it. If it throws, the
      // hit is dropped too, in case the hook was meant to remove something.
      let result: unknown;
      try {
        result = (hook as BeforeSend)(type, hit);
      } catch {
        return;
      }
      // An async hook is waited for (as Umami does); errors from it are swallowed.
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        (result as PromiseLike<unknown>).then(finish, () => {});
      } else {
        finish(result);
      }
    };

    let referrer = external(document.referrer);
    let lastPageview: string | undefined;
    const pageview = (props?: unknown) => {
      lastPageview = pageKey();
      // The previous page's visible time goes out under its own address first.
      if (pageNo) leave();
      pageUrl = undefined;
      unsent = seen = pings = 0;
      const no = ++pageNo;
      send("pageview", { props, referrer }, (url) => {
        if (no === pageNo) {
          pageUrl = url;
          resume();
        }
      });
      // Only the first pageview of a page load carries the outside referrer. Later ones,
      // manual or automatic, come from this site.
      referrer = undefined;
    };

    // From Umami v3.5.1 (`trackUrlChange`, `handlePathChanges`, `handlePopState`), changed:
    // repeated changes within NAV_DELAY collapse into one pageview, and a pageview is sent
    // only when the address differs from the last pageview's address.
    let started = false;
    let pending: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = safe(() => {
      if (pending === undefined) return;
      clearTimeout(timer);
      pending = undefined;
      if (pageKey() !== lastPageview) pageview();
    });
    const onNavigate = safe(() => {
      if (!started) return;
      const key = pageKey();
      // A change that keeps the waiting address (replaceState to the same URL, say) does not
      // restart the wait.
      if (key === pending) return;
      pending = key;
      clearTimeout(timer);
      timer = setTimeout(flush, NAV_DELAY);
    });

    // A placeholder the page set up before the script loaded may hold queued calls in `q`,
    // each as ["track", name, props] or ["pageview", props].
    const placeholder = window.pragnatics as { q?: unknown } | undefined;
    // Calls made before the first pageview (while a prerendered page is not shown yet) wait in
    // `early` and go out with the queued ones, so a page the visitor never opens sends nothing.
    const early: unknown[][] = [];
    const api: Api = {
      track: safe((name: unknown, props?: unknown) =>
        started ? send("event", { name, props }) : early.push(["track", name, props]),
      ),
      pageview: safe((props?: unknown) =>
        started ? pageview(props) : early.push(["pageview", props]),
      ),
    };
    window.pragnatics = api;
    const replay = (method: string) => {
      let queue: unknown[] = [];
      try {
        queue = Array.isArray(placeholder?.q) ? Array.from(placeholder.q as unknown[]) : [];
      } catch {
        // A broken placeholder queue never stops the pageviews.
      }
      for (const call of queue.concat(early) as unknown[][]) {
        safe(() => {
          if (call && call[0] === method) {
            if (method === "track")
              api.track(call[1] as string, call[2] as Record<string, unknown>);
            else api.pageview(call[1] as Record<string, unknown>);
          }
        })();
      }
    };

    // The first pageview, then the queued calls. Waits for a prerendered page to be shown, so
    // a page the visitor never opens is not counted.
    const start = safe(() => {
      if (started) return;
      started = true;
      replay("pageview");
      if (autoTrack && pageKey() !== lastPageview) pageview();
      replay("track");
    });
    const ready = () => {
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
      else start();
    };

    // From Umami v3.5.1 (`handleClicks`): a click on an element, or inside an element, with
    // data-pragnatics-event sends that event. Props come from data-pragnatics-event-<prop>.
    // A middle-click on a link counts too. Navigation is never delayed; the keepalive request
    // survives the page unloading.
    let clicked: Element | undefined;
    const onClick = safe((e: MouseEvent) => {
      const target = e.target as Element | null;
      const el = target?.closest ? target.closest(`[${EVENT_ATTR}]`) : null;
      if (
        !el ||
        el === clicked ||
        (e.type === "auxclick" && (e.button !== 1 || !(target as Element).closest("a[href]")))
      )
        return;
      // A click on a <label> also clicks its input in the same task: count it once.
      clicked = el;
      setTimeout(() => {
        clicked = undefined;
      });
      const props: Record<string, string> = Object.create(null);
      for (const name of el.getAttributeNames()) {
        if (name.indexOf(`${EVENT_ATTR}-`) === 0) {
          props[name.slice(EVENT_ATTR.length + 1)] = el.getAttribute(name) || "";
        }
      }
      api.track(el.getAttribute(EVENT_ATTR) || "", props);
    });
    document.addEventListener("click", onClick, true);
    document.addEventListener("auxclick", onClick, true);

    document.addEventListener("visibilitychange", () =>
      document.visibilityState === "hidden" ? leave() : resume(),
    );
    window.addEventListener("pagehide", leave);

    if (autoTrack) {
      // Back and forward, and #hash changes (which count only with data-hash="true").
      window.addEventListener("popstate", onNavigate);
      window.addEventListener("hashchange", onNavigate);
      // A route change still waiting is sent when the page goes away.
      window.addEventListener("pagehide", flush);
      // A page restored from the back-forward cache is a new pageview, without a referrer.
      window.addEventListener(
        "pageshow",
        safe((e: PageTransitionEvent) => {
          if (e.persisted && started) pageview();
        }),
      );
    }

    if ((document as Document & { prerendering?: boolean }).prerendering) {
      document.addEventListener("prerenderingchange", ready, { once: true });
    } else {
      ready();
    }

    if (autoTrack) {
      // Patched last, each on its own, so a locked or broken history method can't stop the
      // pageviews above. A method this script already patched is left alone; one another
      // library patched is wrapped and still called.
      for (const method of ["pushState", "replaceState"] as const) {
        try {
          const original = history[method] as History["pushState"] & { [MARK]?: 1 };
          if (original[MARK]) continue;
          const patched = function (this: History, ...args: Parameters<History["pushState"]>) {
            const result = original.apply(this, args);
            onNavigate();
            return result;
          };
          Object.defineProperty(patched, MARK, { value: 1 });
          history[method] = patched;
        } catch {}
      }
    }
  } catch {}
})(window);
