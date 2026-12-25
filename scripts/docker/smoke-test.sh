#!/bin/sh
# Checks that a built Pragnatics image really runs: starts it with
# compose.yaml and a throwaway database, then asks the server, the worker and
# the command-line tool to answer. Everything it starts is removed at the end.
#
#   docker build -t pragnatics:test . && scripts/docker/smoke-test.sh pragnatics:test
#
# The image publishing workflow runs it before it publishes
# (.github/workflows/image.yml). Settings:
#   PRAGNATICS_SMOKE_PORT    the port on this machine to use (default 3199)
#   PRAGNATICS_EXPECT_COMMIT the version the server must report, when set
set -eu

image="${1:?Usage: scripts/docker/smoke-test.sh IMAGE}"
root=$(cd "$(dirname "$0")/../.." && pwd)
port="${PRAGNATICS_SMOKE_PORT:-3199}"
base="http://127.0.0.1:$port"

# compose.yaml is read from an empty folder, so a .env next to the real one
# (a developer's own settings) is never loaded into these containers.
work=$(mktemp -d)
cp "$root/compose.yaml" "$work/compose.yaml"
compose() { docker compose --project-directory "$work" -f "$work/compose.yaml" -p "pragnatics-smoke-$$" "$@"; }

# Throwaway secrets, passed in the environment only.
PRAGNATICS_IMAGE="$image"
PRAGNATICS_POSTGRES_PASSWORD=$(openssl rand -hex 24)
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
PRAGNATICS_SECRET_KEY=$(openssl rand -base64 32)
PRAGNATICS_PUBLIC_URL="$base"
PRAGNATICS_PORT="$port"
export PRAGNATICS_IMAGE PRAGNATICS_POSTGRES_PASSWORD BETTER_AUTH_SECRET PRAGNATICS_SECRET_KEY \
  PRAGNATICS_PUBLIC_URL PRAGNATICS_PORT

failed=1
finish() {
  if [ "$failed" -ne 0 ]; then
    echo "--- The image did not pass. Container logs:" >&2
    compose logs --no-color migrate api 2>&1 | sed -E 's/(setup code: ?)[^ ]+/\1(hidden)/' >&2 || true
  fi
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap finish EXIT
trap 'exit 1' INT TERM

fail() {
  echo "FAILED: $1" >&2
  exit 1
}

# The image must already be here: this test never downloads or builds it
# (Postgres is downloaded when it is not here yet).
docker image inspect "$image" >/dev/null 2>&1 || fail "no image named $image on this machine"

echo "Starting Postgres, the migrations and the server from $image"
compose up -d --no-build api

# The server answers once the migrations have run and it has started.
tries=0
until curl -fsS -m 5 "$base/api/health" >/dev/null 2>&1; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || fail "the server did not answer at $base/api/health within 2 minutes"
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
  compose logs --no-color api 2>&1 | grep -q "Pragnatics $PRAGNATICS_EXPECT_COMMIT on " ||
    fail "the server does not report version $PRAGNATICS_EXPECT_COMMIT"
  echo "ok: the server reports version $PRAGNATICS_EXPECT_COMMIT"
fi

status=$(compose run --rm --no-deps -T worker cli status 2>&1) || fail "cli status failed: $status"
echo "$status" | grep -q "Database: ok" || fail "cli status did not reach the database: $status"
echo "ok: the command-line tool reaches the database"

run=$(compose run --rm --no-deps -T worker worker-once 2>&1) || fail "the worker run failed: $run"
echo "$run" | grep -q "pragnatics-worker .*: ok" || fail "the worker run did not end ok: $run"
echo "ok: a worker run ends ok"

failed=0
echo "The image passed."
