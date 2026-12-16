// Starts Pragnatics' server: the API, the MCP, sign-in, the approve page and the app.
// Settings come from .env: DATABASE_URL and BETTER_AUTH_SECRET (required),
// PRAGNATICS_PUBLIC_URL (where people reach it; default http://127.0.0.1:PORT),
// PRAGNATICS_API_PORT (default 3100), PRAGNATICS_API_HOST (default 127.0.0.1, so only
// this machine and a tunnel or proxy on it can reach it), PRAGNATICS_TRUST_PROXY
// (which proxy names the visitor's address; default none) and
// PRAGNATICS_ANALYTICS_DIR (the counting copy, shared with the worker), and for
// Pragnatics' own tag PRAGNATICS_SCRIPT_PATH (default /p.js), PRAGNATICS_COLLECT_PATH
// (default /api/p), PRAGNATICS_GEO_DB and PRAGNATICS_GEO_DIR (the location database
// the worker downloads).
// All of them: .env.example and docs/self-host.md.
// PRAGNATICS_SITE_READER_ORIGIN (local testing only): read every project's sitemap
// files from this address, like http://127.0.0.1:8099, instead of https://
// and the project's hostname.

import { createServer } from "node:http";
import { AnalyticsEngine, checkCopyFolder, duckSettings } from "@pragnatics/analytics";
import { aiSignInAllowed, createAuth, setupCode } from "@pragnatics/auth";
import { buildVersion, GeoLookup, readGeoSettings, TagCollector } from "@pragnatics/core";
import { assertDatabaseCurrent, createDb, requireEnv } from "@pragnatics/db";
import { describeError, ga4RangeVisitors } from "@pragnatics/sync";
import { createApi } from "./server.ts";
import { readServerSettings } from "./settings.ts";

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
const settings = readServerSettings(process.env);
const { port, host, publicUrl } = settings;

// Local testing only: every project's sitemap files would come from this one
// address, and its first request may reach a private address. It needs a
// second, explicit switch so a leftover setting can't open that on a real server.
const originSetting = process.env.PRAGNATICS_SITE_READER_ORIGIN?.replace(/\/+$/, "");
const originAllowed =
  process.env.NODE_ENV === "test" || process.env.PRAGNATICS_SITE_READER_ALLOW_PRIVATE === "1";
const siteReaderOrigin = originSetting && originAllowed ? originSetting : undefined;
if (originSetting && !originAllowed)
  log(
    "Warning: PRAGNATICS_SITE_READER_ORIGIN is ignored. It is for local testing only; to use it, also set PRAGNATICS_SITE_READER_ALLOW_PRIVATE=1.",
  );
if (siteReaderOrigin)
  log(
    `Warning: PRAGNATICS_SITE_READER_ORIGIN is set, so sitemap rules' files of every project are read from ${siteReaderOrigin}, not from each site, and its first request may reach a private address. It is for local testing only; unset it on a real server.`,
  );

const { db, close } = createDb(requireEnv("DATABASE_URL"), { max: 25 });
await assertDatabaseCurrent(db);
// Pragnatics' own tag: the location database (read from the folder the
// worker downloads it to) and the writer of kept hits, about once a second.
const geoSettings = readGeoSettings(process.env);
const geo = new GeoLookup(geoSettings, { log });
await geo.load();
const collector = new TagCollector({ db, geo, log, describe: describeError });
collector.start();
const auth = createAuth({ db, secret: requireEnv("BETTER_AUTH_SECRET"), publicUrl });
// GA4's own visitors for any range: needs
// the key that decrypts connector keys; without it answers keep the range.
const secretKey = process.env.PRAGNATICS_SECRET_KEY;
const analytics = new AnalyticsEngine();
const handler = createApi(
  {
    db,
    analytics,
    ...(secretKey ? { rangeVisitors: ga4RangeVisitors({ db, secretKey }) } : {}),
  },
  // The MCP checks token signatures with keys fetched from this same server,
  // at the address it listens on (127.0.0.1 when it listens on every address).
  {
    auth,
    publicUrl,
    jwksUrl: `${settings.localUrl}/api/auth/jwks`,
    trustProxy: settings.trustProxy,
    log,
    ...(siteReaderOrigin ? { siteReader: { origin: siteReaderOrigin } } : {}),
    tag: {
      collector,
      scriptPath: settings.scriptPath,
      collectPath: settings.collectPath,
      geo: () => geo.status(),
    },
  },
);
const server = createServer(handler);
// A request that takes longer than this is cut off instead of hanging.
server.requestTimeout = 60_000;
server.headersTimeout = 15_000;
server.listen(port, host, async () => {
  const version = buildVersion();
  log(`Pragnatics ${version} on ${host}:${port}, public address ${publicUrl}`);
  if (version === "dev")
    log(
      'Version "dev": no git commit was found, so the dashboard can\'t tell when a new version is deployed. Docker: build with PRAGNATICS_BUILD_COMMIT=$(git rev-parse HEAD) (docs/self-host.md).',
    );
  if (!settings.publicUrlSet)
    log(
      `PRAGNATICS_PUBLIC_URL is not set, so Pragnatics expects to be opened at exactly ${publicUrl}. Set it to the address people use (for example https://analytics.example.com) and restart.`,
    );
  if (!aiSignInAllowed(publicUrl))
    log(
      `Note: ${publicUrl} is plain http, so AI apps like claude.ai and ChatGPT can't sign in to the MCP (OAuth needs HTTPS). MCP keys and everything else work. Put Pragnatics behind HTTPS to use it (docs/self-host.md).`,
    );
  const proxy = settings.trustProxy.mode;
  log(
    proxy === "none"
      ? "Visitor addresses: the connection's own (PRAGNATICS_TRUST_PROXY=none). Behind a proxy or tunnel, set PRAGNATICS_TRUST_PROXY, or every visitor shares one sign-in limit."
      : `Visitor addresses: from ${proxy === "cloudflare" ? "CF-Connecting-IP" : "X-Forwarded-For"}, only on connections from the trusted proxies (PRAGNATICS_TRUST_PROXY).`,
  );
  const duckdb = duckSettings();
  log(
    `Counting copy: ${analytics.dir} (PRAGNATICS_ANALYTICS_DIR; the worker must use the same folder). DuckDB: ${duckdb.memoryLimit} memory, ${duckdb.threads} threads.`,
  );
  // The worker built copies this server can't see: they are in another folder.
  const missing = await checkCopyFolder({ db }, analytics.dir).catch(() => []);
  if (missing.length)
    log(
      `Warning: the worker has finished the counting copy of ${missing.length} connector(s), but it is not in ${analytics.dir}. Their questions answer "still building". The server and the worker must use the same folder: set PRAGNATICS_ANALYTICS_DIR to one folder for both (docs/self-host.md).`,
    );
  const located = geo.status();
  log(
    `Pragnatics tag: script at ${publicUrl}${settings.scriptPath}, hits to ${publicUrl}${settings.collectPath}. Locations: ${
      geoSettings.source === "none"
        ? "off (PRAGNATICS_GEO_DB=none)"
        : located.source === "none"
          ? `none yet; the worker downloads ${geoSettings.source === "dbip" ? "DB-IP Lite" : "MaxMind GeoLite"} into ${geoSettings.dir} (PRAGNATICS_GEO_DIR; the worker must use the same folder)`
          : `${located.source === "dbip" ? "DB-IP Lite" : "MaxMind GeoLite"} from ${geoSettings.dir}, updated ${located.updatedAt}`
    }.`,
  );
  const code = await setupCode(db).catch(() => null);
  // Only until the first admin exists: it lets the owner, not a stranger, set up Pragnatics.
  if (code) log(`No admin yet. Open ${publicUrl}/setup and give this setup code: ${code}`);
});

// Stops taking requests, writes the tag's waiting hits, then closes the database.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    void collector
      .stop()
      .catch((error) =>
        log(`Pragnatics tag: hits not written at stop: ${(error as Error).message}`),
      )
      .finally(() => close().finally(() => process.exit(0)));
  };
  server.close(finish);
  server.closeIdleConnections();
  // Open connections (keep-alive) may hold close up: the hits are written anyway.
  setTimeout(finish, 8_000).unref();
  setTimeout(() => process.exit(0), 15_000).unref();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
