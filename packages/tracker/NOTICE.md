# Third-party notices: @pragnatics/tracker

The lead copies this section into the repository's `THIRD_PARTY_NOTICES.md`.

## Umami

- **Project:** Umami, https://github.com/umami-software/umami
- **Version:** v3.5.1
- **License:** MIT (full text below)
- **Used in:** `packages/tracker/src/tracker.ts`, and therefore the built script in `packages/tracker/src/generated.ts` (`TRACKER_JS`), which carries a short copyright banner.

### What was copied, and from where

All pieces come from Umami v3.5.1, file `src/tracker/index.ts`. Each is marked "From Umami v3.5.1" in `tracker.ts`.

| Pragnatics code | Umami code | What changed |
| --- | --- | --- |
| `normalize` | `normalize` | Same logic: resolve the URL and remove the query string and/or hash when asked. |
| `NAV_DELAY` (300 ms wait before a single-page-app pageview) | `delayDuration` | Same value. Repeated URL changes inside the wait now collapse into one pageview. |
| `onNavigate`, the `pushState`/`replaceState` patch and the `popstate` listener | `trackUrlChange`, `handlePathChanges`, `handlePopState` | A pageview is sent only when the URL differs from the last pageview's URL. Hash-only changes are ignored from every source (Umami ignores them only on `popstate`), unless `data-hash="true"` makes the hash part of the page. A route change still waiting is sent on `pagehide`. Each history method is wrapped on its own, after the first pageview. The previous URL is not sent as the referrer (it is always this site). |
| Click listener for `data-pragnatics-event` | `handleClicks` | Renamed attributes. Uses `closest()` like Umami. Never holds or delays link navigation; the keepalive request covers outbound links. Also counts a middle-click (`auxclick`) on a link, and counts a click on a `<label>` once. |
| `beforeSend` handling | `getBeforeSend` and its use in `send` | Only the `data-before-send` global name is supported. The result is checked again against Pragnatics' limits and fields, and a hook that throws drops the hit. |

Not copied: Umami's payload format and headers, identify/distinct ID, client salt, `doNotTrack` handling (Pragnatics decides Do Not Track and Global Privacy Control on the server), the error collector (`errors.ts`), performance (Web Vitals) collection and the `umami.disabled` window-name switch. The hit format, limits, endpoint, referrer rule, opt-out key and send logic are Pragnatics' own.

### MIT license text

```
MIT License

Copyright (c) 2022 Umami Software, Inc. <hello@umami.is>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
