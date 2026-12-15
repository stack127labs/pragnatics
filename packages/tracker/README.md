# Pragnatics script

The Pragnatics script is a small script (under 3 KB gzipped) that you add to your website. It sends pageviews, custom events and the time each page is visible to your own Pragnatics server. It uses no cookies, stores nothing in the browser, and makes no visitor IDs. Your Pragnatics server works out visitors from each hit and then throws the raw details away.

## Install

Add this tag to every page, inside `<head>`:

```html
<script defer referrerpolicy="no-referrer" src="https://PRAGNATICS-HOST/p.js" data-site="SITE_ID"></script>
```

- `PRAGNATICS-HOST` is the address of your Pragnatics server.
- `SITE_ID` is your site's ID, shown in Pragnatics.

That is all you need. The script sends a pageview when the page loads, and another each time a single-page app changes the URL. See [When a pageview is sent](#when-a-pageview-is-sent) for the details.

Load the tag as a normal or `defer` script, as above, or add it from your own code with `document.createElement("script")`. It does not work as `type="module"`: the script finds its own tag through `document.currentScript`, which module scripts don't have, and without it the script does nothing. Loaders that rewrite script tags (Cloudflare Rocket Loader, for example) can hide it too: add `data-cfasync="false"` to the tag so Rocket Loader leaves it alone. Calls queued in a placeholder are read once, when the script starts: calls pushed later through a saved reference to the old placeholder are lost, so call `window.pragnatics` again after it loads. Calls made while a prerendered page is not shown yet wait and go out when it is shown.

### Subresource Integrity (optional)

If Pragnatics shows you an `integrity` value for the script, you can add it to the tag. The browser then refuses to run the script if the file was changed:

```html
<script defer referrerpolicy="no-referrer" src="https://PRAGNATICS-HOST/p.js" data-site="SITE_ID"
  integrity="sha384-…" crossorigin="anonymous"></script>
```

The value changes when Pragnatics updates the script, so update the tag after each Pragnatics upgrade.

### Content Security Policy

The script works under a strict Content Security Policy. It needs only:

- `script-src` to allow your Pragnatics server (where `p.js` is served from)
- `connect-src` to allow the address hits are sent to (your Pragnatics server, or the `data-api` address)

It uses no `eval`, no inline code and no other servers.

## Options

All options are attributes on the `<script>` tag.

| Attribute | What it does |
| --- | --- |
| `data-site="SITE_ID"` | **Required.** Your site's ID. Without it the script sends nothing. |
| `data-api="https://…/path"` | Where hits are sent. By default this is the script's own server plus `/api/p`. Use this when you send hits through your own domain (a proxy). A full address (`https://example.com/stats/hit`) is used as is. A path (`/stats/hit`) is added to the script's server address. |
| `data-domains="example.com,shop.example.com"` | Only track on these hostnames. Separate them with commas. `www.` is ignored, so `example.com` also matches `www.example.com`. Use it to keep test and staging sites out of your stats. |
| `data-keep-params="id,page"` | The query parameters (after `?`) to send with their values, separated by commas. Pragnatics puts your project's kept query parameters here in the snippet it shows you. All other parameters are removed in the browser and never sent; see [Query strings and the #hash](#query-strings-and-the-hash). Write a comma in a name as `%2C` and a `%` as `%25`. |
| `data-exclude-search="true"` | Send page addresses without any query string (the part after `?`), not even UTM tags or `data-keep-params`. |
| `data-hash="true"` | For sites that route with the `#hash` (`/app#/settings`). A change to the hash alone is a new pageview. The hash itself is still never sent. See [Hash routing](#hash-routing). |
| `data-exclude-hash="true"` | Still accepted, but no longer needed: the `#hash` is never sent. |
| `data-auto-track="false"` | Turn off automatic pageviews (on load and on single-page-app changes). Send them yourself with `pragnatics.pageview()`. Click events from `data-pragnatics-event` still work. |
| `data-before-send="functionName"` | The name of a global function that can change or drop every hit before it is sent. See [Change or drop hits](#change-or-drop-hits). |

## What a hit contains

Every hit holds:

- the page address, without the query parameters and `#hash` the script removes (see below)
- the page title
- the referrer, only on the first pageview of a page load, and only when the visitor came from another site. Only its origin and path are sent (`https://search.example/results`), never its query string or `#hash`. Links between your own pages, including the hostnames in `data-domains`, are never sent as referrers. Later pageviews (single-page-app changes, manual `pageview()` calls, pages restored with the back button) have no referrer. Events never have a referrer.
- the screen size, as `width x height` of the device screen
- the browser's language
- for events: the event name and its properties

## Time on page

So that a visit of one page has its real time (and isn't a bounce when the visitor read it), the script measures how long the page of the last pageview is **visible** (the tab is shown), and sends it in small `engage` hits holding the page address, the screen size, the language and `engagedMs`, the visible milliseconds since the previous one:

- once the page has been visible for 10 seconds, so the visit counts as engaged even if the browser closes badly later;
- when the tab is hidden, the page is left, or a single-page-app change (or `pragnatics.pageview()`) sends the next pageview, with the time since the last one, when that is at least 1 second.

Time in a hidden tab is never counted. A page gets at most 10 of them, each with at most 30 minutes. They carry the address the page's pageview was sent with (after your `data-before-send` function), are not passed to that function again, and are sent only for a pageview that was sent. They are never custom events.

The script never reads cookies, fonts, canvas, plugins or anything else used to recognise a browser.

## When a pageview is sent

With automatic pageviews on (the default):

- **Page load.** One pageview, once the page has loaded (`DOMContentLoaded`).
- **Prerendered pages.** When the browser prerenders a page the visitor might open next, nothing is sent until the visitor actually opens it. A prerendered page that is never opened is not counted.
- **Single-page apps.** When the app changes the address with `history.pushState` or `history.replaceState`, or the visitor goes back or forward, the script waits 300 ms (so the new page can set its title) and sends one pageview for the new address. Changes inside those 300 ms count as one. No pageview is sent when the address is the same as the last pageview's. If the visitor leaves the page during the wait, the pageview is sent right away.
- **Back-forward cache.** When the browser shows a page again from its back-forward cache (the visitor pressed back or forward and the page comes back instantly, without loading), that counts as a new pageview, without a referrer.

### Query strings and the #hash

A query string can hold anything a page puts there: what a visitor typed into a form or tool, an email address, a login token. So the script removes it in the browser before anything is sent, except:

- UTM tags (`utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`), with their values;
- ad click IDs (`gclid`, `dclid`, `gbraid`, `wbraid`, `msclkid`, `ttclid`, `li_fat_id`, `twclid`, `fbclid`), each sent as `1`: Pragnatics keeps only which kind of ad click it was, so the ID itself never leaves the browser;
- the parameters in `data-keep-params`, with their values.

The `#hash` is removed too, always (with `data-hash="true"` it still decides when the page changes; see [Hash routing](#hash-routing)), and so is a user name or password in the address (`https://user:pass@…`). An address the script can't read is not sent at all.

What is removed also doesn't count as a change of page. A tool that writes what the visitor types into the address (`?site=example.org`) with `history.replaceState` sends no pageview for it; a change to a kept parameter or the path does.

The snippet Pragnatics shows lists your project's kept query parameters (Project settings, Page addresses) in `data-keep-params`. When you change that list, copy the snippet again: a tag copied before keeps sending the old list, and parameters missing from it are not sent, so pages that differ only by them are counted as one. A tag without `data-keep-params` (copied before this option existed) sends only UTM tags and click IDs.

### Hash routing

By default the `#hash` is not part of what makes a page new, and it is not sent. A change only to the hash (an in-page link like `#pricing`, or `pushState` to `#section-2`) sends no pageview, whether it comes from `pushState`, `replaceState`, the back and forward buttons or a `hashchange`.

If your site routes with the hash (`/app#/settings`, `/app#/billing`), set `data-hash="true"`. Then every change to the hash is a new pageview, from any of those sources. The hash is still not sent: each of those pageviews has the address without it (`/app`), because Pragnatics doesn't store the hash.

## Custom events

### With HTML attributes

Add `data-pragnatics-event` to any element. When someone clicks it, or anything inside it, an event with that name is sent. Add properties with `data-pragnatics-event-<name>`:

```html
<button data-pragnatics-event="signup" data-pragnatics-event-plan="pro">
  Sign up
</button>
```

This sends the event `signup` with the property `plan: "pro"`. Attribute properties are always text.

Links to other sites work too. The click is never delayed: the hit is sent in a way that finishes even when the page closes.

### With JavaScript

```js
window.pragnatics.track("signup", { plan: "pro", seats: 3, trial: false });
```

```js
// Send a pageview yourself, for example with data-auto-track="false".
window.pragnatics.pageview();
window.pragnatics.pageview({ section: "docs" });
```

- `track(name, props?)` sends an event. `name` is required.
- `pageview(props?)` sends a pageview for the current address. When automatic pageviews are on, a later automatic pageview for the same address is skipped, so you don't count a page twice.

`window.pragnatics` exists once the script has run. Because the tag uses `defer`, call it from your own deferred scripts or after the page has loaded. Calls never throw errors.

To call it earlier, set up a placeholder that queues calls. The script sends the queued calls once the page is shown: queued pageviews first, then the automatic pageview (skipped when a queued pageview already counted this address), then queued events.

```js
window.pragnatics = window.pragnatics || {
  q: [],
  track(...args) { this.q.push(["track", ...args]); },
  pageview(...args) { this.q.push(["pageview", ...args]); },
};
```

Clicks on a `<label>` count once, even though the browser also clicks the label's input. A middle-click on a link (to open it in a new tab) counts as a click.

### Limits

The script enforces these limits before sending, and the server checks them again:

- Event names: up to 50 characters. Longer names are cut. An event without a name is not sent.
- Properties: up to 30 per hit. Extra properties are dropped.
- Property names: up to 50 characters. Longer names are cut.
- Property values: text, numbers or `true`/`false` only. Text is cut to 500 characters. Other values (objects, lists, `null`) are dropped.
- Page address and referrer: up to 2,000 characters each. Page title: up to 500 characters. Longer ones are cut, never dropped.
- Whole hit: at most 16,384 bytes (as UTF-8 JSON). If a hit is bigger, its properties are dropped first. If it is still too big, the title and then the address are cut until it fits. A hit that can't be made to fit is not sent.

Cuts never split an emoji or other character in half.

## Change or drop hits

Set `data-before-send` to the name of a global function. It gets the hit type (`"pageview"` or `"event"`) and the hit (time-on-page hits are not passed to it: they follow their pageview), and returns the hit to send. Return `null` or `false` to send nothing.

```html
<script>
  function pragnaticsBeforeSend(type, payload) {
    // Don't track the admin area.
    if (payload.url.includes("/admin/")) return null;
    // Remove a private part of the address.
    payload.url = payload.url.replace(/\/account\/\d+/, "/account/ID");
    return payload;
  }
</script>
<script defer referrerpolicy="no-referrer" src="https://PRAGNATICS-HOST/p.js" data-site="SITE_ID"
  data-before-send="pragnaticsBeforeSend"></script>
```

- The hit your function gets has its query string, `#hash` and referrer already cleaned (see [Query strings and the #hash](#query-strings-and-the-hash)), so nothing removed passes through it. A `#hash` your function adds is removed again.
- You may change `url`, `title`, `referrer`, `screen`, `lang`, `name` and `props`. Other fields are fixed, and unknown fields are removed. The limits above are applied again to what you return, and a `url` or `referrer` you return is cleaned again the same way.
- Define the function before the script runs. While the named function is missing, hits are dropped. The script checks again on every hit and respects opt-out while waiting.
- If the function throws an error, the hit is not sent.
- It may return a Promise. The hit is sent when the Promise resolves. For links that leave the page, return the hit directly instead, so it is sent before the page closes.

(The inline `<script>` above needs your Content Security Policy to allow it. Under a strict policy, put the function in one of your own script files.)

## Opting out

Any visitor can stop tracking in their own browser. Run this in the browser console on your site:

```js
localStorage.setItem("pragnatics.disabled", "1");
```

Any value works. To track again:

```js
localStorage.removeItem("pragnatics.disabled");
```

Reading this flag is the only time the script touches browser storage.

## Do Not Track and Global Privacy Control

The script does not check Do Not Track or Global Privacy Control itself. Browsers send these as the `DNT` and `Sec-GPC` headers with every hit, and your Pragnatics server decides what to do with them, based on your site's settings.

## Privacy notes

- No cookies, no local or session storage (except reading the opt-out flag), and no IDs made in the browser.
- Query strings, the `#hash` and the referrer's query string are removed in the browser, except UTM tags, the kind of an ad click and the parameters you keep. See [Query strings and the #hash](#query-strings-and-the-hash).
- Hits go only to your Pragnatics server (or the `data-api` address you set).
- Hits are sent with `fetch` without cookies or other credentials. The snippet and hit requests suppress the HTTP Referer header. Replace older snippets to protect the initial script request too. Avoid personal data in page paths, titles, campaign tags and custom properties.
- Whether you need a cookie banner depends on the laws where you and your visitors are. This script is built so that, in many places, you don't, but check for your own case.

## For developers

- Source: `src/tracker.ts`. The built script and its SRI hash are in `src/generated.ts`, exported from this package as `TRACKER_JS` and `TRACKER_SRI`.
- After changing the source, run `pnpm --filter @pragnatics/tracker build`. A test fails while `src/generated.ts` is out of date.
- Hits are sent as `POST` with a `text/plain` body holding JSON, through `fetch` with `keepalive` and `no-cors` (the reply is never read). If fetch is unavailable the hit is dropped. A failed `fetch` is never sent again, so a hit is never counted twice. A `text/plain` body means the browser sends no preflight request.
- The script marks itself as installed with a hidden, non-enumerable `Symbol.for("pragnatics")` property on `window`, so a second copy of the tag does nothing. An element with `id="pragnatics"` or a placeholder object doesn't stop it installing.
- `history.pushState` and `history.replaceState` are wrapped last, each on its own, after the first pageview and the other listeners are set up. If a method can't be wrapped (a locked property), everything else still works. Other libraries' wrappers, before or after this one, keep working.
- License: AGPL-3.0-only. Parts are adapted from Umami (MIT); see [NOTICE.md](./NOTICE.md).
