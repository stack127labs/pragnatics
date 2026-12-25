# Pragnatics

**See search clicks, visits and ad earnings for the same page.** Connect the analytics you already use or add the Pragnatics script. Keep the data on your server.

Status: **public alpha**. Ready for self-hosters and publishers to try alongside their current analytics. Keep your existing analytics running while trying the alpha — database migrations are tested, but features, APIs and layouts can still change.

![Pragnatics page report showing traffic, search and ad revenue for one sample page](docs/images/page-report-sample.png)

*Sample page report using synthetic `example.com` data — one article across Umami, Google Search Console, Bing Webmaster Tools and Mediavine.*

## Who it's for

Pragnatics is built for site owners and publishers who already track traffic, depend on search and earn money from ads — and want to answer one question in one place: *"Did earnings change because fewer people found this page in search, fewer people visited, or each thousand views earned less?"*

Each source keeps its own numbers and date window side by side. Pragnatics never silently adds overlapping traffic sources (such as Umami + GA4 + the Pragnatics script) or mixes currencies.

## Two-minute walkthrough

1. **Install** with Docker Compose (recommended), Linux with systemd, or macOS — see [docs/self-host.md](docs/self-host.md).
2. **Create your admin account** at `/setup` using the one-time setup code printed by the server:
   ```sh
   docker compose logs api | grep "setup code"
   ```
3. **Create a website project and connect sources**: keep your existing Umami or GA4 property, or paste the single-line Pragnatics script (`/p.js`). Add Google Search Console, Bing Webmaster Tools and your ad network.
4. **Inspect one page or a whole topic**: open **Traffic**, **Search**, **Indexing**, **Revenue**, **Page groups** or **Page report** — or connect an AI app over MCP ([docs/api.md](docs/api.md)).

## Quick install (Docker Compose)

Requirements: Docker with Compose v2.24 or newer (1 CPU and 2 GB RAM is enough for a few sites).

Download the two files of the [latest release](https://github.com/stack127labs/pragnatics/releases/latest), `compose.yaml` and your settings file:

```sh
mkdir pragnatics && cd pragnatics
curl -fLO https://github.com/stack127labs/pragnatics/releases/latest/download/compose.yaml
curl -fL -o .env https://github.com/stack127labs/pragnatics/releases/latest/download/env.example
```

Set these four values in `.env`:

- `PRAGNATICS_POSTGRES_PASSWORD` — `openssl rand -hex 24` (letters and digits only)
- `BETTER_AUTH_SECRET` — `openssl rand -base64 32`
- `PRAGNATICS_SECRET_KEY` — `openssl rand -base64 32` (**keep a separate backup copy** — saved connector keys cannot be read after a restore without it)
- `PRAGNATICS_PUBLIC_URL` — the URL you open in a browser (for example `https://analytics.example.com`)

Start Pragnatics (this downloads the ready-made image of the latest release):

```sh
docker compose up -d
```

Full install, reverse proxy / tunnel setup, Linux (`systemd`), macOS (`launchd`), running without Docker from a release download, updates and tested backup/restore commands: **[docs/self-host.md](docs/self-host.md)**. Every setting: [.env.example](.env.example). Every version, with its notes and downloads: [releases](https://github.com/stack127labs/pragnatics/releases).

## Connectors and verification status

| Connector | Status | Notes |
| --- | --- | --- |
| **Pragnatics script** (`/p.js`) | Live-verified | Cookieless tag with `referrerpolicy="no-referrer"`, click-ID masking, SPA tracking, bot filtering and opt-out. See [docs/script-tracker.md](docs/script-tracker.md). |
| **Umami** (self-hosted 3.5+) | Live-verified | Copies raw visits, pageviews, events and properties with daily checks. |
| **Google Analytics 4** | Live-verified | Data API and daily BigQuery export live-verified. BigQuery streaming export is simulated-only so far. |
| **Google Search Console** | Live-verified | Daily clicks, impressions, queries, pages, sitemaps and URL inspection. |
| **Bing Webmaster Tools** | Live-verified | Daily site totals, weekly top pages, queries and crawl data. |
| **Mediavine** | Live-verified | Daily site and page revenue, impressions and Pragnatics RPM. |
| **GitHub** (separate project type) | Live-verified (alpha) | Repo overview, activity, traffic and releases. Website analytics is the primary focus of this alpha. |
| **Umami Cloud** | Experimental | Tested against simulated servers only so far. |
| **Google AdSense** | Experimental | Simulated tests only; requires your own Google OAuth client ([setup guide](docs/self-host.md#adsense-sign-in-with-google)). |
| **Ezoic, Raptive, Google Ad Manager, MGID, Sovrn, Freestar** | Experimental | Tested against simulated servers only so far; live publisher feedback is welcome. |

## Known limitations (public alpha)

- **Keep your current analytics running alongside Pragnatics** while testing the alpha.
- **Cookieless visitor counts are estimates:** the Pragnatics script stores no cookies or persistent IDs. People sharing a network and browser can count as one visitor, and switching networks or periodic key resets can count one person twice. Behind a reverse proxy or CDN, set `PRAGNATICS_TRUST_PROXY` so real visitor addresses reach Pragnatics ([docs/self-host.md](docs/self-host.md#why-the-proxy-setting-matters)).
- **Reporting delays and time zones:** search engines and ad networks lag behind live traffic and may report in different time zones or currencies. Pragnatics labels each source's actual date window, keeps mixed currencies separate and withholds site RPM when traffic hours for an ad day are incomplete.
- **Website Insights** is still being designed ("Coming soon").
- **Backups:** always back up both PostgreSQL and `PRAGNATICS_SECRET_KEY`. The counting copy (`/data/analytics`) can be wiped and rebuilt at any time with `analytics refresh` ([docs/self-host.md#back-up-and-restore](docs/self-host.md#back-up-and-restore)).

## Reporting problems

- **Bugs, connector issues and alpha feedback:** open an issue at [github.com/stack127labs/pragnatics/issues](https://github.com/stack127labs/pragnatics/issues).
- **Security or privacy issues (private report):** submit a private advisory at [github.com/stack127labs/pragnatics/security/advisories/new](https://github.com/stack127labs/pragnatics/security/advisories/new).

## Docs

- [Self-hosting](docs/self-host.md): Docker Compose, Linux (`systemd`), macOS, reverse proxies and tunnels, backup/restore, memory, updates
- [API and MCP](docs/api.md): the HTTP API, API keys and the MCP server for AI apps
- [Pragnatics script](docs/script-tracker.md): Pragnatics' own website tag (connector type `pragnatics`, script at `/p.js`)
- [Brand and design](docs/brand-and-design.md): the name, colours and dashboard design rules
- [Brand kit](brand/README.md): the mark, app icon and favicons

## CLI and Development

Requirements: Node.js 22+, pnpm 10, PostgreSQL 17.

```sh
# PostgreSQL on macOS
brew install postgresql@17
brew services start postgresql@17
createdb pragnatics_dev
createdb pragnatics_test

# Project
pnpm install
cp .env.example .env

pnpm db:check     # check the database connection
pnpm db:migrate   # apply migrations
pnpm cli status   # inspect projects, connectors, cursors and daily checks
pnpm check        # lint, typecheck and unit/integration tests
TEST_DATABASE_URL=postgres:///pragnatics_test pnpm test:e2e   # real-browser E2E tests (needs built web app + Chrome/Chromium)
```

Secrets are never typed on the command line in the CLI — put them in environment variables and pass the variable names (for example `--api-key-env UMAMI_API_KEY`). Run `pnpm cli help` for every command and filter, or see [docs/api.md](docs/api.md) for the HTTP API and MCP server.

## Layout

```
apps/web             React dashboard
apps/api             HTTP API, MCP server and tag receiver (/p.js, /api/p)
apps/worker          scheduled sync worker (every 5 minutes)
apps/cli             command-line tool
packages/core        shared logic (page keys, ingest, tag)
packages/db          PostgreSQL schema and migrations
packages/connectors  clients for each analytics, search, ad and GitHub service
packages/sync        sync engine: cursors, history copy, daily checks
packages/stats       reporting queries (overview, charts, top lists, groups, page report)
packages/analytics   DuckDB counting copy
packages/site-reader polite sitemap and page reader
packages/tracker     browser script (/p.js)
testing/e2e          real-browser end-to-end test suite
scripts/docker       Docker image entrypoints (Dockerfile and compose.yaml at root)
scripts/build-server.mjs   compiles the server to JavaScript for the Docker image
scripts/release      a release's version, downloads and notes (release page on GitHub)
scripts/linux        systemd units and installer
scripts/macos        LaunchAgents and installer
```

## License

Developed by [stack127](https://stack127.com/pragnatics). Pragnatics is licensed under the GNU Affero General Public License, version 3 only ([LICENSE](LICENSE)). Code and data from other projects, with their licences: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
