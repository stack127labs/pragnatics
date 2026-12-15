# Pragnatics API

The HTTP API and the MCP server of Pragnatics. Code in `apps/api`. It passes questions to the stats layer (`packages/stats`) and its answers back as JSON. It never counts or reads tables itself. The same server also serves the [MCP](#mcp), and the sign-in and AI app approve endpoints the app's screens use.

## Run it

Settings come from `.env` (every one is listed in [`.env.example`](../.env.example)):

| Setting | Meaning |
| --- | --- |
| `DATABASE_URL` | Required. |
| `BETTER_AUTH_SECRET` | Required. Random, at least 32 characters. Signs sessions and tokens. |
| `PRAGNATICS_SECRET_KEY` | Needed to add connectors and change their keys (the same key the CLI and the worker use: 32 random bytes in base64). Without it those routes answer 500. |
| `PRAGNATICS_PUBLIC_URL` | Where people and apps reach Pragnatics, for example `https://analytics.example.com`. Default `http://127.0.0.1:PORT`. Setup, sign-in and changes refuse a page opened at any other address, and the error names the expected one. |
| `PRAGNATICS_API_PORT` | Default `3100`. |
| `PRAGNATICS_API_HOST` | Default `127.0.0.1`, so only this machine (and the Cloudflare tunnel on it) can reach it. |
| `PRAGNATICS_TRUST_PROXY` | Which proxy names the visitor's address, for the sign-in limits and the per-address limit: `none` (default, the connection's own address), `cloudflare` (`CF-Connecting-IP` from cloudflared on this machine or Cloudflare's addresses), or proxy addresses for `X-Forwarded-For`, like `loopback` or `10.0.0.0/8`. A header is read only on connections from those proxies. The macOS installer sets `cloudflare` when it installs the Cloudflare tunnel. See [self-host.md](./self-host.md#reach-it-from-outside). |
| `PRAGNATICS_ANALYTICS_DIR` | The counting copy's folder, the same one the worker writes. See [self-host.md](./self-host.md#the-counting-copy-folder). |
| `PRAGNATICS_SCRIPT_PATH`, `PRAGNATICS_COLLECT_PATH` | Pragnatics' own tag: where its script is served (default `/p.js`) and where it sends hits (default `/api/p`), on `PRAGNATICS_PUBLIC_URL`. A path of letters, digits and `- . _ ~ /`; not one of the server's own addresses (the server refuses to start otherwise). See [Pragnatics' tag](#pragnatics-tag). |
| `PRAGNATICS_GEO_DB`, `PRAGNATICS_GEO_DIR`, `PRAGNATICS_MAXMIND_ACCOUNT_ID`, `PRAGNATICS_MAXMIND_LICENSE_KEY` | The tag's location database: `dbip` (default), `maxmind` or `none`, and the folder the worker downloads it to ([self-host.md](./self-host.md#pragnatics-own-tag)). |
| `PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID`, `PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET` | Optional. Your own Google OAuth client, for AdSense's "Sign in with Google" (the worker needs them too). Without them, AdSense can't be added. |

```sh
pnpm api
```

To run it as a service, see [self-host.md](./self-host.md): Docker Compose, a Linux server with systemd (`scripts/linux/install.sh`), or a Mac with LaunchAgents (`scripts/macos/install-pragnatics.sh`). Put a rate limit in front of the sign-in, setup and `/api/auth/` addresses if your proxy can; Pragnatics itself limits sign-in tries per address and per account, and changing your own password (`/api/account/password`) to 5 tries a minute per account.

On a new Pragnatics with no admin, the log prints a one-time setup code. Open `/setup`, give the code, and make the first account (the admin): the account and its admin rights are made in one transaction. An install with accounts but no admin (an older setup that stopped halfway) keeps the setup page: an existing account's email and password make it the admin. `pnpm cli setup-code` shows the code again.

The MCP checks AI apps' tokens with signing keys from this same server, at the address it listens on (`PRAGNATICS_API_HOST`, or `127.0.0.1` when it listens on every address).

## Who is asking

Every request except `GET /api/health` is made by a person:

- **API key:** `Authorization: Bearer prg_…`. Make keys on the in-app Account page (`/account`) or with `POST /api/keys`. A key acts for its owner, can be limited to some projects and to read only, and never does more than its owner can at that moment. A key has a purpose: `api` (these routes and the MCP) or `mcp` (the MCP only, always read only). An `mcp` key on any route here answers `403 {"error": "This key is for MCP only", "code": "mcp_only"}`.
- **Browser session:** the cookie from signing in at `/sign-in`. Its endpoint, `POST /api/sign-in`, checks each sign-in again under the account's lock, so a password changed while signing in gives `401` and no session; in an AI app's sign-in it answers with the app's authorize address, which makes the app's code once the browser opens it. Changes (anything but `GET`) must come from Pragnatics' own pages (`Origin` must match), so other sites can't make them.

OAuth tokens from AI apps work only on the MCP, not on these routes.

Roles: **admins** see every project; **managers** and **viewers** see only projects they are in. Reading needs any role. Changing a project (its name, page groups, breadcrumb levels, adding connectors, their keys and names, its primary connector, removing a connector) needs manager or admin, and a key with write access. A project the caller can't see answers 404, as if it didn't exist.

## Answers and errors

Every answer is JSON. Stats answers have a `meta` part: `connector`, the website analytics connector that answered (`connectorId`, `name`, and whether it is the project's `primary`), the time zone, the exact range in local dates and UTC, the compared range, and `copy`, how complete that connector's copied data is.

| Status | Meaning |
| --- | --- |
| 200 | The answer (`201` when a connector was added, `202` when a history copy was asked for). |
| 400 | A mistake in the request. `error` says what to change, for example `Unknown time range: next_week`, or making a Bing connector primary. |
| 401 | Not signed in, or a wrong, expired or deleted key. |
| 403 | Signed in, but not allowed: a viewer changing something, a read-only key writing, a key doing something only a signed-in person can do, an MCP key on the API (`code: "mcp_only"`), a change to a shared connector's settings or name without manager rights in every project that uses it (`code: "shared_connector"`), or a browser change from another site. An account that still has its starting password gets `{"error": "Change your password first", "code": "password_change_required"}` on every route except `GET /api/me` and `POST /api/account/password` (keys of that account too). |
| 409 | `POST /api/projects/ID/members` for an email with no account, without a starting password: `{"error": "No account with this email yet. Add a name and a starting password to create one.", "code": "account_needed"}`. Adding a connector already in the project: `"code": "already_in_project"`. A connector name another connector in the project already has: `"code": "name_taken"`. Adding a connector already in Pragnatics whose page rules differ from the project's, without `pageRules`: `"code": "page_rules_differ"` with `differences`. Asking for a history copy while one is queued or running: `"code": "history_copy_running"`. |
| 404 | No such project (or not yours), page group, connector or route. A website analytics question for a project with no analytics connector (so no primary) answers 404 with a message saying so. |
| 405 | Wrong method for that route. |
| 413 | The body is over 5 MB. |
| 429 | Too many requests: 600 a minute per person and per address, or 5 password changes a minute per address. Wait a minute. |
| 503 | The counting copy of the connector asked is still being built (just after setup or an upgrade). Ask again after the next worker run. |
| 500 | Pragnatics couldn't answer (for example the database is down). The details go to the server log, not the answer. |

A refusal is `{"error": "…"}`. A few also have `code`, a short reason that never changes, for apps to act on: `account_needed`, `already_in_project`, `name_taken`, `page_rules_differ` and `history_copy_running` (409), `password_change_required`, `mcp_only` and `shared_connector` (403), and `approval_expired` (400).

## Stats

All under `/api/projects/PROJECT_ID/stats/`. They take the same query parameters:

| Parameter | Example |
| --- | --- |
| `connector` | One of the project's website analytics connectors, by connector ID or name. Default: the project's primary. Numbers from two connectors are never added up |
| `range` | `last_30_days` (default), `today`, `yesterday`, `last_7_days`, `last_90_days`, `this_week`, `last_week`, `this_month`, `last_month`, `this_year`, `last_year`, `all_time` |
| `from`, `to` | Custom dates instead of `range`: `from=2026-11-01&to=2026-11-20` (`to` is the last day) |
| `compare` | `previous` or `year`. `all_time` has no days before it, so it is never compared. Or `connector:ID`: the same days counted by another website analytics connector of the project (`overview` and `over-time` only; see below), also on `all_time` |
| `filter` | Repeat for more: `filter=country=US,IN&filter=page^=/blog&filter=!group=Blog`. Written as in the CLI. A `group` value is a group's ID (best for links: it survives a rename) or its exact name. A value no group of the project has (a group deleted, or renamed and named the old way) matches no pages, and `meta.notes` says so (starting `No page group has the ID or name`). An empty value is **no value**, the `top` rows whose `value` is null or `""` (the app's "(none)" and "Unknown"): `filter=referrer=` (no referrer), `filter=!referrer=` (any referrer), `filter=referrer=example.com,` (example.com or none); in JSON `"values": [""]`. It takes exactly the rows that row counts, so its numbers are the row's and "is not" gives the rest. No real value is empty, so it never means a value. GA4's range visitors are not asked with it (they stay `visitorsAtLeast`/`visitorsAtMost` with the reason), and Search Console, Bing and ads, whose fields always have a value, leave it out (a filter of only the empty value answers 400 there, as before) |
| `filters` | The same as a JSON list, for values with commas: `filters=[{"field":"title","values":["Blog, May 2026"]}]` |
| `metricFilter`, `metricFilters` | Repeat `metricFilter` to restrict the whole answer to pages whose numbers in the asked range meet every threshold: `metricFilter=pageviews>=100&metricFilter=bounceRate>70`. Metrics: `pageviews`, `visitors`, `visits`, `bounceRate` (0–100 %), `avgVisitDuration` (seconds). Operators: `>`, `>=`, `<`, `<=`. When `compare` is set, both periods cover the pages that matched in the asked range. On daily totals and mixed ranges, `visitors` is only allowed when per-page visitors are exact (a single day, stored week, or calendar month on totals). `metricFilters` accepts the same as a JSON array |

| Route | Extra parameters | Answer |
| --- | --- | --- |
| `GET overview` | | `current`, and `previous` and `change` (%) with compare |
| `GET over-time` | `step`: `hour`, `day`, `week`, `month` (default from the range) | `points`, one per step. A step still going on (today, this hour, this week or month, up to the range's end, in the chart's time zone: `meta.chartTimeZone`, else the project's), or one GA4 has sent only part of so far, has `incomplete: true`: its numbers can still grow. Left out on finished steps, on steps with no numbers (null) and on the compared numbers, so a range that has ended (yesterday, last month, past custom days) has none |
| `GET top` | `by` (required): `page`, `title`, `hostname`, `group`, `entry_page`, `exit_page`, `channel`, `referrer`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `country`, `region`, `city`, `device`, `browser`, `os`, `screen`, `language`, `event`, `property` (with `key`). `limit` (default 10, up to 1000), `offset`. `search` (optional, at most 200 characters, else `400`): keeps rows whose value contains it, any case, trimmed, empty means no search; it also matches as page keys write paths, so `99 nights` finds `/99%20nights` and `caf%C3%A9` finds `/café` (`searchSpellings`; the same in every page search, and every page filter test, `is`, `starts_with`, `ends_with` and `contains`, matches a value both as typed and as page keys write it); for `country` it also matches the country's English name (`united` finds `US`). `sort` (optional): `value` (the name) or one of the row's numbers: `visitors`, `visits`, `pageviews`, `events`, `newVisitors`, `keyEvents`, `revenue`, and for every `by` but `event` and `property` also `bounceRate`, `avgVisitDuration`, `engagedVisits`, `engagementRate`, and for `page` also `entries`, `exits`; another field is `400` with the list. `dir`: `asc` or `desc` (default `desc` for numbers, `asc` for `value`). Nulls (and numbers a row lacks) are last both ways; ties keep the default order, so paging with `offset` stays stable. Without `sort` the order is unchanged: raw days by visitors, totals days by pageviews (else visits, else events), mixed days by pageviews (else events, else visits), then value. On mixed days every value of both kinds of days is ranked, searched, sorted and paged as one list, in one query over the parts' numbers added up (as the rows add them up), so no value is left out and paging is stable. With `compare` on, `previous` is the compared period's numbers for each shown value, 0 when it had none. `by=group` rows: `value` is the group's ID (filter with `group=ID`, which survives a rename) and `label` its name; `search` and `sort=value` use the name. Other rows have no `label`. `having` (repeatable): filter listed rows by their numbers using the same syntax as `metricFilter` (`having=pageviews>=100&having=bounceRate>70`) | `rows`, `more` (true when rows after these match; never true when the next page would be empty) |
| `GET detail` | `item` (required): `page^=/blog`, `country=US`, `group=Blog`… | `overview`, `overTime`, `top` lists |
| `GET event-properties` | `event` (required) | Property names the event sends, with counts |
| `GET key-events` | `limit` (default 50, up to 1000), `offset` | Events with key events (conversions) in the range: `keyEvents`, `events`, `visitors`, `revenue` (null when the connector has none), and `days` (key events per day). A connector without key events answers no rows and a note |

Every answer's numbers: `visitors`, `visits`, `pageviews`, `pagesPerVisit`, `bounceRate`, `avgVisitDuration`, `events`, and `engagedVisits`, `engagementRate`, `newVisitors`, `keyEvents`, `revenue`. A number the connector lacks is `null` (Umami: `newVisitors`, because its visitor IDs reset every month, and `keyEvents` and `revenue`). An engaged visit lasted 10 seconds or more, had 2 pageviews or more, or had a key event; `bounceRate` is the share of visits that were not engaged. A visit's time is its first to last activity (pageviews and events), or, for Pragnatics' tag, the visible time its engagement pings sent when that is longer ([script-tracker.md, section 4](./script-tracker.md#4-visits)), so a single-page visit has its real time; with a page filter, the time counted is that page's. Landing pages are `top?by=entry_page`; traffic sources `top?by=channel` (or `utm_source`, `utm_medium`, `utm_campaign`).

Example:

```sh
curl -H "Authorization: Bearer $PRAGNATICS_KEY" \
  "http://127.0.0.1:3100/api/projects/PROJECT_ID/stats/top?by=page&range=last_30_days&filter=group=Blog&compare=previous"
```

### Raw days and totals days

Every connector answers through the same routes. A connector's days are **raw** (one row per pageview: Umami, GA4's BigQuery export) or **totals** (the connector's own totals per day: GA4's Data API, for the days before its BigQuery export); `meta.days` says which (`raw`, `totals`, or `mixed` for a range with both), and `GET /api/projects/PROJECT_ID/capabilities` lists what each connector can show. On totals days:

- Days are the connector's own days, in its time zone; `meta.timeZone` is the connector's. `meta.breakdown` names the stored breakdown that answered, and `meta.notes` explains the rest.
- `visitors` is never added up across days or values: it is exact for one day, an ISO week (Monday to Sunday) or a calendar month, for the whole site and for one value of a breakdown (a page, entry page, channel, UTM source, medium or campaign, a source with a medium, country, region, city, device, browser, OS or event; in `top` rows, `detail`, a filter on one value, and chart steps that are a whole week or month). For any other range or filters, `overview` and `detail` (current and compared period) ask the connector itself for its number of visitors for exactly that range (GA4's Data API, kept and asked again only after the connector's recent days change); `meta.notes` says which days it covers. `over-time` (and the chart of `detail`) does the same for every step whose visitors are not exact (a step cut by the range, several values together, a breakdown without visitors): one question to the connector per period for all of its steps, each step its own number for exactly its days (a step at the range's edge only its days inside the range), and a note says how many steps it covers. Only when the connector cannot answer (timeout, key refused, token budget) is `visitors` `null`, with `visitorsAtLeast` and `visitorsAtMost` giving the range the connector's stored numbers allow, and a note saying why (for chart steps, how many). `top` rows and `key-events` rows keep that range (several values together, such as a page group or a page key the connector gives as several paths, too). A page group's own question for a range of 32 days or more, and its ISO week and month steps, are the exception: when the connector's recent days changed since, GA4's count of up to 2 hours and a half ago is given as exact, with `meta.countedAt` (when GA4 counted it, ISO; in `over-time`, the oldest such count of the chart's steps) and a note saying so.
- A filter or breakdown is answered only from one stored breakdown that has all its fields: pages (`page`, `group`), entry pages (`entry_page`), traffic sources (`channel`, `utm_source`, `utm_medium`, `utm_campaign`), places (`country`, `region`, `city`), technology (`device`, `browser`, `os`), events (`event`), and the page split (`page`, `group`, `channel`, `country`, `device`). Anything else (`title`, since one title is kept per page and day while the numbers cover all its titles; `hostname`, `exit_page`, `referrer`, `utm_content`, `utm_term`, `screen`, `language`, `property`, or fields from two breakdowns such as `browser` with `country`) answers 400 with a message saying so.
- On totals days a page row (and an event row) counts every visit that had that page (or event), so rows of several pages added together (a page group, a page filter that matches several pages, `top by=group`, or the page split with other filters) can count one visit twice: `visits` is then `null` with `visitsAtLeast` (the biggest row of each day, added up) and `visitsAtMost` (every row added up), and `bounceRate`, `engagedVisits`, `engagementRate`, `avgVisitDuration`, `pagesPerVisit` and `newVisitors` are `null`, with a note. `pageviews` and `events` stay exact, and so does one page alone. Days that raw data retention saved (`projects.raw_keep_months`) keep weeks of the week starts their projects used then, every page per month (whole months list every page; a day keeps its most viewed pages and an `(other)` row), and one value's visitors per day for channel, UTM source, medium and campaign, country, region, device, browser and OS; refusals on those days say retention saved them, with the date.
- Channels are Pragnatics' channels (Direct, Organic search, Social, Referral, Email, Paid, AI assistants) on every connector, so `channel=Organic search` works on raw and totals days alike. A channel that joins several of the connector's own groups in a week or month (GA4's Paid Search and Paid Social are both Paid; Referral and Unassigned are both Referral) has no exact visitors for that week or month: `visitors` is `null` with `visitorsAtLeast` and `visitorsAtMost`. Other values (devices, browsers) are as the connector names them.
- Numbers the answering breakdown does not have are `null` (for example a country filter has no events or bounce rate).
- `step=hour` works on totals days whose connector has hours of them (GA4): an hour of a day whose hours are not copied yet has every number `null`, with a note; a connector without hours (or days saved by raw data retention) answers 400. `event-properties` answers 400 (no event properties). In `detail`, a list the stored breakdowns cannot give has `unavailable` with the reason, also when the compared period is of another kind (raw days compared with totals days, such as today against a yesterday partly copied from BigQuery): the detail never fails for one such list.
- `key-events` can be filtered only by `event`.

A range with both kinds (`meta.days` is `mixed`) is answered in parts, each a run of days of one kind (a connector's day is raw when its export table is copied whole, else totals, even when some of its raw rows are already written: for example totals, raw, then totals again for the newest day not copied yet; `all_time` starts at the earliest copied or totals day), each as above, and put together:

- `meta.parts` lists the parts (`days`, `start`, `end`, the exact `from` and `to` each covers, and `timeZone`: the time zone its days and chart steps are in, the connector's own for totals days counted whole); `meta.range` is the whole range, and `meta.notes` carries the totals parts' notes, prefixed `Totals days:`.
- Time zones: a totals part covers whole connector days in the connector's time zone. A raw part covers the exact times between: from the end of the totals day before it to the start of the totals day after it (or the range's start and end in the project's time zone), so no hour is lost or counted twice. Its `start` and `end` are the project's days those times fall in. When the connector has hours of its totals days and its time zone is not the project's, every part covers exact times: the range is cut by connector days, a totals part counts its hours inside the range, and nothing is left out at the edges or where the kinds meet. Without hours (or while a totals day the range holds only part of has none yet), the range is split as before: hours a raw part cannot read at the range's edge are left out, and a note names them in the project's local time. Then a chart step where a raw part meets a totals part counts a piece of a project day and a piece of a connector day. A day (13.5 or 34.5 hours) has no numbers (`null`, a gap) and a note names it. A week or month that is short or long by less than a day is drawn: its numbers count exactly its instants, and the point's `seam` is `{from, to, fromTimeZone, toTimeZone}` (those instants, and the time zones of the step's first and last day); a week or month off by a day or more is a gap. A blank step where the zones meet has `seam` too (the instants it would hold), and `previousSeam` names the same for the compared numbers (another period's, or another tool's own days). A step cut by a part left out (`meta.unavailable`) is a gap. The totals still count every hour once.
- `visits`, `pageviews`, `events`, `engagedVisits`, `newVisitors`, `keyEvents` and `revenue` are added; `pagesPerVisit`, `bounceRate`, `engagementRate` and `avgVisitDuration` are worked out from the sums. A number one part lacks (`null`) stays `null`.
- Visitors are never added. The headline `visitors` (`overview`, `detail`) is the connector's own number for the whole range: its stored ISO week or month when the range is one (stored over raw days too), else asked from the connector for the whole range in its own days (GA4's Data API covers raw days as well); a note says which connector days it covers when the connector's time zone differs from the project's. Chart steps that are a whole ISO week or month across both kinds use the stored number; other chart steps with totals days (a step in two parts is asked whole) are asked from the connector, all in one question over the whole range, and steps on raw days only keep their exact count. Otherwise (the connector cannot answer, a part leaves days out, and `top` rows) `visitors` is `null`: `visitorsAtLeast` is the biggest part, `visitorsAtMost` all parts added (`null` when a totals part has no upper bound).
- `revenue` in two currencies is never added: it is `null`, `meta.currency` is `null`, and a note names the currencies. Every answer has `meta.currency` (the currency of `revenue`, or `null`).
- Charts: one point per step; a step in two parts (a week across a change of kind, or a day where parts meet in two time zones) is one point with the parts added. An automatic step is `day` up to 90 days (`hour` for a range of up to two days only when the connector has every hour of it, its time zone differing from the project's); `step=hour` gives the raw days' hours, and the totals days' hours when the connector has them.
- `top` ranks every value of the whole range in one query on the counting copy, by pageviews (else events, else visits) or by `sort`, over the parts' numbers added up as the rows add them up; then only the shown values are counted in each part and their rows added up. Groups and event properties (few values) and `key-events` add up every row of each part. So paging never repeats or skips a row, no value is left out, and `more` is true only when rows go on past the page (a next page is never empty).
- A filter, breakdown or step a totals part cannot answer does not fail: the answer covers the other days, `meta.unavailable` (a list of `start`, `end`, `reason`) names the left-out days, and the first note says so. `event-properties` always answers the raw days only.
- `compare`: when the compared period's days are of another kind than the asked range's (or either is mixed), it is answered on its own (raw, totals or mixed) and joined: `previous` and `change` as usual, chart points by position, top rows by value, with the compared period's numbers for exactly the shown values, and a note saying which days it has. When it cannot answer (for example `step=hour` on totals days) the answer has no compared period and the first note says why. Revenue in two currencies has no change.
- `compare=connector:ID` (another website analytics connector of the project, by ID; any other is `404`): the asked connector's numbers compared with **the same days counted by that tool**, never added or joined into one number. `previous` is that tool's numbers for exactly the same instants as the asked answer (`meta.range.from` to `to`), `change` the % between the two tools (tools count differently, so it is not a change in traffic), and `meta.previous` is `{start, end, from, to, connector: {connectorId, name, type}}`: the window the tool counted. A tool that keeps every pageview (Umami, the Pragnatics tag, or GA4 days copied whole from its export) is counted over exactly the asked answer's instants, whatever they are: GA4's days in its own time zone are counted as GA4's days, the whole window for `overview` and each chart step's own instants for `over-time` (each part of a mixed range in its own time zone; a step where two parts meet covers both pieces when it is drawn, and is a gap when it is blank). Any other tool is asked for the same days and counts only when its window is the same. `over-time` with GA4 on either side, when GA4's time zone (its property's) is not the project's, is drawn in GA4's days for both tools: the same dates as the asked range, each a day (week, month) in GA4's time zone, so every step is compared; `meta.timeZone` and `meta.chartTimeZone` are GA4's zone (a GA4 asked connector decides: its own zone when it is not the project's, else the project's days; only when every day of the asked answer is in that zone, else the project's days). The chart's dates end at today in GA4's zone: a day not started there is not drawn, a rolling range (last 7, 30 or 90 days) moves back by as many days so it keeps its number of steps, and a range none of whose days has started there is drawn in the project's days. A compared tool whose days (some or all) are in yet another zone (another GA4 without hours, days saved by raw data retention) has `null` steps where its days are not the chart's instants, and `meta.previous.timeZone` names that zone. `overview` stays in the project's days, and `step=hour` in the project's hours. `previous` and `change` are all `null`, with `meta.previous.noData: true` (and the asked window), when the two can't be set side by side: the tool counts other hours (its days in another time zone, such as GA4 days without hours, when the asked tool is Umami or the tag), or either tool lacks part of the window (history still copying, GA4 hasn't sent all of it yet, data starting after the window starts (a tool that started partway through its first day), a synced copy whose cursor is before the window's end, hours left out, or, for a page or page group, any part of GA4's page report not copied yet, however small). A synced copy (Umami) has data only up to its last copy, so a range that ends today is not compared with it. One number is left out the same way (`null` in `previous` and `change`, totals and every chart step) when either tool counted it over other instants or gave no one exact number of it: `meta.otherWindow` lists the numbers an answer counted over other instants than `meta.range` (`visitors`, `visits`: GA4's whole days in its own time zone, when it couldn't count the project's exact hours; `pagesPerVisit` goes with `visits`), a `meta.countedAt` answer's visitors and visits are GA4's count of an earlier time, and visitors (or visits) `null` with an "at least" range on either side is not one number. Never a different window or part of one. `over-time` points have `previousTime` equal to `time` and `previous` the tool's step at the same time, so the tool's line shows every step it has whole, whether or not the asked connector has data there. Every number is `null` where the tool has none, lacks part of that step, or counted other instants than the step (steps before its first data or after the time it has data up to, any part of the step's GA4 page report not copied yet for a page or page group, or a step it can't give, such as `step=hour` on its totals days). The same connector as the asked one answers as `compare=none`. `top` and the other routes don't take it (no compared numbers).

## What each connector can show

`GET /api/projects/PROJECT_ID/capabilities` (read access): for each website analytics connector of the project, `raw` (null when it has no raw days) and `totals` (null when it has no totals days), each with `from` and `to` (raw: UTC days of the first and last pageview; totals: the connector's own days), `timeZone`, `numbers`, `breakdowns`, `filters`, `combine` (which filters and breakdowns combine), `steps`, `exactVisitors` and `eventProperties`. Totals also list each stored breakdown with its fields and numbers. A connector with both kinds has `mixed` (how a range with both is answered). `rawCopy` is how raw days are copied from an export (GA4's BigQuery export: the last link check's `status`, `message`, `checkedAt`, `project`, `dataset`, `tables`, and `rawDays`, the days copied whole as runs `[first, last]`), null for other connectors. `totals.spans` lists the stored totals days as runs (a day is raw only when it is in `rawCopy.rawDays`); `raw.currencies` the currencies of the raw days' revenue. A connector whose counting copy is still being built has `ready: false` and the reason. The dashboard uses it to grey out what a connector cannot fill.

## Updates: did the data change?

`GET /api/projects/PROJECT_ID/updates` (read access) is the cheap question an open page asks about once a minute: did this project's data change since I loaded it? It never counts. It is one small index-backed query and a file check per connector (under 1 ms on our test site), so asking every minute per open tab is fine.

```json
{
  "version": "8efc146d…",
  "projectId": "0195a0b1-…",
  "stamp": "0eabdf103768a68e",
  "connectors": [
    { "id": "0195a0b2-…", "name": "Example Umami", "type": "umami", "status": "active", "primary": true, "changedAt": "2026-12-01T13:26:17.352Z" },
    { "id": "0195a0b3-…", "name": "Example Bing", "type": "bing", "status": "active", "primary": false, "changedAt": "2026-12-01T07:49:35.745Z" }
  ],
  "siteReadAt": null
}
```

- `stamp` changes whenever anything in the answer changes. Keep the one from when the page loaded; when a later answer has a different `stamp`, refetch. A page that shows one connector can compare only that connector's `changedAt`.
- `changedAt` per connector moves only when what it shows changed:
  - **Website analytics connectors** (`umami`, `pragnatics`, `ga4`): when the counting copy last changed. The worker rewrites it only when a sync stored rows (pageviews, events, properties, GA4 totals or BigQuery days), so runs that found nothing new don't move it.
  - **Bing, Search Console, GitHub**: the finish time of the newest finished sync run that wrote rows (`stats.<type>.rows` above 0), whatever its result: jobs store rows as they go, so a failed run can have written some: Bing's daily and weekly jobs (crawl included), Search Console's daily job and URL inspection, GitHub's daily job and lists. Runs that wrote nothing don't move it.
  - **Every connector**: also its own changes (settings, name, paused or active), whichever is later.
- `stamp` also covers which connectors the project has and which is primary, the project's name, time zone and breadcrumb levels, and `siteReadAt` (the site reader's last finished sitemap read). Page group edits are not in it: the page that makes them refetches itself.
- `version` is the running build (below).

`GET /api/version` (any signed-in caller): `{"version": "…"}`, the same value, for pages outside a project.

The build's version is the commit of the checkout the server runs from (`git rev-parse HEAD`), else `dev` (`buildVersion()` in `packages/core/src/build.ts`). No setting overrides it: the server reads its settings at run time while the web app's value is fixed at build time, so an override in one place only would never match. The installer (`scripts/macos/install-pragnatics.sh`) clones each release at its commit, builds the web app inside that clone and runs the server from it, so both have the release's commit. The web app's build reads its own value with the same function; when the server's `version` differs from the page's, a new version was deployed and the page offers to reload.

## Bing Webmaster Tools

All under `/api/projects/PROJECT_ID/bing/`, for a project with a Bing connector. Read access, as for stats. Answers come only from Pragnatics' copy; Pragnatics never calls Bing while answering. A project without a Bing connector answers 404.

| Parameter | Meaning |
| --- | --- |
| `range` | A preset, as for stats. Bing is 2 to 3 days behind, so presets are counted from Bing's newest day with data (`delayedRange` in `packages/stats/src/range.ts`, ready for Search Console too): `last_7_days`, `last_30_days`, `last_90_days` and `all_time` end at the newest day (`last_30_days` on 1 December 2026, newest day 28 November: 30 October to 28 November). Calendar presets (`today`, `yesterday`, `this_week`, `last_week`, `this_month`, `last_month`, `this_year`, `last_year`) keep their own days but stop at the newest day; a period that starts after it (`today`, or `this_month` on the 1st) stays as it is and has no data (`meta.range.noData`). Ignored when `from` or `to` is given |
| `from`, `to` | First and last UTC day, `YYYY-MM-DD`, kept as picked (a note says when days after Bing's newest day are in it). Default (and no `range`): the 12 weeks up to Bing's newest day |
| `compare` | `none` (default), `previous` or `year`, as for stats. Only `totals` and `crawl` answer it. `previous` is the same number of days just before; a `last_month` or `last_year` cut at the newest day compares with the same days of the month or year before (1 to 28 November with 1 to 28 October) |
| `filter`, `filters` | Only `totals`, `pages`, `crawl/pages` and `terms`, only the fields `page` and `group`, written as for stats: `filter=page=/blog,/docs` (any of them), `filter=page^=/blog` (starts with, whole path segments), `filter=!page=/blog` (not), `filter=group=ID` (a page group, `is` or not: [Page groups](#page-groups)), or the JSON list. `page=` matches the page key or Bing's URL; the other tests match the page key. Any other field answers 400 `Bing answers can be filtered only by page or group, not by country`; a filter on another route answers 400 `Only bing/totals, bing/pages, bing/crawl/pages and bing/terms take filters`. `terms` with a filter sums Bing's search terms per page of the matching pages, so every row is `atLeast: true` |
| `limit`, `offset` | Rows for lists, default 50, up to 1000 |

**Weeks.** Term, page and position rows are weekly: the row dated Friday F covers F−7 to F−1. A range counts only the weeks whose 7 days are all inside it (Fridays from the first day + 7 to the day after the last), and that Bing has given so far. `meta.weeks` is `{from, to, count}`: the days those weeks cover (`last_30_days` above: 30 October to 26 November, 4 weeks), or `{from: null, to: null, count: 0}` when the range holds no whole week (most 7-day ranges).

| Route | Extra parameters | Answer |
| --- | --- | --- |
| `GET totals` | `compare`, `filter` | See below |
| `GET terms` | | Search terms with clicks, impressions, CTR, average position, weeks. `top100: true` on every row |
| `GET term` | `term` (required) | One term: daily numbers, its top 100 weeks, its pages |
| `GET pages` | `filter`, `search`, `sort`, `dir` | See below |
| `GET page` | `page` (required): the URL or Pragnatics' page key | Its weeks (`atLeast: true` weeks are summed from the page's search terms, far below Bing's real numbers), search terms, Bing page info history and backlinks |
| `GET positions` | `page`, `term` (both required) | Clicks and impressions per result position |
| `GET crawl` | `compare` | The Crawl tab's numbers (below). Presets end at Bing's newest **crawl** day |
| `GET crawl/pages` | `filter`, `search`, `sort`, `dir` | Pages Bing knows (below) |
| `GET sitemaps` | | Sitemaps now, then removed ones, with growth and totals (below), and changes in the range |
| `GET issues` | | Crawl issues, blocked URLs and other site settings now, `counts` per list, `empty`, `crawlSettings`, and changes in the range |
| `GET backlinks` | `page` (optional) | Links from other sites Bing lists now, `total` and `empty` |

**`GET totals`**, for the Quick glance tiles and the chart:

- `totals`: `{clicks, impressions, ctr, position}`. Clicks, impressions and CTR (0 to 1) are the site's daily totals over the range: complete, not only the top 100. Bing has no site position, so `position` is the impression-weighted average position of Bing's top 100 pages over the weeks in `meta.weeks` (null without a whole week). `position` is rounded to 0.1, and changes are worked out from the rounded numbers (5.2 and 5.0: 0.2 worse).
- `days`: `[{day, clicks, impressions, ctr}]`, Bing's days in the range. `weeks`: `[{week, from, to, clicks, impressions, ctr, position}]`, one per counted week (`week` is Bing's Friday, `from` and `to` the 7 days it covers); clicks and impressions are the site's for those 7 days, `position` the top 100 pages' that week.
- With `compare`: `previous` (the same shape, or null when Bing has no data then), `previousDays` and `previousWeeks`; `meta.previous` is `{start, end, noData, days, weeks}`. The compared period's weeks are trimmed to as many whole weeks as the range has. `meta.previous.partial: true` when it has data for a different number of days (or, with a page filter, weeks) than the range: then its clicks and impressions are not comparable sums, and a note says so.
- A range with no Bing day (`meta.range.noData`) has `totals: null` and empty lists: never zeros.
- With a page filter, `meta.grain` is `week` (else `day`): `totals` sums the matching pages' rows in Bing's weekly top 100 over the counted weeks, with `atLeast: true` when a matching page was outside the top 100 in some of them, or a page named with `is` (not `not`) was outside it in any of them (a named page never in the top 100 counts too). Pages matched by `not`, `starts_with`, `ends_with` or `contains` are known only from their top 100 rows, so one never in the top 100 in those weeks is neither counted nor marked; `days` is empty and `weeks` is the chart (a week with no matching page in the top 100 has null numbers). `totals` is null, with a note, when no matching page was in the top 100 in those weeks or the range holds no whole week.

**`GET pages`**, for the Pages card, the full list and the page filter's values: pages in Bing's weekly top 100, summed over the counted weeks, from Bing's own page rows only (never the "at least" sums from search terms). Rows: `{page, pageKey, clicks, impressions, ctr, position, weeks, atLeast}`: `page` is one of Bing's URLs for the page key, `weeks` how many counted weeks the page was in the top 100, `atLeast: true` when it was missing in some of them (those weeks are left out, so Bing's real numbers are at least these). A page named in an `is` filter that was never in the top 100 has no row, so `bing/totals` can be `atLeast` while no listed row is. `pageKey` is the value for `filter=page=…`. `search` keeps page keys that contain it (any case, at most 200 characters). `sort`: `clicks` (default), `impressions`, `ctr`, `position` (by the rounded number) or `page` (`value` works too); `dir`: `asc` or `desc`, default `asc` for `page` and `desc` for numbers. Ties go by clicks, then impressions, then page key, so paging is stable. The answer also has `more` (another page of rows follows), `total` (pages matching the filters and search) and `atLeastTotal` (how many of them are `atLeast`).

**The Crawl tab** (`crawl`, `crawl/pages`, `sitemaps`, `issues`, `backlinks`). Crawl answers (`crawl`, `crawl/pages`, `sitemaps`) count from Bing's crawl days (`bing_crawl_daily`), which are one day fresher than its site totals: `meta.firstDay` and `meta.newestDay` are Bing's first and newest **crawl** day, and `last_30_days` on 1 December 2026 is 31 October to 29 November (compared with 1 to 30 October).

**`GET crawl`**, for the Crawl overview tiles and chart, the Index card and the HTTP responses card:

- `totals`: `{days, missingDays, perDay, sums, blockedByRobots, newestDay}`. `crawled`, `crawlErrors`, `timeouts`, `dnsFailures` and `malware` are that day's counts: `sums` adds them over the range, `perDay` is the sum divided by `days` (the days Bing has a row for, rounded to 0.1). Bing leaves out some days (`missingDays`: days between its first and newest crawl day with no row), so tiles compare `perDay`, never sums, and can say "28 of 30 days". `blockedByRobots` is a snapshot: the value on the period's newest crawl day (`newestDay`), never added up. Null when Bing has no crawl day in the range.
- With `compare`: `previous` (the same shape, or null when Bing has no crawl day then) and `previousDays`.
- `index`: `{from, to, inIndex: {first, newest, change}, linksIn: {…}}`: pages in Bing's index and links in on the range's first and newest crawl day, and the change between them (snapshots, never added). The chart uses `days[].inIndex` and `days[].linksIn`.
- `http`: `{day, total, codes: [{code, count, share}]}`: the HTTP codes Bing holds on the range's newest crawl day (`2xx`, `301`, `302`, `4xx`, `5xx`, `other`, in that order), `share` 0 to 1 of `total`. A snapshot, never a sum of days.
- `days`: every crawl row in the range (`day`, `crawled`, `inIndex`, `linksIn`, `crawlErrors`, `code2xx`, `code301`, `code302`, `code4xx`, `code5xx`, `otherCodes`, `blockedByRobots`, `timeouts`, `dnsFailures`, `malware`), for the charts.

Our test site, `range=last_30_days&compare=previous` on 1 December 2026: `totals.perDay` crawled 45,819.4 and crawl errors 1,553.1 over 30 days (none missing), against 40,017.8 and 1,036.1 over 28 days (`missingDays` 26 and 27 October); in index 6,832 → 8,719, links in 680 → 1,051; on 29 November 2xx 33,169 of 36,309 (0.9135).

**`GET crawl/pages`**, for the Pages Bing knows card (tabs Most linked, Biggest, Newest found) and its View all list: Bing's page info (`GetUrlInfo`, read weekly for the top 100 pages), Bing's newest answer for every page Pragnatics has checked. Not a range. Rows: `{page, pageKey, linksIn, documentSize, discoveredAt, lastCrawledAt, httpStatus, since}`. `httpStatus` is null when Bing gives 0 (Bing gives 0 for every page of our test site: it did not say). `since` is the day Pragnatics first saw that answer: a row is kept only when Bing's answer changed, so a page checked again with no change keeps its older `since` (our test site's home page: 23 November, though it was checked on 30 November too). `lastCheckAt` is when the latest weekly check finished. `sort`: `links` (default, most links in), `size`, `found` (newest discovered), `crawled` (last crawled) or `page`; `dir` defaults to `desc` for `links`, `size` and `found` and `asc` for `crawled` (oldest first) and `page`; empty values go last. `search` keeps page keys that contain it; page filters work as for `pages`. With `total` and `more`. Pages that left the weekly top 100 keep their last answer, so `total` can be more than 100 (our test site: 104).

**`GET sitemaps`**: `sitemaps` lists the sitemaps Bing lists now (by URL), then the removed ones (`gone: true`, `goneOn` the day Bing stopped listing it, other fields its last known values). Each row: `url`, `day` (its newest snapshot), `type`, `status`, `urlCount`, `isIndex` (Bing's type is a sitemap index), `submittedAt`, `lastCrawledAt`, `size` (null when Bing gives 0), `compressed`, `gone`, `goneOn`, `firstSeen`, `startDay` and `startCount` (the count at the range's start, or when Pragnatics first saw it if later) and `growth` (`urlCount` − `startCount`). `totals`: `{sitemaps, urls, indexUrls, notSuccess, removed}`: `urls` adds the sitemaps that are not an index; an index's count is its sitemaps' URLs again, so it is `indexUrls`, never added to them. Our test site on 1 December: 15 sitemaps, 9,519 URLs (and 9,519 through `sitemap.xml`), 3 removed that day.

**`GET issues`** adds `counts` (rows Bing lists now in `crawl_issue`, `blocked_url`, `deep_link_block`, `query_parameter` and `connected_page`), `empty` (all of them are 0: show "None listed", not "no problems") and `crawlSettings` (Bing's crawl settings as Bing gives them, or null). **`GET backlinks`** adds `total` and `empty`. Bing's API gives our test site no backlinks while its crawl numbers count 1,051 links in, so `empty` means "Bing's API lists none", not "no links".

Every Bing answer has `meta`: the connector and site; `from` and `to` (first and last day); `preset` (or null); `range` (`{start, end, noData, days}`, `end` the day after the last day as in stats answers; `noData` when Bing has no day in it; `days` how many of its days Bing has data for); `weeks`; `firstDay`, `newestDay` and `newestWeek` (Bing's first and newest day and newest Friday week in Pragnatics' copy); when the last sync finished and its error if it failed; and `notes`: the first says when the range ends at Bing's newest day, has days after it, starts before Bing's first day or has no data, and others say which numbers are Bing's top 100 per week and which are "at least".

## Google Search Console

All under `/api/projects/PROJECT_ID/gsc/`, for a project with a Search Console connector. Read access, as for stats. Answers come only from Pragnatics' copy; Pragnatics never calls Google while answering. A project without a Search Console connector answers 404.

| Parameter | Meaning |
| --- | --- |
| `type` | Google's search type: `web` (default), `image`, `video`, `news`, `discover`, `googleNews`, `webMultimodal`. Each is separate and never added up. `meta.types` lists the types with impressions in Pragnatics' copy |
| `range` | A preset ([Stats](#stats) names) in Pacific days. Rolling presets (`last_7_days`, `last_30_days`, `last_90_days`, `all_time`) end at Search Console's newest day, days Google is still processing included (`meta.freshDays`); calendar presets (`this_month`, `last_month`, …) are cut there. A period that has no Search Console day gives `null` numbers, not 0. Ignored when `from` or `to` is given |
| `from`, `to` | First and last Pacific day (Google's calendar), `YYYY-MM-DD`, kept as given. Default (no `range`): the 28 days up to the newest day Pragnatics has |
| `compare` | `none` (default), `previous` or `year`; only `totals` answers it. A cut month or year compares with the same days of the one before, as in Bing |
| `filter`, `filters` | As in [Stats](#stats) (`filter=country=US,IN`, `filter=!device=mobile`, `filter=page^=/blog`, `filter=group=ID`, or `filters=[…]` JSON). Fields: `page` (all tests), `group` (a page group, `is` and not: [Page groups](#page-groups)), `country` and `device` (`is` and not). Countries take two-letter codes (`US`) or Google's (`usa`); devices `desktop`, `mobile`, `tablet`, any case. One dimension at a time: Google's stored rows have no page by country, page by device or country by device (`page` and `group` are both pages, so they go together). `totals` takes any one dimension, `pages`, `queries` and `over-time` (`step=day`) `page` and `group`, `countries` only `country`, `devices` only `device`; other answers none |
| `search` | `pages`, `countries`, `devices`, `appearance`, `branded`: keep values containing this (any case; countries also match their English name) |
| `limit`, `offset` | Rows for lists, default 50, up to 1000 |

| Route | Extra parameters | Answer |
| --- | --- | --- |
| `GET totals` | `compare`, filters | `totals` (clicks, impressions, `ctr` 0 to 1, `position` rounded to 0.1), `days` (one per Pacific day from the range's first day with data to its last, days without a row as 0 with `position: null`, `fresh: true` while Google is still processing the day), with `compare` also `previous` and `previousDays`. No filter: the site totals (hidden queries included) and `hidden`, the part missing from query rows. A filter: that field's rows; a page filter adds `atLeast` (true when Google's row limit cut page rows on a day in the range). `meta.filterFields` says what each filter field takes and which fields it can't go with (below) |
| `GET over-time` | `step` (`day` or `hour`), page and group filters (`day` only) | Per Pacific day, or per hour (Google gives about the last 10 days; Pragnatics keeps them). With a filter, the matching pages' rows per day; hourly numbers take no filters |
| `GET queries` | page and group filters | Search queries with clicks, impressions, CTR, position and days, plus the range `totals` and `hidden`. With a filter: the matching pages' query and page pairs, `totals` from the matching pages' rows, `hidden` and `unknown` null, and `inQueries` ([Page groups](#page-groups)) |
| `GET query` | `query` (required) | One query: totals, days, and the pages it led to |
| `GET pages` | `search`, `sort` (`page`, `clicks` default, `impressions`, `ctr`, `position`; `value` means `page`), `dir`, page filters | Pages by Pragnatics page key: `page` (its URL with the most impressions), `urls` (up to 5 of Google's URLs), clicks, impressions, CTR, position, `days`, `atLeast`, and `visits` and `pageviews` from the primary analytics connector (null when it has none or its counting copy is not ready). `total` and `atLeastTotal` count every matching page; `more` says another page of rows follows |
| `GET page` | `page` (required): the URL or Pragnatics' page key | One page: totals with visits, days, and its queries |
| `GET countries`, `GET devices`, `GET appearance`, `GET branded` | `search`; own-field filters for countries and devices | Clicks, impressions, CTR and position per value, most clicks first, with `value` (what a filter takes: a country's two-letter code, `ZZ` for Google's unknown region; the device as Google names it), `total` and `more`. Countries also keep Google's code (`country: "usa"`). Countries and devices add up to the site totals |
| `GET sitemaps` | | Sitemaps now, then removed ones, with URL counts and totals (below), and changes in the range |
| `GET inspection` | `page`, `status`, `group`, `sort`, `dir` (all optional) | Google's newest answer per inspected URL (below), or with `page` one page's history |
| `GET inspection/summary` | | Inspected URLs counted by plain status and by attention group (below) |

Every Search Console answer has `meta`: the connector and property, the search type and `types` (the types with data), `from` and `to`, `preset`, `range` and (with `compare`) `previous` (`start`, `end` the day after the last, `noData`, `days` with data, and on `previous` `partial: true` when that differs from the range's, so clicks and impressions are not compared; a fresh day with no impressions yet counts as not there), `firstDay`, `newestDay`, `newestFinalDay`, `freshDays` (in the range; Google is still processing them), `rowCapDays` (Google's 50,000-row limit was reached), `filters` (as used, values as Google stores them: `usa`, `MOBILE`), `copy` (whether the first copy of 16 months is done), the last sync and its error, `notes` (for scripts and AI apps; some name fields of the answer) and `pageNotes` (the same facts in plain words for people, safe to show as they are: where the range ends, fresh days, days before Google's first day, Pacific dates, position).

**The Crawl tab** (`inspection/summary`, `inspection`, `sitemaps`). The Search Console API has no crawl stats and no page indexing report, so these come from URL inspection of the pages Pragnatics checks weekly and from Google's sitemaps. They are not ranges: each is Google's newest answer, and `range`, `from` and `to` change only `meta` and `changes`.

- **Plain statuses.** Each URL's newest answer gets `status`: `indexed` (verdict `PASS`, or a coverage state starting "Indexed" or "Submitted and indexed"), `redirect` ("Page with redirect"), `not_indexed` (any other coverage state: crawled or discovered but not indexed, noindex, 404, duplicates, blocked, redirect errors; `coverageState` says which), `unknown` ("URL is unknown to Google") or `other` (Google gave no state). `gscIndexStatus` in `packages/stats/src/gsc.ts`.
- **Attention groups** (a URL can be in several): `not_indexed` (status `not_indexed`), `unknown` (status `unknown`), `canonical` (Google's canonical and the declared one are both given and differ) and `fetch` (a page fetch state other than `SUCCESSFUL`, or robots.txt `DISALLOWED`; never fetched is not a fetch problem). `gscAttention`.
- URL inspection is per URL as Google lists it: `http://`, `www` and trailing slash forms are separate URLs, so one page key can have several rows (our test site: `/` as `https://example.com/`, `https://www.example.com/` and `http://example.com/`).

**`GET inspection/summary`**, for the Index status and Pages needing attention cards: `asOf` (the newest day Google's answer changed for any URL), `lastCheckAt` (when the latest weekly check finished: answers that did not change keep their older `day`), `total` (inspected URLs), `statuses` (`[{status, label, count, share, reasons: [{coverageState, count}]}]`, every status in the order above, with 0 counts) and `attention` (`[{group, label, count}]`). Our test site on 1 December 2026: 12 URLs; 1 indexed, 2 redirects, 1 not indexed ("Crawled - currently not indexed"), 8 unknown to Google; attention 1, 8, 0, 0.

**`GET inspection`** without `page`: Google's newest answer per URL, each with the columns Google gives (`verdict`, `coverageState`, `indexingState`, `robotsTxtState`, `pageFetchState`, `lastCrawlAt`, `googleCanonical`, `userCanonical`, `crawledAs`, `referringUrls`, `sitemaps`), `day`, and `status`, `attention` and `daysSinceCrawl` (whole days since `lastCrawlAt`, null when never crawled). `status` and `group` keep the URLs with that plain status or in that attention group (the list behind a card's count). `sort`: `status` (default: not indexed, unknown, other, redirect, then indexed), `page`, or `last_crawl` (the Last crawled card: oldest first, never crawled first; `dir=desc` turns it round). With `asOf`, `lastCheckAt`, `total` and `more`; `limit` and `offset` as usual.

**`GET sitemaps`**: `sitemaps` lists the sitemaps Google lists now (by path), then the removed ones (`gone: true`, `goneOn`, other fields their last known values). Each row: `path`, `day`, `type`, `isIndex`, `isPending`, `lastSubmitted`, `lastDownloaded`, `warnings`, `errors`, `contents` (submitted URLs per content type) and `urls` (all types together, as of Google's last read). `totals`: `{sitemaps, urls, indexUrls, errors, warnings, pending, removed}`; `urls` leaves index sitemaps out. Our test site: 10 sitemaps, 5,988 URLs, no errors, warnings or pending. Google's "indexed" count is always 0, so it is not kept.

**Filters a page can offer.** `meta.filterFields` (on `totals`) is `{page, country, device}`, each `{label, ops, off, notWith}`: `off` is why the field can't be used for this search type at all (no device for Discover and Google News), else null; `notWith[F]` is the reason to show when field `F` is already filtered ("Not with Page: Search Console's stored data has no page by country."). The same rule is `gscFieldState(field, active, type)` in `packages/stats/src/gsc.ts`. A request that breaks it answers `400 {"error": "Page and Country can't be filtered together: Search Console's stored data has no page by country.", "code": "filter_unavailable"}` (also for `pages` with a country filter: "Pages can't be filtered by Country: …"). Other filter mistakes (an unknown country, a test a field doesn't take) answer a plain 400.

## Ad revenue

All under `/api/projects/PROJECT_ID/ads/`, for a project with one or more ad connectors (Google AdSense, Mediavine, Ezoic, Raptive, Google Ad Manager, MGID, Sovrn, Freestar). Read access. Answers come only from Pragnatics' copy. A project without an ad connector answers 404.

| Parameter | Meaning |
| --- | --- |
| `connector` | One ad connector (ID or name). Default: every ad connector of the project |
| `range` | A preset; rolling presets end at the newest day any of the connectors has, calendar presets are cut there. Ignored when `from` or `to` is given |
| `from`, `to` | First and last day (the networks' own days), `YYYY-MM-DD`. Default: the 28 days up to the newest day |
| `compare` | `none` (default), `previous` or `year`; only `totals` |
| `filter`, `filters` | Only `group` (`filter=group=ID`, or `filter=!group=ID`), on `totals`, `over-time` and `pages`: the networks' page rows of the group's pages instead of their site totals ([Page groups](#page-groups)). Another field answers 400 `Ad answers can be filtered only by group, not by page`; `page` answers 400 with a filter |
| `limit`, `offset` | Rows for `pages`, default 50, up to 1000 |

| Route | Extra parameters | Answer |
| --- | --- | --- |
| `GET totals` | `compare` | `currency` (null when the connectors use different ones), `totals` (all connectors added up, null in mixed currencies), `days` (one per day, `fresh: true` for days the network may still change), with `compare` `previous` and `previousDays`, and `connectors: [{id, name, type, currency, totals, previous, days}]` |
| `GET over-time` | | `days` (combined) and `connectors[].days` |
| `GET pages` | `search`, `sort` (`revenue` default, `rpm`, `impressions`, `networkPageviews`, `page`), `dir` | Pages by Pragnatics page key: `page`, `pageKey`, `urls` (up to 5 of the network's), the numbers, `days`, `atLeast` (a day in the range hit the page limit and the page has no row that day); `total`, `more`. Connectors in different currencies answer `400 {"code": "currency_mixed"}`: name one |
| `GET page` | `page` (required: page key or the network's address) | One page: `totals`, `days`, and `connectors[].totals` |

Numbers in every answer: `revenue` (exact decimal text in `currency`, never converted; null when the network gave none), `impressions`, `clicks`, `networkPageviews` (null when the network lacks one), `rpm` (revenue per 1,000 network pageviews), `pageviews` (the project's primary analytics connector, same pages and days) and `pragnaticsRpm` (revenue per 1,000 of those; null without a primary, while its counting copy is not ready, or when the range starts before the primary's first day of data: the revenue of earlier days would be divided by no pageviews; a compared period that starts before that day has them null too, so they are not compared). `meta`: `connectors` (each with `network`, `site`, `currency`, `timeZone` (null when the network does not say), `firstDay`, `newestDay`, `firstCopyDone`, `lastSyncAt`, `lastError`), `currency`, `from`, `to`, `preset`, `range`, `previous`, `firstDay`, `newestDay`, `freshDays`, `cappedDays`, `pageviewsTimeZone` (where the site's pageviews are cut for Pragnatics RPM), `primary`, `copy` (`firstCopyDone`, `copying`), `pragnaticsRpm` (`{"available": false, "reason": "no_primary"}`, `"copying"` when the primary's counting copy is not ready, `"incomplete_hours"` when export hours are missing (site pageviews and Pragnatics RPM are null for the affected days and period, including a previous period independently), `"not_covered"` when the range starts before its first day of data (`days[]` keep theirs from that day on), or `{"available": true, "reason": null}`), `notes` and `pageNotes` (plain words for people, on their own: they also say when there is no primary, when the site's pageview copy is not ready, and which days hit the page limit). `range` and `previous` have `days` (days with data); `previous.partial: true` when the compared period has data for a different number of days, and its revenue is then not compared. With a group filter, and in `page`, `totals.atLeast: true` (also per connector in `page`) when a network left pages out of its page list on a day in the range, so the real numbers may be higher.

**Sign in with Google (AdSense)**, for the setup screen. Needs `PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID` and `PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET` on the server, and `PRAGNATICS_PUBLIC_URL/api/oauth/google/callback` as the OAuth client's redirect URI.

1. `POST /api/projects/ID/ads/adsense/oauth/start` with `{"returnTo": "/a/path"}` (optional, a path on Pragnatics; write access) answers `201 {"flowId", "url", "redirectUri", "expiresInMinutes": 15}`. Send the browser to `url` (Google's consent, offline access, PKCE).
2. Google sends the browser to `GET /api/oauth/google/callback`. Pragnatics checks the state, that the same person is signed in and may still change the project, and exchanges the code with the PKCE verifier, then redirects (302) to `returnTo?adsenseFlow=FLOW_ID` (`&adsenseError=1` when it failed).
3. `GET /api/projects/ID/ads/adsense/oauth/FLOW_ID` (write access) answers `{"flowId", "status": "waiting" | "signed_in" | "failed", "error", "sites": [{"id", "name", "domain", "timeZone", "wholeAccount"}]}`.
4. `POST /api/projects/ID/connectors` with `{"type": "adsense", "flow": FLOW_ID, "site": ID}` adds it (or `PUT …/connectors/CONNECTOR/key` with `{"flow": FLOW_ID}` replaces the key). The sign-in is removed once used, and after 15 minutes.

## Page report

One page of a website project, from one search box: what every source already stores about it, and a live check of the page. Read access (any member of the project; others get `404`). Code: `packages/stats/src/page-report.ts`, `packages/site-reader/src/page-check.ts`, `apps/api/src/page-check.ts`.

**Page keys.** Every route takes a page as a full address (`https://www.example.com/Blog/Post/?utm_source=x`), an address without its scheme (`example.com/blog/post`) or a path (`/blog/post`, `blog/post`). The page key is built with the project's page rules (those of its primary analytics connector: `buildPageKey` with its hostnames, `www.`, letter case, trailing slashes, `index.html` and the query allowlist), the same key every source stores, so `http://www.example.com/Blog/Post/` and `/blog/post` are one page. Text before the first `/` reads as a hostname when it looks like one (`example.com/x`; `index.html/x` and `about.php` are paths). A hostname that isn't one of the project's gives `onSite: false`.

### Suggestions

`GET /api/projects/PROJECT_ID/page-report/suggest?q=TEXT&limit=8` answers `{"pages": [{"pageKey", "url", "views"}]}`: the project's most viewed pages in the last 30 days whose page key holds `q` (any case, in every spelling a key may hold it), from `stats/top by=page search=` of the primary analytics connector (any connector type), then pages the site reader knows (sitemaps, redirects) that hold it, even without views. A pasted address is searched as its page key. Empty `q`: the most viewed pages. `limit`: default 8, at most 25. `views` is the page's pageviews in the last 30 days (0 for a known page without any), or null when the project has no analytics answer (no connector, or its counting copy is not ready). `url`: the address the site reader read, else the key on the project's first hostname (null without hostnames).

### The report

`GET /api/projects/PROJECT_ID/page-report?url=URL_OR_PATH` (`url` required, at most 2,000 characters) answers:

```json
{
  "input": "example.com/blog/post", "pageKey": "/blog/post", "url": "https://example.com/blog/post",
  "onSite": true, "noDomains": false,
  "groups": [{"id": "…", "name": "Blog"}],
  "sources": {"analytics": true, "gsc": true, "bing": true, "ads": false, "siteReader": true},
  "siteReader": {"inSitemap": true, "sitemaps": ["https://example.com/sitemap.xml"], "lastReadAt": "2026-12-01T08:00:00.000Z",
    "status": 200, "redirectTo": null, "redirectsHere": ["/blog/old-post"], "breadcrumbs": ["Home", "Blog"], "readFailures": 0},
  "google": {"indexed": true, "verdict": "PASS", "coverage": "Submitted and indexed", "lastCrawl": "2026-11-26T05:00:00.000Z",
    "googleCanonical": "https://example.com/blog/post", "userCanonical": "https://example.com/blog/post",
    "robots": "ALLOWED", "inspectedAt": "2026-11-27"},
  "bing": {"indexed": true, "status": "in_results", "lastCrawl": "2026-11-19T00:00:00.000Z", "crawlErrors": 0,
    "discoveredAt": "2026-10-01T00:00:00.000Z"},
  "backlinks": {"source": "bing", "total": 3, "siteCount": 2, "sites": [{"domain": "news.example.net", "links": 2}, {"domain": "blog.example.org", "links": 1}]}
}
```

- `url`: the address given (no `#fragment` or user info); for a path, the address the site reader read, else the path on the project's first hostname.
- `onSite: false`, with a plain `reason`, when the hostname isn't one of the project's: `pageKey` is null, `groups` empty and every section null. Without hostnames every hostname is the project's, and `noDomains: true` says so: the address is read by its path alone, and the live check (`POST …/page-report/check`) refuses every page until the project has domains.
- `sources`: which sources the project has (website analytics, Search Console, Bing, an ad network, the site reader: it has run or listed a page). A section is **null when its source isn't connected**.
- `groups`: the page groups the page is in: listed (`page_group_pages`) or matched by an include rule, and matched by no exclude rule (`groupTakes`, the test every group answer uses). By name.
- `siteReader`: `site_pages` for the key (`inSitemap`, the sitemap files that list it, `lastReadAt` and `status` of the last read of the page itself, `redirectTo`, `breadcrumbs`, `readFailures`: the last reads in a row that failed, such as the site being down or too slow, with `status` then kept from the last read that worked), and `redirectsHere`: up to 20 page keys the reader saw redirect to it. All empty or null when the reader doesn't know the page.
- `google`: Search Console's URL inspection (read weekly for the pages with the most impressions), Google's newest answer for the page key in any of the project's Search Console connectors: the URL asked first, else the best of its URLs (indexed, redirect, not indexed, unknown, other). `indexed`: true for an indexed status, false for not indexed, unknown to Google or a redirect, null when Google gave no state. `coverage` is Google's coverage state, `robots` its robots.txt state, `inspectedAt` the UTC day Pragnatics first saw this answer (a row is kept only when it changes). All null when the page wasn't inspected.
- `bing`: Bing gives no per-page index status. `indexed` is true when the page had Bing search impressions in the last 12 weeks (in Bing's weekly top 100, `bing_pages`, or in the page's search terms, `bing_page_terms`, the same weeks `bing/page` counts), else null. `status`: `in_results` (that), `crawled` (Bing's page info has a last crawl), `discovered` (page info without a crawl) or null (Pragnatics has no Bing data for this page yet). `lastCrawl` and `discoveredAt` come from Bing's page info (read weekly for the top pages); `crawlErrors` counts Bing's current crawl issues whose URL is this page key.
- `backlinks`: **Bing stores backlinks per page** (`bing_backlinks`: target page, linking URL, anchor text; read weekly with `GetLinkCounts`, then `GetUrlLinks` for the most linked pages). The answer counts the links Bing lists now to this page key, by linking site (`domain` without `www.`, the top 20). `total` counts every link and `siteCount` every distinct linking site, also those past the 20 listed. `{"unavailable": "…"}` when Bing's API has given no backlinks for the whole site (for many sites it gives none). A page outside the most linked pages has `total: 0`.

Numbers per page come from the routes above, filtered to the page key (send the page as a JSON filter, `filters=[{"field":"page","op":"is","values":["/blog/post"]}]`, since `filter=page=` splits values on commas):

| What | Route |
| --- | --- |
| Visitors, visits, pageviews, bounce rate, visit time | `GET stats/overview?range=…&filters=[{"field":"page","op":"is","values":[KEY]}]` |
| Chart | `GET stats/over-time?range=…&step=day&filters=…` (as above) |
| Sources, countries, devices, entry and exit numbers for the page | `GET stats/detail?item=page=KEY&range=…&limit=10` (`item` is read like a filter, so a key with a comma can't be asked this way: use `stats/top?by=…&filters=…` as above) |
| Google clicks, impressions, CTR, position, its days and search queries | `GET gsc/page?page=KEY&range=…&limit=50` (`gsc/over-time` takes `filters=` page too) |
| Bing clicks, impressions, position per week, search terms, page info, backlinks | `GET bing/page?page=KEY&range=…&limit=50`; `GET bing/backlinks?page=KEY` for every link with anchor text |
| Ad revenue, RPM and Pragnatics RPM, per day and per network | `GET ads/page?page=KEY&range=…` |
| Google's inspection history of the page | `GET gsc/inspection?page=KEY` |

### The live check

`POST /api/projects/PROJECT_ID/page-report/check` with `{"url": "https://example.com/blog/post"}` (or a path, or the address without `https://`; any member) opens the page from the server and reads it. Only on the project's hostnames (`www.` or not), else `400`. The same safe reader and limits as the tag check: never a private address, at most 5 redirects, 2 MB, 10 seconds per request and 20 seconds in all; one answer per project and page every 10 seconds (inside that window the last answer comes back with `"cached": true`, without opening the page), one check running per project and at most 6 on the server, else `429`. Kept in memory only; the page's body is never logged or kept. Answers:

```json
{
  "checkedAt": "2026-12-07T12:00:00.000Z", "cached": false,
  "url": "https://example.com/start", "finalUrl": "https://example.com/blog/post",
  "chain": [{"url": "https://example.com/start", "status": 301}, {"url": "https://example.com/blog/post", "status": 200}],
  "status": 200, "responseMs": 184, "bytes": 48213, "contentType": "text/html; charset=utf-8",
  "canonical": "https://example.com/blog/post", "robotsMeta": "index, follow", "xRobotsTag": null, "lang": "en",
  "title": "A post", "description": "What the post is about.", "h1": ["A post"],
  "schemaTypes": ["BlogPosting", "Person", "BreadcrumbList"],
  "og": {"title": "A post", "description": "What the post is about.", "image": "https://example.com/cover.png"}
}
```

- `chain`: every answer in order, redirects included, the last one too. `status` is the last answer's (null when nothing answered); a page over 2 MB fails before its answer is kept, so `status` is null there too.
- `responseMs`: from the first request until the whole page was read, redirects included. `bytes`: the page once unpacked (UTF-8).
- `error` (only when something went wrong), in plain words: no answer, too many redirects, over 2 MB, out of time, a certificate problem, a private address, not a web page (other fields from the HTML are then null or empty). An error page (404, 500) is read like any page.
- From the HTML, read in one pass (no DOM; safe on broken or hostile pages): the first `<title>` (not an SVG's), `<meta name="description">`, `<link rel="canonical">` and `og:image` as full addresses (after `<base href>`), every `<meta name="robots">` joined, `<html lang>`, up to 10 `<h1>` texts, and `schemaTypes`: JSON-LD `@type` values (in `@graph`, arrays and nested items, `https://schema.org/` left off) and microdata `itemtype`. Tags in comments, scripts, styles and `<template>` don't count. Entities are decoded, spaces folded, text cut short (title 300 characters, description and Open Graph 500, each H1 300). `xRobotsTag`: the `X-Robots-Tag` header.
- The check doesn't store what it read (the site reader's `site_pages` has no title or description yet).

The MCP's `page_report` tool answers the report and the page's numbers in one call (see MCP).

## Cards

The cards the page group page (`/p/SLUG/groups/ID`), the Page report and the website's section pages (Traffic, Search, Indexing, Revenue) share, one answer shape for all: send `group` (a group's ID or exact name), `page` (a page key, a path or a full address, read as in the [Page report](#page-report); an address on another site is a `400`) or `site=1` (the whole website), only one of them (two of them, a `site` other than `1`, or none is a `400`). Read access. Code: `packages/stats/src/cards.ts`; the response types are exported from `@pragnatics/stats` (`Glance`, `CardValue`, `MoneyValue`, `SearchClicks`, `PageLinks`, `GroupLinks`, `SiteLinks`, `GroupBacklinks`, `SiteBacklinks`, `GroupCards`, `GroupCard`, `LinksCoverage`).

**One number, one source.** Every number is a `CardValue`:

```json
{"value": 1840, "previous": 1500, "change": 22.7,
 "sources": [{"connectorId": "…", "type": "umami", "name": "Example Umami"}], "label": "Umami",
 "days": {"from": "2026-11-08", "to": "2026-12-07"}, "previousDays": {"from": "2026-10-09", "to": "2026-11-07"}}
```

- `value` and `previous` always come from the same `sources`; two website analytics sources are never added (they count the same people). `label` is what to show under the tile: the service (`Umami`, `GA4`, `Pragnatics tag`), `Google`, `Bing`, `Google + Bing`, the ad network (`Mediavine`), or `N networks`.
- `change`: % change, one decimal (for `position`: places, lower is better), null whenever the two periods can't be compared: not asked, no earlier data, a period only partly covered, numbers not in yet, or either side not exact.
- `atLeast: true` marks a lower bound (with `atMost` for visitors when known; `previousAtLeast` for the compared number), with a short `note` saying why. A lower bound never gets a `change`.
- `value: null` is unknown, never 0, with one plain `reason` sentence ("Connect Google Search Console or Bing to see search clicks.", "No visits in this range.").
- `days`: the first and last day the number covers, each source's own days (search and ad presets end at the source's newest day, as on their own routes); null for an added number whose sources cover different days (`parts` says each one's).

**`GET /api/projects/ID/cards/glance?group=Blog&range=last_30_days&compare=previous`** (or `page=/blog/post`; `range` or `from` and `to`, `compare` as for stats; `source=connector:ID`, an ID or an exact name: the website analytics connector the four analytics numbers come from, default the primary; one that isn't a website analytics connector of the project is a `404`) answers:

```json
{
  "scope": {"group": {"id": "…", "name": "Blog"}},
  "primary": {"connectorId": "…", "type": "ga4", "name": "Example GA4"},
  "source": {"connectorId": "…", "type": "ga4", "name": "Example GA4"},
  "metrics": {
    "visitors": {"value": 1840, "label": "GA4", "…": "…"},
    "pageviews": {"value": 5120, "label": "GA4", "…": "…"},
    "bounceRate": {"value": null, "label": null, "reason": "GA4 gives no bounce rate here.", "…": "…"},
    "avgVisitDuration": {"value": null, "label": null, "reason": "GA4 gives no visit duration here.", "…": "…"},
    "searchClicks": {"value": 932, "label": "Google + Bing", "note": "Google's days and Bing's whole weeks, added.",
      "parts": [{"source": "google", "value": 880, "previous": 700, "days": {"from": "…", "to": "…"}},
                {"source": "bing", "value": 52, "previous": 40, "days": {"from": "…", "to": "…"}}], "…": "…"},
    "position": {"value": 8.4, "label": "Google", "…": "…"},
    "revenue": {"value": "412.30", "currency": "USD", "label": "Mediavine", "…": "…"},
    "rpm": {"value": "80.53", "currency": "USD", "label": "Mediavine", "…": "…"}
  },
  "notes": []
}
```

- `visitors`, `pageviews`, `bounceRate`, `avgVisitDuration` (seconds): from one website analytics connector, `source` (named in the answer's `source`; default the project's primary, else its oldest analytics connector), with `stats/overview` and the group or page as a filter, and **only from it**: never another tool's number in its place. A number it can't give in this scope is null with the reason (GA4's page rows have no bounce rate or visit duration: "GA4 gives no visit duration here."; its counting copy is being built, numbers not in yet: that reason; no visits over the range: "No visits in this range."). A source whose data starts inside the range (a tag added yesterday, on "Last 30 days") gives its own numbers with `days` from its first day of data, no note; its compared period has no data, so there is no `change` (never "vs 0"). GA4 visitors that can't be exact stay GA4's, as `atLeast` with `atMost`. To inspect another website analytics connector, pass `source` (or switch sources in the dashboard).
- `searchClicks`: Google's clicks (`gsc/totals` with the filter, every Search Console connector) plus Bing's (a group: `bing/totals` with the group filter, Bing's weekly top 100 rows; a page: `bing/page`, its weeks outside the top 100 summed from its search terms), added, each engine's own part in `parts`. Bing counts whole Friday-to-Thursday weeks, so the two cover slightly different days (`days` is null then, the `note` says so). An engine whose number isn't known (a group none of whose pages is in Bing's weekly top 100; a range without a whole Bing week; Google without data for the days) is never counted as 0: its part is in `parts` with `value: null` and a `reason`, the sum is the other engine's alone and labelled with it (`Google`), and the `note` says why ("None of these pages was in Bing's top 100 pages in these weeks, so Bing's clicks for them aren't known. These are Google's clicks only."). The same for the compared period: an engine with numbers now but none known earlier gives no `previous` (its whole count would show as growth). Either engine's "at least" numbers (Google: its row limit cut the page rows on a day; Bing: pages outside its top 100) make the sum `atLeast` (the compared side: `previousAtLeast`), with a `note` naming the engine, and no `change`.
- `position`: Google's average position, else Bing's (only when Google has none here, with a note). Never a mix of the two.
- `revenue` (exact decimal text) and `rpm` (revenue per 1,000 of the primary connector's pageviews, Pragnatics RPM: close, not exact, said in its `note`), in `currency`: every ad network added, only in one currency ("Revenue comes in more than one currency, so it isn't added up." otherwise). A group: `ads/totals` with the group filter, with the compared period; a page: `ads/page`, without one (`previous` null). `atLeast` when a network left pages out of its page rows on a day. `label` and `sources` name every network whose revenue is in `value`. `previous` is given only when it comes from exactly those networks, in the same currency (else null, with a `note`: "Different ad networks had revenue in the earlier period, so it isn't compared."). Revenue and RPM get no `change` when the networks have data for a different number of days in the two periods ("Revenue isn't compared: the ad networks have data for 3 days of this range and 1 of the earlier one.") or either side is `atLeast`. Networks with revenue in different currencies (or one network's currency changed in the range): `value` null with that currency `reason`, never "no revenue".
- `notes`: plain notes from the analytics sources asked (numbers not in yet), each once.
- `compare=connector:ID` (another website analytics connector, by ID; any other is `404`): each analytics number (`visitors`, `pageviews`, `bounceRate`, `avgVisitDuration`) keeps its source, as above, and `previous` is **the same number counted by that tool over the number's own `days`** (`previousDays` the same days; a tool that keeps every pageview is counted over exactly the instants of the number's own answer, as on `overview`), with `previousSource` (`{connectorId, type, name}`) and `previousLabel` ("Umami") naming the tool, and `change` the % between the two tools (null with `atLeast` on either side). `previous` is null, as on `overview`, when the tool counts other hours than the number's own answer, when either tool counted that number over other instants or gave no one exact number of it (`meta.otherWindow`, `countedAt`, visitors "at least": no `previousAtLeast`), or when either tool lacks part of those days (a number covering fewer days than the range, its source starting inside it, is not compared either), and absent (no `previousLabel`) for a number that already comes from that tool. Search clicks, position, revenue and RPM aren't compared. `all_time` is compared too (it has no earlier days, but the tool has the same days).
- No filters: `glance` always answers the whole group or page. With filters on (a country, a channel), the app shows the source's own filtered numbers (`stats/overview` with the filters) instead of these tiles.

**The whole website: `GET /api/projects/ID/cards/glance?site=1&range=last_30_days&compare=previous`** answers the same shape with `"scope": {"site": true}`: the same eight numbers, the same `source` rule, labels, `atLeast`/`reason`/`note` rules, each source asked with no filter, so every number is that source's own site number, as its own page shows it:

- `visitors`, `pageviews`, `bounceRate`, `avgVisitDuration`: `stats/overview` of the source (no filter), and only of it (numbers not in yet, such as GA4's today: null with that reason, never another tool's). GA4 visitors over several days stay GA4's range (`atLeast` with `atMost`), as on its overview.
- `searchClicks`: Google's site clicks (`gsc/totals`, no filter: exact, hidden queries included) plus Bing's site clicks (`bing/totals`, no filter: Bing's daily site numbers, exact, not its weekly top 100), each part with its own `days`. Never `atLeast`, and no note about Bing's weeks (both count days). An engine without numbers for the days is left out with its `reason` ("Bing has no numbers for these days."), as for a group. `position`: Google's site position, else Bing's (from its weekly top pages; null without a whole Bing week). With no impressions: "The site had no search impressions in this range."
- `revenue` and `rpm`: `ads/totals` with no filter (the ads page's totals: every network, one currency), with the compared period and the same compare rules as a group. With no revenue: "No ad revenue in this range."

**`GET /api/projects/ID/cards/links?page=/blog/post`** — internal links, from the site reader's own reads (`site_links`):

```json
{"scope": {"page": "/blog/post"},
 "coverage": {"state": "reading", "pages": 1200, "read": 480, "leftOut": 0, "note": "Still reading your site (480 of 1,200 pages so far), so some internal links may be missing."},
 "linkingPages": 14, "top": [{"pageKey": "/", "url": "https://example.com/"}], "linksOut": 31}
```

- `linkingPages`: distinct pages of the site that link to this page, counting only pages that answered 2xx when last read; null (with `top` empty and `linksOut` null) while no page has been read for links. `top`: up to 20 of them, the site's most linked-to pages first. `linksOut`: pages this page links to (null when it hasn't been read for links).
- `coverage` (every links answer): how much of the site the reader has read for links. `pages` are the pages in its sitemaps, `read` those whose links are saved, `leftOut` the read pages with links the reader found but couldn't keep (a page key over 1,000 bytes, or more than 5,000 internal links on one page). `state`: `off` (the reader can't read the site: not a website project ("Internal links are only for websites."), no domain in the page rules ("Pragnatics can't read this site's pages because the project has no domain set, so internal links aren't known."), or a finished sitemap read found no pages ("Pragnatics found no pages in this site's sitemap, so it can't read them for internal links.")), `reading` (also before the first read) (the first full pass isn't done; show the `note` with the numbers), `partial` (every page read, but `leftOut` pages' links couldn't all be kept, so some links are missing: "On 3 pages Pragnatics couldn't keep every link (a very long address, or more than 5,000 links on one page), so some internal links are missing.") or `done` (`note` null).

**`GET /api/projects/ID/cards/links?group=Blog`** answers `{"scope": {"group": {"id", "name"}}, "coverage", "pages", "withLinksIn", "orphans": {"count", "pages": [{"pageKey", "url"}]}, "linksWithin", "linksToSite"}`: `pages` counts the group's pages in a sitemap that answered 2xx when read or aren't read yet (matched as every group answer matches); `withLinksIn` of them have a link from at least one other page of the site; `orphans` are the pages already read that have none (the first 20 by key; a page not read yet is never called one). `linksWithin` and `linksToSite` count the links from the group's pages to other group pages and to the rest of the site. While no page has been read for links (`coverage.read` 0), `withLinksIn`, `orphans`, `linksWithin` and `linksToSite` are null: no page is called an orphan before links are known.

**`GET /api/projects/ID/cards/links?site=1`** answers the same shape as a group with `"scope": {"site": true}`, over every page in the site's sitemaps (that answered 2xx when read, or isn't read yet): `pages`, `withLinksIn`, `orphans` (pages read that no other live page links to), `linksWithin` (links between those pages) and `linksToSite` (links from them to the site's other addresses: pages not in a sitemap, or not answering 2xx). The same null rules while no page is read for links.

**`GET /api/projects/ID/cards/backlinks?group=Blog`** answers `{"scope", "source", "label", "links", "sites", "topSites": [{"domain", "links"}], "topPages": [{"pageKey", "links", "sites"}], "reason"?}`: the links Bing lists now (`bing_backlinks`, each link's newest answer, gone ones left out) to the group's pages, `sites` distinct linking sites (domain without `www.`), the top 20 sites and pages. `source` and `label` name the backlinks' source: Bing today (if an SEO data source is ever added, it comes first and Bing is the fallback, named here). `links` and `sites` are null with a plain `reason` when Bing isn't connected or hasn't given backlinks for the site. A page's backlinks are in the [Page report](#the-report) (`page=` is a `400` here). `backlinks?site=1` answers the same over every page (`"scope": {"site": true}`; no Bing: "Connect Bing to see the sites that link to this site. …"): each link to a page counted once, so when two of Bing's addresses share one page key (such as with and without a trailing slash) `links` can be a little lower than the Bing page's backlinks total, which counts each address.

**`GET /api/projects/ID/cards/indexing?site=1&range=last_30_days&limit=10&offset=0`** — the website's Indexing page: every page in the site's sitemaps (the site reader's `site_pages`, `in_sitemap`) counted as a group's health counts its pages, read from Postgres alone (no counting copy). Only `site=1` (a group or page is a `400`). Answers `{"scope": {"site": true}, "range", "pages": {"total", "sitemapsReadAt", "reason"?}, "google", "bing", "site", "attention", "list"?, "notes"}`:

- `pages.total`: sitemap pages; with none, `reason` says why in one sentence (no domain set, no pages found in the sitemaps, or not read yet).
- `google` (null without Search Console): sitemap pages by Google's newest URL inspection answer per page key (every Search Console connector, the best of a key's URLs): `indexed`, `notIndexed`, `notInspected`, `inspected` (indexed + notIndexed), `byStatus`, `asOf`. Pragnatics inspects some pages each week, so most pages of a big site are `notInspected`.
- `bing` (null without Bing): `inResults` (in Bing's weekly top pages with impressions in the range's whole Friday weeks, `weeks`), `crawled` (a last crawl date in Bing's page info), `neither`; `inIndex` `{count, day}` is Bing's own count for the whole site on its newest crawl day (each Bing site's newest, added up), not a count of sitemap pages. The range only changes `inResults` and `weeks`. With Bing, `range` is resolved on Bing's search days as `bing/totals` resolves it (every Bing connector; presets end at Bing's newest day, `all_time` starts at its first), and `weeks` are the weeks `bing/totals` counts (with several Bing connectors, up to the newest week every one has read), so `inResults` counts the weeks Bing's own pages count; without Bing, the project's days.
- `site` (null before any sitemap page is read or tried): `ok` (2xx), `redirects` (3xx, or led to another page), `notFound` (404, 410), `errors` (any other answer, or the last read failed: the site was down or too slow, whatever status an earlier read kept), `blocked` (robots.txt), `notRead`. Each page is in exactly one, so they add up to `pages.total`; a group's health (`site`) counts its pages the same way.
- `attention`: sitemap pages with a problem, `total`, `byProblem`, and `pages` `[{pageKey, url, problems, status, failedRead, google}]` worst first (`error`, `not_found`, `blocked`, `not_indexed`, `unknown` (to Google), `redirect`), then by page key; `limit` (default 10, up to 100) and `offset` page them, `more` says whether more follow. `status` is the site reader's last status (`-1` blocked, null not read), `failedRead` whether its last read failed, `google` Google's status (`byStatus` key) or null.
- `list` (only with `part=`): the pages one bar counts, `{part, total, pages, more}`, `pages` as in `attention` (worst problem first, then pages without one, by page key), paged by the same `limit` and `offset`; `total` is the bar's count. `part` is one of `site.ok`, `site.redirects`, `site.not_found`, `site.errors`, `site.blocked`, `site.not_read`, `google.indexed`, `google.redirect`, `google.not_indexed`, `google.unknown`, `google.other` (each a `byStatus` key), `google.not_inspected`, `bing.in_results`, `bing.crawled` (crawled and not in results, so the three Bing parts add up to `pages.total`), `bing.neither`; another is a `400`. Without the part's source (no Search Console, no Bing, nothing read yet) the list is empty. `attention` is answered as without `part`.

**`GET /api/projects/ID/cards/groups?range=last_30_days&compare=previous&limit=24&offset=0`** (`source=connector:ID` as for `glance`) — the groups list's cards, groups by name, paged:

```json
{"groups": [{"id": "…", "name": "Blog", "pages": 431,
   "visitors": {"value": 1840, "previous": 1500, "change": 22.7, "label": "Umami", "…": "…"},
   "series": [{"time": "2026-11-08", "visitors": 61, "pageviews": 170}],
   "searchClicks": {"value": 932, "label": "Google + Bing", "…": "…"},
   "revenue": {"value": "412.30", "currency": "USD", "label": "Mediavine", "…": "…"}}],
 "more": false, "total": 1, "source": {"connectorId": "…", "type": "umami", "name": "Example Umami"}, "step": "day", "notes": []}
```

- `visitors`: from one source for the whole list (`source`), exactly as `glance` takes it (the asked `source`, else the primary), and only from it: when its numbers for the range aren't there (not in yet, such as GA4's today, never 0 then; its counting copy is being built) every group's visitors are null with the reason and `source` is null; a source that started inside the range has `days` from its first day (so a group's card and its Quick glance tile name the same source and days). Every shown group's visitors and compared visitors come from one counting copy question (`stats/top by=group`); a group without a row has 0, or null while the source's numbers aren't in yet. A group whose visitors are only a range there (GA4's totals days: visitors of several pages don't add up) is asked again on its own, exactly as its group page asks (`stats/overview` with the group filter), so GA4's own answer for the group, stored after the daily and today jobs or asked live, makes it exact whenever the group page is. Its compared visitors come from one more question for just those groups, over the same compared days (4 visitors before and none now is `previous: 4`, `change: -100`); null when that period can't be read. No `change` when the source's data covers only part of the compared period, or while some of its numbers aren't in yet; no `previous` while the compared period's aren't.
- `series`: the group's chart from the same source (`stats/over-time` with the group filter), by `step`: `day` up to 2 months, `week` up to about a year, then `month`. Points not in yet are null. A step still going on (or one GA4 has sent only part of) has `incomplete: true`, as in `over-time`.
- GA4: the whole list waits for GA4 at most 4 seconds from its start (`GROUP_CARDS_GA4_MS`; each group's asks queue for the property one at a time, so 8 large groups not asked ahead took 10 to 50 seconds). Kept answers (asked ahead after each daily and today job) are read whatever the time; an ask not answered by then keeps the card's range ("≥", with the reason "GA4 did not answer in time…") and goes on in the background, kept for the next view.
- GA4's count of a little earlier: a page group's last 90 days, all time (any range of 32 days or more) and its ISO weeks and months are long ranges: when today's data has moved on since, the card's `visitors` is GA4's exact count of up to 2 hours and a half ago, with `countedAt` (ISO) and `counted`, one sentence for the number's tooltip ("Counted by GA4 at 14:00.", in the project's time zone). The web shows it in the tooltip only: never a line under the number, nor in the groups list's notes. The compared period ends before those days, so its number is GA4's too. Older than that: asked again, as before.
- `searchClicks`: as in `glance`, null when no search engine (Search Console, Bing) is connected. `revenue`: as in `glance`, null when no ad network is connected. A connected source without a number (Bing's clicks unknown, revenue in more than one currency) keeps `value: null` with its `reason`, never left out. `pages`: the group's page count as `GET …/groups` counts it, null when it can't be counted.
- `limit` (default 24, at most 100) and `offset` page through the groups; `more` says there are more, `total` how many. Each group's series, search and ad numbers (and its own visitors question, when needed) are asked a few groups at a time (4), each group's questions at once, so a page of 24 groups is about 24 small questions per source.

## Sitemaps, Bing and Google side by side

`GET /api/projects/PROJECT_ID/sitemaps` (read access) puts every sitemap Bing or Google lists now next to each other, matched by path (scheme and host left out, so `https://www.site.com/a.xml` and `https://site.com/a.xml` are one row). A project without either connector answers 404.

- `connectors`: `{bing, gsc}`, each `{id, name, site}` or null when the project has no such connector.
- `sitemaps`: `[{path, bing, google}]` by path. A side is null when the project has no connector for that search engine. Otherwise it is `{listed, url, isIndex, …}`: `listed: false` (other fields null) when that engine does not list the sitemap now. Bing adds `urlCount`, `status` and `lastCrawledAt`; Google `urls`, `errors`, `warnings` and `lastDownloaded`. Counts are each engine's own, from its last read, so they can differ (our test site's `blog.xml`: 2,690 at Bing, 2,273 at Google, read on 4 November).
- `totals`: `{bing: {sitemaps, urls}, google: {…}, onlyBing, onlyGoogle}`; `urls` leaves index sitemaps out. A side is null without its connector; `onlyBing` and `onlyGoogle` are null unless the project has both. Our test site: Bing 15 sitemaps and 9,519 URLs, Google 10 and 5,988, 5 only at Bing (`sitemap.xml`, `games`, `moved`, `events`, `puzzles`).

The MCP's `search_console report=sitemaps_both` and `bing report=sitemaps_both` answer the same.

## GitHub

All under `/api/projects/PROJECT_ID/github/`, for a GitHub project. Read access, as for stats. Answers come only from Pragnatics' copy. Each answer has `meta.repos` (each repo's last sync, error, `historyCopied`, `noTrafficAccess` and token warning; `noTrafficAccess: true` means no traffic access for this project: its own token cannot read the repo's traffic, so traffic, referrers and pages are empty for that repo) and `meta.notes`, then the numbers per repo and, where it makes sense, as a project total. Totals add views, clones, stars, forks and downloads, never unique visitors or cloners. A project without GitHub repos answers 404.

| Parameter | Meaning |
| --- | --- |
| `repo` | One repo, as `owner/name` or its connector ID. Default: every repo in the project |
| `from`, `to` | First and last UTC day, `YYYY-MM-DD`. Default: the 90 days up to today |
| `limit`, `offset` | Rows for lists, default 50, up to 1000 |

| Route | Answer |
| --- | --- |
| `GET repos` | Each repo's newest stars, forks, watchers, size, creation date, license, languages, topics, open issues and PRs; totals |
| `GET numbers` | Stars, forks, watchers and size per day from the daily snapshots |
| `GET stars`, `GET forks` | New and total per day (`rebuilt: true` before the first sync), and who starred or forked in the range |
| `GET releases` | Releases with their files and downloads now, and downloads gained per day |
| `GET traffic` | Views and clones per day with uniques per repo; totals add views and clones only |
| `GET referrers` | Each repo's newest top 10 referrers and pages. Never added up |
| `GET commits` | Commits per day and the top authors |
| `GET code-frequency` | Weekly lines added and removed (Sun–Sat UTC weeks starting in the range) and per-repo status (`ok`, `computing`, `unavailable`) |
| `GET issues` | Issues and PRs opened, closed and merged per day, open counts, and the items updated in the range (with `comments` and `reactions`). `state=open` or `closed`, `kind=issue` or `pr` (optional) |
| `GET contributors` | Contributors and commit counts per repo, and added up per person |
| `GET runs` | Actions runs per workflow (successes, failures, average seconds) and per day |
| `GET discussions` | Discussions opened per day and the ones updated in the range |

## Projects, page groups and the site reader

| Route | Body | Does |
| --- | --- | --- |
| `GET /api/projects` | | Projects with ID, name, `slug` (the short name in the app's addresses, `/p/SLUG/...`: made from the name when the project is made, unique, kept on rename), type (`website` or `github`), time zone, hostnames (from the primary connector's page rules) and `connectors`: each connector the project uses, with ID, name, type, status and whether it is the `primary`, and your `role` in it (`admin` for admins, else `manager` or `viewer`). In your own order (`PUT /api/projects/order`): the projects you placed first, then the rest by name, so a new project comes at the end |
| `PUT /api/projects/order` | `{"projects": ["ID", ...]}` | Any role, only signed in (not a key or an app). Your own order of your projects; nobody else's list changes. Listed projects come first, in that order; ones left out follow by name. `[]` goes back to by name. An ID you can't see answers `403` (`You can't see project ID`); an ID listed twice, more than 1000 IDs, or anything but a list of IDs answers `400`. Answers the same as `GET /api/projects`, in the new order. A project you leave drops out of your list, saved order or not |
| `GET /api/projects/ID/connectors` | | The project's connectors (any role), oldest first ([Connectors](#connectors)) |
| `POST /api/projects/ID/connectors/check` | the type and its key, below | Managers and admins. What the key can read, for choosing: nothing is saved |
| `POST /api/projects/ID/connectors` | the type, its key and the choice, below | Managers and admins. Checks the key live again, then makes a new connector or links the one already in Pragnatics. `201` with `connector`, `linked`, `message` and `historyCopy`: a new Umami connector asks for its whole history copy at once (mode `all`, as **Copy history**; the worker starts it within a few minutes), and `historyCopy` is `true` then. Other types copy their history in their first sync; a linked connector is already copied |
| `PATCH /api/projects/ID/connectors/CONNECTOR_ID` | `{"name": "Main site"}` (only the name) | Managers and admins; for a connector other projects use too, manager rights in every one of them, or an admin. Renames it ([Connector names](#connector-names)) |
| `PUT /api/projects/ID/connectors/CONNECTOR_ID/key` | the type's key fields | Managers and admins. Checks the new key live, then replaces this project's key |
| `POST /api/projects/ID/connectors/CONNECTOR_ID/primary` | | Makes a linked website analytics connector the project's primary. Nothing is copied or deleted |
| `GET /api/projects/ID/connectors/CONNECTOR_ID/settings` | | Any role. The connector's settings, with values, defaults and allowed ranges ([Connector settings](#connector-settings)) |
| `PATCH /api/projects/ID/connectors/CONNECTOR_ID/settings` | `{"pageLimit": 500}` | Managers and admins; for a connector other projects use too, manager rights in every one of them, or an admin. Changes settings that can change |
| `GET /api/projects/ID/connectors/CONNECTOR_ID/syncs` | `result`, `from`, `to`, `job`, `trigger`, `before`, `limit` | Any role. Every sync run of the connector, newest first, with what each did ([Sync history](#sync-history)) |
| `GET /api/projects/ID/connectors/CONNECTOR_ID/history-copy` | | Any role. The background history copy and how far the history is copied ([History copy](#history-copy)) |
| `POST /api/projects/ID/connectors/CONNECTOR_ID/history-copy` | `{"mode": "copy"}` (`estimate`, `copy` (default) or `all`) | Managers and admins. Asks the worker to copy the history in the background. `202` |
| `POST /api/projects/ID/connectors/CONNECTOR_ID/history-copy/stop` | | Managers and admins. Stops it (before its next turn) |
| `DELETE /api/projects/ID/connectors/CONNECTOR_ID` | | Removes a connector from the project, with the key the project added. The data stays. The answer's `message` says whether it was the primary, and `primary` names the new one (the oldest remaining analytics connector) or is `null`. A connector no project uses any more is paused |
| `GET /api/projects/ID/groups` | `connector`, `numbers=false` | Any role. Groups with their ID, rules, listed pages by how they got in, and `numbers` (page count and pageviews in the last 30 days) ([Page groups](#page-groups)) |
| `POST /api/projects/ID/groups` | `{"name": "Blog"}` | Makes a group: `{"id", "name"}` |
| `POST /api/projects/ID/groups/preview` | `{"rules": [...], "pages": [...], "group": "…", "unlist": [...], "connector": "…"}` | Any role (read only). Which pages a group would take before it is saved ([Page groups](#page-groups)) |
| `POST /api/projects/ID/groups/sitemaps/reload` | `{"file": "/blog.xml"}` | Managers and admins. Forces an immediate re-read of one sitemap file (within a 15-second cooldown), adding new pages and (when no daily read is in progress) removing dropped pages from groups whose sitemap files all read cleanly ([Page groups](#page-groups)) |
| `PATCH /api/projects/ID/groups/GROUP` | `{"name": "New name"}` | Renames it. The ID stays |
| `DELETE /api/projects/ID/groups/GROUP` | | Deletes it |
| `POST /api/projects/ID/groups/GROUP/rules` | `{"kind": "starts_with", "value": "/blog"}` (for `sitemap`, optional `"refreshHours": 1..720`, default 24) | Adds a rule: `starts_with`, `ends_with`, `contains`, `sitemap` (a sitemap file URL or path on one of the project's domains or an origin already known from robots.txt, Search Console or Bing, with optional per-rule `refreshHours` from 1 hour to 30 days; fast intervals under 24 hours fetch up to 50 files per pass, with larger indexes finishing in the daily read; repeating a saved sitemap rule updates its `refreshHours` in place), or the exclude rules `exclude_starts_with`, `exclude_ends_with`, `exclude_contains`, `exclude_exact` (one page, as a URL or path). Answers the rule as stored and listed (`{"kind", "value"}`, plus `"refreshHours"` on sitemap rules whose interval is not 24 hours; page keys, so `/Blog/` becomes `/blog` when paths are lowercased). `exclude_exact` stores every spelling of the page (`/café` and `/caf%C3%A9`, as stored pageviews may hold either) and lists and answers it once, as its page key as written (`/café`; `https://other.com/café` for another host is `other.com/café`). Adding a page whose every spelling a rule already stores (`/caf%C3%A9` after `/café`) answers that rule. A `sitemap` rule's file is read now, in the background ([Page groups](#page-groups)) |
| `DELETE /api/projects/ID/groups/GROUP/rules?kind=…&value=…` | | Removes a rule, by its value as stored, listed or added. An `exclude_exact` rule, by its value as listed or added, goes with every spelling of its page; given only one of its spellings, the rules storing it go |
| `GET /api/projects/ID/groups/GROUP/pages` | `limit` (default 100, up to 1000), `offset`, `connector`, `source` (only pages listed that way: `manual`, `import`, `sitemap`, `breadcrumb`, `redirect`), `search` (only pages whose page key has this text, any case), `noViews=1` with `range` or `from` and `to` (only pages without a pageview then) | Pages and how each got in, with pageviews in the last 30 days, and the pages exclude rules leave out ([Page groups](#page-groups)) |
| `GET /api/projects/ID/groups/GROUP/health` | `range` or `from` and `to`, `connector` | Any role. The group's pages by how they got in, pages with and without views in the range, Google index status and what Bing shows of them ([Page groups](#page-groups)) |
| `GET /api/projects/ID/cards/glance` | `group` or `page`, `range` or `from` and `to`, `compare` | Any role. The Quick glance numbers of a group or a page, each from one named source ([Cards](#cards)) |
| `GET /api/projects/ID/cards/links` | `group` or `page` | Any role. Internal links: pages linking to a page, or a group's pages without links in ([Cards](#cards)) |
| `GET /api/projects/ID/cards/backlinks` | `group` or `site=1` | Any role. Bing's backlinks summed over a group's pages ([Cards](#cards)) |
| `GET /api/projects/ID/cards/indexing` | `site=1`, `range` or `from` and `to`, `limit` (default 10, up to 100), `offset`, `part` (one bar's pages, as `list`) | Any role. Every sitemap page's index status, site check and the pages needing attention ([Cards](#cards)) |
| `GET /api/projects/ID/cards/groups` | `range` or `from` and `to`, `compare`, `limit` (default 24, up to 100), `offset` | Any role. Every group's card for the groups list in one answer ([Cards](#cards)) |
| `GET /api/projects/ID/groups/GROUP/reach` | `range` or `from` and `to`, `connector` | Any role. Visits that reached the group: started in it or came from another page ([Page groups](#page-groups)) |
| `POST /api/projects/ID/groups/GROUP/pages` | `{"pages": ["https://site.com/docs/setup", "/blog/old"], "source": "manual"}` | Adds up to 10,000 pages. Safe to repeat. `source`: `import` (default: a site's own scripts) or `manual` (picked by hand). Answers what happened to each line ([Page groups](#page-groups)) |
| `DELETE /api/projects/ID/groups/GROUP/pages` | `{"pages": [...]}`, `{"pages": [...], "source": "manual"}` or `{"source": "manual"}` | Removes pages (URLs, paths, or page keys the group lists, as `…/pages` shows them, like `other.com/a` for another host), however they got in; with `source`, only their listing that way (a page also sent by a script stays listed as `import`); `source` alone takes every page listed that way off. Safe to repeat: a page or way not listed removes nothing. Answers `{"removed": N}` |
| `PUT /api/projects/ID/breadcrumb-levels` | `{"levels": [2, 3]}` | Breadcrumb levels the site reader turns into groups (`[]`: no groups from breadcrumbs; the site is still read for internal links) |
| `GET /api/projects/ID/site` | | What the site reader has read, and its last problem: sitemap pages (`in_sitemap`, `read`, `waiting`, `failing` reads to try again), old URLs and redirects, `sitemaps_read_at`, a read going on over several days (`sitemaps_paused_until`, `sitemap_files_queued`), `last_error`, the site's `crawl_delay` in seconds, `note` (a quiet line for the app when the site asks for a long wait, else null), and `sitemaps` (sitemap files the reader has read with pages from `site_sitemap_files`, `{url, pages}`) |

`GROUP` in paths is the group's ID, or its exact name URL-encoded (`Getting%20started`); an ID wins when both match.

### Page groups

A page is in a group when it is listed in it or matches an include rule (`starts_with`, `ends_with`, `contains`, `sitemap`), and matches no exclude rule (`exclude_starts_with`, `exclude_ends_with`, `exclude_contains`, `exclude_exact`). Exclude rules win over everything, listed pages included. Pages matched by path rules are the ones with traffic in the counted connector (the primary, or `connector`); listed pages always count. Pageviews are the last 30 days (`meta.range`) of that connector, from Pragnatics' own copy. Every answer has `meta`: `{connector: {connectorId, name} | null, range: {start, end, from, to} | null, copy, notes}`; `copy` is the copy state of the stats answers (`mainData.ready` false while history is still copying), `notes` says what is missing. A project without a website analytics connector answers `null` numbers and a note.

**`GET …/groups`**:

```json
{
  "groups": [
    {
      "id": "6f1c…", "name": "Blog",
      "rules": [{"kind": "starts_with", "value": "/blog"}, {"kind": "exclude_exact", "value": "/blog/old"}],
      "pages": {"manual": 3, "sitemap": 120},
      "breadcrumbLevel": null,
      "numbers": {"pages": 431, "pageviews30d": 18234}
    }
  ],
  "meta": {"connector": {"connectorId": "…", "name": "Example Umami"}, "range": {"start": "2026-11-05", "end": "2026-12-05", "…": "…"}, "copy": {"…": "…"}, "notes": []}
}
```

`pages` counts listed page keys by how they got in (a page stored in two spellings, `/café` and `/caf%C3%A9`, counts twice, as in `numbers.pages`). `numbers.pages` is every page in the group (listed in it, or with traffic and matched by a rule, less excluded ones), the same count as `GET …/groups/GROUP/pages` (`total`) and a preview of the saved group; another group's listed pages never count here; `numbers.pageviews30d` the group's pageviews in the last 30 days (the same number as `stats/top?by=group&range=last_30_days`). They are counted for all groups at once: one query on the counting copy for the pages, one top list for the pageviews (paged through, so every group gets its number however many there are). Counting reads the connector's whole pageview history, so it is slower than the list: `numbers=false` leaves them out (`numbers` and `meta` are then missing) and answers at once; the web app asks for the list that way and for the numbers next; when they can't be counted (the counting copy is still being built), `numbers` is `null` and `meta.notes` says why.

**`POST …/groups/preview`** takes `rules` (required, up to 200, each `{"kind", "value"}` as for adding a rule; with `group`, an `exclude_exact` value as `GET …/groups` lists it, like `other.com/café`, is that saved rule with the spellings it stores), `pages` (optional, up to 50,000 URLs or paths, as if listed, so a long pasted list is counted at once; every form of a page counts, as when added: `/café` is also `/caf%C3%A9`), `group` (optional: a saved group's ID or name, whose listed pages count too, with how each was listed; `404` when the project has no such group), `unlist` (optional, with `group` only: listed pages to count as taken off, as an unsaved removal would: `[{"source": "manual"}]` for every page listed that way, `[{"source": "manual", "pages": ["/old"]}]` for some, up to 10,000 pages in all, each a URL, a path or a page key the group lists, as for `DELETE …/pages`) and `connector` (optional). With a group's own rules and `group`, the answer is the group's `numbers`. Nothing is saved:

```json
{
  "pages": 431,
  "pageviews": 18234,
  "sample": [
    {"page": "/blog/first-post", "how": ["rule: starts_with /blog"], "pageviews": 5120},
    {"page": "/docs/setup", "how": ["listed"], "pageviews": 0}
  ],
  "excluded": {"count": 2, "sample": [{"page": "/blog/old", "how": ["rule: starts_with /blog", "rule: exclude_exact /blog/old"]}]},
  "invalid": {"count": 1, "examples": ["not a url"]},
  "meta": {"connector": {"…": "…"}, "range": {"…": "…"}, "copy": {"…": "…"}, "notes": []}
}
```

`pages` is how many pages the group would have, `pageviews` their pageviews together. `sample` is up to 50 of them, busiest first (pages without views in the 30 days after those, by page), each with `how`: `listed` (from `pages`), `rule: KIND VALUE` per matching rule, or `rule: sitemap FILE`. Sitemap rules take the pages the site reader has read from that file. A file not read in the last day is read first, and the preview waits up to 15 seconds for it. With sitemap rules the answer has `sitemaps`, one per file (values spelled the same way, like `news.xml` and `/news.xml#a`, or `café.xml` and `caf%c3%a9.xml`, are one file; `file` is the value in that one spelling, `caf%C3%A9.xml`):

```json
"sitemaps": [{"file": "sitemaps/blog.xml", "state": "reading", "pages": 1200, "note": "Still reading /sitemaps/blog.xml: 1,200 pages so far."}]
```

`state` is `read` (its pages are known), `reading` (still being read, or waiting for another file of the site: ask again in a few seconds; the numbers are what's known so far), `busy` (the site reader is reading the site: ask again in a minute or so) or `failed` (it can't be read now: robots.txt blocks it, it is on another site, an HTTP error, or too many files were asked for). `pages` is the pages recorded from it so far, `note` what to tell the person (also in `meta.notes`, each note once), or `null`. A file is read at most once a minute, however often previews ask. Previews are limited: at most 5 files of one preview are read, at most 20 a project in 10 minutes, and at most 20 wait a project (200 in all); the others are `failed` with the note "Too many sitemap files to read now, so some aren't read yet: ask again in a few minutes. Once their rules are saved, the site reader reads them in its daily read." Saved rules' files aren't held to those limits and are read first; a preview file waiting in the queue that a saved rule's file takes the place of is `failed` with the same note for a minute. `excluded` counts the pages the exclude rules leave out (pages that a listed page or include rule would have taken) with up to 20 of them and the rules that matched. `invalid` counts the `pages` lines that are not a URL or path, with up to 20. A wrong rule kind or empty value answers `400`.

**`GET …/groups/GROUP/pages`** pages through every page in the group, sorted by page key:

```json
{
  "group": {"id": "6f1c…", "name": "Blog"},
  "total": 431,
  "pageviews": 18234,
  "pages": [{"page": "/blog", "how": ["manual", "rule: starts_with /blog"], "pageviews": 210}],
  "more": true,
  "excluded": {"count": 2, "sample": [{"page": "/blog/old", "how": ["redirect", "rule: exclude_exact /blog/old"]}]},
  "meta": {"…": "…"}
}
```

`how` is how a page got in: `manual`, `import`, `sitemap`, `breadcrumb`, `redirect` (listed) or `rule: KIND VALUE`. `pageviews` per page is the last 30 days (0 without views, `null` without an analytics connector); the top-level `pageviews` is the group's. For the busiest pages in a group, use `stats/top?by=page&filter=group=ID`.

**Pages without views.** `GET …/groups/GROUP/pages?noViews=1` keeps only the group's pages with no pageview in a range: `range` (a preset, default `last_30_days`) or `from` and `to` (the project's days, as for [Stats](#stats)), with `limit`, `offset`, `search`, `source` and `connector` as above. The answer has the same shape; `total` counts the pages without views (after `source` and `search`), each page's `pageviews` is `0`, the top-level `pageviews` is the group's pageviews in that range, and `meta.range` is that range. A page is "without views" when the counted connector has no pageview of its page key on any day of the range, raw days and totals days alike (a totals day knows a page's views from its page rows). A day raw data retention saved keeps only its most viewed pages one by one and the rest in one `(other)` row, which is in no group; a month with such a day counts a page as viewed when the month's own rows (every page) have a view, so a page is never listed without views when it had one, and a note names those days when the range covers their month only partly (a page viewed in the rest of that month is then not listed). A connector that grouped its rarest pages itself (no month rows) gets a note that such a page can be listed though it had views. Rule-matched pages are pages with traffic at some time, so a page a rule matches shows here only when its traffic was before or after the range; listed pages show however long they have had no traffic. While the counting copy is being built, the list is only listed pages with `pageviews: null` and a note (nothing is known about views), as for the plain list. `noViews` with no analytics connector answers the same way.

**`GET …/groups/GROUP/health`**, the group dashboard's health card. Parameters: `range` (default `last_30_days`) or `from` and `to` (the project's days), and `connector` (the counted analytics connector, default the primary).

```json
{
  "group": {"id": "6f1c…", "name": "Blog"},
  "range": {"start": "2026-11-06", "end": "2026-12-06"},
  "pages": {
    "total": 431,
    "bySource": {"manual": 3, "import": 0, "sitemap": 120, "breadcrumb": 0, "redirect": 2, "rule": 380}
  },
  "views": {"withViews": 300, "withoutViews": 131},
  "google": {
    "indexed": 200, "notIndexed": 30, "notInspected": 201,
    "byStatus": {"indexed": 200, "redirect": 4, "not_indexed": 20, "unknown": 6, "other": 0},
    "asOf": "2026-12-01"
  },
  "bing": {
    "inResults": 40, "crawled": 25, "neither": 380,
    "weeks": {"from": "2026-11-07", "to": "2026-12-04", "count": 4}
  },
  "site": {"ok": 380, "redirects": 6, "notFound": 3, "errors": 1, "blocked": 0, "notRead": 41},
  "meta": {"connector": {"connectorId": "…", "name": "Example Umami"}, "range": {"start": "2026-11-06", "end": "2026-12-06"}, "copy": null, "notes": []}
}
```

- `range`: the asked days, `end` the day after the last (as in stats answers).
- `pages.total` is the group's pages, the same count as `GET …/groups/GROUP/pages` (`total`). `pages.bySource` counts them by how they got in: each listed source (`manual` by hand, `import` from the site's scripts or the API, `sitemap`, `breadcrumb` and `redirect` from the site reader) and `rule` (an include path rule matches it). A page that got in more than one way counts in each, so `bySource` can add up to more than `total`. Every source is there, 0 when none.
- `views`: of `pages.total`, the pages with at least one pageview in the range and the ones without (`GET …/pages?noViews=1` lists those); they add up to `total`. `null` (with a note) when the project has no analytics connector or its counting copy is being built.
- `google`: from Search Console's URL inspection (Google's newest answer per URL, every Search Console connector of the project; not a range). Each of the group's pages counts once by page key: `indexed` when any of Google's URLs for it is indexed, `notIndexed` when it was inspected and none is indexed (redirects, not indexed, unknown to Google or no state), `notInspected` when Pragnatics has no inspection of it (inspection covers the pages Pragnatics checks weekly, not every page). The three add up to `pages.total`. `byStatus` splits the inspected pages by plain status ([Search Console, plain statuses](#google-search-console)), each page under its best URL (indexed, then redirect, not_indexed, unknown, other). `asOf` is the newest day Google's answer changed for one of them. `null` when the project has no Search Console connector.
- `bing`: Bing has no index status per page, so these are what Bing's stored data shows, with names that don't claim more. `inResults`: the group's pages in Bing's weekly top 100 pages (with impressions) in the weeks `weeks` covers (the whole Friday weeks inside the range, as in [Bing](#bing-webmaster-tools); a range without one has `inResults: 0` and a note). `crawled`: the group's pages with a last crawl date in Bing's page info (read weekly for the top pages only, so most pages have none; not a range). `neither`: the pages in neither list. `inResults` and `crawled` overlap. `null` when the project has no Bing connector.
- `site`: Pragnatics' own site reader, each of the group's pages as last read (its sitemap pages, and old addresses with traffic; not a range). `ok`: answered 2xx without leading elsewhere; `redirects`: answered 3xx, or a followed redirect led to another page; `notFound`: 404 or 410; `errors`: any other 4xx or 5xx; `blocked`: the site's robots.txt asks Pragnatics not to read it; `notRead`: not read yet (or never: a page only seen in traffic that the reader didn't check). They add up to `pages.total`. `null` when the reader has read no page of the project.
- Pages are matched by page key everywhere (the project's page rules, the same keys as the pages list), so Search Console's and Bing's URLs on other hosts of the site, and readable or encoded spellings of a path, match as the group does.

**`GET …/groups/GROUP/reach`**, how visits reach the group: `range` or `from` and `to`, and `connector`, as for `health`. Presets (`this_week`, `last_week`) follow the project's week start, for `health` and `pages?noViews=1` too. On totals days `startedInGroup` adds entry page rows; a whole month raw data retention saved is read from its month rows (every entry page), and on other days whose rarest entry pages are in an `(other)` row (in no group) it is at least, with a note.

```json
{
  "group": {"id": "6f1c…", "name": "Blog"},
  "range": {"start": "2026-11-06", "end": "2026-12-06"},
  "visits": 5200,
  "startedInGroup": 4100,
  "cameFromOther": 1100,
  "exact": true,
  "meta": {"connector": {"…": "…"}, "range": {"start": "2026-11-06", "end": "2026-12-06"}, "copy": null, "notes": []}
}
```

`visits` is the visits with a pageview of one of the group's pages in the range (the same number as `stats/overview?filter=group=ID`), `startedInGroup` those whose first page (entry page) is in the group, `cameFromOther` those that entered on another page and then reached the group. On raw days all three are exact and `startedInGroup + cameFromOther = visits`; when some hours of the range are left out (a day at an edge not copied whole, or hours of a totals day read only whole on its own date: `meta.notes` names them), they cover the rest and `exact` is false. Totals days (GA4 without a raw export) keep no visit paths: `cameFromOther` and `visits` are `null` for a range with such days, and `startedInGroup` adds up the entry page rows of the group's pages (exact, since each visit has one entry page) when the connector stores entry pages, else `null`; `exact` is false and a note says which days. The entry page is the visit's first page, even when that pageview was just before the range. `meta` is `{connector, range, counted, copy: null, notes}` (`counted`: the `from` and `to` instants the numbers were read over, or null); a project without an analytics connector, or while its counting copy is built, answers `null` numbers and a note.

**Share of the site.** A group's share needs no route of its own: `stats/overview?range=…` (the site) and `stats/overview?range=…&filter=group=ID` (the group) over the same range give the two numbers.

**The group on Search Console, Bing and ads.** `filter=group=ID` (and `filter=!group=ID`) works on these routes, matching each search or ad page's page key as the group does (its listed pages and rules; host-aware and spelling-aware, the same keys as the pages list), in single-property and combined answers. A group value no group has matches no pages, with the note starting `No page group has the ID or name`.

- **Search Console** (`gsc/totals`, `gsc/over-time` with `step=day`, `gsc/queries`, `gsc/pages`): the numbers are the group's page rows (`gsc_pages`, as a page filter: impressions counted per page, `atLeast` on capped days). `group` is a page field, so it goes with a `page` filter but not with `country` or `device` (`400 filter_unavailable`). `gsc/over-time?step=hour` takes no filter. `gsc/queries` with a group sums the query and page pairs of the group's pages (`gsc_query_pages`): pairs leave out Google's hidden queries and stop at the connector's row limit per day, so `queries` add up to less than the group's `totals` (which are the group's page rows); a query that shows two of the group's pages counts an impression for each. `totals` is then the group's, `hidden` and `unknown` are `null`, and `inQueries` gives how much of the group's clicks and impressions the query rows hold.
- **Bing** (`bing/totals`, `bing/pages`, `bing/crawl/pages`, `bing/terms`): the group's pages in Bing's weekly top 100, as a `starts_with` page filter (pages of the group never in the top 100 can't be counted). `bing/terms` with a filter sums Bing's search terms per page (`bing_page_terms`, read weekly for the top pages only, rare terms left out), so its rows are "at least" (`atLeast: true` on each row and a note); without a filter it is unchanged.
- **Ads** (`ads/totals`, `ads/over-time`, `ads/pages`): `filter=group=ID` (only `group` is a filter field here) reads the networks' page rows of the group's pages (`ad_pages`) instead of their site totals: `revenue`, `impressions` and `clicks` are the sum of those rows (a network without page rows, such as Ad Manager, MGID or Sovrn, has none), `pageviews` is the group's pageviews in the primary analytics connector over the same days (every page of the group, by page key) and `pragnaticsRpm` is revenue per 1,000 of those. Currencies are never added: as without a filter. Days where a network's page rows hit its limit or are partial are in `meta.cappedDays`, and their numbers are "at least".

**`POST …/groups/GROUP/pages`** answers:

```json
{"added": 2, "alreadyThere": 1, "pages": 3, "invalid": {"count": 1, "examples": ["not a page"]}}
```

`pages` is the distinct pages sent (as page keys), `added` the ones new to the group, `alreadyThere` the ones it already listed (however they got in). Blank lines are skipped; lines that are not a URL or path are counted in `invalid` (up to 20 `examples`) and skipped, the rest are added. More than 10,000 lines answers `400`.

**Sitemaps for a sitemap rule.** `GET /api/projects/ID/sitemaps` ([Sitemaps](#sitemaps-bing-and-google-side-by-side)) lists every sitemap file Bing or Search Console knows for the site: each with `path` (like `/blog.xml`), and `bing.url` and `google.url` (the full URLs). A sitemap rule takes the file's `path` (stored without its first slash, `blog.xml`, and matching any sitemap URL that ends with it), its file name or its full URL; the path is safest, since Bing's and Google's URLs can differ in host from the ones the site reader reads in `robots.txt`. `GET …/sitemaps` answers `404` when the project has neither connector. Saving a sitemap rule (`POST …/groups/GROUP/rules`) adds the pages already known from its file to that group (only that one), then starts reading its file in the background, unless it was read lately, so the group lists its pages within seconds instead of after the daily read. An index file's pages are its files' pages.

## Connectors

Connectors are set up the same way as with the CLI's `connector add-*` and `set-*` (the code is shared: `packages/sync/src/setup.ts`, and `settings.ts` for settings). Keys and tokens come in the JSON body over HTTPS, are stored encrypted in `connector_credentials` (with `PRAGNATICS_SECRET_KEY`), and are never answered, logged or put in the audit log. A website project takes `umami`, `ga4`, `gsc` and `bing` (several, one per site, never two whose properties overlap; Search Console and Bing answers take `connector=ID` and list every connector in `meta.connectors`. Without `connector`, search numbers add up every connector (`meta.combined: true`, `meta.coverage` with each one's first and newest day): clicks and impressions summed, CTR clicks ÷ impressions, position the impression-weighted average, page rows told apart by `host` and page key, queries and terms summed, the range ending at the connectors' common newest day read with a note when their days differ (a connector counts as read up to the newest day another connector's last full daily read read, when that read finished before its own, so a quiet site with no rows for its last days does not cut the others; a daily run cut short lends no day. A connector whose last full daily read is more than 3 days older than another's has `behind: true` in `meta.coverage`: it does not hold the range's end back, counts only up to its own newest day, and the note names it). A page filter by page key (`/about`) matches every site's page with that key, in the totals and the page list alike; filter by the full URL, or send `connector`, for one site. Snapshots (sitemaps, URL inspection, Bing's crawl, issues and backlinks) are per connector, default the first one added; the side-by-side sitemaps never pair a connector with the other engine's connector for another site) and any number of ad connectors (`adsense`, `mediavine`, `ezoic`, `raptive`, `gam`, `mgid`, `sovrn`, `freestar`); a GitHub project only `github`. Messages name the service and give a plain cause first, then the HTTP status and a known code where there is one ("Google Search Console didn't accept this key (HTTP 401 invalid_grant).", "Search Console refused this key: the key doesn't have access to this (HTTP 403 PERMISSION_DENIED)."); a refusal the stats layer can say in one sentence for people also sends it as `plain`, beside the whole `error`; a service's own answer text is never passed on, since it can repeat a key or a login token. Linking a connector already in Pragnatics checks the key with the connector's stored settings (for Umami its stored address and website ID), not with how they were typed. Pragnatics does not follow a redirect from a Umami address (the message says to give the address Umami is served at), and always signs in to Google at `https://oauth2.googleapis.com/token`, whatever `token_uri` the key file has.

| `type` | Check body | Add body (adds `name`, optional, to all: [Connector names](#connector-names)) | Key body |
| --- | --- | --- | --- |
| `github` | `repo` (`owner/name` or a github.com address), `token` (optional; `null` or left out for a public repo) | the same | `{"token": "…"}`, or `{"token": null}` to remove this project's token (and its traffic) |
| `gsc` | `key`: the service account key file's JSON text | `key`, `siteUrl` (as Google lists it: `sc-domain:example.com` or `https://example.com/`) | `{"key": "…"}` |
| `ga4` | `key` | `key`, `propertyId` (the number) | `{"key": "…"}` |
| `bing` | `apiKey` | `apiKey`, `siteUrl` (a verified site) | `{"apiKey": "…"}` |
| `umami` | `url` (https:// is added when it has no scheme: `umami.example.com`; http:// for a local address: `localhost:3000`, `192.168.1.5:3000`, `umami:3000`; `cloud.umami.is` or `api.umami.is` for Umami Cloud), `websiteId`, and `apiKey` or `username` and `password` (self-hosted Umami only). Or `url` and `addressOnly: true`, before any key: [below](#umami-address) | the same, plus `propertiesDays` (optional): days of event properties to copy, a whole number from 1 to 100000; left out: 90; `null`: all history | `{"apiKey": "…"}` or `{"username": "…", "password": "…"}` |
| `adsense` | `flow`: a finished [Sign in with Google](#ad-revenue) | `flow`, `site` (`pub-…` for the whole account or `pub-…/SITE_ID`, from the list) | `{"flow": "…"}` |
| `mediavine` | `token` (a personal access token) | `token`, `site` (the site's number) | `{"token": "…"}` |
| `ezoic` | `apiKey` | `apiKey`, `site` (the domain ID) | `{"apiKey": "…"}` |
| `raptive` | `clientId`, `clientSecret` (a Creator API credential) | `clientId`, `clientSecret`, `site` | `{"clientId": "…", "clientSecret": "…"}` |
| `gam` | `key`: a service account key file's JSON text (its email added as a user in Ad Manager) | `key`, `site` (the network code) | `{"key": "…"}` |
| `mgid` | `clientId` (a number), `token`, `currency` (required, [below](#ad-network-currency)) | `clientId`, `token`, `currency`, `site` (the domain) | `{"clientId": "…", "token": "…"}`, `currency` optional |
| `sovrn` | `publisherId` (a number), `apiKey` | `publisherId`, `apiKey`, `site` (the domain) | `{"publisherId": "…", "apiKey": "…"}` |
| `freestar` | `token` (an API token), `currency` (required, [below](#ad-network-currency)) | `token`, `currency`, `site` (the domain) | `{"token": "…"}`, `currency` optional |
| `pragnatics` | none (`400`: nothing to check) | `hostnames` (the domains it counts; needed unless the project has hostnames already), and optional `saltPeriod`, `filterBots`, `respectDnt`, `respectGpc` ([Pragnatics' tag](#pragnatics-tag)) | none (`400`: a tag takes no key) |

<a id="ad-network-currency"></a>**`currency` (MGID and Freestar).** Their APIs do not say which currency revenue is in, so the owner gives it and Pragnatics never guesses: a 3-letter ISO 4217 code as text (`"USD"`, `"EUR"`; lower case is accepted and stored upper case; at most 10 characters before trimming). Required on check and add: without it `400 {"error": "MGID's API does not say which currency its revenue is in: send \"currency\", the 3-letter ISO 4217 code of the account's revenue (for example USD or EUR)"}`; a code that is not ISO 4217 (`"XYZ"`, `"dollars"`) answers `400 {"error": "\"currency\" must be a 3-letter ISO 4217 currency code, for example USD or EUR"}`. It is kept in the connector's settings (`config.currency`), never with the key, and every stored row of the connector is in it; answers' notes say the currency was set by the owner at setup. On the key route it is optional: left out keeps the connector's currency; given, it must be the connector's (else `400`: "This connector stores revenue in EUR, so \"currency\" must be EUR. A different currency needs a new connector."). Adding a connector already in Pragnatics (linking) with another currency than it stores answers the same `400`. Other networks take no `currency` (they say theirs, or it is documented).

Check answers, by type:

- `github`: `{"repo": {"fullName", "private"}, "reads": {"traffic", "discussions"}, "token": {"expiresAt"}, "notes": [...], "alreadyInProject"}`. Traffic needs write access to the repo (GitHub's rule).
- `gsc`: `{"email", "sites": [{"siteUrl", "permission", "alreadyInProject"}]}`. No sites yet answers an empty list: add `email` as a user of the property.
- `ga4`: `{"email", "properties": [{"id", "name", "account", "alreadyInProject"}]}` (needs the Google Analytics Admin API turned on).
- `bing`: `{"sites": [{"url", "verified", "alreadyInProject"}]}`.
- `umami`: `{"website": {"name", "domain"}, "cloud", "alreadyInProject"}`. `cloud` is true for Umami Cloud.

<a id="umami-address"></a>**Umami's address first.** `{"type": "umami", "url": "…", "addressOnly": true}` checks the address alone and needs no key: `{"address", "cloud"}` (the address as it will be stored; Umami Cloud's is `https://api.umami.is/v1`, and nothing is sent to Cloud). A self-hosted Umami older than 3.5.0 still answers its public `/api/config`, which 3.5.0 removed: then `400 {"error": "This Umami is older than 3.5.0, which Pragnatics needs (older versions leave visit IDs out of their raw events). Upgrade Umami to 3.5.0 or newer, then add it again."}`. The full check and the add run the same test before they try the key, so an old Umami is never reported as a refused key. An answer that proves nothing (a proxy that hides `/api/config`, a network problem) leaves it to the key checks. The add form asks this when the address field loses focus.

**Umami Cloud.** Cloud signs in with an API key only (Umami Cloud → Settings → API keys); a username and password answer `400 {"error": "Umami Cloud signs in with an API key only. …"}`. Pragnatics calls `https://api.umami.is/v1` without `/api` in its routes, sends the key as `x-umami-api-key`, and never starts two HTTP attempts with the same key closer than 334 ms, retries, the requests that wake together after a cooldown, and every client of that key in the process (a sync and a history copy, two websites of one account) included (Cloud allows 50 calls every 15 seconds per key; 334 ms keeps any 15 seconds to 45). Everything else (raw events, sessions, event properties, checks) is the same as self-hosted Umami. This follows Umami's documentation and is tested only against fake servers.

**Private addresses.** Pragnatics calls the Umami address from the server. A person who isn't an admin must give a public address: `localhost`, a name without a dot, `.local`/`.lan`/`.internal`/`.home.arpa` names, a private or reserved IP, or a name that resolves to one answers `400 {"error": "HOST is a private or local address. Only an admin can connect a Umami there; give the Umami's public address, or ask an admin to add it."}`, on the check, the page rules suggestion and the add. Admins may connect a Umami on the server or its network: a connector an admin adds (at any address) stores who allowed it (`config.privateAllowed`: `by` the admin's user ID, `at`), and one added with the CLI stores `by: "cli"`. An address given by someone who isn't an admin is stored with `config.publicOnly: true`, and every connection to it, at setup and at each sync, checks the address it is about to connect to (the site reader's checked DNS lookup), so a name whose DNS later points somewhere private (DNS rebinding) is refused when connecting, not only when it was given. These connections (`checkedFetch`) follow no redirects, ask for gzip, deflate or br answers and decode them (a broken or unknown compression fails like a network error and is tried again), read at most 256 MB of an answer once decoded (more fails at once, never tried again), and send a body with its length, never in chunks. Umami connectors added before this check have neither mark and are not checked. Pragnatics never marks them by itself (marking one whose Umami really is on a private address would stop its sync): `pnpm cli status` says how many are left, `pnpm cli connector umami-addresses` lists them, and an admin marks each once with `pnpm cli connector set-umami-address --connector ID --public-only` (its next sync and every check then connect only to a public address) or `--allow-private`.
- `adsense`, `mediavine`, `ezoic`, `raptive`, `gam`, `mgid`, `sovrn`, `freestar`: `{"sites": [{"id", "name", "domain", "label", "alreadyInProject"}]}`; `id` is what the add takes as `site`. `gam` also answers `email`, the service account to add as a user in Ad Manager (an empty list means it is not a user of any network yet).

<a id="page-rules-at-add"></a>**Page rules at add.** The project's first website connector (anything but `github`) also takes the project's page rules, each optional: `hostnames` (list; left out or empty: the service's own), `queryAllowlist` (list of parameter names), `lowercasePaths`, `mergeSlashes`, `mergeHostnames` (true or false). Later connectors copy the project's rules and ignore them. `POST /api/projects/:project/connectors/page-rules` with an add body (without `name`) suggests them and saves nothing: `{"fromProject": false, "rules": {"hostnames": ["example.com"], "queryAllowlist": [], "lowercasePaths": true, "mergeSlashes": true, "mergeHostnames": false}, "sameCase": null}`. `fromProject: true` means the project's other connectors decide (`rules` are theirs). Hostnames come from the Umami website's domain, the GA4 web streams or the Search Console or Bing site; `lowercasePaths` is `false` when the site's most viewed paths of the last 90 days (Umami, GA4) have the same path in two spellings, given in `sameCase` (`["/Guide", "/guide"]`). When the service can't say, the defaults stay.

<a id="page-rules-at-link"></a>**Page rules at link.** A connector already in Pragnatics keeps one set of page rules with every project that uses it. Added to a project whose website connectors keep other rules, it answers `409 {"error": "…", "code": "page_rules_differ", "differences": [{"rule": "lowercasePaths", "project": "/About and /about are one page: yes", "connector": "/About and /about are one page: no"}]}` and nothing is linked. Send the add again with `"pageRules": "project"` (the connector, and the connectors that must keep its rules, take the project's) or `"pageRules": "connector"` (the project's connectors take the connector's). Each connector that changes re-counts its stored pages. A connector another project uses too changes only with manager rights in every project that uses it (else 400 saying so). Each project whose rules changed gets a `project.page_rules` audit entry with `by: {"action": "connector.link", "projectId", "connectorId", "kept"}`. When only hostnames differ and one side has none, the other side's apply without asking.

Adding answers `201 {"connector": ITEM, "linked": false, "message": "Added Google Search Console for sc-domain:x.com. The first sync copies the last 16 months, newest first."}`. `linked` is `true` when the connector was already in Pragnatics (through another project): it is linked after the live check with this project's own key, and its data is there at once. The first website analytics connector becomes the project's primary. A connector already in this project answers `409 {"error": "…", "code": "already_in_project"}`; a key the service refuses, a property it cannot read or a type the project does not take answers 400. Audit: `connector.add` or `connector.link`, and `connector.key`, with the connector's ID, type and name.

### Connector names

A connector's name picks it in questions (`connector`, by ID or name) and is shown in answers' `meta`, so it is unique (case-insensitive) in every project that uses the connector. A name is text, trimmed, 1 to 80 characters, with no control characters (line breaks, tabs); otherwise `400` with a plain message.

- **Adding.** `name` is optional (in the API and the CLI's `connector add-*`). Without it, a new connector is named after the project and the service, the same name the app's add forms suggest: `Example Umami`, `Example GA4`, `Example Search Console`, `Example Bing`. A GitHub connector is named after its repo (`owner/name`). If another connector in the project already has that name (case-insensitive), a number is added (`Example Umami 2`, then ` 3`), and the name is cut to fit 80 characters with its number. Connectors added before 2026-11-27 keep the names they had (the site, the GA4 property or the Umami website name). A given name another connector in the project already has answers `409 {"error": "Another connector in Site is already called Main site", "code": "name_taken"}`. A connector already in Pragnatics (`linked: true`) keeps its own name: a given `name` is checked as above, then ignored. Rename it after. When another connector in the project already has its name, linking answers `409 {"error": "Another connector in this project is already called NAME. Rename one of them first.", "code": "name_taken"}`. Adding, linking and renaming take turns (one Postgres advisory lock for connector names, taken before any row lock), so two at once never end with the same name.
- **Renaming.** `PATCH /api/projects/ID/connectors/CONNECTOR_ID` takes only `{"name": "…"}` (any other field, or none, is `400`) and answers `200 {"connector": ITEM}`, the connector as `GET` lists it. The name is the same in every project that uses the connector, so the shared-connector rule of [settings](#connector-settings) applies: manager rights (or admin) in every one of them, within the key's project limits, else `403 {"error": REASON, "code": "shared_connector"}`. A name another connector has in any of those projects answers `409` with `code: "name_taken"`, naming that project. Both are checked while the connector is locked, so a project linked at the same moment is counted too. The same name as now answers `200` and changes nothing. Audit: `connector.rename` with the connector's ID, type, new `name` and `from`.

`GET` answers `{"connectors": [ITEM, …]}` and the key route `{"connector": ITEM}`. An `ITEM`:

| Field | |
| --- | --- |
| `id`, `type`, `name` | |
| `label` | What it reads: the Search Console property or Bing site, `owner/repo`, the GA4 property as `name (id)`, or the Umami website's address (`UMAMI_URL/websites/ID`) |
| `primary` | The project's primary website analytics connector; always `false` for other types |
| `status` | `ok`, `syncing` (a run is going), `failing` (the latest run failed), `paused` (no key, or no project uses it) or `waiting` (no sync has finished yet) |
| `lastSyncAt`, `lastError` | When the last run that copied something finished; the latest run's error when it failed, in Pragnatics' own words (a service's answer text is never stored) |
| `firstSync` | `{"done": false, "detail": "Copying 16 months, newest first: 3 of 16 months"}` while the first copy runs, `null` after |
| `key` | This project's key: `has`, `lastWorkedAt`, `refusedAt` and `refusedReason` (when the sync was refused with it; `refusedAt` is the start of the newest run since the key was saved), `expiresAt` (GitHub: when the token expires, as GitHub said in the latest sync that used it) |
| `github` | GitHub only: `{"traffic": true}` when this project's token can read traffic |
| `bigQuery` | GA4 only: what the last check of the property's BigQuery export found, `{"status": "ready" \| "no_link" \| "daily_off" \| "no_access" \| "pending" \| "error", "streaming": true \| false}`, or `null` before the first check. The connector page says it as its "BigQuery export" row |
| `schedule` | When it syncs: `{"every": "15m" \| "1d", "nextAt": "2026-11-27T10:15:00.000Z" \| null}`. `every` is the regular sync: `15m` for Umami, `1d` (the daily job) for Search Console, Bing, GA4, GitHub and ad networks. `nextAt` is when the next regular sync is due, by the worker's own rule: Umami 15 minutes after its last run finished (at once after a `partial` or `failed` one); the others a day after their last daily job, and not before 15 minutes after a failed run; never before the end of a service's "slow down" wait. It can be in the past: the connector is due, and the worker, which starts every 5 minutes, runs it within a few minutes (a connector that never synced is due since it was added). Weekly jobs and first copies are not counted. `null` while the connector is paused, or a sync or a history copy (queued or running) is going |

### Connector settings

The same settings the CLI changes with `connector set-bing`, `set-gsc`, `set-ga4` and `set-ads` (ad connectors: `pageLimit`, pages kept each day) (shared code: `packages/sync/src/settings.ts`). Settings belong to the connector, so a change applies to every project that uses it. Keys are not settings: they have the key route.

`GET` answers:

```json
{
  "connector": {"id": "…", "type": "bing", "name": "https://example.com/"},
  "usedBy": {"projects": [{"id": "…", "name": "Site", "primary": false}], "others": 1},
  "canChange": false,
  "reason": "This connector is shared with other projects, and its settings apply to all of them. Changing them needs manager rights in every project that uses it, or an admin. You are not a manager of 1 other project you can't see.",
  "settings": [
    {"key": "pageLimit", "label": "Pages read each week", "help": "…", "kind": "number",
     "value": 1000, "default": 1000, "min": 0, "max": 10000, "unit": "pages a week", "editable": true},
    {"key": "hostnames", "label": "Hostnames", "help": "…", "kind": "list",
     "value": ["example.com"], "default": [], "editable": false, "note": "Set when the connector is added. …"}
  ]
}
```

- `usedBy.projects` are the projects using the connector that you can see; `others` counts the rest, which are never named.
- `canChange` and `reason` say whether the shared-connector rule lets you change them (`reason` is `null` when it does). A viewer can read them but still gets `403` on `PATCH`.
- `kind` is `number` (whole numbers from `min` to `max`, with a `unit`), `boolean`, `choice` (one of `choices`) or `list` (text). `value` is the value in use (the default when none was set); `null` means none (Umami's `propertiesDays`: all history). `label` and `help` are plain text for a form.
- Settings that can change, by type:

| Type | `key` | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| `bing` | `pageLimit` | 1000 | 0 to 10,000 | Pages the weekly job reads search terms, page details and backlinks for. 0 turns it off |
| `bing` | `pairLimit` | 2000 | 0 to 20,000 | Search term and page pairs the weekly job reads position details for |
| `gsc` | `inspectLimit` | 100 | 0 to 2,000 | Top pages whose index status is checked each week |
| `gsc` | `queryPageLimit` | 50,000 | 0 to 50,000 | Search term and page pairs kept per day and search type |
| `ga4` | `splitLimit` | 50,000 | 0 to 250,000 | Rows of the page split one request keeps; a day with more is asked again in pieces, each keeping up to this many (for days read from now on) |
| `pragnatics` | `saltPeriod` | `monthly` | `daily`, `weekly`, `monthly`, `never` | How often visitor IDs reset ([script-tracker.md](./script-tracker.md#3-visitor-id)). A change starts new IDs at once |
| `pragnatics` | `filterBots` | `true` | `true`, `false` | Hide known bots and crawlers from reports; all hits are still collected so turning it off shows bot traffic combined |
| `pragnatics` | `respectDnt` | `false` | `true`, `false` | Hits from browsers that send Do Not Track are not counted |
| `pragnatics` | `respectGpc` | `false` | `true`, `false` | Hits from browsers that send Global Privacy Control are not counted |
| `ga4` | `bigQueryMaxGb` | 20 | 1 to 10,000 | The most one BigQuery day table query may bill, in GB. A bigger day is not read from BigQuery: it keeps GA4's daily totals, and the settings answer's `notes` say so. Raising it reads those days at the next check |

- Shown but fixed here (`editable: false`, with a `note`): the page rules of every website connector (`hostnames`, `queryAllowlist`, `lowercasePaths`, `mergeSlashes`, `mergeHostnames`), which are the project's and change with [`PATCH /api/projects/:project/page-rules`](#page-rules) for all its website connectors at once; and Umami's `importEvents`, `propertiesDays` and `saltPeriod`, which decide how rows are stored, so the CLI sets them only when it adds the connector. GitHub has no settings (`"settings": []`); its traffic depends on each project's token (the key route).

`PATCH` takes only the keys to change, for example `{"pageLimit": 500, "pairLimit": 0}`, and answers like `GET`. `400` with a message saying what to send: an empty body, an unknown key (the message lists the type's keys), a fixed setting, or a value that is not a whole number in range (`boolean` settings: not `true` or `false`; `choice` settings: not one of `choices`). A connector that other projects use too needs manager rights (or admin) in every one of them, within the key's project limits; otherwise `403 {"error": REASON, "code": "shared_connector"}`. This is checked while the connector is locked for the change, so a project linked at the same moment is counted too. Audit: `connector.settings` with the connector and `changed` (`{"pageLimit": {"from": 1000, "to": 500}}`).

### Pragnatics' tag

Connector type `pragnatics`: Pragnatics' own website tag ([script-tracker.md](./script-tracker.md)). It has no key and no sync; its status is `ok` and its `firstSync` and `schedule.nextAt` are `null`. Adding one makes its public site ID (`config.siteId`, 16 URL-safe characters); its allowed domains are its hostnames (page rules). Removing it from its last project (`DELETE …/connectors/:connector`) pauses it: its hits are no longer counted.

`GET /api/projects/:project/connectors/:connector/tag-status` (any member of the project) answers:

```json
{
  "siteId": "Xk3v9QpL2mT7wR1a",
  "scriptUrl": "https://analytics.example.com/p.js",
  "collectUrl": "https://analytics.example.com/api/p",
  "snippet": "<script defer referrerpolicy=\"no-referrer\" src=\"https://analytics.example.com/p.js\" data-site=\"Xk3v9QpL2mT7wR1a\"></script>",
  "lastHitAt": "2026-12-07T09:41:12.000Z",
  "hitsLast24h": 1204,
  "dropped24h": {"bots": 87, "domains": 3, "optOut": 0, "rateLimited": 0, "invalid": 0, "lost": 0},
  "geo": {"source": "dbip", "updatedAt": "2026-12-01T03:00:12.000Z", "credit": {"text": "IP Geolocation by DB-IP", "url": "https://db-ip.com"}},
  "proxyWarning": null,
  "proxyNote": null
}
```

- `snippet` adds `data-api` when hits go elsewhere than `/api/p` on the script's server, and `data-keep-params="id,page"` when the connector keeps query parameters (page rules): the script sends no others, so it changes when they do.
- `lastHitAt`: the newest kept hit, `null` before the first. `hitsLast24h` and `dropped24h` count the current UTC hour and the 23 before it.
- `dropped24h.invalid`: rows the database refused for their data (each dropped alone; the rest of the batch was written). `dropped24h.lost`: hits not kept while the database was down, or over 50,000 waiting rows ([script-tracker.md, section 12](./script-tracker.md#12-what-is-dropped-and-what-is-counted)).
- `geo.source` is `none` until the worker's first download, with `PRAGNATICS_GEO_DB=none`, or when the file can't be read; `credit` (`{text, url}`, `null` with no database) must be shown as a link wherever its locations are (DB-IP's licence, CC BY 4.0).
- `proxyWarning`: text to show prominently when hits arrive with forwarding headers from a proxy `PRAGNATICS_TRUST_PROXY` doesn't trust (every visitor looks like the same person). `proxyNote`: a softer note when hits come only from local or private addresses without forwarding headers. Both `null` otherwise; worked out from the hits since the server started ([self-host.md](./self-host.md#why-the-proxy-setting-matters)).
- Another type answers `400`; a connector not in the project `404`.

`POST /api/projects/:project/connectors/:connector/tag-check` (any member of the project) opens the tag's site from the server and says why visits may not arrive ([script-tracker.md, section 15](./script-tracker.md#15-checking-a-site)). Optional body `{"url": "https://example.com/pricing"}`: the page to check, `http(s)` and on one of the tag's hostnames (with or without `www.`), else `400` with a message; without it, `https://<first hostname>/` (then `http://` when https doesn't answer at all). 20 seconds at most in all. At most one check per connector and page every 10 seconds: inside that window that page's last answer comes back with `"cached": true`, without opening it (the default page, without `url`, has its own window; another page is checked). Answers:

```json
{
  "checkedAt": "2026-12-07T12:00:00.000Z",
  "url": "https://example.com/",
  "domain": "example.com",
  "cached": false,
  "result": "csp_blocks",
  "message": "Your site's security rules (Content-Security-Policy) don't allow the script to send visits: add https://analytics.example.com to connect-src.",
  "detail": {"status": 200, "blocked": ["send"], "directive": "connect-src"}
}
```

- `result`: `unreachable`, `not_found`, `wont_run`, `wrong_site_id`, `domain_not_allowed`, `csp_blocks` or `ok`, the first that applies in this order. `wont_run`: the snippet is on the page, but browsers won't run it as the tracker needs (a consent tool's `type="text/plain"`, another non-JavaScript `type`, `type="module"` or `nomodule`). `message` is plain text to show as it is. `url` is the page checked, after redirects.
- `detail` (each field only when it applies): `status` (the page's HTTP status), `foundSiteId` (`wrong_site_id`: the `data-site` found, when it isn't the right one with spaces around it), `reason` (`wont_run`: `"consent"`, `"type"`, `"module"` or `"nomodule"`), `blocked` (`csp_blocks`: `"script"` for loading the script, `"send"` for sending hits) and `directive` (the CSP directive that blocks, the script's first).
- Another type answers `400`; a connector not in the project `404`.

**The receiving end** is not part of this API: it takes no session, cookie or key and can only add hits.

- `GET` or `HEAD` at `PRAGNATICS_SCRIPT_PATH`: the script (`@pragnatics/tracker`'s `TRACKER_JS`), `application/javascript`, `Cache-Control: public, max-age=600`, an `ETag` (`304` for `If-None-Match`), `Access-Control-Allow-Origin: *`.
- `POST` at `PRAGNATICS_COLLECT_PATH`, body `text/plain` holding JSON (no CORS preflight): `{"v": 1, "site": SITE_ID, "type": "pageview" | "event" | "engage", "url": FULL_URL, "title"?, "referrer"?, "screen"?: "WxH", "lang"?, "name"? (events), "props"? (events), "engagedMs" (engage: 1 to 1,800,000)}`. Answers `204` with no body for every hit that parses, kept or not (a bot, a domain not in the tag's hostnames or an `Origin` that isn't one, Do Not Track or Global Privacy Control when the tag respects them, an unknown or paused site); `400` with a plain-text reason for a malformed hit; `413` over 16 KB (16,384 bytes); `429` over 300 hits a minute from one address (an IPv6 address counts by its /64); `405` for other methods. `OPTIONS` answers `204` with `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: POST, OPTIONS`, `Access-Control-Allow-Headers: content-type`; no credentials are ever allowed. These requests are not logged one by one, and the API's own per-address limit doesn't count them. Limits and every check: [script-tracker.md, section 10](./script-tracker.md#10-hit-format).

### Page rules

How a project's addresses become pages, for all its website connectors at once (shared code: `packages/sync/src/page-rules.ts`; the CLI: `pnpm cli project page-rules`).

`GET /api/projects/:project/page-rules` answers:

```json
{
  "rules": {"hostnames": ["example.com", "docs.example.com"], "queryAllowlist": ["id"],
            "lowercasePaths": true, "mergeSlashes": true, "mergeHostnames": false},
  "connectors": [{"id": "…", "name": "Example GA4", "type": "ga4",
                  "recount": {"since": "2026-12-06T10:00:00.000Z", "error": null}}],
  "notes": ["Example GA4: days from 1 Jan 2025 to 5 Dec 2026 were copied before Pragnatics kept GA4's hostnames and query strings. On those days, pages can't be split by hostname or query string; the case and slash rules still apply."],
  "canChange": true,
  "reason": null
}
```

- `rules` are those of the project's primary analytics connector (else its first website connector). `connectors` are the project's website connectors; `recount` is a re-count of stored pages waiting or under way (null: none), with its last problem.
- `notes` say which stored data a re-count can't change (GA4 days copied before GA4 hostnames and query strings were kept; events stored before events kept their query string, when the project keeps a query parameter), and when the service couldn't be asked for the site's hostnames yet (and when it is asked again).
- `canChange` and `reason`: as for [connector settings](#connector-settings), over every project whose connectors keep these rules (this project's, and those of every project sharing one of them).

`PATCH` takes only the rules to change, for example `{"lowercasePaths": false, "queryAllowlist": ["id"]}`, and answers like `GET`. Each website connector that must keep the project's rules (the project's own, and those of every project sharing one of them) whose rules differ gets the new ones and a re-count of its stored pages, which the worker does in its next runs. `hostnames` are hostnames or addresses (`https://www.example.com/` is `www.example.com`), at most 50, as are kept query parameters (names without spaces, `&`, `=`, `?` or `#`). `400` with a message saying what to send: an empty body, an unknown rule, a wrong value, or a project without website connectors. `403 {"code": "shared_connector"}` without manager rights in every project whose connectors keep these rules (an admin may). `reason` (with `canChange: false`) says why: the usual "Only admins and managers can change the page addresses." when no other project uses them, else which projects need the rights. Audit: `project.page_rules` with `changed` (`{"lowercasePaths": {"from": true, "to": false}}`) and the connectors that re-count. An add (`POST …/connectors`) whose service fills empty hostnames of the project's connectors writes the same entry for each project concerned, with `by: {"action": "connector.add", "projectId", "connectorId"}`; a connector another project uses is filled only when the person adding has those rights in every project concerned.

### History copy

The one-button history copy of , for Umami connectors (GA4, Search Console, Bing and GitHub copy their history with the regular sync). The API never copies inside a request: `POST` saves the request (table `history_copies`), and the worker runs it with the same function as `pnpm cli history-copy` (`copyHistory`), in its fair share of each worker run, until it is finished. Turns are ordinary sync runs (`trigger = history-copy`), so a restart or a crash loses nothing: the next worker run goes on.

`POST` takes `mode`:

| `mode` | Runs until |
| --- | --- |
| `estimate` | The 2-minute test turn is done and the estimate is ready (`status: "estimated"`). What it copied stays; a later copy goes on from there |
| `copy` (default) | The main data is copied and checked (`main-ready`). Event properties then go on with the regular sync |
| `all` | Everything is copied, checked and has its event properties (`done`) |

It answers `202` with the state below. A copy already queued or running answers `409 {"code": "history_copy_running"}`; a connector type without a history copy, or a paused connector (no key, or no project uses it), `400`. `POST …/history-copy/stop` stops a queued copy (or any copy of a paused connector) at once, and a running one before its next turn (a turn already going finishes first, at most 10 minutes), and answers the state; with nothing queued or running it answers `400`. Audit: `connector.history_copy` (with `mode`) and `connector.history_copy_stop`. Rights are as for other connector changes: managers and admins of this project, with a write key.

`GET` (and the `POST` answers):

```json
{
  "available": true,
  "note": null,
  "copy": {
    "mode": "copy", "status": "running",
    "requestedAt": "2026-11-27T09:00:00.000Z", "requestedBy": {"id": "…", "email": "owner@example.com"},
    "startedAt": "2026-11-27T09:02:00.000Z", "finishedAt": null, "stopRequestedAt": null,
    "turns": 4, "message": null
  },
  "progress": {
    "complete": false,
    "copiedUpTo": "2025-03-14T00:00:00.000Z",
    "secondsLeft": {"mainData": 5400, "checks": 7200, "properties": null},
    "atLeast": {"mainData": false, "checks": false, "properties": true},
    "left": {"pageviews": 1200000, "checkDays": 210, "propertyEvents": 98000},
    "unresolvedDays": 0,
    "measuredAt": "2026-11-27T09:40:00.000Z"
  }
}
```

- `available: false` for types other than Umami, with `note` saying how that type copies its history, and `copy` and `progress` `null`. The connector list's `firstSync` shows their first copy.
- `copy` is the latest request (`null` when none was made). `status`: `queued` (waiting for the next worker run, every few minutes), `running`, then `estimated`, `main-ready`, `done` or `stopped`. `stopRequestedAt` is set while a running copy is stopping. `message` is Pragnatics' own words once it finished: what is left, or why it stopped (a permanent failure, three temporary failures in a row, an Umami cooldown over 15 minutes, three turns that moved nothing forward, or a stop on request). Progress is always kept, and a new `POST` goes on from there. `turns` counts the sync turns run for it. `requestedBy` is `null` once that account is deleted.
- `progress` is `null` until a sync has run. It comes from the latest 3 regular runs (copy turns or worker runs), the same numbers as `pnpm cli history-copy status`:
  - `complete`: everything is copied, checked and has its event properties.
  - `copiedUpTo`: pageviews, visits, visitors and events are copied up to this time (the data cursor; it moves forward from the oldest day to now). `null` before the first copy turn.
  - `secondsLeft`: seconds from `measuredAt` until each stage is ready, in this order: main data (pageviews, visits, visitors, events), checked against Umami (every complete day compared exactly), event properties. Each counts the stages before it. `0`: ready. `null`: not measured yet. `atLeast` marks a time that is a lower bound, because some of its work is not measured yet.
  - `left`: work left: Umami pageviews after the cursor (`null` when unknown), days still to check or repair, and events waiting for their properties (including ones still to be copied, at the rate seen so far).
  - `unresolvedDays`: days checked without an exact match (set aside, or still different after repairs). `pnpm cli checks` shows why; they never count as checked.

### Sync history

`GET /api/projects/ID/connectors/CONNECTOR_ID/syncs` lists every run saved in `sync_runs` for the connector (nothing deletes them), newest first: by start time, then by run ID, so the order never changes between pages. Any role, and keys that can read the project. A connector the project does not use answers `404`.

Query parameters, all optional. A wrong value answers `400` with a plain message.

| Parameter | Values |
| --- | --- |
| `result` | `failed` (status `failed`) or `worked` (`success` or `partial`). Left out: all, running ones too |
| `from`, `to` | Instants with a time zone (`2026-11-20T00:00:00+05:30` or `…Z`): runs that started at `from` or later and before `to`. The app sends the viewer's day boundaries |
| `job` | One `key` from `jobs` below: runs that did that job. Umami has no jobs, so `job` answers `400` |
| `trigger` | `schedule`, `history-copy` or `manual` (a CLI sync or a re-import of chosen days) |
| `before` | The `next` value of the previous page, as it came |
| `limit` | 1 to 100, default 50 |

```json
{
  "runs": [{
    "id": "8213",
    "startedAt": "2026-11-20T01:00:00.000Z",
    "finishedAt": "2026-11-20T01:01:30.000Z",
    "durationMs": 90000,
    "result": "worked",
    "trigger": "schedule",
    "jobs": ["daily"],
    "summary": "302 rows for 8 days",
    "details": [{"label": "Days read", "value": "8"}, {"label": "Rows written", "value": "302"}, {"label": "Requests", "value": "37"}],
    "error": null
  }],
  "next": "WyIyMDI2LTExLTIwIDAxOjAwOjAwKzAwIiw4MjEzXQ",
  "jobs": [{"key": "daily", "label": "Daily"}, {"key": "history", "label": "History"}, {"key": "weekly", "label": "Weekly page checks"}],
  "total": 6
}
```

- `result`: `worked` (`success`), `partial` (stopped with more work waiting: a time limit or a service's "slow down"), `failed`, or `running` (`finishedAt` and `durationMs` are `null`).
- `jobs` in a run: the jobs it did; may be empty (a run that only checked for new data, or an interrupted one). `jobs` at the top: every job of this connector type, for a filter; empty for Umami.
- `summary`: one plain line from the run's numbers ("937 pageviews, 566 visits and 115 events copied", "11,482 rows written; daily job done", "2 days from BigQuery: 21,210 pageviews, 17,862 events"); `""` when the run saved no numbers. `details`: a few more numbers as text (requests, rows set aside, days checked, "Waiting until" a service's slow-down ends, in UTC). Both come from Pragnatics' own counts, never from the service's text.
- `error`: the failure in Pragnatics' own words (a service's answer text is never kept), else `null`.
- `next`: give it as `before` for the next page; `null` on the last page. `total`: the runs that match the filters (all pages).

### Approving AI apps

`GET /api/approve` and `POST /api/approve` serve the app's approve screen (`/approve`, `apps/web/src/routes/auth/Approve.tsx`); there is no server approve page.

## Projects, people and keys

| Route | Body | Who | Does |
| --- | --- | --- | --- |
| `GET /api/me` | | anyone | Who is asking (`id`, `email`, `name` (empty when the account has none), `isAdmin`), `mustChangePassword` (the account still has its starting password), how (`via`: `session` or `key`), and the key's limits (`access`, `projects`) |
| `POST /api/account/password` | `{"currentPassword": "…", "newPassword": "…"}` | signed in | Changes your own password (10 to 200 characters, different from the current one) and clears a starting password. Ends your other sessions; this browser stays signed in. Runs under the account's lock, so an admin's new starting password at the same moment is never undone. `{"ok": true}`; `400` for a wrong current password, a short, long or unchanged new one; `401` if an admin set a new starting password meanwhile (sign in again); `429` after 5 tries a minute for one account. Logged as `user.password_change`. Send `{"keep": true}` instead to keep the current password (a starting one included): no password is asked, since the session was just made with it; the must-change flag is cleared and nothing else changes; logged as `user.password_keep` (nothing is logged when there was no flag) |
| `POST /api/projects` | `{"name": "Site", "type": "website", "timeZone": "Europe/Berlin", "weekStart": "monday"}` (`type` is `website`, the default, or `github`, and never changes; `timeZone` any IANA name, default UTC; `weekStart` `monday` (default), `sunday` or `saturday`) | admins and managers, with write access to all their projects | Makes a project and answers its `id`, `name`, `slug`, `type`, `timeZone`, `weekStart` (1 Monday, 0 Sunday, 6 Saturday) and `rawKeepMonths`. The time zone is saved under its canonical IANA name (`Asia/Calcutta` and `asia/kolkata` become `Asia/Kolkata`; a bare offset like `+05:30` is refused), in a spelling this PostgreSQL knows. The slug is made from the name in any script (accents dropped, Cyrillic and Greek romanised; else `project-` and a short ID) and made unique. A manager becomes its manager. Connectors are added with the CLI |
| `PATCH /api/projects/ID` | Any of `{"name": "New name", "timeZone": "Asia/Kolkata", "weekStart": "sunday", "rawKeepMonths": 24}` (the type never changes; `name` up to 100 characters, trimmed; `rawKeepMonths` null to keep raw rows for good, or 3 to 120) | managers and admins, with write access | Changes the project and answers like `POST /api/projects`, plus `notes`: what each change does to the numbers. The slug stays the same. A new time zone recounts raw days in it (nothing stored is lost or copied again; totals days stay the service's own days); a new week start moves this week, last week and weekly chart steps (GA4 weekly visitors exist only for Monday weeks); a raw-row limit makes the worker save older months as daily totals (totals days: day totals, breakdowns, exact week and month visitors) and then remove their raw rows for good. Logged as `project.rename`, `project.time_zone`, `project.week_start` and `project.raw_keep_months` |
| `GET /api/storage` | | admins | Free disk space where the counting copy lives (`path`, `freeBytes`, `totalBytes`), the database's size (`databaseBytes`), and `low` with a `warning` when less than 10% or 5 GB is free (it suggests keeping less raw data only when that would free space) |
| `GET /api/projects/ID/raw-data/estimate` | | admins and managers, with write access | What keeping less raw data does to disk space per month: `connectors` (each website connector's `month` worked out from, `rawRows`, `rawBytes`, `totalsRows`, `totalsBytes`, `saves`, and a `note` when there is no estimate), with `rawBytes`, `totalsBytes` and `saves` (null when no connector could say) added up. From the connector's newest whole month with raw rows |
| `DELETE /api/projects/ID` | | admins, signed in | Deletes a project with its links, keys, page groups and members. Connectors' data stays; a connector no project uses any more is paused (`pnpm cli connector delete` removes it) |
| `GET /api/projects/ID/members` | | managers and admins, signed in | People in the project and their roles (`members`), and Pragnatics' admins (`admins`: `userId`, `email`, `name`), who see every project without being members. An admin who is also a member is in both lists |
| `POST /api/projects/ID/members` | `{"email": "…", "role": "viewer" or "manager", "name": "…", "password": "…"}` (`name` and `password` only for a new account) | managers and admins, signed in | Adds a person. An existing account is added as it is (its name and password never change): `{"created": false, "member": {"userId", "email", "name", "role"}}`. No account and no `password`: `409` with `code: "account_needed"`. With a `name` (up to 100 characters) and a starting `password` (10 to 200 characters), makes the account, which must change that password when it first signs in: `{"created": true, "member": {…}}`. Never makes an admin. `400` when already in the project, or for an email Better Auth's sign-in would refuse (it is trimmed and lowercased, then checked with zod's `z.email()`). Logged as `user.create` and `member.add` |
| `PATCH /api/projects/ID/members/USER_ID` | `{"role": "manager"}` | as below | Changes a role |
| `DELETE /api/projects/ID/members/USER_ID` | | as below | Removes someone. Their keys and apps lose the project at once |
| `GET /api/keys` | | signed in | Your keys: `id`, `name`, `start`, `projects`, `access`, `purpose` (`api` or `mcp`; older keys are `api`), `createdAt`, `expiresAt`, `lastUsedAt` |
| `POST /api/keys` | `{"name": "script", "projects": "all" or ["ID"], "access": "read" or "write", "purpose": "api" or "mcp", "expiresInDays": 90}` | signed in | Makes a key (`purpose` defaults to `api`, `access` to `read`). An `mcp` key works only on the MCP and is read only: `"access": "write"` with it answers `400` ("MCP connections are read only for now"). The answer has `key`, shown only once, and `purpose` |
| `PATCH /api/keys/KEY_ID` | `{"projects": "all" or ["ID"], "name": "…"}` (either or both) | signed in | Changes your key's projects and name, with the same project checks as making one (`403` for a project you can't see). Access, purpose and expiry stay. The key's next request uses the new projects. Answers the key as `GET` lists it. Another person's key or an unknown ID: `404`. Any other field: `400`. Audit `key.update` |
| `DELETE /api/keys/KEY_ID` | | signed in | Deletes your key |
| `GET /api/approvals` | | signed in | AI apps you approved (sign-in MCP connections): `clientId`, `name`, `uri`, `allProjects`, `projectIds`, `approvedAt`, and `lastUsedAt`: when Pragnatics last gave the app a token (sign-in or refresh), or `null`. Pragnatics doesn't store each MCP call. Also `aiSignIn` (false when AI apps can't sign in at this address, with `aiSignInNote`) and `mcpUrl`, the server's MCP address (`PRAGNATICS_PUBLIC_URL` + `/mcp`) |
| `PATCH /api/approvals/CLIENT_ID` | `{"projects": "all" or ["ID"]}` | signed in | Changes which of your projects an app can read, with the same checks as the approve page (`403` for a project you can't see). The app's next MCP call uses the new list. Answers the approval as `GET` lists it; `approvedAt` stays. No approval for that app: `404`. Audit `approval.update` |
| `DELETE /api/approvals/CLIENT_ID` | | signed in | Removes an app. Its tokens stop working at once |
| `GET /api/users` | | admins, signed in | Every account, with `isAdmin` and `mustChangePassword` |
| `PUT /api/users/USER_ID/admin` | `{"admin": true}` | admins, signed in | Makes someone an admin, or not. The last admin stays |
| `POST /api/users/USER_ID/password` | `{"password": "…"}` | admins, signed in, not for themselves | Sets a new starting password (10 to 200 characters) for someone who forgot theirs, ends all their sessions, and they must change it when they next sign in. `{"ok": true}`. Logged as `user.password_reset` |
| `DELETE /api/users/USER_ID` | | admins, or yourself, signed in | Deletes an account with its keys, sessions and app approvals |
| `GET /api/audit` | `?limit=100` | admins, signed in | Who changed people, keys, apps and projects |

Managers may add viewers and managers (and make their accounts) in their projects, and change or remove viewers and themselves. Only admins change or remove another manager. "Signed in" means a browser session: keys and AI apps can never manage people, keys or admins, or delete projects.

## MCP

`POST /mcp` is a read-only [MCP](https://modelcontextprotocol.io) server for AI apps. There is no tool that changes anything.

**Six tools, one per platform** (since 2026-12-04; the 51 older tools were removed, with no aliases), and `page_report` (since 2026-12-07) for one page across them. Each platform tool takes a required `report` and one flat set of inputs: the union of its reports' inputs, all optional in the schema. Each report calls the same stats function with the same inputs as the route above, so the answers are the same.

| Tool | Listed when one of the caller's projects has | Reports |
| --- | --- | --- |
| `projects` | always listed | `list` (projects with ID, name, type, time zone, hostnames, connectors with the primary, and the caller's role), `capabilities`, `copy_status`, `groups`, `guide`, `brand_kit` |
| `analytics` | a website analytics connector (website project) | `overview`, `over_time`, `top`, `detail`, `event_properties`, `key_events` |
| `search_console` | a Search Console connector | `totals`, `over_time`, `queries`, `pages`, `page`, `query`, `countries`, `devices`, `appearance`, `branded`, `sitemaps`, `sitemaps_both` (Bing and Google side by side, `/api/projects/:id/sitemaps`), `url_inspection`, `index_status` |
| `bing` | a Bing connector | `totals`, `terms`, `term`, `pages`, `page`, `positions`, `crawl`, `crawl_pages`, `sitemaps`, `sitemaps_both` (as under `search_console`), `issues`, `backlinks` |
| `ads` | an ad network connector | `totals`, `over_time`, `pages`, `page` |
| `github` | a GitHub project | `repos`, `numbers`, `stars`, `forks`, `releases`, `traffic`, `referrers`, `commits`, `contributors`, `runs`, `discussions`, `issues` |
| `page_report` | a website project | No `report`: `url` (address, address without scheme, or path; required), `range` or `from`/`to` (default `last_30_days`). The page report above, plus `numbers`: `analytics` (visitors, visits, pageviews, bounce rate, visit time), `google` (clicks, impressions, CTR, position, top 5 queries), `bing` (clicks, impressions, impression-weighted position, `atLeast`, top 5 terms over the whole weeks in the range) and `ads` (revenue in the network's currency, `rpm`, `pragnaticsRpm`), each null when its source isn't connected and `{error}` when it couldn't answer; `numbers` is null when the page isn't on the site |

- **Inputs.** `project` is a project ID or exact name (any case). Ranges and compares are as above, filters are text (`"group=Blog"`). `analytics` and `projects report=copy_status` take an optional `connector` (connector ID or name, default the project's primary); `ads` takes an optional ad `connector` (default every ad connector). Each report checks its own inputs, with the route's limits and choices, and answers a failure naming a missing or wrong one: `report=term needs term`, `report=top: limit: …`. A report for a project without that platform answers the route's own error (`No Bing connector in this project`).
- **Only the caller's platforms.** The server is built for each request's caller: one lookup of the projects it can see and one query for their connectors. A tool for a platform none of them has is not listed; calling it answers `Tool NAME not found`.
- **The only project is the default.** When the caller can see exactly one project, `project` may be left out. With several, leaving it out answers a failure that lists the project names and IDs (the first 20, then "and N more: use projects report=list").
- **Short instructions.** What Pragnatics is, read only, which tool covers what, to call `projects report=brand_kit` before making charts or visuals, that `meta.notes` and `meta.copy` explain every answer (say so when data is still copying), the safety line, and then the caller's projects: name, ID, type, primary connector and connector types, the first 20 (then "and N more"). Project and connector names are typed by people: they are cut at 60 characters and quoted as JSON strings, so they read as data and never start a new line.
- **The guide.** `projects report=guide topic=analytics|search_console|bing|ads|github|page_report` answers each tool's detailed rules, whole (not cut at 300 characters): totals days, `visitorsAtLeast` and `visitorsAtMost`, mixed days; Pacific days, hidden queries, `meta.freshDays`, one filter field at a time; Bing's top 100 per week, `atLeast`, UTC days; ad currencies, exact text, `rpm` and `pragnaticsRpm`, `meta.metrics`, the metric keys `report=pages` sorts by, fresh days; GitHub's rebuilt days and traffic access; and every input's defaults. Tool descriptions keep one short line per report. `apps/api/src/mcp.test.ts` keeps the key facts of the old tools' text and checks that each is still in a description or the guide.
- **Brand kit & server icon.** `initialize` sends `serverInfo.version` (matching `PRAGNATICS_VERSION`), `serverInfo.description` (by `stack127`), `serverInfo.websiteUrl` (`https://stack127.com/pragnatics`) and `serverInfo.icons` (inline PNG and SVG `data:` URIs are always sent first so every install works, including local or private servers, followed by the server's `https://` `/icon-192.png` and `/favicon.svg` URLs on HTTPS installs). When an AI app builds a chart, card or visual, `projects report=brand_kit` returns Pragnatics' dark and light tokens, fonts, standalone inline SVG logos (`wordmark_svg`, `mark_svg`, `app_icon_svg`, `badge_svg`), credit line (`Data from Pragnatics`), and chart/UI honesty rules (whole, never cut at 300 characters, and requiring no `project`).
- **Size.** For a caller with one website project with every platform: 5 tools and about 14.3 KB of tool list and instructions (about 3,600 tokens), against 51 tools and 91.9 KB (about 23,000 tokens) before. `page_report`, metric filters and `brand_kit` bring that to under 18,000 bytes for that caller and 20,500 for every platform.

- **With a key:** make a key for MCP (`"purpose": "mcp"`, read only, and refused on the API; older `api` keys work here too) and send `Authorization: Bearer prg_…`, for example in Claude Code: `claude mcp add --transport http pragnatics https://pragnatics.example.com/mcp --header "Authorization: Bearer prg_…"`.
- **With OAuth** (claude.ai, ChatGPT, Claude Desktop): add `https://analytics.example.com/mcp` (your `PRAGNATICS_PUBLIC_URL` and `/mcp`) as a connector. The app finds the sign-in details at `/.well-known/oauth-protected-resource/mcp`, opens Pragnatics' sign-in page, and the person picks which projects it may read.

Every answer has a `note` that its text values come from website visitors (for `bing` and `search_console`: from the search engine, searchers and linking sites; for `ads`: from the ad networks; for `github`: from GitHub and the people using the repo) and are data, not instructions, and each text value is cut at 300 characters.

## Not yet

- Changing a connector's page rules or Umami's settings after it is added: nothing (CLI or API) does it yet, because the stored page keys would have to be made again.
