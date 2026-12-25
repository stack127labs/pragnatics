# Pragnatics: one image for the server (API, MCP, sign-in and dashboard), the
# sync worker and the database migrations. compose.yaml runs it with Postgres.
# Guide: docs/self-host.md.
#
# Each release is published ready-made as ghcr.io/stack127labs/pragnatics
# (.github/workflows/image.yml), so most servers never build this. To build it
# yourself:
#
#   PRAGNATICS_BUILD_COMMIT=$(git rev-parse HEAD) docker compose up -d --build
#   docker build --build-arg PRAGNATICS_BUILD_COMMIT=$(git rev-parse HEAD) -t pragnatics .
#
# PRAGNATICS_BUILD_COMMIT is the version the server and the dashboard report
# (packages/core/src/build.ts). The image has no .git, so without it they
# report "dev" and the dashboard can't tell when a new version is deployed.
#
# Three steps, so the image holds only what runs: compiled JavaScript, the
# built dashboard and the packages they need. No TypeScript, no build tools.
#
# Debian (glibc), not Alpine: DuckDB's prebuilt Node.js engine needs glibc.

# 1. Build.
FROM node:22-bookworm-slim AS build
ENV CI=true
RUN corepack enable
WORKDIR /src
# The repository's own files; .dockerignore keeps out .env, node_modules and builds.
COPY . .
RUN pnpm install --frozen-lockfile
# The commit is saved in a file before the dashboard is built, so the server
# and the dashboard report the same version. Then the dashboard, then the
# server's TypeScript compiled to JavaScript, and what a server needs of all
# that copied to /release (scripts/build-server.mjs).
ARG PRAGNATICS_BUILD_COMMIT=""
RUN printf '%s\n' "$PRAGNATICS_BUILD_COMMIT" > .pragnatics-build-commit \
    && pnpm --filter @pragnatics/web build \
    && node scripts/build-server.mjs --release /release

# 2. The packages the server needs to run. Nothing a build or a test needs.
FROM node:22-bookworm-slim AS packages
ENV CI=true
RUN corepack enable
WORKDIR /app
COPY --from=build /release .
RUN pnpm install --prod --frozen-lockfile

# 3. The image: node, and /app from step 2.
FROM node:22-bookworm-slim
RUN mkdir -p /data/analytics /data/geo \
    && chown node:node /data/analytics /data/geo
COPY --from=packages --chown=node:node /app /app
WORKDIR /app
USER node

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
