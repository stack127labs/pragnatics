# Pragnatics script (tracker)

The Pragnatics script (the tag) is Pragnatics' own website tracker: a small script site owners add to their pages. It sends pageviews and events straight into Pragnatics' raw layer, the same storage Umami data fills, through the same writer (`ingestBatch` in `packages/core/src/ingest.ts`).

## Quick start

1. In the app, add a website connector of type **Pragnatics script** (connector type `pragnatics`) with your site's hostnames. In the CLI: `pnpm cli connector add-pragnatics --project ID --hostnames example.com`.
2. Copy the snippet from the connector's page and put it in every page's `<head>`:

   ```html
   <script defer referrerpolicy="no-referrer" src="https://analytics.example.com/p.js" data-site="SITE_ID"></script>
   ```

   The address is your `PRAGNATICS_PUBLIC_URL` plus `PRAGNATICS_SCRIPT_PATH` (default `/p.js`); hits go to `PRAGNATICS_COLLECT_PATH` (default `/api/p`). When the project keeps some query parameters (page rules), the snippet also has `data-keep-params="id,page"`.
3. Visits show up as they arrive. If none do, use **Check my site** on the connector page (section 15).

Options (`data-domains`, `data-keep-params`, `data-exclude-search`, `data-hash`, `beforeSend`), custom events (HTML attributes or `pragnatics.track(...)`) and opting out are in the script's own guide, [`packages/tracker/README.md`](../packages/tracker/README.md). Server settings (the location database `PRAGNATICS_GEO_DB`, `PRAGNATICS_GEO_DIR`, `PRAGNATICS_MAXMIND_ACCOUNT_ID`, `PRAGNATICS_MAXMIND_LICENSE_KEY`, and the visitor's address behind a proxy) are in [self-host.md](./self-host.md#pragnatics-own-tag).

The rest of this page explains how the script and the server count.

## 1. Approach: learn from Umami, reuse where it helps

- Umami is **MIT licensed**. We may copy and change its code, including in Pragnatics, as long as we **keep Umami's copyright notice and MIT license text** with the copied code.
- We study how Umami's tracker and collection work and build ours in the same privacy-first style.
- We copy **specific pieces**, not the whole app, and take Umami's **logic**, adapted to **Pragnatics' own data structure**. Copied code must not bring Umami's tables into Pragnatics.
- Every copied piece records **which Umami version and file it came from** (a comment in the code), so we can compare when Umami fixes something. Copied code and its licence are listed in [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md). Server side so far: the device rule (`getDevice`), the location record reading (`getLocation`, `getRegionCode`) and the self-referral rule, all from Umami v3.5.0.
- Pragnatics is licensed under **AGPL-3.0-only** ([`LICENSE`](../LICENSE)). MIT code can be used under it.

## 2. Privacy rules

1. **No cookies** and no browser storage used for tracking.
2. **No IP addresses stored.** The IP is used only in memory, to build the visitor ID and look up the country, region and city, and then thrown away.
3. **No full user agent stored.** Only the parsed browser, OS and device are kept.
4. **No fingerprinting.** Pragnatics never combines screen size, fonts, canvas or similar details to identify people.
5. **No cross-site tracking.** A visitor ID is tied to one connector. The same person on two different sites gets two unrelated IDs.
6. **Data stays on the owner's server.** The script sends data only to the site owner's own Pragnatics, and the location lookup is a file on that server.
7. **Opt-outs:** each tag can honour Do Not Track and Global Privacy Control (both **off** by default so everyone is counted unless enabled per tag), and the script has a per-browser opt-out switch (`localStorage.setItem("pragnatics.disabled", "1")`).
8. **Identifying known users is opt-in.** A site owner may send their own user ID (like Umami's `distinctId`), but only on purpose, never by default. (Not built yet.)
9. **URL query strings are left out,** because they can contain personal data (emails, tokens). Only UTM tags and the project's kept query parameters (page rules) are stored; ad click IDs are stored as their kind only (`gclid`), never their value. The script already removes everything else in the browser, so it is never sent: it keeps UTM tags, the parameters in the snippet's `data-keep-params` (the project's kept parameters), and each ad click ID present as `gclid=1`. The `#hash` and any `user:password@` are removed too (with `data-hash="true"` a hash change is still a new pageview, but the hash is not sent), an address the script can't read is not sent at all, and the referrer is sent as its origin and path only. A change to only what is removed is not a new pageview.

Goal: like Umami, work without a cookie banner in most places. Whether a banner is needed depends on each country's law, so Pragnatics' docs must say this honestly and not promise it.

## 3. Visitor ID

Learned from Umami (v3.5.0): Umami builds the visitor ID as a one-way hash of website + IP address + full user agent + a salt, then throws away the IP and user agent.

Pragnatics' rule (`packages/core/src/tag/visitor.ts`):

- **Visitor ID = SHA-256 of (connector ID + IP address + user agent + salt)**, its first 32 hex characters.
- The **salt is a random secret** (32 bytes) kept in the database (`tag_salts`), one per connector and salt period, never in the script. Unlike Umami's (worked out from the date), it can't be made again once deleted.
- The IP address is the visitor's as the server's trusted-proxy rule gives it (`PRAGNATICS_TRUST_PROXY`, `apps/api/src/client-ip.ts`). Behind a proxy that isn't listed, every visitor has the proxy's address and counts as one visitor.
- **Salt period is a setting of each tag** (`saltPeriod`):

  | Setting               | Effect                                                                                                                                                           |
  | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `daily`               | Most private. The same person is a new visitor every day                                                                                                         |
  | `weekly`              | New visitor every week (weeks start on Monday)                                                                                                                   |
  | **`monthly` (default)** | Same as Umami's default. New visitor every month                                                                                                                |
  | `never`               | Most accurate counts across months. Less private: the same browser on the same IP keeps one ID for a long time. The site's privacy policy may need to mention it |

- Periods are UTC days, weeks and months. A salt is used for hits that arrive in its period.
- Old salts are **deleted** as soon as the next period's salt is made (the server, at its first hit of the period), every hour by the server and every run by the worker, so past IDs can never be linked to new ones. Changing the salt period starts new IDs at once (the old salt is deleted).
- The connector records its salt period (`connectors.salt_period`: `day`, `week`, `month`, `fixed`, as for Umami connectors).
- Limit no setting can fix: when someone's IP changes (new Wi-Fi, mobile data) or they switch browsers, they become a new visitor.

## 4. Visits

- A visit ends after **30 minutes of no activity** (same as Umami). The connector records `visit_definition = inactivity_30m`, so tag visits and Umami-based visits are never mixed up.
- Visit IDs are given by the server (random UUIDs), never by the script. The server works on one hit at a time per visitor (a queue per visitor ID in memory), so two hits that arrive at the same moment never make two visits. A visit open when the server restarts goes on: a visitor not in memory has their newest stored visit looked up.
- A visit's channel, entry and exit pages, duration and engagement are worked out from its raw rows exactly as for Umami data (`refreshVisitSummaries`), with the same channel rules (referrer, UTM tags, click IDs).
- **Visit time and engagement pings.** The script sends the visible time on each page (section 6), stored as engagement-only events with `engagement_ms`. A visit's time is its first to last activity, or the sum of its pings' visible time when that is longer, bounded to first-to-last + 5 seconds (`duration_seconds = greatest(wall, least(floor(sum(engagement_ms) / 1000), wall + 5))`) so forged pings or two side-by-side windows cannot inflate visit time past real elapsed time. A visit is engaged at 10 seconds or more, 2 pageviews or more, or a key event, as for every connector. So a visitor who reads one page for 4 minutes and closes the tab has a 4-minute visit and no bounce; one who leaves after 4 seconds is a 4-second bounce. A 10-second ping that arrives a moment early (network delay or browser timer jitter) still counts 10 seconds. Background time is not visible time: a tab hidden after 4 seconds and closed 20 minutes later sends 4 seconds. A visitor who comes back to the tab within 30 minutes stays in the same visit, and its first to last activity then includes the time away, as for a second pageview. Visit time per page (a page filter) counts that page's pings. The stats layer and raw retention count it the same way; Umami and GA4 rows have no pings, so their numbers are unchanged.
- A visit never spans two salt periods: a new period is a new visitor, so a new visit.
- Hits use the server's time when they arrive, not the browser's.

## 5. What the script collects

**Sent by the script:** page URL (only the query parameters the server keeps, click IDs as `1`, never the `#hash` or a user name and password), page title, referrer (origin and path), screen size, language, custom event name and properties (events are custom actions only; pageviews are sent separately), and the visible time on the page (engagement pings, section 6).

**Worked out on the server, then the raw input is thrown away:** browser, OS and device (from the user agent); country, region and city (from the IP); visitor and visit.

**Later:** Web Vitals (page speed), revenue, outbound link clicks, a site's own user ID.

## 6. Script features

The browser script (`packages/tracker`), modelled on Umami's tracker:

- Automatic pageviews, including single-page apps (watches `pushState` and `replaceState`).
- Custom events from HTML attributes (like Umami's `data-umami-event`) and from a JavaScript call.
- Custom event properties.
- `beforeSend` hook so the site can change or drop a hit before it is sent.
- Query strings and the `#hash` left out in the browser by default (only UTM tags, click-ID kinds and `data-keep-params` are sent); `data-exclude-search` drops the whole query string.
- Uses `fetch` with `keepalive` and no HTTP Referer. Replace older snippets to suppress that header on the script download too. Hits are dropped if fetch is unavailable or a configured beforeSend function is missing.
- **Engagement pings** (`type: "engage"`): the time the page of the last pageview was visible (`document.visibilityState`), paused while the tab is hidden, counted from the moment that pageview is sent (a prerendered page or a tab opened in the background starts when shown). One ping once the page has been visible for **10 seconds**, so the visit counts as engaged even if the browser is killed later; another when the tab is hidden, the page is left (`pagehide`) or a single-page-app route change (or `pragnatics.pageview()`) sends the next pageview, carrying the visible time since the last ping, only when that is **at least 1 second** (shorter stretches add up). The time is set back to 0 as each ping is sent, so `pagehide` right after the tab was hidden sends nothing more. A ping carries the address its pageview was sent with (after `beforeSend`), so it is filed under the same page, and none is sent for a pageview that was not sent (dropped by `beforeSend`, or `pragnatics.disabled`). At most **10 pings per pageview** (a tab flipped back and forth), and at most **30 minutes** in one ping (a tab left visible all night). Pings never go through `beforeSend` again and are never custom events.
- Small file size, and works with a strict Content Security Policy.

## 7. Security, and why the receiving end is in the server's process

- The receiving end (`apps/api/src/tag.ts`) is **kept apart from the read API**. It can only add hits: it never reads stored data, never looks at cookies, sessions or keys, and answers every hit that parses with the same empty `204`, so a sender learns nothing (not even whether a site ID exists).
- It runs **in the server's own process**, answered before anything else, so the installers (Docker Compose, Linux systemd, macOS launchd) need no new service, port or proxy rule, and the tag works wherever the dashboard is reachable. The only thing it shares with the API is the trusted-proxy rule for the visitor's address, which visitor IDs depend on. If hits ever need their own process (a very busy site), the module can move out unchanged; nothing in it depends on the API's handlers.
- The script contains **no secrets**, only the public site ID.
- Every hit is validated: allowed fields only, size limits, allowed domains (section 10). When the browser sends an `Origin` header, it must be one of the tag's hostnames too (with or without `www.`), or the hit is dropped as `domains`. `Origin: null` counts as not sent: browsers send it for the script's request from a page with `Referrer-Policy: no-referrer` (a common default), and refusing it would drop every hit of such a site; the page's address is still checked. The cost: another site that hides its referrer can make its own visitors' browsers send hits claiming your pages, each from a real visitor's address. Umami and Plausible don't check `Origin` at all.
- **Rate limits** in memory only, never stored: 300 pageviews/events a minute per address (an IPv6 address counts by its /64), apart from the API's own limit. Engagement pings use their own separate budget (600 a minute per address, excess pings dropped quietly with `204`), so shared networks never lose real pageviews to pings. Both limits keep no address: they count under an HMAC of the address with a random key made at each start, and forget ended windows every minute.
- **Unknown site IDs never reach the database.** An ID that isn't 12 to 64 URL-safe characters is answered at once. The active tags are kept in memory and read again every 30 seconds (at most every 5 seconds when an unknown but well-formed ID comes in, so a tag just added counts at once); while the database is down, the tags already known keep counting.
- **Bot and spam filtering**: known bots, crawlers and hits without a user agent are detected with `isbot` (a maintained list, as Umami does) and stored tagged with `is_bot = true`. By default (`filterBots: true`), reports and status counts hide them; turning `filterBots` off in the tag's settings shows bot traffic combined with human visits, including hits already collected.
- The script file (`@pragnatics/tracker`'s `TRACKER_JS`) is served with an ETag and `Access-Control-Allow-Origin: *`, so a page may load it with Subresource Integrity (`integrity="sha384-…" crossorigin="anonymous"`, the value is `TRACKER_SRI`). SRI pins the exact file: each Pragnatics upgrade that changes the script changes the hash, and a page that kept the old hash stops loading the script until it takes the new one. The snippet tag-status gives has no `integrity`, so it keeps working across upgrades.

## 8. Location lookup

Country, region and city come from a local IP-to-location database (`.mmdb`), so no IP ever leaves the server. Both providers are supported and read by one reader (`mmdb-lib`):

- **DB-IP Lite City** (default): free, no account, CC BY 4.0. Its credit, "IP Geolocation by DB-IP" linking to https://db-ip.com, is given by the tag's status (`geo.credit: { text, url }`) for the app to show as a link.
- **MaxMind GeoLite City**: used when the self-hoster sets `PRAGNATICS_MAXMIND_ACCOUNT_ID` and `PRAGNATICS_MAXMIND_LICENSE_KEY` (a free MaxMind account; they accept MaxMind's licence themselves).
- `PRAGNATICS_GEO_DB=dbip|maxmind|none` picks one explicitly.

The worker downloads it (`packages/sync/src/geo-update.ts`) into `PRAGNATICS_GEO_DIR`, only once a project has a tag. DB-IP: once a month, judged by the month the installed file is for (`city.json`'s `month`), not when it was downloaded; early in a month, before the new file is out, last month's is used and this month's is tried again 6 hours later, and a month already installed is never downloaded again. MaxMind: checked once a week (its licence asks for prompt updates) with a `HEAD` request, which doesn't count against MaxMind's 30 downloads a day, and downloaded only when its `Last-Modified` is new; the download is checked against MaxMind's published SHA-256. Every download is checked before it is used (a whole gzip file, a city database that answers a lookup) and swapped in with a rename, `city.json` first and then `city.mmdb`, so the server never reads half a file and never shows old info with a new file; the server notices a new file within a minute. A failed download keeps the file there is and is tried again 6 hours later. Without a file (before the first download, or `none`), hits are counted without a location and the tag's status says `geo.source: "none"`.

Regions: MaxMind gives ISO 3166-2 codes, stored as Umami stores them (`US-CA`); DB-IP Lite has only region names, stored as the English name (`Land Berlin`).

## 9. Defaults

| Question | Default |
| --- | --- |
| Pragnatics' own licence | AGPL-3.0-only. `LICENSE` has the full text; third-party code in `THIRD_PARTY_NOTICES.md` |
| Location database | Both: DB-IP Lite by default (no account), MaxMind GeoLite with your own account |
| Do Not Track and Global Privacy Control | Off by default (count everyone); each can be switched on per tag |
| Script name and address | Neutral defaults, changeable per server: `/p.js` (`PRAGNATICS_SCRIPT_PATH`) and `/api/p` (`PRAGNATICS_COLLECT_PATH`) |

## 10. Hit format

The connector (`type: "pragnatics"`, `connectors.config`):

| Field | Meaning |
| --- | --- |
| `siteId` | The public ID the snippet sends: 16 random URL-safe characters (12 to 64 accepted), unique, made when the tag is added, never changed. Also the connector's source key |
| `saltPeriod` | `daily`, `weekly`, `monthly` (default) or `never` |
| `filterBots` | Hide known bots, crawlers and hits without a user agent from reports (hits are still collected so turning this off shows bot traffic combined). Default `true` |
| `respectDnt` | Drop hits from browsers that send `DNT: 1`. Default `false` |
| `respectGpc` | Drop hits from browsers that send `Sec-GPC: 1`. Default `false` |

Allowed domains are the connector's `hostnames` (page rules), each with and without `www.`, compared in one form (lowercase, no port, international names in their ASCII form). Subdomains must be listed.

The snippet: `<script defer referrerpolicy="no-referrer" src="{PRAGNATICS_PUBLIC_URL}{PRAGNATICS_SCRIPT_PATH}" data-site="{siteId}"></script>`, plus `data-api` when hits go elsewhere than the script's server's `/api/p`, and `data-keep-params="id,page"` when the connector keeps query parameters (page rules; a comma or `%` in a name is written `%2C` or `%25`). The script sends no other query parameters than UTM tags and click IDs, so a snippet copied before the list last changed, or before `data-keep-params` existed, must be copied again; the project's page settings say so while the list isn't empty.

A hit: `POST {PRAGNATICS_COLLECT_PATH}`, body `text/plain` holding JSON (so the browser sends no CORS preflight):

```json
{ "v": 1, "site": "SITE_ID", "type": "pageview", "url": "https://example.com/pricing?utm_source=news",
  "title": "Pricing", "referrer": "https://search.example/", "screen": "1440x900", "lang": "en-US" }
{ "v": 1, "site": "SITE_ID", "type": "event", "url": "https://example.com/pricing", "name": "signup",
  "props": { "plan": "pro", "seats": 3, "trial": false } }
{ "v": 1, "site": "SITE_ID", "type": "engage", "url": "https://example.com/pricing",
  "engagedMs": 10000, "screen": "1440x900", "lang": "en-US" }
```

Checks (`packages/core/src/tag/hit.ts`). `400` with a plain-text reason when:

- the body is not a JSON object, `v` is not `1`, `site` is not text of 1 to 64 characters, `type` is not `pageview`, `event` or `engage`, `url` is longer than **2,000** characters (checked on the text as sent, before it is read as an address) or is not a full `http` or `https` address, or `title`, `referrer`, `screen` or `lang` is there but not text;
- an event has no `name` (1 to 50 characters after trimming);
- an engagement ping's `engagedMs` is not a whole number from **1** to **1,800,000** (30 minutes, the visit gap; `TAG_LIMITS.engagedMs`);
- `props` is not an object, has more than **30** properties, a key is empty or longer than **50** characters, a value is not text, a finite number or `true`/`false`, or a text value is longer than **500** characters.

`413` when the body is larger than **16 KB** (16,384 bytes). Left out instead of refused: a `screen` that isn't `WxH`, a `lang` that isn't a language tag, a `referrer` that isn't an `http`/`https` address or is longer than 2,000 characters; a `title` is cut to 500 characters; `name` and `props` on a pageview are ignored; an event's `referrer` is ignored (events carry none); an engagement ping's `title`, `referrer`, `name` and `props` are ignored; unknown fields are ignored (so a newer script works with an older server). Control characters (NUL and the rest of C0 except tab and newline) are removed from every text field (`url`, `title`, `referrer`, `name`, property keys and values) before any check: the database refuses NUL. The limits are `TAG_LIMITS` in `hit.ts`; the script (`packages/tracker`) uses the same numbers.

Answers: `204` (no body) for every hit that parses, whether it is kept or dropped; `400`, `413`; `429` over the rate limit; `405` for other methods; `OPTIONS` answers `204`. Every answer has `Access-Control-Allow-Origin: *` and never allows credentials.

## 11. On the server

`packages/core/src/tag/collector.ts`:

1. **Checks, in order:** rate limit (per address), size, format, the site ID (well-formed, and an active `pragnatics` connector; the active tags are kept in memory for 30 seconds, so a settings change applies within 30 seconds), domain (the page's address and the `Origin` header when sent; `Origin: null` counts as not sent), Do Not Track and Global Privacy Control (when the tag respects them). Known bots and hits without a user agent are marked `is_bot = true` and collected like other hits.
2. **Worked out in memory:** browser and OS (`detect-browser`, Umami's names: `chrome`, `Mac OS`), device (`bowser`; a desktop whose screen is at most 1920 pixels wide is a `laptop`, Umami's rule; a hit without a screen size never changes a device already known), country, region and city (section 8), the visitor ID (section 3) and the visit (section 4). Then the IP address and user agent are gone.
3. **Rows:** a visitor (technology, location, screen, language, first and last seen), a visit, and a pageview or an event with its properties. An engagement ping is an engagement-only event (`name` `page_engagement`, `engagement_only`, `engagement_ms`) with the page's address, so its page key is its pageview's; it is never a custom event (event lists, counts and `event_count` leave it out). It goes only into the visitor's **open visit** (activity in the last 30 minutes, in memory or stored), which it keeps open like any hit: a ping with no open visit (a tab left open longer, or a ping with no pageview) is dropped without a count, and never makes a visitor or a visit. While the database is down, a ping whose visit needs it waits like any hit, and is dropped then if there is no open visit. The page is the URL's hostname, path and kept query (UTM tags and the project's kept parameters); click IDs become `source_campaign.clickIds`. The referrer is stored as its hostname without `www.` and its path; a referrer on the page's own hostname is not stored (Umami's rule). Page keys follow the project's page rules (`buildPageKey`).
4. **Batches:** rows wait in memory and are written about **once a second**, in one transaction, through `ingestBatch` (each connector in its own savepoint, so one connector's problem never holds back the others). While a page re-count holds a connector (its `pragnatics-worker:` lock), its rows wait for the next write; the page rules are read after the lock is taken, so rows are saved with the rules a re-count just saved. When the database refuses rows for their data, the batch is halved and each half written on its own, down to single rows: only the refused rows are dropped (counted as `invalid`), the rest are written. Any other write failure keeps the rows for the next write; after 3 failed writes in a row a connector's waiting rows are dropped (counted as `invalid`). Log lines that could repeat for every hit are limited to about one a minute with a count, and never quote a query or its values.
   **While the database is down:** rows wait and are tried again every second, up to 50,000 rows a connector; more are dropped and counted as `lost`. A visitor already seen by this process in the last 30 minutes keeps counting as usual. A hit whose visit needs the database (a visitor this process hasn't seen in the last 30 minutes) waits in memory too, without its address or user agent, and its visit is worked out at the first write after the database is back (up to 50,000 such hits; more are `lost`). A hit that needs a salt not yet in memory (the first hit of a site after a start, or the first of a new salt period) **can't be counted while the database is down**: the visitor ID needs the salt, and the address isn't kept to make it later. It is dropped and counted as `lost`. The counts themselves wait in memory and are written once the database is back.
5. **Stop and crash:** a normal stop (SIGTERM) writes everything waiting first. **A crash loses what waits in memory: about the last second of hits** (more only while writes are failing or a re-count holds the connector).

## 12. What is dropped, and what is counted

Dropped hits are never stored, only counted per connector and UTC hour (`tag_hit_counts`, kept 8 days):

| Reason | Counted as |
| --- | --- |
| A known bot or crawler, or no user agent (collected as `is_bot`; counted here and hidden while `filterBots` is on) | `bots` |
| The page's hostname is not one of the tag's hostnames | `domains` |
| Do Not Track or Global Privacy Control, when the tag respects it | `optOut` |
| Over the rate limit (counted only when the site is already in the server's memory, so a flood never reaches the database) | `rateLimited` |
| A row the database refused for its data, or a connector's rows after 3 failed writes in a row | `invalid` |
| Not kept while the database was down (a hit that needed a salt not in memory), or over 50,000 rows waiting | `lost` |
| An unknown or paused site ID | not counted (no connector to count it on) |

Kept hits (pageviews and events written) are counted as `kept`. Engagement pings are not hits here: they are never counted, kept or dropped (a ping from a bot, another domain, an opt-out, over the rate limit, refused or lost is not counted either), so `kept` stays "pageviews and events". They use their own separate budget of 600 pings a minute per address (section 7), so shared networks never lose real pageviews to pings. `GET /api/projects/:project/connectors/:connector/tag-status` ([api.md](./api.md#pragnatics-tag)) gives the snippet, the last kept hit, kept hits and drops in the last 24 hours, the location database's source, date and credit link, and `proxyWarning` / `proxyNote` when hits look like they all come from one proxy ([self-host.md](./self-host.md#why-the-proxy-setting-matters)). `pnpm cli connector tag-status --connector ID` prints the same.

## 13. Everything after the raw rows

A tag's rows are raw rows like Umami's, so everything built on them works the same: the counting copy picks up new rows in the worker's next refresh (every run, as for Umami), the stats layer, page groups, page rule re-counts and raw retention (a tag's import is "finished" up to its newest stored day, since it has no cursor). Its copy state is always ready (nothing to copy). The worker has no sync for it: `runDueConnectors` leaves it out (asked for by ID, it answers skipped).

## 14. Setting it up

- App: add a website connector of type `pragnatics` with the site's hostnames (`POST /api/projects/:project/connectors`, [api.md](./api.md#connectors)), then copy the snippet from its status.
- CLI: `pnpm cli connector add-pragnatics --project ID --hostnames example.com [--salt-period monthly] [--respect-dnt yes] [--respect-gpc yes]`, `connector set-pragnatics`, `connector tag-status`, `connector tag-check --connector ID [--url URL]` (section 15).
- Server settings: [self-host.md, Pragnatics' own tag](./self-host.md#pragnatics-own-tag).

## 15. Checking a site

While the app waits for the first visit, the owner can ask Pragnatics to look at the site: `POST /api/projects/:project/connectors/:connector/tag-check` ([api.md](./api.md#pragnatics-tag)), or `pnpm cli connector tag-check --connector ID [--url URL]`. The server opens one page (`https://<first hostname>/`, then `http://` when https doesn't answer at all, or a page the owner names on one of the tag's hostnames) and answers with the first of these that applies, and a plain message for the owner (`checkTag` in `packages/site-reader/src/tag-check.ts`):

1. `unreachable`: no answer, a certificate problem, an error status after redirects, not a web page, more than 5 redirects, more than 20 seconds in all, or a redirect to a host that isn't one of the tag's (unless the tag is there: then 5). A `403` or a firewall's challenge page ("Just a moment…") says a firewall stopped the check, and that the tag may still work for real visitors.
2. `not_found`: no `<script>` whose `src` is this server's script (origin and path, any query string) and none with this tag's `data-site`. Tags inside HTML comments or inside other scripts don't count. A tag added by a tag manager or the site's own code can't be seen this way, and the message says so.
3. `wont_run`: the snippet is there, but no copy of it runs as a classic script, so browsers don't run it as the tracker needs. `detail.reason` says why: `consent` (`type="text/plain"`: a cookie or consent tool such as Cookiebot holds it back until the visitor agrees; expected if intended, otherwise allow it in the consent tool), `type` (another `type` that isn't a JavaScript type; as HTML does, the type is matched exactly, so `text/javascript; charset=utf-8` doesn't run), `module` (`type="module"`: the tracker needs `document.currentScript`, which a module doesn't have; remove `type="module"`) or `nomodule` (current browsers skip it).
4. `wrong_site_id`: the copy that runs has another `data-site`, or none. The tracker runs once per page: the first copy to run with a `data-site` wins (plain scripts first, then `defer`, then `async`, each in page order), and one without `data-site` lets the next run. With two snippets where the first has the wrong ID, the message says only the first runs. A `data-site` that is right but for spaces around it is said so ("has extra spaces"), not shown as an ID that looks the same.
5. `domain_not_allowed`: the page it ended on isn't one of the tag's hostnames, or the snippet's `data-domains` leaves the page's host out.
6. `csp_blocks`: an enforced Content-Security-Policy (every `Content-Security-Policy` header and `<meta http-equiv>`; `-Report-Only` is ignored) doesn't let the script load (`script-src-elem`, else `script-src`, else `default-src`) or send (`connect-src`, else `default-src`: the script uses `fetch` with `keepalive`, under `connect-src`). Sources are matched as CSP Level 3 does for addresses: `*`, `'none'`, `'self'` (the same host and port; `http:` to `https:` allowed, also on the same non-default port), schemes (`http:` also allows `https:`, `ws:` allows `wss:`, `http:` and `https:`, `wss:` allows `https:`), hosts with `*.` subdomains, ports and paths. A `nonce` the policy lists allows the tag, and so does an `integrity` value whose every hash the policy lists; every policy must allow. With `'strict-dynamic'` addresses are ignored, so only a nonce or hash counts: a tag without the nonce of this response (none, or another one) is blocked, and the message says to add the page's nonce to the snippet (`nonce="…"`, the same nonce the site's other scripts use) or a hash the policy lists, instead of adding the address.
7. `ok`: the message says an ad blocker or privacy setting in the owner's own browser may still stop it, and that a browser with `localStorage` `pragnatics.disabled` sends nothing.

Safety: the page is read with the site reader's guarded fetcher (`fetchPage`), so it never connects to a private, loopback or link-local address, checked on every redirect. 10 seconds per request and 20 seconds for the whole check, redirects and the http fallback included (well under the API's 60-second request time), 5 redirects, 2 MB. The user agent is `Mozilla/5.0 (compatible; Pragnatics-check/1.0; +PRAGNATICS_PUBLIC_URL)`. The page's body is never logged or kept. One check per connector and page every 10 seconds: inside that window the API answers that page's last result again (`cached: true`) without opening it; the default page (no `url`) has its own window, and another page is checked. Kept in memory only, at most 1,000 answers (the oldest goes first).

Not seen by the check: an `integrity` value that no longer matches the script (after an upgrade that changed it), a `data-api` pointing somewhere that doesn't take hits, and anything that happens only in a visitor's browser. A firewall's challenge page that answers `200` (some Sucuri or Akamai challenges) isn't recognised: it shows as `not_found`.

## 16. Not supported yet

- Identifying known users (a site's own user ID), revenue, Web Vitals, outbound links.
- Several server processes taking hits for one site: visits are kept apart per process, so two processes could split a visit. One server process is the supported setup.
