// Routes for a project's connectors: adding and keys (connectors.ts, ads-oauth), the tag's status and live check, and removing a connector.

import { audit } from "@pragnatics/auth";
import { setPrimary, unlinkConnector } from "@pragnatics/db";
import { projectConnector, tagStatus } from "@pragnatics/sync";
import { adsOAuthRoutes } from "../ads.ts";
import { connectorRoutes } from "../connectors.ts";
import type { ApiContext } from "./context.ts";
import { BadRequest } from "./routes.ts";

export function addConnectorRoutes(apiCtx: ApiContext) {
  const {
    options,
    route,
    write,
    db,
    publicUrl,
    read,
    project,
    tagAddresses,
    tagGeo,
    tag,
    tagCheck,
  } = apiCtx;
  // A project's connectors: list,
  // check a key, add, change the project's key (./connectors.ts).
  const secretKey = () => {
    const key = options.secretKey ?? process.env.PRAGNATICS_SECRET_KEY;
    if (!key) throw new Error("PRAGNATICS_SECRET_KEY is not set, so Pragnatics cannot save keys");
    return key;
  };
  // AdSense's "Sign in with Google" (./ads.ts).
  const adsense = adsOAuthRoutes(
    { route, write },
    {
      db,
      publicUrl,
      secretKey,
      oauth: options.googleOAuth,
      tokenUrl: options.googleTokenUrl,
      clients: options.setupClients,
    },
  );
  connectorRoutes(
    { read, write },
    { db, clients: options.setupClients, secretKey: options.secretKey, adsense },
  );
  // Pragnatics' own tag: its snippet, addresses, recent hits and location database.
  read("GET", "/api/projects/:project/connectors/:connector/tag-status", async ({ params }) => {
    const row = await projectConnector(db, project(params), params.connector ?? "");
    return tagStatus(db, row, tagAddresses, tagGeo(), tag.proxyStatus());
  });
  // Opens the tag's site from the server and says why visits may not arrive.
  read(
    "POST",
    "/api/projects/:project/connectors/:connector/tag-check",
    async ({ params, body }) => {
      const b = await body();
      if (Object.keys(b).some((k) => k !== "url"))
        throw new BadRequest('Send only "url": the page to check, or nothing');
      const row = await projectConnector(db, project(params), params.connector ?? "");
      return tagCheck(row, b.url);
    },
  );
  write(
    "POST",
    "/api/projects/:project/connectors/:connector/primary",
    async ({ caller, params }) =>
      db.transaction(async (tx) => {
        const primary = await setPrimary(tx, project(params), params.connector ?? "");
        await audit(tx, { userId: caller.userId, email: caller.email }, "connector.primary", {
          projectId: project(params),
          details: { connectorId: primary.id, name: primary.name },
        });
        return { primary };
      }),
  );
  write("DELETE", "/api/projects/:project/connectors/:connector", async ({ caller, params }) =>
    db.transaction(async (tx) => {
      const result = await unlinkConnector(tx, project(params), params.connector ?? "");
      await audit(tx, { userId: caller.userId, email: caller.email }, "connector.unlink", {
        projectId: project(params),
        details: { connectorId: result.removed.id, name: result.removed.name },
      });
      return {
        ok: true,
        removed: result.removed,
        primary: result.primary,
        message: !result.wasPrimary
          ? `Removed "${result.removed.name}" from the project. Its data stays.`
          : result.primary
            ? `Removed "${result.removed.name}", which was the primary. "${result.primary.name}" is the primary now.`
            : `Removed "${result.removed.name}", which was the primary. The project has no website analytics connector left, so it has no primary.`,
      };
    }),
  );
}
