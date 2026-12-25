# Install Pragnatics on your own server

Pragnatics is three parts:

- **the server**: the dashboard, the API, the MCP for AI apps, and sign-in. It listens on one port (3100 by default).
- **the worker**: copies data from your connectors. It runs every 5 minutes, does what is due and stops.
- **PostgreSQL 17**: where everything is stored.

The server and the worker also share a folder, the **counting copy**: compact files that answer stats questions in under a second. The worker writes it and the server reads it, so both must use the same folder.

There are four ways to install. Pick one:

| Way | For | Needs |
| --- | --- | --- |
| [Docker Compose](#docker-compose) (recommended) | Any Linux server, a NAS, a Mac or Windows with Docker | Docker with Compose v2.24 or newer |
| [Linux with systemd](#linux-with-systemd) | A Linux server without Docker | Node.js 22+, pnpm, git, PostgreSQL 17 |
| [macOS](#macos) | A Mac that stays on | Node.js 22+, pnpm, git, PostgreSQL 17 |
| [A release download](#from-a-release-download) | A server without Docker where you run the services your own way | Node.js 22+, pnpm, PostgreSQL 17 |

Every version is on the [releases page](https://github.com/stack127labs/pragnatics/releases), with its notes, its Docker image and its files to download.

A small server works: 1 CPU and 2 GB of memory is enough for a few sites. See [Memory](#memory) for big sites.

## Docker Compose

1. Make a folder and download the two files of the latest release: `compose.yaml` (what to run) and your settings file, `.env`:

   ```sh
   mkdir pragnatics && cd pragnatics
   curl -fLO https://github.com/stack127labs/pragnatics/releases/latest/download/compose.yaml
   curl -fL -o .env https://github.com/stack127labs/pragnatics/releases/latest/download/env.example
   ```

   Or get the whole repository, which you need only to [build the image yourself](#build-the-image-yourself): `git clone https://github.com/stack127labs/pragnatics.git && cd pragnatics && cp .env.example .env`.

2. In `.env`, set these four values:

   - `PRAGNATICS_POSTGRES_PASSWORD` — database password, letters and digits only (special characters break the database URL). Generate one with `openssl rand -hex 24`.
   - `BETTER_AUTH_SECRET` — signs login sessions. Generate one with `openssl rand -base64 32`.
   - `PRAGNATICS_SECRET_KEY` — encrypts saved connector keys. Generate one with `openssl rand -base64 32`, and keep a separate backup copy: without it, saved connector keys cannot be read after a restore.
   - `PRAGNATICS_PUBLIC_URL` — the address people open in a browser, such as `https://analytics.example.com`.

   ```sh
   PRAGNATICS_POSTGRES_PASSWORD=...   # openssl rand -hex 24
   BETTER_AUTH_SECRET=...             # openssl rand -base64 32
   PRAGNATICS_SECRET_KEY=...          # openssl rand -base64 32 (back this up separately)
   PRAGNATICS_PUBLIC_URL=https://analytics.example.com
   ```

   Use an `https://` address if you can ([HTTPS or plain http](#https-or-plain-http)).

   Leave `DATABASE_URL`, `PRAGNATICS_API_HOST`, `PRAGNATICS_API_PORT` and `PRAGNATICS_ANALYTICS_DIR` as they are: `compose.yaml` sets them for the containers.

3. Start it:

   ```sh
   docker compose up -d
   ```

   This downloads the ready-made image of the latest release (`ghcr.io/stack127labs/pragnatics`, for Intel/AMD and ARM servers), starts Postgres, brings the database up to date (the `migrate` service), then starts the server (`api`) and the worker. On every start the database is brought up to date first; the server and the worker wait for it.

   To stay on one release, set `PRAGNATICS_IMAGE` in `.env`, for example `ghcr.io/stack127labs/pragnatics:0.1.0`. `ghcr.io/stack127labs/pragnatics:edge` is the newest build of the main branch, before it is released. You can also [build the image yourself](#build-the-image-yourself).

4. Find the setup code and make the first account (the admin):

   ```sh
   docker compose logs api | grep "setup code"
   ```

   Open `PRAGNATICS_PUBLIC_URL/setup` and give the code.

The server is published on `127.0.0.1:3100` of the host: only this machine can reach it. Put a [reverse proxy or a tunnel](#reach-it-from-outside) with HTTPS in front (recommended), or set `PRAGNATICS_BIND=0.0.0.0` in `.env` to open the port to your network and use `http://SERVER-IP:3100` as `PRAGNATICS_PUBLIC_URL`. Plain http works on a network you trust, but AI apps can't sign in over it ([HTTPS or plain http](#https-or-plain-http)). `PRAGNATICS_PORT` changes the host port. After changing `.env`, run `docker compose up -d` again.

Data lives in two Docker volumes: `postgres` (the database: back this one up) and `analytics` (the counting copy, shared by the server and the worker; it can be deleted, the worker rebuilds it).

Everyday commands:

```sh
docker compose logs -f api worker            # logs
docker compose run --rm worker cli status    # the command-line tool (any pnpm cli command)
docker compose pull && docker compose up -d  # update to the latest release
docker compose down                          # stop (data stays in the volumes)
```

A release can change `compose.yaml` too. Before an update, download it again (the first `curl` line of step 1), or `git pull` if you cloned the repository. Your `.env` stays as it is.

The worker starts only once the server answers, and each run waits (up to 2 minutes) for the server to answer before it starts, so the server always runs the newer version first. To go back to an older release from before chunked counting-copy parts, first run `docker compose stop worker && docker compose run --rm worker cli analytics unchunk` with the newer image, then start the older one.

The worker in Docker runs in a loop: one run every `PRAGNATICS_WORKER_INTERVAL` seconds (default 300), the next at once when a run took longer. Its health check turns unhealthy when no run succeeded in 30 minutes (`PRAGNATICS_WORKER_HEALTH_GRACE`, in seconds); a failed run doesn't count, and the check's output says how many runs in a row failed (`docker inspect --format '{{json .State.Health}}'` on the worker container).

### Build the image yourself

You don't need to: every release's image is built from this repository and published ready-made (`.github/workflows/image.yml`). To run your own changes, or a commit that has no release yet, build the image on the server instead, in a clone of the repository. It takes a few minutes:

```sh
PRAGNATICS_BUILD_COMMIT=$(git rev-parse HEAD) docker compose up -d --build
```

`PRAGNATICS_BUILD_COMMIT` is the version the server and the dashboard report. The image has no `.git` folder, so without it they report `dev` and the dashboard can't tell you when a new version is deployed (the server's log says so when it starts). Update the same way: `git pull`, then that command again. To go back to the ready-made image, run `docker compose pull && docker compose up -d`.

If the ready-made image can't be downloaded (no connection to `ghcr.io`), `docker compose up -d` in a clone of the repository builds the image too, without a version: use the command above so it reports one.

The image holds the server compiled to JavaScript (`pnpm build:server`), the built dashboard and the packages they need, and no build tools. A [release download](#from-a-release-download) holds the same compiled files. The Linux and macOS installers below run the same code as TypeScript.

## Linux with systemd

`scripts/linux/install.sh` installs the server as the `pragnatics-api` service and the worker as `pragnatics-worker`, started every 5 minutes by `pragnatics-worker.timer`. They run as their own system user, `pragnatics`, from `/opt/pragnatics/app`. It does not install Postgres or Node.js.

1. Install Node.js 22 or newer, pnpm (`corepack enable` as root, or `npm install -g pnpm`), git and PostgreSQL 17 from your distribution or their own packages.

2. Make the database user and database:

   ```sh
   sudo -u postgres createuser --pwprompt pragnatics
   sudo -u postgres createdb --owner pragnatics pragnatics
   ```

3. Get the code and run the installer as root, with the database address and the address people will open:

   ```sh
   git clone https://github.com/stack127labs/pragnatics.git && cd pragnatics
   sudo DATABASE_URL=postgres://pragnatics:PASSWORD@127.0.0.1:5432/pragnatics \
     PRAGNATICS_PUBLIC_URL=https://analytics.example.com \
     scripts/linux/install.sh
   ```

   For a server people reach at `http://SERVER-IP:3100` without a proxy, use `PRAGNATICS_PUBLIC_URL=http://SERVER-IP:3100` and add `PRAGNATICS_API_HOST=0.0.0.0` (the server listens only on `127.0.0.1` otherwise); see [HTTPS or plain http](#https-or-plain-http) first. These are read only on the first run; later, change them in the settings file.

   The first run writes the settings file `/etc/pragnatics/pragnatics.env` with new secrets (keep a copy of `PRAGNATICS_SECRET_KEY` and `BETTER_AUTH_SECRET`), and sets the counting copy to `/var/lib/pragnatics/analytics`. Then it builds the release, brings the database up to date and starts the services. If the server doesn't answer, it starts the previous release again.

4. Find the setup code and make the first account:

   ```sh
   sudo journalctl -u pragnatics-api | grep "setup code"
   ```

To update, `git pull` and run `sudo scripts/linux/install.sh` again (or give it a commit or branch). It stops the worker, brings the database up to date and switches to the new release; the worker starts again only after the server answers on it. Every worker run also waits (up to 2 minutes) for the server to answer before it starts, so after a reboot or a restart the worker never runs first; if the server doesn't answer, that run is skipped and the next one tries again. Going back to a release from before chunked parts first removes them (`pnpm cli analytics unchunk`). After changing the settings file, run `sudo systemctl restart pragnatics-api`.

Logs: `journalctl -u pragnatics-api -u pragnatics-worker`. The installer's own settings (unit names, user, folders, which node) are listed at the top of `scripts/linux/install.sh`; for example `PRAGNATICS_INSTALL_DIR=/srv/pragnatics` or `PRAGNATICS_NODE=/usr/local/bin/node`.

## macOS

`scripts/macos/install-pragnatics.sh` installs three LaunchAgents for your user: the worker (every 5 minutes), the server (restarted after a crash), and, when `cloudflared` and `PRAGNATICS_TUNNEL_TOKEN` are there, a Cloudflare Tunnel to the server. They run a deployed copy in `~/.local/share/pragnatics`, never your checkout. Settings come from the checkout's `.env`.

```sh
brew install node pnpm postgresql@17 && brew services start postgresql@17
createdb pragnatics
cp .env.example .env              # set DATABASE_URL=postgres://localhost:5432/pragnatics and the secrets
pnpm install && pnpm db:migrate   # the database, once and before each update with new migrations
scripts/macos/install-pragnatics.sh
```

The LaunchAgents are called `local.pragnatics.pragnatics-worker`, `.pragnatics-api` and `.pragnatics-tunnel` (set `PRAGNATICS_LAUNCHD_PREFIX` for other names; an existing install keeps its names). Node comes from `PRAGNATICS_NODE`, else `~/.local/bin/node`, else `node` on your PATH. Logs: `~/.local/state/pragnatics/`. Every setting the installer reads is listed at the top of the script.

## From a release download

Every [release page](https://github.com/stack127labs/pragnatics/releases) has `pragnatics-VERSION.tar.gz`: the server compiled to JavaScript and the dashboard already built, the same files the Docker image runs. It needs Node.js 22 or newer, pnpm and PostgreSQL 17, and no git and no build tools.

Use it on a server without Docker where you start the two programs your own way: your own systemd units, another service manager, or a container you build. It does not install any service. The [Linux](#linux-with-systemd) and [macOS](#macos) installers do that for you, from a clone of the repository.

1. Download a release, unpack it and install its packages (replace `VERSION`, for example `0.2.0`):

   ```sh
   curl -fLO https://github.com/stack127labs/pragnatics/releases/download/vVERSION/pragnatics-VERSION.tar.gz
   tar -xzf pragnatics-VERSION.tar.gz && cd pragnatics-VERSION
   pnpm install --prod --frozen-lockfile
   ```

2. Make the database (as in [Linux with systemd](#linux-with-systemd), step 2) and the settings file:

   ```sh
   cp .env.example .env
   ```

   In `.env`, set `DATABASE_URL`, `PRAGNATICS_SECRET_KEY`, `BETTER_AUTH_SECRET` and `PRAGNATICS_PUBLIC_URL` (the file says how to make each one). Keep a copy of the two secrets.

3. Bring the database up to date and start the server:

   ```sh
   ./pragnatics migrate
   ./pragnatics api
   ```

   The server's output has the setup code for the first account: open `PRAGNATICS_PUBLIC_URL/setup`. Keep the server running with your service manager.

4. Start one worker run every 5 minutes, as the same user and from the same folder, so both use the same settings and the same [counting-copy folder](#the-counting-copy-folder). With cron:

   ```
   */5 * * * * /full/path/to/pragnatics-VERSION/pragnatics worker
   ```

   Each run waits (up to 2 minutes) for the server to answer and is skipped when it doesn't.

`./pragnatics cli ARGS` is the command-line tool (`./pragnatics cli status`), and `./pragnatics help` lists the commands. Settings come from `.env` in the release's folder; a value already in the environment wins, and `PRAGNATICS_ENV_FILE=/full/path` names another settings file. Where this guide shows a command for the Linux installer that ends in `apps/cli/src/index.ts ARGS`, use `./pragnatics cli ARGS` here.

To update, unpack the new release in a new folder, copy your `.env` into it and run `pnpm install --prod --frozen-lockfile` there. Stop the old server and worker, run `./pragnatics migrate` in the new folder, then start the server, and the worker after it answers.

To check a download against the release's checksums, download `SHA256SUMS` from the same page into the same folder and run `sha256sum --check --ignore-missing SHA256SUMS`.

## Reach it from outside

The server listens on `127.0.0.1` by default. To reach it from other computers, put one of these in front, then set `PRAGNATICS_PUBLIC_URL` to the address people open and `PRAGNATICS_TRUST_PROXY` to match. A proxy or tunnel with HTTPS is recommended ([HTTPS or plain http](#https-or-plain-http)):

| In front | `PRAGNATICS_TRUST_PROXY` |
| --- | --- |
| Nothing (people open `http://SERVER-IP:3100`; `PRAGNATICS_API_HOST=0.0.0.0`, or `PRAGNATICS_BIND=0.0.0.0` with Docker). Plain http: AI apps can't sign in | `none` |
| A reverse proxy on the same machine (Caddy, nginx, Traefik) | `loopback` |
| Tailscale Serve on the same machine (`tailscale serve --bg 3100`: HTTPS at `https://MACHINE.TAILNET.ts.net`, for your tailnet only) | `loopback` |
| The same, with Docker (the proxy connects from Docker's network) | `172.16.0.0/12` |
| A proxy or load balancer on another machine | its address, like `10.0.0.5` |
| Cloudflare Tunnel (`cloudflared`) on the same machine | `cloudflare` |
| Cloudflare Tunnel in another container, or Cloudflare's proxy straight to this server | `cloudflare,172.16.0.0/12` (the container's network), or `cloudflare` |

For example, Caddy (it gets the HTTPS certificate by itself):

```
analytics.example.com {
    reverse_proxy 127.0.0.1:3100
}
```

Or nginx, with a certificate from certbot:

```
server {
    listen 443 ssl;
    server_name analytics.example.com;
    ssl_certificate     /etc/letsencrypt/live/analytics.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/analytics.example.com/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:3100;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

### HTTPS or plain http

Use HTTPS whenever people reach Pragnatics from another computer. A plain `http://` address works, with these limits:

- **AI app sign-in is off.** claude.ai, ChatGPT and other apps that sign in (OAuth) need HTTPS, so on a plain http address the server turns that sign-in off and says so in its log when it starts, in the MCP's answer and on the Account page. Apps that take an MCP key (Claude Code, Cursor, and any app that can send a `Bearer` key) work as usual: Account, MCP connections, New MCP connection. Only `localhost`, `127.0.0.1` and `::1` are allowed to sign in AI apps over plain http, for testing on this machine.
- **AdSense's "Sign in with Google" needs HTTPS** too: Google takes plain http return addresses only for `localhost`.
- **Passwords and sign-in cookies cross the network unencrypted.** That is fine only on a network you trust, such as your home network or Tailscale (which encrypts the connection itself).

To switch an install to HTTPS later, put a proxy or tunnel in front (above), set `PRAGNATICS_PUBLIC_URL` to the `https://` address and restart the server. Accounts, keys and data stay; people sign in again at the new address.

### Why the proxy setting matters

Sign-in allows 5 tries a minute per visitor address, and the server limits each address to 600 requests a minute. A proxy hides the visitor's address: without `PRAGNATICS_TRUST_PROXY`, everyone arrives from the proxy's address, so one bot guessing passwords locks everyone out of sign-in. The proxy passes the real address in a header (`X-Forwarded-For`, or `CF-Connecting-IP` for Cloudflare). Pragnatics reads that header only on connections that come from a proxy you listed, because anyone who reaches the server directly can type that header. With a list of proxies, the visitor is the right-most address in `X-Forwarded-For` that is not one of them. The server's log says which way it reads addresses when it starts.

For Pragnatics' own tag the setting matters even more: a visitor's ID is made from their address, so with the wrong setting **every visitor counts as one person**, with no error. The server notices two signs and says so in the tag's status (and the app):

- **`proxyWarning`**: a hit arrived with `X-Forwarded-For`, `CF-Connecting-IP` or `Forwarded` from a sender `PRAGNATICS_TRUST_PROXY` doesn't trust (for example `none`, the default, behind a tunnel). The server also logs one warning line, without any address. Fix: set `PRAGNATICS_TRUST_PROXY` to match what is in front (table above) and restart.
- **`proxyNote`** (softer): hits arrive from this machine or a private network address (`127.0.0.1`, `10.x`, `172.16–31.x`, `192.168.x`, `100.64–127.x`, `fc00::/7`, …) without any forwarding header, and none from a public address. That is right for testing on your own network; in production it usually means a proxy in front doesn't pass the visitor's address. Make it send `X-Forwarded-For` and set `PRAGNATICS_TRUST_PROXY`.

Both are worked out from the hits since the server started.

In `cloudflare` mode, every connection from this machine (`127.0.0.1` or `::1`) is trusted to set `CF-Connecting-IP`, because that is where `cloudflared` connects from. So any other program on the same machine can set it too. If another proxy runs on this machine in front of Pragnatics (nginx, Caddy, Traefik), it must remove or overwrite `CF-Connecting-IP` on every request it passes on (nginx: `proxy_set_header CF-Connecting-IP "";`, Caddy: `header_up -CF-Connecting-IP`), or anyone who reaches that proxy can pick the address the limits count. Cloudflare's own address ranges are built in, in `CLOUDFLARE_RANGES` in `apps/api/src/client-ip.ts`, copied from https://www.cloudflare.com/ips/. Cloudflare changes them rarely; when it does, update that list (only needed when Cloudflare's proxy connects straight to this server, not with a tunnel).

## When setup or sign-in says "expects to be opened at"

The browser's address must be exactly `PRAGNATICS_PUBLIC_URL`: the same `http` or `https`, host name and port. `localhost` and `127.0.0.1` are different addresses. The error names both: open the expected one, or set `PRAGNATICS_PUBLIC_URL` to the address you use and restart the server (`docker compose up -d`, `sudo systemctl restart pragnatics-api`, or the installer on a Mac).

## If setup stopped halfway

Setup makes the first account and its admin rights in one step. An install that has accounts but no admin (from an older version, or accounts made with `pnpm cli member add` first) still shows the setup page and code: give the email and password of the account to make it the admin, or a new email for a new account.

## Memory

The server and the worker each count with their own DuckDB. By default each may use a quarter of the machine's memory (the container's limit in Docker), at least 256 MB, and one thread per 256 MB of that, at most one per CPU. A long date range on a big site then runs slower on a small server instead of using all its memory. Change it with `PRAGNATICS_DUCKDB_MEMORY` (`512MB`, `2GB` or `40%`) and `PRAGNATICS_DUCKDB_THREADS`. The server's log shows the values when it starts; the worker's log shows them every run.

## Back up and restore

To recover an install (or move it to another server), back up **two things**:

1. **The PostgreSQL database** — holds projects, accounts, synced history and encrypted connector keys.
2. **`PRAGNATICS_SECRET_KEY`** (from `.env` or `/etc/pragnatics/pragnatics.env`) — store it separately, such as in a password manager. Without this exact key, the database still restores, but every saved connector key becomes unreadable and must be re-entered. Keeping `BETTER_AUTH_SECRET` as well keeps existing sign-in sessions valid; without it, people just sign in again.

You do not need to back up the counting copy (`analytics` volume / `PRAGNATICS_ANALYTICS_DIR`) or the location database (`geo` volume / `PRAGNATICS_GEO_DIR`): Pragnatics rebuilds the counting copy from PostgreSQL and re-downloads the location database.

### Back up

Save a PostgreSQL custom-format dump (and confirm your separate copy of `PRAGNATICS_SECRET_KEY` matches the running server). For Linux and macOS installs, unset any exported `DATABASE_URL`, load it from the settings file, and require it to be nonempty so `pg_dump` can never connect to another database:

```sh
# Docker Compose
docker compose exec -T postgres pg_dump -U pragnatics -d pragnatics -Fc > pragnatics-backup.dump

# Linux (systemd)
DATABASE_URL="$(sudo -u pragnatics env -u DATABASE_URL node --env-file=/etc/pragnatics/pragnatics.env -e 'process.stdout.write(process.env.DATABASE_URL ?? "")')"
: "${DATABASE_URL:?DATABASE_URL is not set in /etc/pragnatics/pragnatics.env}"
pg_dump "$DATABASE_URL" -Fc > pragnatics-backup.dump

# macOS (replace /path/to/checkout with your Pragnatics checkout)
DATABASE_URL="$(env -u DATABASE_URL node --env-file=/path/to/checkout/.env -e 'process.stdout.write(process.env.DATABASE_URL ?? "")')"
: "${DATABASE_URL:?DATABASE_URL is not set in /path/to/checkout/.env}"
pg_dump "$DATABASE_URL" -Fc > pragnatics-backup.dump
```

### Restore

1. Stop the server and the worker and wait until both have exited so nothing writes while the database is replaced:

   ```sh
   # Docker Compose
   docker compose stop api worker && docker compose up -d postgres

   # Linux (systemd)
   sudo systemctl stop pragnatics-worker.timer pragnatics-worker pragnatics-api

   # macOS (replace local.pragnatics if you set PRAGNATICS_LAUNCHD_PREFIX)
   (
     set -e
     for svc in local.pragnatics.pragnatics-worker local.pragnatics.pragnatics-api; do
       launchctl bootout "gui/$(id -u)/$svc" 2>/dev/null || true
       i=0
       while launchctl print "gui/$(id -u)/$svc" >/dev/null 2>&1; do
         i=$((i + 1))
         [ "$i" -lt 30 ] || { echo "$svc did not stop within 30s; do not continue restoring" >&2; exit 1; }
         sleep 1
       done
     done
   )
   ```

2. Make sure `.env` (or `/etc/pragnatics/pragnatics.env`) has the **same `PRAGNATICS_SECRET_KEY`** from the backup.

3. If restoring into a database that already has Pragnatics tables, reset the `drizzle` and `public` schemas first (Pragnatics uses partitioned tables, which cause `pg_restore --clean` to fail on inherited constraints), then restore with `--exit-on-error`. Always load `DATABASE_URL` with `env -u DATABASE_URL` and check it is nonempty before running destructive database commands:

   ```sh
   # Docker Compose
   docker compose exec -T postgres psql -U pragnatics -d pragnatics -v ON_ERROR_STOP=1 \
     -c "DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"
   docker compose exec -T postgres pg_restore -U pragnatics -d pragnatics \
     --no-owner --no-privileges --exit-on-error < pragnatics-backup.dump

   # Linux (systemd)
   DATABASE_URL="$(sudo -u pragnatics env -u DATABASE_URL node --env-file=/etc/pragnatics/pragnatics.env -e 'process.stdout.write(process.env.DATABASE_URL ?? "")')"
   : "${DATABASE_URL:?DATABASE_URL is not set in /etc/pragnatics/pragnatics.env}"
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
     -c "DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"
   pg_restore --dbname="$DATABASE_URL" \
     --no-owner --no-privileges --exit-on-error < pragnatics-backup.dump

   # macOS (replace /path/to/checkout with your Pragnatics checkout)
   DATABASE_URL="$(env -u DATABASE_URL node --env-file=/path/to/checkout/.env -e 'process.stdout.write(process.env.DATABASE_URL ?? "")')"
   : "${DATABASE_URL:?DATABASE_URL is not set in /path/to/checkout/.env}"
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
     -c "DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"
   pg_restore --dbname="$DATABASE_URL" \
     --no-owner --no-privileges --exit-on-error < pragnatics-backup.dump
   ```

   Skip the `DROP SCHEMA` line when restoring into a brand-new empty database.

4. Clear any old counting-copy files so they cannot disagree with the restored database (on Linux, run inside a `pragnatics` shell because `/var/lib/pragnatics` is `chmod 750`):

   ```sh
   # Docker Compose
   docker compose run --rm --no-deps --entrypoint sh worker -c 'find /data/analytics -mindepth 1 -delete'

   # Linux (systemd)
   sudo -u pragnatics sh -c 'find /var/lib/pragnatics/analytics -mindepth 1 -delete'

   # macOS (reads the counting-copy folder from your settings, then empties it)
   ANALYTICS_DIR="$(cd ~/.local/share/pragnatics/app && env -u DATABASE_URL -u PRAGNATICS_ANALYTICS_DIR node --env-file=/path/to/checkout/.env node_modules/tsx/dist/cli.mjs -e 'import { analyticsDir } from "./packages/analytics/src/index.ts"; console.log(analyticsDir())')"
   : "${ANALYTICS_DIR:?Could not determine counting-copy folder}"
   [ -d "$ANALYTICS_DIR" ] && find "$ANALYTICS_DIR" -mindepth 1 -delete
   ```

5. Bring the database up to date (if restoring onto a newer release), start the services again (server before worker), and rebuild the counting copy right away:

   ```sh
   # Docker Compose (runs migrate automatically, then starts api and worker)
   docker compose up -d
   docker compose run --rm worker cli analytics refresh

   # Linux (systemd)
   sudo -u pragnatics sh -c 'cd /opt/pragnatics/app && env -u DATABASE_URL -u PRAGNATICS_ANALYTICS_DIR node --env-file=/etc/pragnatics/pragnatics.env node_modules/tsx/dist/cli.mjs packages/db/scripts/migrate.ts'
   sudo systemctl start pragnatics-api pragnatics-worker.timer
   sudo -u pragnatics sh -c 'cd /opt/pragnatics/app && env -u DATABASE_URL -u PRAGNATICS_ANALYTICS_DIR node --env-file=/etc/pragnatics/pragnatics.env node_modules/tsx/dist/cli.mjs apps/cli/src/index.ts analytics refresh'

   # macOS (replace local.pragnatics if you set PRAGNATICS_LAUNCHD_PREFIX)
   (cd ~/.local/share/pragnatics/app && env -u DATABASE_URL -u PRAGNATICS_ANALYTICS_DIR node --env-file=/path/to/checkout/.env node_modules/tsx/dist/cli.mjs packages/db/scripts/migrate.ts)
   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.pragnatics.pragnatics-api.plist
   launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.pragnatics.pragnatics-worker.plist
   (cd ~/.local/share/pragnatics/app && env -u DATABASE_URL -u PRAGNATICS_ANALYTICS_DIR node --env-file=/path/to/checkout/.env node_modules/tsx/dist/cli.mjs apps/cli/src/index.ts analytics refresh)
   ```

## Rebuilding the counting copy

The counting copy is derived from PostgreSQL and can be refreshed or rebuilt at any time without losing data.

- **After an update that changes the layout (`LAYOUT_VERSION` in `packages/analytics/src/layout.ts`; layout 5 is the latest), or after clearing the counting-copy folder on restore:** until each connector's copy is rebuilt, that connector's stats questions answer 503 "still building the counting copy" (`CountingCopyNotReady`). The worker rebuilds it on its next run, or you can run `analytics refresh` yourself right away (usually a minute or two):

  ```sh
  # Docker Compose
  docker compose run --rm worker cli analytics refresh

  # Linux installer
  sudo -u pragnatics sh -c 'cd /opt/pragnatics/app && node --env-file=/etc/pragnatics/pragnatics.env node_modules/tsx/dist/cli.mjs apps/cli/src/index.ts analytics refresh'

  # macOS installer (the deployed release, with the checkout's .env)
  (cd ~/.local/share/pragnatics/app && node node_modules/tsx/dist/cli.mjs --env-file=/path/to/checkout/.env apps/cli/src/index.ts analytics refresh)
  ```

- **To force a full rebuild of one connector** (for example if its files look out of sync, without clearing the whole folder), list connector IDs with `analytics status` and run `analytics rebuild --connector CONNECTOR_ID`:

  ```sh
  # Docker Compose
  docker compose run --rm worker cli analytics status
  docker compose run --rm worker cli analytics rebuild --connector CONNECTOR_ID

  # Linux installer
  sudo -u pragnatics sh -c 'cd /opt/pragnatics/app && node --env-file=/etc/pragnatics/pragnatics.env node_modules/tsx/dist/cli.mjs apps/cli/src/index.ts analytics status'
  sudo -u pragnatics sh -c 'cd /opt/pragnatics/app && node --env-file=/etc/pragnatics/pragnatics.env node_modules/tsx/dist/cli.mjs apps/cli/src/index.ts analytics rebuild --connector CONNECTOR_ID'

  # macOS installer
  (cd ~/.local/share/pragnatics/app && node node_modules/tsx/dist/cli.mjs --env-file=/path/to/checkout/.env apps/cli/src/index.ts analytics status)
  (cd ~/.local/share/pragnatics/app && node node_modules/tsx/dist/cli.mjs --env-file=/path/to/checkout/.env apps/cli/src/index.ts analytics rebuild --connector CONNECTOR_ID)
  ```

Each run prints the connector's result. A connector the worker is already rebuilding says `busy`: the worker finishes it. `analytics status` shows `0 parts waiting` when every copy is done. Running `analytics refresh` when nothing changed is harmless (nothing is waiting, so nothing is written).

## The counting-copy folder

`PRAGNATICS_ANALYTICS_DIR` is the one setting for it, read by both the server and the worker. Docker Compose and the Linux installer set it. Without it, each uses `~/.local/share/pragnatics/analytics/<host>-<port>-<database>`, which differs when they run as different users or spell `DATABASE_URL` differently (`localhost` and `127.0.0.1` are different spellings). Then every stats question answers "still building the counting copy". The server checks at start and logs a warning when the worker has finished copies it can't see; the worker logs its folder every run, to compare.

## GA4: BigQuery export (optional)

A GA4 connector works with GA4's reports alone. Linking the property to BigQuery (GA4 Admin → BigQuery links) lets Pragnatics copy each day's raw events, so visitors, visits and every filter are exact for those days.

- **Daily** export is needed. Google writes each day's table the next afternoon, so without more the newest 1 to 2 days are totals from GA4's reports.
- **Streaming** export is optional. It costs extra on Google Cloud ($0.05 per GB streamed, about 600,000 events per GB, plus the reads of the day's table) and needs billing on the Cloud project. With it, Pragnatics reads the intraday tables every hour, or every 3 hours once a read of the day bills 100 MB or more, so today and yesterday are exact too; their numbers are marked as still filling until the daily table replaces them. Each read again writes only the rows that changed to Postgres, plus one kept-row insert and delete per exported row.
- If the link is removed or Daily is turned off while a day is still filling, or no daily table arrives within 48 hours after the day ended, that day goes back to GA4's daily totals (unless its last intraday read came after the day was over: then it keeps those rows).

## AdSense: Sign in with Google

Google AdSense is connected with "Sign in with Google", which needs your own Google OAuth client, made once per server. Until it is set, the AdSense form says Sign in with Google isn't set up on this server.

1. In [Google Cloud](https://console.cloud.google.com/), pick or make a project and turn on the **AdSense Management API**.
2. **APIs & Services → OAuth consent screen**: user type External (Internal for a Workspace), add the scope `https://www.googleapis.com/auth/adsense.readonly` and your Google account as a test user. Publish the app ("In production") once it works: Google ends sign-ins of apps still "Testing" after 7 days.
3. **Credentials → Create credentials → OAuth client ID**, type **Web application**, with the authorized redirect URI `PRAGNATICS_PUBLIC_URL/api/oauth/google/callback` (for example `https://pragnatics.example.com/api/oauth/google/callback`). It must be HTTPS, except for `localhost`.
4. Set `PRAGNATICS_GOOGLE_OAUTH_CLIENT_ID` and `PRAGNATICS_GOOGLE_OAUTH_CLIENT_SECRET` to the client's ID and secret for both the server and the worker, and restart them.

## Pragnatics' own tag

Pragnatics has its own website tag (connector type `pragnatics`; how it counts: [script-tracker.md](./script-tracker.md)). It needs no extra service: the server answers its script and its hits, and the worker keeps its location database up to date.

- **Addresses.** The script is at `PRAGNATICS_PUBLIC_URL` + `PRAGNATICS_SCRIPT_PATH` (default `/p.js`), and the script sends hits to `PRAGNATICS_PUBLIC_URL` + `PRAGNATICS_COLLECT_PATH` (default `/api/p`). Both must be reachable from the internet (the visitors' browsers call them), so Pragnatics must be behind a public address ([Reach it from outside](#reach-it-from-outside)), and a proxy in front must pass these two paths on. Changing either later breaks the snippet on pages that still use the old address.
- **Visitor addresses.** A visitor's ID is a hash of their IP address (with their browser and a secret salt), so the server must see each visitor's real address: set `PRAGNATICS_TRUST_PROXY` for the proxy or tunnel in front ([Why the proxy setting matters](#why-the-proxy-setting-matters)). Without it every visitor behind the proxy has the proxy's address: they count as one visitor and share one rate limit (300 hits a minute per address).
- **Locations.** Country, region and city come from a database file on this server; no address leaves it. `PRAGNATICS_GEO_DB` picks it: `dbip` (default, DB-IP Lite City, no account; its CC BY 4.0 credit, "IP Geolocation by DB-IP" linking to https://db-ip.com, is shown with locations), `maxmind` (MaxMind GeoLite City; set `PRAGNATICS_MAXMIND_ACCOUNT_ID` and `PRAGNATICS_MAXMIND_LICENSE_KEY` from a free MaxMind account, and it is then the default) or `none`. Once a project has a tag, the worker downloads the file in its next run and then keeps it current (DB-IP once a month; MaxMind checked once a week, with a check that doesn't count against its download limit), into `PRAGNATICS_GEO_DIR` (default `~/.local/share/pragnatics/geo`; Docker Compose uses a volume and the Linux installer `geo` in its data folder, `/var/lib/pragnatics/geo` by default, for new installs; an install upgraded from before the tag has no `PRAGNATICS_GEO_DIR` in its env file and uses `~/.local/share/pragnatics/geo` in the service user's home, which works too). The server and the worker must use the same folder; the server's log says where it reads it. The server keeps the file in memory: about 130 MB for DB-IP Lite City, about 60 MB for GeoLite City. Until the first download, and with `none`, hits are counted without a location and the tag's status says so. A failed download keeps the file there is and is tried again 6 hours later (the worker's line says why).
- **What a crash loses.** Kept hits wait in memory and are written about once a second. A normal stop (`docker compose stop`, `systemctl stop`, SIGTERM) writes them first. A crash or power cut loses those still waiting: about the last second of hits.
- **While the database is down.** Hits keep waiting in memory (up to 50,000 rows a site) and are written when it is back. The first hit of a site after a start, or of a new salt period, needs the database to make the visitor ID: those are dropped and counted as `lost` in the tag's status ([details](./script-tracker.md#11-on-the-server)).
- **Subresource Integrity.** The script may be loaded with `integrity="sha384-…" crossorigin="anonymous"`, but the hash pins the exact file: each Pragnatics upgrade that changes the script changes the hash, and pages with the old one stop counting until they are updated. The snippet from the tag's status has no `integrity`, so it keeps working across upgrades.

## All settings

Every setting, with what it does, is in [`.env.example`](../.env.example). The required ones are `DATABASE_URL`, `PRAGNATICS_SECRET_KEY`, `BETTER_AUTH_SECRET` and `PRAGNATICS_PUBLIC_URL`. Connectors are added in the dashboard or with the CLI ([README](../README.md)).
