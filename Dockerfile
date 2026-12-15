# Pragnatics: one image for the server (API, MCP, sign-in and dashboard), the
# sync worker and the database migrations. compose.yaml runs it with Postgres.
# Guide: docs/self-host.md.
#
#   PRAGNATICS_BUILD_COMMIT=$(git rev-parse HEAD) docker compose up -d --build
#   docker build --build-arg PRAGNATICS_BUILD_COMMIT=$(git rev-parse HEAD) -t pragnatics .
#
# PRAGNATICS_BUILD_COMMIT is the version the server and the dashboard report
# (packages/core/src/build.ts). The image has no .git, so without it they
# report "dev" and the dashboard can't tell when a new version is deployed.
#
# Debian (glibc), not Alpine: DuckDB's prebuilt Node.js engine needs glibc.
FROM node:22-bookworm-slim

ENV CI=true
RUN corepack enable \
    && mkdir -p /app /data/analytics /data/geo \
    && chown node:node /app /data/analytics /data/geo

WORKDIR /app
# The repository's own files; .dockerignore keeps out .env, node_modules and builds.
COPY --chown=node:node . .
USER node
# Every package, the tools included (the server runs its TypeScript with tsx),
# then the dashboard app, which the server serves at /. The commit is saved
# in a file before the dashboard is built, so both report the same version.
RUN pnpm install --frozen-lockfile
ARG PRAGNATICS_BUILD_COMMIT=""
RUN printf '%s\n' "$PRAGNATICS_BUILD_COMMIT" > .pragnatics-build-commit \
    && pnpm --filter @pragnatics/web build

# The counting copy and the tag's location database (each shared by the
# server and the worker: one volume each).
ENV NODE_ENV=production \
    PRAGNATICS_ANALYTICS_DIR=/data/analytics \
    PRAGNATICS_GEO_DIR=/data/geo \
    PRAGNATICS_API_HOST=0.0.0.0 \
    PRAGNATICS_API_PORT=3100
VOLUME ["/data/analytics", "/data/geo"]
EXPOSE 3100

# api | worker | worker-once | migrate | cli ARGS...
ENTRYPOINT ["/app/scripts/docker/entrypoint.sh"]
CMD ["api"]
