# AGENTS.md — Pragnatics

Contributor and coding-agent guidelines for the Pragnatics repository.

## Core rule: build for every self-hoster

- Design, fix and test everything for any site, traffic volume, time zone and combination of connectors. Never hardcode assumptions for one site or time zone.
- Never put real site names, real user data, or secrets in code, tests, docs or screenshots. Use neutral examples (`example.com`, `"Example Site"`, `"Guides"`).

## What Pragnatics is

- **Pragnatics** is the product name (use in UI, docs and messages). Code uses lowercase `pragnatics` (npm scope `@pragnatics/*`, env vars `PRAGNATICS_*`).
- Self-hosted open-source analytics bringing website traffic, search performance, crawling/indexing, ad revenue and GitHub repository stats into one PostgreSQL + DuckDB server, with a web dashboard, HTTP API, CLI and MCP server.
- **Connectors:** Umami (self-hosted and Cloud), Google Analytics 4 (Data API + optional BigQuery export), Pragnatics' own tag (`/p.js`), Google Search Console, Bing Webmaster Tools, ad networks (AdSense, Mediavine, Ezoic, Raptive, Google Ad Manager, MGID, Sovrn, Freestar), and GitHub (separate project type).

## Product rules

- **Exact or honest.** Prefer exact numbers. When a number cannot be exact (for example GA4 multi-day unique visitors without BigQuery), label it plainly (`≥` / "at least …") with a short explanation. Never show `"vs 0"` when there is no earlier data, never mix incompatible currencies, and never inflate site RPM on incomplete days.
- **Short, plain UI messages.** Use one or two plain sentences a non-technical site owner understands. Keep technical details behind a disclosure or in API/MCP metadata.
- **Every connector, every setup.** Consider tag-only, Umami-only, GA4-only (with and without BigQuery), search-only, ad-only (same and mixed currency), and mixed projects across different time zones, with and without page groups.
- **Controls never move.** Repeatedly clicked controls keep fixed positions across loading, empty and error states.
- **Never sum overlapping traffic connectors** (Umami + GA4 + Pragnatics tag). Show them side by side. Google + Bing clicks (with clear date windows) and ad networks in the same currency may be combined.
- **Privacy first.** No tracking cookies or persistent IDs in `/p.js`, no IPs stored, no external asset requests at view time (fonts and icons are bundled).
- Follow [docs/brand-and-design.md](docs/brand-and-design.md) for UI changes (light and dark themes, mobile and desktop).

## Repository layout

- `apps/web` — React dashboard (`@pragnatics/web`)
- `apps/api` — HTTP API, MCP server, and tag collector (`/p.js`, `/api/p`)
- `apps/worker` — scheduled sync worker
- `apps/cli` — command-line tool
- `packages/connectors` — outside service clients
- `packages/sync` — sync engine, page rules, setup and connector settings
- `packages/stats` — overview, charts, top lists, groups and page reports
- `packages/analytics` — DuckDB counting copy
- `packages/db` — PostgreSQL schema and migrations
- `packages/core` — shared page keys, ingestion and tag logic
- `packages/site-reader` — polite sitemap, crawling and page checks
- `packages/tracker` — browser tag script (`/p.js`)
- `testing/e2e` — real-browser end-to-end tests (`pnpm test:e2e`)
- `docs/` — [self-host.md](docs/self-host.md), [api.md](docs/api.md), [script-tracker.md](docs/script-tracker.md), [brand-and-design.md](docs/brand-and-design.md). Keep docs accurate when behaviour changes.

## File structure

- **Keep files small.** Aim for under about 500 lines. Split a file before it passes 1,000.
- **A big module is a door file plus a folder of the same name.** `packages/stats/src/totals.ts` holds the module's overview comment and only re-exports from `packages/stats/src/totals/*.ts`, where the code lives. Code outside the folder imports the door, never a file inside the folder. Files inside the folder import each other directly, never their own door.
- **Name a file after what it holds** (`rank.ts`, `sitemap-walk.ts`, `Legend.tsx`), and start it with a one-line comment that says so. A new export goes in the file of its topic and is added to the door's list.
- **No import cycles between the files of one folder.** Shared types and small helpers sit at the bottom; the public entry functions sit on top.
- **Functions that register many things are cut by topic.** API routes are in `apps/api/src/server/*-routes.ts`, MCP tools in `apps/api/src/mcp/*-tool.ts`, CLI commands in `apps/cli/src/commands/*.ts`. What they share is in that folder's context file (`server/context.ts`, `mcp/context.ts`, `mcp/tools-context.ts`, `apps/cli/src/lib/`). Add a new route, tool or command to the file of its topic.
- **Database tables** are in `packages/db/src/schema/*.ts`, one file per area; `packages/db/src/schema.ts` re-exports them all.

## Compiled build and releases

- **The Docker image runs compiled JavaScript**, not the TypeScript: `pnpm build:server` (`scripts/build-server.mjs`) compiles each server package into its own `dist/`, and node loads those with `--conditions=pragnatics-compiled`. The Linux and macOS installers, the tests and local runs still use the TypeScript with `tsx`.
- **A package export names both files** in its `package.json`: `{ "pragnatics-compiled": "./dist/NAME.js", "default": "./src/….ts" }`. The build stops when one is missing.
- **A file that finds other files from its own location** (`import.meta.url`) sits directly in `src/`, so the path is the same from `dist/`. The build stops when a deeper file does this.
- **A new runtime file that is not code** (like `packages/db/migrations` or `brand/`) is added to `RELEASE_FILES` in `scripts/build-server.mjs`, or the image won't have it.
- **One version, in every place.** `PRAGNATICS_VERSION` and `RELEASE_CHANNEL` in `packages/core/src/index.ts` and `"version"` in every app's and package's `package.json` say the same version. Change it only with `pnpm release:version 0.2.0` (`scripts/release/version.mjs`), which writes them all. A version before a release ends in `-alpha.N` or `-beta.N`.
- **To release 0.2.0:** run `pnpm release:version 0.2.0`, merge that pull request, then tag the merged commit: `git tag v0.2.0 && git push origin v0.2.0`. The tag is `v` and the version in the code; the workflows refuse any other tag and publish nothing. Never move or reuse a pushed tag: release the next version instead.
- **What a tag publishes.** The image `ghcr.io/stack127labs/pragnatics:0.2.0`, with `:latest` moved to it (`.github/workflows/image.yml`; every push to `main` publishes `:edge`). And the release page, with its notes and the downloads `pragnatics-0.2.0.tar.gz`, `compose.yaml`, `env.example` and `SHA256SUMS` (`.github/workflows/release.yml`, `scripts/release/`). Both first start what they built and check it answers (`scripts/docker/smoke-test.sh`, `scripts/release/smoke-test.sh`), and the page is published only once anyone can download the image.
- **The release page's text** is `scripts/release/notes.mjs` (how to install and update), followed by GitHub's list of merged pull requests (`.github/release.yml`). Give a pull request a title a site owner understands: it is printed there. Running the Release workflow by hand with a tag makes that tag's page again; a page that is there keeps its text.
- **A new file a download needs** is added in `scripts/release/package.mjs`. The docs name `compose.yaml` and `env.example` at `releases/latest/download/…`, so those two names never change.

## Safety and testing rules

- **Never read, print, edit or commit `.env` files or secrets.** Never pass secrets on a command line.
- **Never run destructive tests against a non-test database.** Use a disposable database whose name contains `test` or `e2e` (for example `pragnatics_test`), migrated with `cd packages/db && DATABASE_URL=postgres:///<db> node --import tsx scripts/migrate.ts`.
- No real network calls in unit/integration tests.
- Run database test suites serially per package:
  `TEST_DATABASE_URL=postgres:///<db> pnpm --filter <pkg> exec vitest run --no-file-parallelism`
- Run real-browser E2E tests against a migrated disposable test database after building the web app:
  `pnpm --filter @pragnatics/web build && TEST_DATABASE_URL=postgres:///<db> pnpm test:e2e`
  Add `E2E_COMPILED_SERVER=1` after `pnpm build:server` to run them against the compiled server the Docker image runs.
- Before finishing any change, run `pnpm lint`, `pnpm typecheck`, and the affected test suites.
