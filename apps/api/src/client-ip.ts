// The visitor's address, for the sign-in limits (Better Auth's) and the
// server's own per-address limit. Which proxy to believe is a setting,
// PRAGNATICS_TRUST_PROXY, because a header that says "the visitor is X" can be
// typed by anyone who reaches the server directly:
//
//   none (default)      the connection's own address; every forwarded header is ignored.
//   cloudflare          CF-Connecting-IP, only from a connection that comes from
//                       this machine (cloudflared) or Cloudflare's own addresses.
//                       Add addresses after a comma when cloudflared runs elsewhere
//                       (another container): cloudflare,172.16.0.0/12
//   CIDR list           X-Forwarded-For from these proxies, like
//                       127.0.0.1/32,::1/128 or 10.0.0.0/8. "loopback" is short
//                       for both loopback ranges. The visitor is the right-most
//                       address in the header that is not one of the proxies.
//
// A header is read only when the connection itself comes from a trusted
// proxy; anything else gets the connection's address. Docs: docs/self-host.md.

import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { CLIENT_IP_HEADER } from "@pragnatics/auth";

export { CLIENT_IP_HEADER };

/** Cloudflare's published addresses (https://www.cloudflare.com/ips/). */
export const CLOUDFLARE_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];
const LOOPBACK = ["127.0.0.0/8", "::1/128"];

export type TrustProxy =
  | { mode: "none" }
  | { mode: "cloudflare"; proxies: BlockList }
  | { mode: "forwarded"; proxies: BlockList };

/**
 * One spelling per address, so every limit counts a visitor once however the
 * address was written: IPv6 in its short lower-case form (RFC 5952,
 * "2001:DB8:0::1" is 2001:db8::1), and an IPv4 visitor on a dual-stack socket
 * ("::ffff:203.0.113.5", "::ffff:cb00:7105") as plain IPv4. Anything that is
 * not an address comes back trimmed.
 */
export function plainAddress(address: string) {
  const a = address.trim();
  if (isIP(a) !== 6 || a.includes("%")) return a; // IPv4, junk, or a zone (fe80::1%eth0)
  const short = new URL(`http://[${a}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(short);
  if (!mapped) return short;
  const [hi, lo] = [
    Number.parseInt(mapped[1] as string, 16),
    Number.parseInt(mapped[2] as string, 16),
  ];
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/**
 * The key the server's per-address limit counts under. Better Auth's sign-in
 * limits count an IPv6 visitor by its /64 network (one home or server usually
 * gets a whole /64), so the server does the same: IPv4 as it is, IPv6 as its
 * first four groups plus "::/64".
 */
export function limitKey(ip: string) {
  const a = plainAddress(ip);
  if (isIP(a) !== 6 || a.includes("%")) return a;
  const [left = "", right = ""] = a.split("::");
  const l = left ? left.split(":") : [];
  const r = right ? right.split(":") : [];
  const groups = a.includes("::") ? [...l, ...Array(8 - l.length - r.length).fill("0"), ...r] : l;
  return `${plainAddress(`${groups.slice(0, 4).join(":")}::`)}/64`;
}

function addRange(list: BlockList, range: string, setting: string) {
  const [address = "", bits, ...rest] = range.split("/");
  const family = isIP(address);
  const max = family === 4 ? 32 : 128;
  const prefix = bits === undefined ? max : /^\d+$/.test(bits) ? Number(bits) : Number.NaN;
  if (!family || rest.length || !(prefix >= 0 && prefix <= max))
    throw new Error(
      `PRAGNATICS_TRUST_PROXY has "${range}", which is not an address or a range like 10.0.0.0/8 (the setting is "${setting}"). Use none, cloudflare, or proxy addresses separated by commas.`,
    );
  list.addSubnet(address, prefix, family === 4 ? "ipv4" : "ipv6");
}

/** Reads PRAGNATICS_TRUST_PROXY. A wrong value stops the server with a clear message. */
export function parseTrustProxy(value: string | undefined): TrustProxy {
  const setting = (value ?? "").trim();
  const words = setting
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);
  if (!words.length || (words.length === 1 && words[0]?.toLowerCase() === "none"))
    return { mode: "none" };
  const proxies = new BlockList();
  const cloudflare = words.some((w) => w.toLowerCase() === "cloudflare");
  if (cloudflare)
    for (const r of [...CLOUDFLARE_RANGES, ...LOOPBACK]) addRange(proxies, r, setting);
  for (const word of words) {
    const w = word.toLowerCase();
    if (w === "cloudflare") continue;
    if (w === "none")
      throw new Error(
        `PRAGNATICS_TRUST_PROXY is "${setting}": "none" can't be mixed with proxies.`,
      );
    if (w === "loopback") for (const r of LOOPBACK) addRange(proxies, r, setting);
    else addRange(proxies, word, setting);
  }
  return { mode: cloudflare ? "cloudflare" : "forwarded", proxies };
}

const trusted = (proxies: BlockList, address: string) => {
  const family = isIP(address);
  return family !== 0 && proxies.check(address, family === 4 ? "ipv4" : "ipv6");
};

/** Whether PRAGNATICS_TRUST_PROXY trusts this sender's forwarded headers. */
export const trustsSender = (trust: TrustProxy, address: string) =>
  trust.mode !== "none" && trusted(trust.proxies, plainAddress(address));

/** Loopback, private, shared (CGNAT, Tailscale) and link-local ranges. */
const LOCAL = new BlockList();
for (const [a, bits] of [
  ["127.0.0.0", 8],
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
] as const)
  LOCAL.addSubnet(a, bits, "ipv4");
for (const [a, bits] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const)
  LOCAL.addSubnet(a, bits, "ipv6");

/** Whether an address is this machine's or a private network's (no visitor on the internet has one). */
export function isLocalAddress(address: string) {
  const a = plainAddress(address);
  const family = isIP(a);
  return family !== 0 && LOCAL.check(a, family === 4 ? "ipv4" : "ipv6");
}

const headerValue = (req: IncomingMessage, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(",") : v;
};

/** The visitor's address under this setting. "unknown" only without any socket address. */
export function resolveClientIp(trust: TrustProxy, req: IncomingMessage): string {
  const socket = plainAddress(req.socket?.remoteAddress ?? "");
  if (trust.mode === "none" || !socket || !trusted(trust.proxies, socket))
    return socket || "unknown";
  if (trust.mode === "cloudflare") {
    const cf = plainAddress(headerValue(req, "cf-connecting-ip") ?? "");
    return isIP(cf) ? cf : socket;
  }
  // X-Forwarded-For: each proxy adds the address it was reached from on the
  // right. The right-most address that is not a trusted proxy is the visitor;
  // what is left of it could be typed by anyone.
  const chain = (headerValue(req, "x-forwarded-for") ?? "")
    .split(",")
    .map((a) => plainAddress(a))
    .filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = chain[i] as string;
    if (!isIP(hop)) return socket; // A broken header: believe only the connection.
    if (!trusted(trust.proxies, hop)) return hop;
  }
  // Every hop is a proxy: the left-most one is as close to the visitor as known.
  return chain[0] ?? socket;
}

const resolved = new WeakMap<IncomingMessage, string>();

/** Remembers the visitor's address for this request (set once, at the start of the handler). */
export function rememberClientIp(req: IncomingMessage, ip: string) {
  resolved.set(req, ip);
}

/** The visitor's address worked out for this request, or the connection's own. */
export function clientIpOf(req: IncomingMessage): string {
  return resolved.get(req) ?? (plainAddress(req.socket?.remoteAddress ?? "") || "unknown");
}

/** Sets the visitor's address on headers going to Better Auth, when it is known. */
export function setClientIpHeader(headers: Headers, req: IncomingMessage) {
  headers.delete(CLIENT_IP_HEADER);
  const ip = clientIpOf(req);
  if (isIP(ip)) headers.set(CLIENT_IP_HEADER, ip);
}
