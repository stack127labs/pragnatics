// Small helpers between node:http and the web-standard Request and Response
// that Better Auth and the MCP library use.

import type { IncomingMessage, ServerResponse } from "node:http";
import { CLIENT_IP_HEADER, setClientIpHeader } from "./client-ip.ts";

export const MAX_BODY_BYTES = 5_000_000;

/** An API answer with a status other than 200 (for example 201 for something made). */
export class Answer {
  constructor(
    readonly status: number,
    readonly value: unknown,
  ) {}
}

/** Sends the browser on to a path on Pragnatics' own address (HTTP 302). */
export class Redirect {
  constructor(readonly location: string) {}
}

/** A request body over the limit: answered with 413. */
export class TooLarge extends Error {}

export async function readRaw(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new TooLarge("The request body is larger than 5 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * The node request as a web Request on the public address, with the body
 * already read. It carries the visitor's address as the server worked it out
 * (client-ip.ts), never one the visitor sent.
 */
export function toRequest(req: IncomingMessage, publicUrl: string, body?: Buffer) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(":") || name === CLIENT_IP_HEADER) continue;
    for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
  }
  setClientIpHeader(headers, req);
  const method = req.method ?? "GET";
  return new Request(new URL(req.url ?? "/", publicUrl), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" || !body?.length ? undefined : new Uint8Array(body),
  });
}

/** Writes a web Response to the node response, streams included. */
export async function sendResponse(res: ServerResponse, response: Response) {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name === "set-cookie") return;
    headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) headers["set-cookie"] = cookies;
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  res.writeHead(response.status);
  if (!response.body) return void res.end();
  const reader = response.body.getReader();
  res.on("close", () => void reader.cancel().catch(() => {}));
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

/** The value of one cookie in a request. */
export function cookie(req: IncomingMessage, name: string) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}
