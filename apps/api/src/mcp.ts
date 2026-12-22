// Pragnatics' MCP at /mcp: read-only tools over the stats layer, for AI apps
// such as claude.ai, ChatGPT and Claude Code. There is no tool that changes
// anything, whatever the role, key or approval. Callers sign in with OAuth
// (a `pragnatics:read` token bound to this address) or send an API key.
// The tools: docs/api.md, MCP.
//
// One tool per platform (projects, analytics, search_console, bing, ads,
// github), each with a required `report`. Every report calls the same stats
// function with the same inputs as the API route. A caller sees only the
// platforms its projects have, and the detailed rules are in
// `projects report=guide` (mcp-guide.ts), so the tool list stays small.

import type { IncomingMessage, ServerResponse } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { AnalyticsEngine } from "@pragnatics/analytics";
import {
  AI_SIGN_IN_NEEDS_HTTPS,
  type Auth,
  type Caller,
  callerFromKey,
  callerFromOAuth,
  KEY_PREFIX,
  READ_SCOPE,
  requireMcpAuth,
} from "@pragnatics/auth";
import type { Database } from "@pragnatics/db";
import type { RangeVisitors } from "@pragnatics/stats";
import { addAdsTool } from "./mcp/ads-tool.ts";
import { addAnalyticsTool } from "./mcp/analytics-tool.ts";
import { addBingTool } from "./mcp/bing-tool.ts";
import { mcpContext } from "./mcp/context.ts";
import { addGithubTool } from "./mcp/github-tool.ts";
import { addPageReportTool } from "./mcp/page-report-tool.ts";
import { addProjectsTool } from "./mcp/projects-tool.ts";
import { addSearchConsoleTool } from "./mcp/search-console-tool.ts";
import { toolsContext } from "./mcp/tools-context.ts";
import type { RateLimiter } from "./rate-limit.ts";
import { readRaw, sendResponse, toRequest } from "./web.ts";

export { AmbiguousProject, capped } from "./mcp/answers.ts";

export function createMcp(
  stores: { db: Database; analytics: AnalyticsEngine; rangeVisitors?: RangeVisitors },
  options: { auth: Auth; publicUrl: string; jwksUrl?: string; log: (m: string) => void },
) {
  const mcpCtx = mcpContext(stores, options);
  const { db, resource, publicUrl, auth, signInOn } = mcpCtx;

  const server = async (caller: Caller) => {
    const toolsCtx = await toolsContext(mcpCtx, caller);
    const { mcp } = toolsCtx;
    addProjectsTool(toolsCtx);
    addAnalyticsTool(toolsCtx);
    addSearchConsoleTool(toolsCtx);
    addBingTool(toolsCtx);
    addAdsTool(toolsCtx);
    addPageReportTool(toolsCtx);
    addGithubTool(toolsCtx);
    return mcp;
  };

  const handler = createMcpHandler(
    (ctx) => {
      const caller = ctx.authInfo?.extra?.caller as Caller | undefined;
      if (!caller) throw new Error("MCP request without a caller");
      return server(caller);
    },
    { responseMode: "json", onerror: (e) => options.log(`MCP: ${e.message}`) },
  );

  const serve = async (request: Request, caller: Caller, token: string, limiter: RateLimiter) => {
    // An account with a starting password must change it before anything else.
    if (caller.mustChangePassword)
      return Response.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32001,
            message: "Change your password first",
            data: { code: "password_change_required" },
          },
        },
        { status: 403 },
      );
    if (!limiter.allow(caller.userId))
      return Response.json(
        {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32000, message: "Too many requests. Wait a minute." },
        },
        { status: 429 },
      );
    return handler.fetch(request, {
      authInfo: {
        token,
        clientId: caller.credentialId ?? "",
        scopes: [READ_SCOPE],
        resource: new URL(resource),
        extra: { caller },
      },
    });
  };

  return async (req: IncomingMessage, res: ServerResponse, limiter: RateLimiter) => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST", "content-type": "text/plain; charset=utf-8" });
      return void res.end("The Pragnatics MCP takes POST requests.");
    }
    const request = toRequest(req, publicUrl, await readRaw(req));
    const header = request.headers.get("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (token.startsWith(KEY_PREFIX)) {
      const caller = await callerFromKey(db, auth, token);
      if (!caller) {
        res.writeHead(401, { "content-type": "application/json" });
        return void res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32001, message: "This API key is wrong, expired or deleted" },
          }),
        );
      }
      return sendResponse(res, await serve(request, caller, token, limiter));
    }
    // A plain http address: no AI app sign-in, so no sign-in details to point to.
    if (!signInOn) {
      res.writeHead(401, { "content-type": "application/json" });
      return void res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: AI_SIGN_IN_NEEDS_HTTPS },
        }),
      );
    }
    // OAuth: checks the token's signature, issuer, expiry, scope, and that it was
    // made for this address. Without a token it answers 401 with where to sign in.
    const guarded = requireMcpAuth(
      // The cast works around better-auth 1.7.30 typing the auth it accepts too
      // narrowly: it rejects a `verification` option that has no
      // `storeInDatabase`, a field it only reads when present.
      auth as Parameters<typeof requireMcpAuth>[0],
      async (r, claims) => {
        const caller = await callerFromOAuth(db, claims as { sub?: string; azp?: unknown });
        if (!caller)
          return Response.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32001, message: "This account no longer exists" },
            },
            { status: 401 },
          );
        return serve(r, caller, token, limiter);
      },
      {
        resource,
        requiredScopes: [READ_SCOPE],
        ...(options.jwksUrl ? { jwksUrl: options.jwksUrl } : {}),
      },
    );
    return sendResponse(res, await guarded(request));
  };
}
