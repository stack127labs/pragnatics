#!/bin/sh
# Checks that a release download really runs: unpacks pragnatics-VERSION.tar.gz,
# installs its packages the way its guide says, and asks the server, the
# worker and the command-line tool to answer, with a throwaway test database.
#
#   TEST_DATABASE_URL=postgres:///pragnatics_test scripts/release/smoke-test.sh DIR/pragnatics-VERSION.tar.gz
#
# The release workflow runs it before it publishes the release page
# (.github/workflows/release.yml). The database's name must contain "test" or
# "e2e": the migrations are run on it. Settings:
#   PRAGNATICS_SMOKE_PORT    the port on this machine to use (default 3198)
#   PRAGNATICS_EXPECT_COMMIT the version the server must report, when set
set -eu

archive="${1:?Usage: TEST_DATABASE_URL=postgres:///pragnatics_test scripts/release/smoke-test.sh FILE.tar.gz}"
database="${TEST_DATABASE_URL:?Set TEST_DATABASE_URL to a throwaway database whose name contains test or e2e}"
name="${database##*/}"
name="${name%%\?*}"
case "$name" in
  *test* | *e2e*) ;;
  *) echo "FAILED: the database \"$name\" has no \"test\" or \"e2e\" in its name; this test only uses a throwaway one." >&2; exit 1 ;;
esac
[ -f "$archive" ] || { echo "FAILED: $archive is not a file" >&2; exit 1; }
port="${PRAGNATICS_SMOKE_PORT:-3198}"
base="http://127.0.0.1:$port"

work=$(mktemp -d)
server=""
failed=1
finish() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  if [ "$failed" -ne 0 ] && [ -f "$work/api.log" ]; then
    echo "--- The download did not pass. The server's log:" >&2
    sed -E 's/(setup code: ?)[^ ]+/\1(hidden)/' "$work/api.log" >&2 || true
  fi
  rm -rf "$work"
}
trap finish EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAILED: $1" >&2
  exit 1
}

tar -xzf "$archive" -C "$work"
app=$(find "$work" -mindepth 1 -maxdepth 1 -type d -name 'pragnatics-*')
[ -n "$app" ] && [ -x "$app/pragnatics" ] || fail "the download has no pragnatics-VERSION folder with the launcher (./pragnatics)"
[ ! -e "$app/node_modules" ] && [ ! -e "$app/.env" ] || fail "the download holds node_modules or a .env"
[ -z "$(find "$app" -name '*.ts' -print -quit)" ] || fail "the download holds TypeScript files; it should be compiled"
echo "ok: unpacked $(basename "$app")"

if command -v pnpm >/dev/null 2>&1; then pnpm="pnpm"; else pnpm="corepack pnpm"; fi
(cd "$app" && $pnpm install --prod --frozen-lockfile >"$work/install.log" 2>&1) ||
  { cat "$work/install.log" >&2; fail "pnpm install --prod --frozen-lockfile failed in the download"; }
echo "ok: its packages are installed"

# Throwaway settings, passed in the environment only (the download has no .env).
DATABASE_URL="$database"
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
PRAGNATICS_SECRET_KEY=$(openssl rand -base64 32)
PRAGNATICS_PUBLIC_URL="$base"
PRAGNATICS_API_HOST=127.0.0.1
PRAGNATICS_API_PORT="$port"
PRAGNATICS_ANALYTICS_DIR="$work/analytics"
PRAGNATICS_GEO_DIR="$work/geo"
PRAGNATICS_GEO_DB=none
export DATABASE_URL BETTER_AUTH_SECRET PRAGNATICS_SECRET_KEY PRAGNATICS_PUBLIC_URL PRAGNATICS_API_HOST \
  PRAGNATICS_API_PORT PRAGNATICS_ANALYTICS_DIR PRAGNATICS_GEO_DIR PRAGNATICS_GEO_DB
unset PRAGNATICS_ENV_FILE PRAGNATICS_API_HEALTH_URL

migrated=$("$app/pragnatics" migrate 2>&1) || fail "./pragnatics migrate failed: $migrated"
echo "ok: the database is up to date"

"$app/pragnatics" api >"$work/api.log" 2>&1 &
server=$!
tries=0
until curl -fsS -m 5 "$base/api/health" >/dev/null 2>&1; do
  kill -0 "$server" 2>/dev/null || fail "the server stopped before it answered"
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "the server did not answer at $base/api/health within 1 minute"
  sleep 2
done
echo "ok: the server answers"

# One request per part the server serves from a file on disk.
check() {
  got=$(curl -sS -m 10 -o /dev/null -w '%{http_code} %{content_type}' "$base$1") || fail "$1 gave no answer"
  case "$got" in
    "200 $2"*) echo "ok: $1 ($got)" ;;
    *) fail "$1 answered \"$got\", not 200 $2" ;;
  esac
}
check / text/html
check /p.js application/javascript
check /favicon.svg image/svg+xml

if [ -n "${PRAGNATICS_EXPECT_COMMIT:-}" ]; then
  grep -q "Pragnatics $PRAGNATICS_EXPECT_COMMIT on " "$work/api.log" ||
    fail "the server does not report version $PRAGNATICS_EXPECT_COMMIT"
  echo "ok: the server reports version $PRAGNATICS_EXPECT_COMMIT"
fi

status=$("$app/pragnatics" cli status 2>&1) || fail "cli status failed: $status"
echo "$status" | grep -q "Database: ok" || fail "cli status did not reach the database: $status"
echo "ok: the command-line tool reaches the database"

run=$("$app/pragnatics" worker 2>&1) || fail "the worker run failed: $run"
echo "$run" | grep -q "pragnatics-worker .*: ok" || fail "the worker run did not end ok: $run"
echo "ok: a worker run ends ok"

failed=0
echo "The download passed."
