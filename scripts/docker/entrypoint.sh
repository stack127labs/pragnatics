#!/bin/sh
# The Pragnatics image's commands (Dockerfile, compose.yaml):
#   api           the server: API, MCP, sign-in and the dashboard
#   worker        the sync worker, one run every PRAGNATICS_WORKER_INTERVAL seconds (default 300)
#   worker-once   one worker run
#   worker-health the worker's health check (compose.yaml): fails when no run
#                 succeeded in PRAGNATICS_WORKER_HEALTH_GRACE seconds (default 1800)
#   migrate       brings the database up to date, then exits
#   cli ARGS...   the command-line tool, for example: cli status
# Settings come from the environment (compose.yaml, .env). Guide: docs/self-host.md.
set -eu
cd /app
# The image holds compiled JavaScript (scripts/build-server.mjs). The
# condition makes every @pragnatics/* package load its compiled dist/ file;
# source maps make an error name the TypeScript file and line it came from.
NODE_RUN="--conditions=pragnatics-compiled --enable-source-maps"

# The worker loop's health files (only inside this container).
STATE=/tmp/pragnatics-worker
run_worker() {
  NODE_OPTIONS="${PRAGNATICS_WORKER_NODE_OPTIONS:---max-old-space-size=512}" node $NODE_RUN apps/worker/dist/index.js
}

case "${1:-api}" in
  api)
    export NODE_OPTIONS="${PRAGNATICS_API_NODE_OPTIONS:---max-old-space-size=1024}"
    exec node $NODE_RUN apps/api/dist/index.js
    ;;
  migrate)
    exec node $NODE_RUN packages/db/dist/migrate.js
    ;;
  worker-once)
    run_worker
    ;;
  worker)
    # launchd and systemd start one run every 5 minutes; here a loop does.
    # A run starts at most every PRAGNATICS_WORKER_INTERVAL seconds, and the next
    # one right away when a run took longer. A failed run is logged and the
    # loop goes on (the next run continues where it stopped). Stopping the
    # container stops the run in progress; its progress is kept.
    interval="${PRAGNATICS_WORKER_INTERVAL:-300}"
    case "$interval" in '' | *[!0-9]*) echo "PRAGNATICS_WORKER_INTERVAL must be a number of seconds, not \"$interval\"" >&2; exit 1 ;; esac
    child=""
    trap 'if [ -n "$child" ]; then kill -TERM "$child" 2>/dev/null; wait "$child" 2>/dev/null; fi; exit 0' TERM INT
    # Health files: when the loop started, when a run last succeeded, and how
    # many runs in a row failed (worker-health reads them).
    mkdir -p "$STATE"
    date +%s > "$STATE/loop-started"
    echo 0 > "$STATE/failed-in-a-row"
    while :; do
      started=$(date +%s)
      code=0
      # Each run waits for the server to answer first (scripts/wait-for-api.mjs,
      # at PRAGNATICS_API_HEALTH_URL, which compose.yaml sets): compose starts this
      # container only after the server is healthy, but the server can restart
      # on its own later. Without the setting there is no server to wait for
      # here (the server runs in another container), so runs start at once.
      if [ -n "${PRAGNATICS_API_HEALTH_URL:-}" ]; then
        node /app/scripts/wait-for-api.mjs &
        child=$!
        wait "$child" || code=$?
        child=""
      fi
      if [ "$code" -eq 0 ]; then
        run_worker &
        child=$!
        wait "$child" || code=$?
        child=""
      fi
      if [ "$code" -eq 0 ]; then
        date +%s > "$STATE/last-success"
        echo 0 > "$STATE/failed-in-a-row"
      else
        echo "$(date -u +%FT%TZ) worker run exited with $code (the next run continues where it stopped)" >&2
        echo $(($(cat "$STATE/failed-in-a-row" 2>/dev/null || echo 0) + 1)) > "$STATE/failed-in-a-row"
      fi
      left=$((interval - ($(date +%s) - started)))
      if [ "$left" -gt 0 ]; then
        sleep "$left" &
        child=$!
        wait "$child" || true
        child=""
      fi
    done
    ;;
  worker-health)
    # Healthy while a run succeeded within the grace window, counted from the
    # loop's start until the first success. Failed runs are reported either way.
    grace="${PRAGNATICS_WORKER_HEALTH_GRACE:-1800}"
    case "$grace" in '' | *[!0-9]*) echo "PRAGNATICS_WORKER_HEALTH_GRACE must be a number of seconds" >&2; exit 1 ;; esac
    now=$(date +%s)
    failed=$(cat "$STATE/failed-in-a-row" 2>/dev/null || echo 0)
    if [ -f "$STATE/last-success" ]; then
      since=$(cat "$STATE/last-success"); what="last successful run"
    elif [ -f "$STATE/loop-started" ]; then
      since=$(cat "$STATE/loop-started"); what="no successful run yet; the loop started"
    else
      echo "unhealthy: the worker loop is not running"; exit 1
    fi
    age=$((now - since))
    if [ "$age" -ge "$grace" ]; then
      echo "unhealthy: $what ${age}s ago (limit ${grace}s); $failed run(s) in a row failed (docker compose logs worker)"
      exit 1
    fi
    if [ "$failed" -gt 0 ]; then
      echo "healthy, but the last $failed run(s) failed: $what ${age}s ago (docker compose logs worker)"
    else
      echo "healthy: $what ${age}s ago"
    fi
    ;;
  cli)
    shift
    exec node $NODE_RUN apps/cli/dist/index.js "$@"
    ;;
  *)
    echo "Unknown command \"$1\". Use api, worker, worker-once, worker-health, migrate or cli." >&2
    exit 1
    ;;
esac
