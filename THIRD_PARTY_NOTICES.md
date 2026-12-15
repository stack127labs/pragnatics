# Third-party notices

Pragnatics is licensed under the GNU Affero General Public License, version 3 only (AGPL-3.0-only); see [LICENSE](./LICENSE). Some parts come from other projects under their own licences. This file lists them.

How to add an entry: add one row to the table below and one section under "Notices" with the full licence text (or a pointer to a licence text already in this file). For code copied or adapted from another project, give the project's version and the file each piece came from, and mark the copied code in Pragnatics with a comment that points here. Keep entries in the order they were added.

| What | Where in Pragnatics | Licence |
| --- | --- | --- |
| Umami v3.5.0, `src/lib/detect.ts` (`getDevice`: a desktop with a screen up to 1920 pixels wide is a laptop) | `packages/core/src/tag/detect.ts` (`deviceOf`) | MIT, [Umami](#umami) |
| Umami v3.5.0, `src/lib/detect.ts` (`getLocation`, `getRegionCode`: country, region code and city from a location database record) | `packages/core/src/tag/geo.ts` (`placeOf`) | MIT, [Umami](#umami) |
| Umami v3.5.0, `src/app/api/send/route.ts` (the referrer's domain without `www.`, and no referrer for self-referrals) | `packages/core/src/tag/collector.ts` (`referrerParts`) | MIT, [Umami](#umami) |
| Umami v3.5.1, `src/tracker/index.ts` (`normalize`, the single-page-app wait `delayDuration`, `trackUrlChange`/`handlePathChanges`/`handlePopState`, `handleClicks`, `getBeforeSend`; details in [the tracker's notice](#umami-tracker-v351)) | `packages/tracker/src/tracker.ts`, and the built script `packages/tracker/src/generated.ts` (`TRACKER_JS`, served at `PRAGNATICS_SCRIPT_PATH`), which carries a short copyright banner | MIT, [Umami](#umami) |
| Supabase UI (`packages/config`, `packages/ui`, `packages/ui-patterns`, and selected `apps/studio` auth layout components) | `apps/web/src/ui/supabase/` | MIT / Apache-2.0, [Supabase](#supabase) |
| DB-IP Lite City (location data, downloaded by the worker; not in this repository) | `packages/sync/src/geo-update.ts`, credit shown by `GEO_CREDITS.dbip` | CC BY 4.0, [DB-IP](#db-ip-lite) |
| MaxMind GeoLite City (location data, optional, downloaded with the owner's own account; not in this repository) | `packages/sync/src/geo-update.ts`, credit shown by `GEO_CREDITS.maxmind` | GeoLite End User License Agreement, [MaxMind](#maxmind-geolite) |

Packages Pragnatics' tag depends on (installed from npm, not copied; each carries its own licence in `node_modules`): `isbot` (Unlicense), `detect-browser` (MIT), `bowser` (MIT), `mmdb-lib` (MIT).

## Notices

### Umami

Source: https://github.com/umami-software/umami, version 3.5.0. Pragnatics takes the logic of the pieces listed above and adapts it to its own data structure; no Umami tables or schema are used.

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

#### Umami tracker, v3.5.1

The browser script (`packages/tracker`, Pragnatics' tag) takes pieces from Umami v3.5.1, file `src/tracker/index.ts`. Each is marked "From Umami v3.5.1" in `packages/tracker/src/tracker.ts`. The same MIT licence text above applies (Copyright (c) 2022 Umami Software, Inc.).

| Pragnatics code | Umami code | What changed |
| --- | --- | --- |
| `normalize` | `normalize` | Same logic: resolve the URL and remove the query string and/or hash when asked. |
| `NAV_DELAY` (300 ms wait before a single-page-app pageview) | `delayDuration` | Same value. Repeated URL changes inside the wait now collapse into one pageview. |
| `onNavigate`, the `pushState`/`replaceState` patch and the `popstate` listener | `trackUrlChange`, `handlePathChanges`, `handlePopState` | A pageview is sent only when the URL differs from the last pageview's URL. Hash-only changes are ignored from every source (Umami ignores them only on `popstate`), unless `data-hash="true"` makes the hash part of the page. A route change still waiting is sent on `pagehide`. Each history method is wrapped on its own, after the first pageview. The previous URL is not sent as the referrer (it is always this site). |
| Click listener for `data-pragnatics-event` | `handleClicks` | Renamed attributes. Uses `closest()` like Umami. Never holds or delays link navigation; the keepalive request covers outbound links. Also counts a middle-click (`auxclick`) on a link, and counts a click on a `<label>` once. |
| `beforeSend` handling | `getBeforeSend` and its use in `send` | Only the `data-before-send` global name is supported. The result is checked again against Pragnatics' limits and fields, and a hook that throws drops the hit. |

Not copied: Umami's payload format and headers, identify/distinct ID, client salt, `doNotTrack` handling (Pragnatics decides Do Not Track and Global Privacy Control on the server), the error collector (`errors.ts`), performance (Web Vitals) collection and the `umami.disabled` window-name switch. The hit format, limits, endpoint, referrer rule, opt-out key and send logic are Pragnatics' own.

### Supabase

Source: https://github.com/supabase/supabase (`packages/config`, `packages/ui/build/css`, `packages/ui/src`, `packages/ui-patterns/src`, and selected `apps/studio` auth layout components, adapted under `apps/web/src/ui/supabase/`). The package manifests are licensed under MIT (Copyright (c) Supabase, Inc.) and the repository is licensed under Apache-2.0 (Copyright 2024 Supabase). Both full licence texts and the exact upstream commit SHAs are preserved in `apps/web/src/ui/supabase/LICENSE` and `apps/web/src/ui/supabase/LICENSE-APACHE-2.0`.

### Simple Icons

The small logos in the dashboard's lists (`apps/web/src/lib/source-icons.ts`) come from Simple Icons (https://simpleicons.org, the `simple-icons` npm package), released under CC0 1.0. Two of the logos used have their own licences:

- The Android robot is reproduced or modified from work created and shared by Google and used according to terms described in the Creative Commons 3.0 Attribution License (https://creativecommons.org/licenses/by/3.0/).
- The Vivaldi logo is licensed under the Creative Commons Attribution 4.0 International License (https://creativecommons.org/licenses/by/4.0/), by Vivaldi Technologies AS.

All logos are their owners' trademarks and are shown only to name the site or program a visit came from or used.

### DB-IP Lite

Source: https://db-ip.com/db/lite.php. The free "IP to City Lite" database is licensed under the Creative Commons Attribution 4.0 International License (https://creativecommons.org/licenses/by/4.0/). Wherever Pragnatics shows locations from it, it shows the credit "IP Geolocation by DB-IP" as a link to https://db-ip.com (the tag's status gives it to the app). The data is downloaded to the self-hoster's server by the worker; it is not part of this repository.

### MaxMind GeoLite

Source: https://www.maxmind.com. Used only when the self-hoster sets their own MaxMind account ID and licence key, and so accepts the GeoLite End User License Agreement (https://www.maxmind.com/en/geolite/eula) themselves. Pragnatics shows the credit line "This product includes GeoLite Data created by MaxMind, available from https://www.maxmind.com". The data is not part of this repository.
