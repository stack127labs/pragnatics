#!/usr/bin/env bash
# Installs (or updates) Pragnatics on Linux with systemd: the server as a
# service, and the sync worker as a service started every 5 minutes by a timer.
# Postgres 17 must already run (docs/self-host.md shows how to make its user
# and database). Docker instead: compose.yaml. Guide: docs/self-host.md.
#
#   sudo DATABASE_URL=postgres://pragnatics:PASSWORD@127.0.0.1:5432/pragnatics \
#     PRAGNATICS_PUBLIC_URL=https://analytics.example.com scripts/linux/install.sh [commit-or-branch]
#
# The first run writes the settings file (PRAGNATICS_ENV_FILE) with new secrets
# from DATABASE_URL and PRAGNATICS_PUBLIC_URL; later runs keep it as it is. Each
# run deploys the commit (default: this checkout's) as a release of its own,
# brings the database up to date, then switches the services to it; if the
# server doesn't answer, the previous release is started again. Safe to run again.
#
# Settings (environment, else the default):
#   PRAGNATICS_SERVICE_PREFIX  unit names: PREFIX-api.service, PREFIX-worker.{service,timer}; default pragnatics
#   PRAGNATICS_USER            the system user the services run as (made if missing); default pragnatics
#   PRAGNATICS_INSTALL_DIR     releases and the live one (app); default /opt/pragnatics
#   PRAGNATICS_DATA_DIR        the user's home and the counting copy; default /var/lib/pragnatics
#   PRAGNATICS_ENV_FILE        the settings file; default /etc/pragnatics/pragnatics.env
#   PRAGNATICS_NODE            node 22+ to run; default `node` on PATH
#   PRAGNATICS_UNIT_DIR        where unit files go; default /etc/systemd/system
#   PRAGNATICS_RENDER_ONLY     tests: fill in the unit files into this folder and stop
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
REF="${1:-HEAD}"
PREFIX="${PRAGNATICS_SERVICE_PREFIX:-pragnatics}"
SERVICE_USER="${PRAGNATICS_USER:-pragnatics}"
INSTALL_DIR="${PRAGNATICS_INSTALL_DIR:-/opt/pragnatics}"
DATA_DIR="${PRAGNATICS_DATA_DIR:-/var/lib/pragnatics}"
ENV_FILE="${PRAGNATICS_ENV_FILE:-/etc/pragnatics/pragnatics.env}"
UNIT_DIR="${PRAGNATICS_UNIT_DIR:-/etc/systemd/system}"
NODE="${PRAGNATICS_NODE:-$(command -v node || true)}"
APP="$INSTALL_DIR/app"
export GIT_TERMINAL_PROMPT=0
# Bash 5.2 would put the matched text in place of "&" in ${text//...} replacements.
shopt -u patsub_replacement 2>/dev/null || true

fail() { echo "$*" >&2; exit 1; }
[[ "$PREFIX" =~ ^[A-Za-z0-9_.-]+$ ]] || fail "PRAGNATICS_SERVICE_PREFIX may only have letters, digits, dots, dashes and underscores."
[[ "$SERVICE_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || fail "PRAGNATICS_USER must be a plain user name."
for dir in "$INSTALL_DIR" "$DATA_DIR" "$ENV_FILE" "$UNIT_DIR"; do
  [[ "$dir" == /* && "$dir" != *[[:space:]]* ]] || fail "\"$dir\" must be a full path without spaces."
done
[[ "$NODE" == /* && -x "$NODE" ]] || fail "node was not found. Install Node.js 22 or newer, or set PRAGNATICS_NODE to its full path."

# Fills in a template from scripts/linux/systemd of the given release. A
# release from before the templates (going back to an older commit) gets this
# checkout's: they run the same files, and the worker's wait for the server is
# skipped when the release has no wait script (scripts/wait-for-api.mjs).
render() { # release, template, output file
  local text template="$1/scripts/linux/systemd/$2"
  [[ -d "$1/scripts/linux/systemd" ]] || template="$REPO/scripts/linux/systemd/$2"
  text="$(<"$template")"
  text="${text//@@PREFIX@@/$PREFIX}"; text="${text//@@USER@@/$SERVICE_USER}"
  text="${text//@@GROUP@@/$SERVICE_GROUP}"; text="${text//@@APP@@/$APP}"
  text="${text//@@ENV_FILE@@/$ENV_FILE}"; text="${text//@@NODE@@/$NODE}"
  [[ "$text" != *@@* ]] || fail "The $2 template has a value this installer does not know."
  printf '%s\n' "$text" > "$3"
}
UNITS=(api.service worker.service worker.timer)

if [[ -n "${PRAGNATICS_RENDER_ONLY:-}" ]]; then
  SERVICE_GROUP="$SERVICE_USER"
  mkdir -p "$PRAGNATICS_RENDER_ONLY"
  # Tests: the templates of this checkout, or of the release folder PRAGNATICS_RENDER_RELEASE.
  for unit in "${UNITS[@]}"; do render "${PRAGNATICS_RENDER_RELEASE:-$REPO}" "$unit" "$PRAGNATICS_RENDER_ONLY/$PREFIX-$unit"; done
  exit 0
fi

[[ $EUID == 0 ]] || fail "Run it as root: sudo $0 $*"
command -v systemctl >/dev/null || fail "systemd was not found. Use Docker instead (docs/self-host.md)."
command -v git >/dev/null || fail "git was not found. Install it first."
command -v runuser >/dev/null || fail "runuser (util-linux) was not found. Install it first."
major="$("$NODE" -p 'process.versions.node.split(".")[0]')"
(( major >= 22 )) || fail "Pragnatics needs Node.js 22 or newer; $NODE is $("$NODE" --version)."
NODE_BIN="$(dirname "$NODE")"
if [[ -x "$NODE_BIN/pnpm" ]] || command -v pnpm >/dev/null; then PNPM="pnpm"
elif [[ -x "$NODE_BIN/corepack" ]] || command -v corepack >/dev/null; then PNPM="corepack pnpm"
else fail "pnpm was not found. Install it (corepack enable, or npm install -g pnpm)."; fi

# 1. The user, folders and settings.
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell "$(command -v nologin || echo /usr/sbin/nologin)" "$SERVICE_USER"
fi
SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
mkdir -p "$DATA_DIR/analytics" "$DATA_DIR/geo" "$INSTALL_DIR/releases" "$(dirname "$ENV_FILE")"
chown "$SERVICE_USER:$SERVICE_GROUP" "$DATA_DIR" "$DATA_DIR/analytics" "$DATA_DIR/geo" "$INSTALL_DIR/releases"
chmod 750 "$DATA_DIR"

if [[ ! -f "$ENV_FILE" ]]; then
  [[ -n "${DATABASE_URL:-}" ]] || fail "Set DATABASE_URL for the first install, for example
  sudo DATABASE_URL=postgres://pragnatics:PASSWORD@127.0.0.1:5432/pragnatics $0
(docs/self-host.md shows how to make the database user and database)."
  command -v openssl >/dev/null || fail "openssl was not found; it makes the secrets. Install it first."
  ( umask 077
    cat > "$ENV_FILE" <<EOF
# Pragnatics settings (scripts/linux/install.sh). All of them: .env.example in the repository.
DATABASE_URL=$DATABASE_URL
# Keep a copy of these two somewhere safe. Without PRAGNATICS_SECRET_KEY the saved
# connector keys can't be read; a new BETTER_AUTH_SECRET signs everyone out.
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
PRAGNATICS_SECRET_KEY=$(openssl rand -base64 32)
# The address people open, exactly (scheme, host and port). Setup and sign-in
# refuse any other address.
PRAGNATICS_PUBLIC_URL=${PRAGNATICS_PUBLIC_URL:-http://127.0.0.1:3100}
PRAGNATICS_API_HOST=${PRAGNATICS_API_HOST:-127.0.0.1}
PRAGNATICS_API_PORT=${PRAGNATICS_API_PORT:-3100}
# none, cloudflare, or your proxies' addresses (docs/self-host.md).
PRAGNATICS_TRUST_PROXY=${PRAGNATICS_TRUST_PROXY:-none}
# The counting copy: the server and the worker share this folder.
PRAGNATICS_ANALYTICS_DIR=$DATA_DIR/analytics
# Pragnatics' own tag: the location database the worker downloads (DB-IP Lite
# by default) and the server reads. The server and the worker share this folder.
PRAGNATICS_GEO_DIR=$DATA_DIR/geo
EOF
  )
  echo "Wrote $ENV_FILE with new secrets. Keep a copy of PRAGNATICS_SECRET_KEY and BETTER_AUTH_SECRET."
fi
chown "root:$SERVICE_GROUP" "$ENV_FILE"
chmod 640 "$ENV_FILE"
for key in DATABASE_URL BETTER_AUTH_SECRET PRAGNATICS_SECRET_KEY; do
  grep -q "^$key=.\+" "$ENV_FILE" || fail "$key is not set in $ENV_FILE."
done
value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | tr -d '"'"'"'\r'; }
API_HOST="$(value PRAGNATICS_API_HOST)"; API_HOST="${API_HOST:-127.0.0.1}"
API_PORT="$(value PRAGNATICS_API_PORT)"; API_PORT="${API_PORT:-3100}"
case "$API_HOST" in 0.0.0.0) HEALTH_HOST=127.0.0.1 ;; ::|"[::]") HEALTH_HOST="[::1]" ;; *:*) HEALTH_HOST="[${API_HOST#[}"; HEALTH_HOST="${HEALTH_HOST%]}]" ;; *) HEALTH_HOST="$API_HOST" ;; esac
HEALTH="http://$HEALTH_HOST:$API_PORT/api/health"

# As the service user, with node and pnpm on PATH. It starts in / (each
# command changes to its release first): the folder sudo was run from, such
# as a home folder, may be closed to the service user, and node's helpers
# (esbuild) fail to start there ("spawn EACCES").
as_user() { (cd / && runuser -u "$SERVICE_USER" -- env HOME="$DATA_DIR" PATH="$NODE_BIN:/usr/local/bin:/usr/bin:/bin" "$@"); }

# 2. The release, built as the service user (its commit is the version the
# server and the dashboard report: packages/core/src/build.ts).
COMMIT="$(git -C "$REPO" rev-parse --verify "$REF^{commit}")"
RELEASE="$INSTALL_DIR/releases/$COMMIT"
if [[ ! -f "$RELEASE/.pragnatics-release-ok" ]]; then
  rm -rf "$RELEASE.tmp"
  git clone --quiet --no-checkout "$REPO" "$RELEASE.tmp"
  git -C "$RELEASE.tmp" checkout --quiet --detach "$COMMIT"
  chown -R "$SERVICE_USER:$SERVICE_GROUP" "$RELEASE.tmp"
  as_user sh -c 'cd "$1" && $2 install --frozen-lockfile && $2 --filter @pragnatics/web build >/dev/null' _ "$RELEASE.tmp" "$PNPM"
  rm -rf "$RELEASE"
  mv "$RELEASE.tmp" "$RELEASE"
  touch "$RELEASE/.pragnatics-release-ok"
fi
if [[ -d "$RELEASE/scripts/linux/systemd" ]]; then
  for unit in "${UNITS[@]}"; do
    [[ -f "$RELEASE/scripts/linux/systemd/$unit" ]] || fail "Release $COMMIT has no $unit template; deploy a newer commit."
  done
else
  echo "Release $COMMIT has no systemd templates (an older release): using this checkout's (scripts/linux/systemd)."
fi
[[ -f "$RELEASE/node_modules/tsx/dist/cli.mjs" && -f "$RELEASE/apps/api/src/index.ts" && -f "$RELEASE/apps/worker/src/index.ts" ]] \
  || fail "Release $COMMIT is missing the server, the worker or tsx; refusing to deploy it."

# 3. Stop the worker, bring the database up to date, switch. The server
# runs the new release (and answers) before the worker starts again, so an
# older server never reads files a newer worker wrote.
systemctl stop "$PREFIX-worker.timer" "$PREFIX-worker.service" 2>/dev/null || true
migrate_release() {
  as_user sh -c 'cd "$1" && exec "$2" --env-file="$3" node_modules/tsx/dist/cli.mjs packages/db/scripts/migrate.ts' _ "$RELEASE" "$NODE" "$ENV_FILE"
}
migrate_release \
  || { systemctl start "$PREFIX-worker.timer" 2>/dev/null || true; fail "The database could not be brought up to date (above); nothing was switched."; }
OLD_TARGET="$(readlink "$APP" 2>/dev/null || true)"

# Whether a release writes parts in chunks (<part>.g<gen>.<i>of<n>.parquet).
# An older one can't read a copy that has them, so they are removed first, by
# the release that knows them, with the worker stopped.
knows_chunks() { grep -q 'parsePartFile' "$1/packages/analytics/src/layout.ts" 2>/dev/null; }
unchunk_with() {
  as_user sh -c 'cd "$1" && "$2" --env-file="$3" node_modules/tsx/dist/cli.mjs apps/cli/src/index.ts analytics unchunk' _ "$1" "$NODE" "$ENV_FILE"
}
# Going back to a release from before chunked parts: remove them now (the
# server then answers "still building" until the older worker has built them again).
if [[ -n "$OLD_TARGET" && -d "$OLD_TARGET" ]] && knows_chunks "$OLD_TARGET" && ! knows_chunks "$RELEASE"; then
  unchunk_with "$OLD_TARGET" \
    || { systemctl start "$PREFIX-worker.timer" 2>/dev/null || true; fail "Removing chunked parts for the older release failed (above); nothing was switched."; }
fi

# Any failure from here on starts the previous release again (its unit files
# too), so the server and the worker are never left stopped on a broken switch.
rollback() {
  echo "$1" >&2
  if [[ -n "$OLD_TARGET" && "$OLD_TARGET" != "$RELEASE" && -d "$OLD_TARGET" ]]; then
    echo "Starting the previous release again ($OLD_TARGET)." >&2
    # The new worker may have run: an older release must not find its chunked parts.
    systemctl stop "$PREFIX-worker.timer" "$PREFIX-worker.service" 2>/dev/null || true
    # If that fails, the older release is not started at all: the new server
    # (which can read the parts) keeps running and the worker stays stopped.
    if knows_chunks "$RELEASE" && ! knows_chunks "$OLD_TARGET" && ! unchunk_with "$RELEASE"; then
      cat >&2 <<EOM
Not starting the previous release ($OLD_TARGET): it can't read the chunked
parts in the counting copy, and removing them failed (above). Release $RELEASE
stays in place with the worker stopped ($PREFIX-worker.timer); the server is
left as it is. To finish, fix the failure, then either:
  cd "$RELEASE" && pnpm cli analytics unchunk
  and run this installer again for the previous commit; or
  run this installer again for $COMMIT.
EOM
      exit 1
    fi
    ln -sfn "$OLD_TARGET" "$APP" || true
    for unit in "${UNITS[@]}"; do
      (render "$OLD_TARGET" "$unit" "$UNIT_DIR/$PREFIX-$unit") || true
    done
    systemctl daemon-reload || true
    systemctl restart "$PREFIX-api.service" || true
  fi
  # The server before the worker, as in the switch.
  systemctl start "$PREFIX-worker.timer" 2>/dev/null || true
  exit 1
}

# Each step is checked by hand: set -e doesn't apply inside a function whose
# result is tested. render runs in a subshell so its fail() can't exit here.
switch_over() {
  ln -sfn "$RELEASE" "$APP" || return 1
  for unit in "${UNITS[@]}"; do (render "$RELEASE" "$unit" "$UNIT_DIR/$PREFIX-$unit") || return 1; done
  systemctl daemon-reload || return 1
  systemctl enable "$PREFIX-api.service" "$PREFIX-worker.timer" >/dev/null || return 1
  systemctl restart "$PREFIX-api.service" || return 1
}
switch_over || rollback "Switching to release $COMMIT failed (above)."

# One health request, at most 3 seconds; all of them within 30 seconds.
healthy() { "$NODE" -e "fetch(process.argv[1],{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" "$HEALTH"; }
ok=0
deadline=$((SECONDS + 30))
while (( SECONDS < deadline )); do healthy && { ok=1; break; }; sleep 1; done
[[ $ok == 1 ]] || rollback "The Pragnatics server did not answer at $HEALTH within 30 seconds. Its log: journalctl -u $PREFIX-api"
# Rebuild what the new release changed in the counting copy now, before the
# worker timer starts. Not fatal: the worker rebuilds it on its next run.
# At most 3 minutes of work, and the process is killed after 5 whatever happens.
as_user sh -c 'cd "$1" && exec timeout -k 10 300 "$2" --import tsx --env-file="$3" apps/cli/src/index.ts analytics refresh --minutes 3' _ "$RELEASE" "$NODE" "$ENV_FILE" \
  || echo "Counting copy refresh failed or ran out of time; the worker rebuilds it on its next run." >&2
systemctl start "$PREFIX-worker.timer" || rollback "The worker timer ($PREFIX-worker.timer) did not start."

# 4. Keep the live release and the two newest others (and the one before
# this run). On a first install the live release is the only one, and the
# filter finds nothing: that is not a failure.
prune_releases() {
  local old
  { ls -1dt "$INSTALL_DIR"/releases/*/ 2>/dev/null || true; } | sed 's:/$::' | { grep -vx "$RELEASE" || true; } | tail -n +3 | while read -r old; do
    [[ "$old" == "$OLD_TARGET" ]] || rm -rf "$old"
  done
}
prune_releases

# The release folder belongs to the service user, which git refuses to read
# as root ("dubious ownership"): the commit comes from this checkout instead.
echo "Pragnatics $(git -C "$REPO" log --oneline -1 "$COMMIT") runs as $PREFIX-api.service, with the worker every 5 minutes ($PREFIX-worker.timer)."
echo "Logs: journalctl -u $PREFIX-api -u $PREFIX-worker. Settings: $ENV_FILE (restart $PREFIX-api after changing it)."
PUBLIC_URL="$(value PRAGNATICS_PUBLIC_URL)"
echo "First run: open ${PUBLIC_URL:-http://127.0.0.1:$API_PORT}/setup with the setup code from: journalctl -u $PREFIX-api | grep 'setup code'"
