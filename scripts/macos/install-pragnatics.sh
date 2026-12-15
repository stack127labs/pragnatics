#!/bin/bash
# Installs (or updates) Pragnatics' LaunchAgents on this Mac: the sync worker,
# the server (API, MCP and pages) and the Cloudflare tunnel to it.
#
# The worker runs from a deployed release, never from this checkout, so
# unfinished work here never reaches the live worker:
#   ~/.local/share/pragnatics/releases/<commit>   one clone per deployed commit
#   ~/.local/share/pragnatics/app                 symlink to the live release
# The plists come from the deployed commit's templates (scripts/macos/launchd),
# filled in with this Mac's values; a release from before the templates (going
# back to an older commit) gets this checkout's. Settings still come from this
# checkout's .env.
#
# Usage: scripts/macos/install-pragnatics.sh [commit-or-branch]   (default: main)
#
# Settings (environment, else the .env, else the default):
#   PRAGNATICS_ENV_FILE        the settings file the services read; default this checkout's .env
#   PRAGNATICS_LAUNCHD_PREFIX  label prefix; default: the prefix of an installed
#                         *.pragnatics-worker LaunchAgent, else local.pragnatics
#   PRAGNATICS_NODE            node to run; default ~/.local/bin/node if present, else `node` on PATH
#   PRAGNATICS_CLOUDFLARED     cloudflared for the tunnel; default `cloudflared` on PATH or Homebrew's
#   PRAGNATICS_API_HOST        default 127.0.0.1
#   PRAGNATICS_API_PORT        default 3100; the health check after the switch uses it
#   PRAGNATICS_TRUST_PROXY     default cloudflare with the tunnel, else none (docs/self-host.md)
# Linux: scripts/linux/install.sh. Docker: compose.yaml. Guide: docs/self-host.md.
# The new release is prepared and checked while the old worker keeps running.
# Only then is it switched: worker stopped, server and tunnel started on the
# new release, worker started last. If a step fails, the old release is
# restored and started again. Going back to a release from before chunked
# parts first removes them (pnpm cli analytics unchunk). Safe to run again.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
REF="${1:-main}"
BASE="$HOME/.local/share/pragnatics"
APP="$BASE/app"
LOG_DIR="$HOME/.local/state/pragnatics"
DOMAIN="gui/$(id -u)"
export GIT_TERMINAL_PROMPT=0
# The settings file the services read: this checkout's .env.
ENV_FILE="${PRAGNATICS_ENV_FILE:-$REPO/.env}"
# Bash 5.2 would put the matched text in place of "&" in ${text//...} replacements.
shopt -u patsub_replacement 2>/dev/null || true

[[ -f "$ENV_FILE" ]] || { echo "Missing $ENV_FILE (copy .env.example and fill it in)" >&2; exit 1; }
grep -q '^PRAGNATICS_SECRET_KEY=.\+' "$ENV_FILE" || { echo "PRAGNATICS_SECRET_KEY is not set in $ENV_FILE" >&2; exit 1; }

# A setting: the environment first, then this checkout's .env, then the default.
setting() {
  local name="$1" fallback="$2" value="${!1:-}"
  [[ -n "$value" ]] || value="$(sed -n "s/^$name=//p" "$ENV_FILE" | tail -1 | tr -d '"'"'"'\r')"
  printf '%s' "${value:-$fallback}"
}
PREFIX="$(setting PRAGNATICS_LAUNCHD_PREFIX "")"
if [[ -z "$PREFIX" ]]; then
  installed=("$HOME"/Library/LaunchAgents/*.pragnatics-worker.plist)
  if [[ -f "${installed[0]}" ]]; then
    [[ ${#installed[@]} == 1 ]] || { echo "Several *.pragnatics-worker LaunchAgents are installed; set PRAGNATICS_LAUNCHD_PREFIX." >&2; exit 1; }
    PREFIX="$(basename "${installed[0]}" .pragnatics-worker.plist)"
  else
    PREFIX="local.pragnatics"
  fi
fi
[[ "$PREFIX" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "PRAGNATICS_LAUNCHD_PREFIX may only have letters, digits, dots and dashes." >&2; exit 1; }
LABEL="$PREFIX.pragnatics-worker"
API_LABEL="$PREFIX.pragnatics-api"
TUNNEL_LABEL="$PREFIX.pragnatics-tunnel"
DEST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE="$(setting PRAGNATICS_NODE "")"
if [[ -z "$NODE" ]]; then
  if [[ -x "$HOME/.local/bin/node" ]]; then NODE="$HOME/.local/bin/node"; else NODE="$(command -v node || true)"; fi
fi
[[ "$NODE" == /* && -x "$NODE" ]] || { echo "node was not found. Install Node.js 22+ or set PRAGNATICS_NODE to its full path." >&2; exit 1; }
BREW_BIN=""
if command -v brew >/dev/null 2>&1; then BREW_BIN="$(brew --prefix)/bin"; fi
CLOUDFLARED="$(setting PRAGNATICS_CLOUDFLARED "")"
[[ -n "$CLOUDFLARED" ]] || CLOUDFLARED="$(command -v cloudflared || true)"
[[ -n "$CLOUDFLARED" || -z "$BREW_BIN" ]] || CLOUDFLARED="$BREW_BIN/cloudflared"
API_HOST="$(setting PRAGNATICS_API_HOST 127.0.0.1)"
API_PORT="$(setting PRAGNATICS_API_PORT 3100)"
[[ "$API_PORT" =~ ^[0-9]+$ ]] || { echo "PRAGNATICS_API_PORT must be a port number." >&2; exit 1; }
# The health check calls the server where it listens (this Mac when it listens everywhere).
case "$API_HOST" in 0.0.0.0|"") HEALTH_HOST=127.0.0.1 ;; ::|"[::]") HEALTH_HOST="[::1]" ;; *:*) HEALTH_HOST="[${API_HOST#[}"; HEALTH_HOST="${HEALTH_HOST%]}]" ;; *) HEALTH_HOST="$API_HOST" ;; esac
HEALTH="http://$HEALTH_HOST:$API_PORT/api/health"
join_path() { local out="" d; for d in "$@"; do [[ -n "$d" && ":$out:" != *":$d:"* ]] && out="${out:+$out:}$d"; done; printf '%s' "$out"; }
RUN_PATH="$(join_path "$(dirname "$NODE")" "$BREW_BIN" /usr/bin /bin)"
TUNNEL_PATH="$(join_path "$BREW_BIN" "${CLOUDFLARED:+$(dirname "$CLOUDFLARED")}" /usr/bin /bin)"
grep -q '^BETTER_AUTH_SECRET=.\+' "$ENV_FILE" || { echo "BETTER_AUTH_SECRET is not set in $ENV_FILE; refusing to deploy." >&2; exit 1; }
TUNNEL=0
[[ -n "$CLOUDFLARED" && -x "$CLOUDFLARED" ]] && grep -q '^PRAGNATICS_TUNNEL_TOKEN=.\+' "$ENV_FILE" && TUNNEL=1
# Behind the tunnel, visitors' addresses come from Cloudflare's header.
TRUST_PROXY="$(setting PRAGNATICS_TRUST_PROXY "")"
[[ -n "$TRUST_PROXY" ]] || { [[ $TUNNEL == 1 ]] && TRUST_PROXY=cloudflare || TRUST_PROXY=none; }

# The release's templates, filled in with this Mac's values.
RENDERED="${PRAGNATICS_RENDER_ONLY:-$BASE/launchd}"
# A release from before the templates (it shipped fixed plists of one Mac)
# gets this checkout's: they run the same files, and the worker's wait for the
# server is skipped when the release has no wait script (scripts/wait-for-api.mjs).
templates_for() {
  TEMPLATES="$RELEASE/scripts/macos/launchd"
  if [[ ! -d "$TEMPLATES" ]]; then
    echo "Release $COMMIT has no LaunchAgent templates (an older release): using this checkout's (scripts/macos/launchd)." >&2
    TEMPLATES="$REPO/scripts/macos/launchd"
  fi
}
render() { # template name -> rendered plist path
  local template="$TEMPLATES/$1.plist" out="$RENDERED/$PREFIX.$1.plist" text
  [[ -f "$template" ]] || { echo "Release $COMMIT has no $1 template (scripts/macos/launchd); deploy a newer commit." >&2; return 1; }
  text="$(<"$template")"
  text="${text//@@PREFIX@@/$PREFIX}"; text="${text//@@NODE@@/$NODE}"; text="${text//@@APP@@/$APP}"
  text="${text//@@ENV_FILE@@/$ENV_FILE}"; text="${text//@@PATH@@/$RUN_PATH}"; text="${text//@@HOME@@/$HOME}"
  text="${text//@@LOG_DIR@@/$LOG_DIR}"; text="${text//@@API_HOST@@/$API_HOST}"; text="${text//@@API_PORT@@/$API_PORT}"
  text="${text//@@TRUST_PROXY@@/$TRUST_PROXY}"; text="${text//@@TUNNEL_PATH@@/$TUNNEL_PATH}"
  text="${text//@@CLOUDFLARED@@/$CLOUDFLARED}"
  [[ "$text" != *@@* ]] || { echo "The $1 template in $COMMIT has a value this installer does not know; refusing to deploy it." >&2; return 1; }
  printf '%s\n' "$text" > "$out"
  plutil -lint "$out" >/dev/null || { echo "The $1 plist made from $COMMIT is not valid; refusing to deploy it." >&2; return 1; }
  printf '%s' "$out"
}
# Tests (scripts/install.test.ts): fill in the templates of this checkout (or
# of the release folder PRAGNATICS_RENDER_RELEASE) into PRAGNATICS_RENDER_ONLY and stop,
# without touching launchd.
if [[ -n "${PRAGNATICS_RENDER_ONLY:-}" ]]; then
  RELEASE="${PRAGNATICS_RENDER_RELEASE:-$REPO}" COMMIT="${PRAGNATICS_RENDER_RELEASE:-this checkout}"
  templates_for
  mkdir -p "$RENDERED"
  for t in pragnatics-worker pragnatics-api pragnatics-tunnel; do render "$t" >/dev/null; done
  exit 0
fi
COMMIT="$(git -C "$REPO" rev-parse --verify "$REF^{commit}")"
RELEASE="$BASE/releases/$COMMIT"
mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents" "$BASE/releases" "$RENDERED"

# 1. Prepare the release while the current worker keeps running.
if [[ ! -f "$RELEASE/.pragnatics-release-ok" ]]; then
  rm -rf "$RELEASE.tmp"
  git clone --quiet --no-checkout "$REPO" "$RELEASE.tmp"
  git -C "$RELEASE.tmp" checkout --quiet --detach "$COMMIT"
  (cd "$RELEASE.tmp" && pnpm install --frozen-lockfile --silent)
  # The dashboard (apps/web) is built here; the API serves apps/web/dist at /app.
  # Both report this clone's commit as their version (packages/core/src/build.ts).
  (cd "$RELEASE.tmp" && pnpm --silent --filter @pragnatics/web build >/dev/null)
  rm -rf "$RELEASE"
  mv "$RELEASE.tmp" "$RELEASE"
  touch "$RELEASE/.pragnatics-release-ok"
fi
templates_for
NEW_PLIST="$(render pragnatics-worker)" || exit 1
grep -q "$APP/" "$NEW_PLIST" || { echo "The plist in $COMMIT does not run from $APP; refusing to deploy it." >&2; exit 1; }
[[ -f "$RELEASE/node_modules/tsx/dist/cli.mjs" && -f "$RELEASE/apps/worker/src/index.ts" ]] \
  || { echo "Release $COMMIT is missing the worker or tsx; refusing to deploy it." >&2; exit 1; }
# The server and tunnel come from the same release: check them before anything is stopped.
SERVICES=("$API_LABEL" "$TUNNEL_LABEL")
render pragnatics-api >/dev/null || exit 1
render pragnatics-tunnel >/dev/null || exit 1
[[ -f "$RELEASE/scripts/macos/pragnatics-tunnel" && -f "$RELEASE/apps/api/src/index.ts" ]] \
  || { echo "Release $COMMIT is missing the server or the tunnel script; refusing to deploy it." >&2; exit 1; }

# 2. Switch, with rollback. The worker stops first and starts last: the
# server (which reads the counting copy) always runs the new release before
# the new worker writes to the copy, so an older server never reads files a
# newer worker wrote (chunked parts). If anything
# fails, everything goes back to the previous release and plists.
# bootout returns before a running service has exited; bootstrapping again too
# early fails with "Input/output error". Wait until launchd has let it go.
stop_service() {
  local wait="${2:-30}"
  launchctl bootout "$DOMAIN/$1" 2>/dev/null || true
  for _ in $(seq "$wait"); do
    launchctl print "$DOMAIN/$1" >/dev/null 2>&1 || return 0
    sleep 1
  done
  echo "$1 did not stop within $wait seconds." >&2
  return 1
}
start_service() {
  local dest="$HOME/Library/LaunchAgents/$1.plist"
  stop_service "$1" || return 1
  cp "$RENDERED/$1.plist" "$dest" || return 1
  launchctl bootstrap "$DOMAIN" "$dest" || return 1
  launchctl enable "$DOMAIN/$1" || return 1
}
# Whether a release writes parts in chunks (<part>.g<gen>.<i>of<n>.parquet).
# An older one can't read a copy that has them, so they are removed first
# (pnpm cli analytics unchunk, with the release that knows them).
knows_chunks() { grep -q 'parsePartFile' "$1/packages/analytics/src/layout.ts" 2>/dev/null; }
unchunk_with() {
  (cd "$1" && "$NODE" node_modules/tsx/dist/cli.mjs --env-file="$ENV_FILE" apps/cli/src/index.ts analytics unchunk)
}
SAVED="$(mktemp -d)"
for label in "$LABEL" "${SERVICES[@]}"; do
  [[ -f "$HOME/Library/LaunchAgents/$label.plist" ]] && cp "$HOME/Library/LaunchAgents/$label.plist" "$SAVED/"
done
OLD_TARGET=""
rollback() {
  echo "$1 Logs: $LOG_DIR/launchd.log, api.log, tunnel.log" >&2
  stop_service "$LABEL" 60 || true
  # The new worker may have run: an older release must not find its chunked
  # parts. They are removed first, while the new server (which can read them)
  # may still run. If that fails, the older release is not started at all.
  if [[ -n "$OLD_TARGET" ]] && knows_chunks "$RELEASE" && ! knows_chunks "$OLD_TARGET"; then
    if ! unchunk_with "$RELEASE"; then
      rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
      rm -rf "$SAVED"
      cat >&2 <<EOM
Not restoring the previous release ($OLD_TARGET): it can't read the chunked
parts in the counting copy, and removing them failed (above). Release $RELEASE
stays in place with its worker stopped (its LaunchAgent removed); the server
and tunnel are left as they are. To finish, fix the failure, then either:
  cd "$RELEASE" && pnpm cli analytics unchunk
  and run this installer again for the previous commit; or
  run this installer again for $COMMIT.
EOM
      exit 1
    fi
  fi
  echo "Restoring the previous release." >&2
  for label in "${SERVICES[@]}"; do stop_service "$label" || true; done
  if [[ -n "$OLD_TARGET" ]]; then ln -sfn "$OLD_TARGET" "$APP"; fi
  # The server before the worker, as above.
  for label in "${SERVICES[@]}" "$LABEL"; do
    rm -f "$HOME/Library/LaunchAgents/$label.plist"
    if [[ -f "$SAVED/$label.plist" ]]; then
      cp "$SAVED/$label.plist" "$HOME/Library/LaunchAgents/$label.plist"
      launchctl bootstrap "$DOMAIN" "$HOME/Library/LaunchAgents/$label.plist" || echo "Could not restart $label." >&2
    fi
  done
  rm -rf "$SAVED"
  exit 1
}
stop_service "$LABEL" 60 || { rm -rf "$SAVED"; exit 1; }
if [[ -e "$APP" && ! -L "$APP" ]]; then   # an older plain copy: keep it as a release
  mv "$APP" "$BASE/releases/legacy-$(date +%Y%m%d%H%M%S)"
  ln -sfn "$(ls -1dt "$BASE"/releases/legacy-* | head -1)" "$APP"
fi
OLD_TARGET="$(readlink "$APP" 2>/dev/null || true)"
# Going back to a release from before chunked parts: remove them now, with
# the worker stopped (the server then answers "still building" until the
# older worker has built those copies again).
if [[ -n "$OLD_TARGET" ]] && knows_chunks "$OLD_TARGET" && ! knows_chunks "$RELEASE"; then
  unchunk_with "$OLD_TARGET" || rollback "Removing chunked parts for the older release failed."
fi
ln -sfn "$RELEASE" "$APP"

# 3. The server and the tunnel, then the worker, all on the new release.
start_service "$API_LABEL" || rollback "Starting the Pragnatics server failed."
for _ in $(seq 30); do curl -fsS -m 2 "$HEALTH" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS -m 2 "$HEALTH" >/dev/null || rollback "The Pragnatics server did not answer at $HEALTH within 30 seconds."
# Rebuild what the new release changed in the counting copy now, with the
# worker still stopped, so answers don't say "still building" for a whole
# worker run. A failure here is not fatal: the worker rebuilds it next run.
# At most 3 minutes of work, and the process is killed after 5 whatever
# happens (perl's alarm survives exec; one node process, no tsx launcher).
(cd "$RELEASE" && perl -e 'alarm shift; exec @ARGV' 300 \
  "$NODE" --import tsx --env-file="$ENV_FILE" apps/cli/src/index.ts analytics refresh --minutes 3) \
  || echo "Counting copy refresh failed or ran out of time; the worker rebuilds it on its next run." >&2
if [[ $TUNNEL == 1 ]]; then
  start_service "$TUNNEL_LABEL" || rollback "Starting the tunnel failed."
else
  echo "Tunnel not started: needs cloudflared (or PRAGNATICS_CLOUDFLARED) and PRAGNATICS_TUNNEL_TOKEN in .env." >&2
fi
cp "$NEW_PLIST" "$DEST" || rollback "Copying the worker's plist failed."
{ launchctl bootstrap "$DOMAIN" "$DEST" && launchctl enable "$DOMAIN/$LABEL"; } \
  || rollback "Starting the worker failed."
rm -rf "$SAVED"

# 4. Keep the live release and the two newest others.
ls -1dt "$BASE"/releases/*/ 2>/dev/null | sed 's:/$::' | { grep -vx "$RELEASE" || true; } | tail -n +3 | while read -r old; do
  [[ "$old" == "$OLD_TARGET" ]] || rm -rf "$old"
done

echo "Installed the worker, server and tunnel at $(git -C "$RELEASE" log --oneline -1). Logs: $LOG_DIR/launchd.log, api.log, tunnel.log"
echo "Before deploying a commit with new migrations, stop the worker and run pnpm db:migrate."
