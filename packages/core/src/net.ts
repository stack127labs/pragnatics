// Which IP addresses Pragnatics never connects to on a person's say-so, and a
// DNS lookup that refuses them when the connection is made, so the address
// checked is the address connected to (no second lookup a DNS answer could
// change in between). Shared by the site reader and the Umami client.

import { lookup as dnsLookup } from "node:dns";
import type { LookupFunction } from "node:net";

/** An IPv4 address as a number, or null. */
function ipv4(address: string) {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

/** An IPv6 address as 8 numbers of 16 bits (an IPv4 tail is taken in), or null. */
function ipv6(address: string) {
  let text = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail?.[1]) {
    const v4 = ipv4(tail[1]);
    if (v4 === null) return null;
    text = `${text.slice(0, -tail[1].length)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const part = (s: string | undefined) => (s ? s.split(":") : []);
  const head = part(halves[0]);
  const rest = part(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...Array(fill).fill("0"), ...rest];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => Number.parseInt(g, 16));
}

const V4_PRIVATE: [string, number][] = [
  ["0.0.0.0", 8], // "this network", unspecified
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

const V4_PRIVATE_RANGES: [number, number][] = V4_PRIVATE.map(([base, bits]) => {
  const start = ipv4(base) as number;
  return [start, start + 2 ** (32 - bits)];
});

function privateV4(n: number) {
  for (let i = 0; i < V4_PRIVATE_RANGES.length; i++) {
    const [start, end] = V4_PRIVATE_RANGES[i] as [number, number];
    if (n >= start && n < end) return true;
  }
  return false;
}

/**
 * IPv6 blocks inside global unicast (2000::/3) that the IANA special-purpose
 * registry marks as not globally reachable: [first 16-bit groups, prefix bits].
 */
const V6_NOT_GLOBAL: [number[], number][] = [
  [[0x2001, 0x0000], 23], // IETF protocol assignments (globally reachable parts allowed below)
  [[0x2001, 0x0db8], 32], // documentation
  [[0x3fff, 0x0000], 20], // documentation
  [[0x5f00], 16], // SRv6 SIDs
];
/** Globally reachable blocks inside 2001::/23 (IANA registry). */
const V6_GLOBAL_IN_2001: [number[], number][] = [
  [[0x2001, 0x0001, 0, 0, 0, 0, 0, 1], 128], // PCP anycast
  [[0x2001, 0x0001, 0, 0, 0, 0, 0, 2], 128], // TURN anycast
  [[0x2001, 0x0001, 0, 0, 0, 0, 0, 3], 128], // DNS-SD SRP anycast
  [[0x2001, 0x0003], 32], // AMT
  [[0x2001, 0x0004, 0x0112], 48], // AS112-v6
  [[0x2001, 0x0020], 28], // ORCHIDv2
  [[0x2001, 0x0030], 28], // drone remote ID
];

/** Whether 16-bit groups `g` start with the prefix `base`/`bits`. */
function inV6(g: number[], base: number[], bits: number) {
  for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
    const mask = bits >= 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    if (((g[i] ?? 0) & mask) !== ((base[i] ?? 0) & mask)) return false;
  }
  return true;
}

/**
 * Whether an IP address is one Pragnatics never connects to: loopback,
 * private networks, link-local, CGNAT, unique-local, multicast, unspecified
 * or reserved, in IPv4 or IPv6. IPv6 is allowed only in global unicast
 * (2000::/3) outside the IANA special-purpose blocks that aren't globally
 * reachable; IPv4 inside IPv6 (mapped, NAT64, 6to4) is checked as IPv4.
 * Text that isn't an IP address counts as private.
 */
export function privateAddress(address: string) {
  const v4 = ipv4(address);
  if (v4 !== null) return privateV4(v4);
  const g = ipv6(address);
  if (!g) return true;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, h = 0, i = 0] = g;
  const embedded = (hi: number, lo: number) => privateV4(hi * 65536 + lo);
  // IPv4-mapped ::ffff:a.b.c.d
  if (inV6(g, [0, 0, 0, 0, 0, 0xffff], 96)) return embedded(h, i);
  // NAT64 64:ff9b::a.b.c.d (well-known prefix)
  if (inV6(g, [0x64, 0xff9b], 96)) return embedded(h, i);
  // Local-use NAT64 64:ff9b:1::/48: only its /96 form, where the IPv4 address is the last 32 bits.
  if (inV6(g, [0x64, 0xff9b, 1], 48)) return d !== 0 || e !== 0 || f !== 0 || embedded(h, i);
  // Everything else outside global unicast: ::, ::1, IPv4-compatible,
  // ::ffff:0:a.b.c.d, 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8...
  if ((a & 0xe000) !== 0x2000) return true;
  // 6to4 2002:aabb:ccdd::
  if (a === 0x2002) return embedded(b, c);
  if (V6_GLOBAL_IN_2001.some(([base, bits]) => inV6(g, base, bits))) return false;
  if (V6_NOT_GLOBAL.some(([base, bits]) => inV6(g, base, bits))) return true;
  return false;
}

/** Resolves a hostname to its addresses (tests: a fake DNS). */
export type Resolve = (hostname: string) => Promise<{ address: string; family: number }[]>;

export const systemResolve: Resolve = (hostname) =>
  new Promise((resolve, reject) =>
    dnsLookup(hostname, { all: true }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    ),
  );

/**
 * A DNS lookup for a connection (`http.request`'s `lookup`) that fails with
 * `blocked(hostname, address)` when the host has a private address, unless
 * `allowPrivate`. Every connection, retry and redirect looks up again here.
 */
export function privateCheckedLookup(
  resolve: Resolve,
  allowPrivate: boolean,
  blocked: (hostname: string, address: string) => Error,
): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname.replace(/\.$/, "")).then(
      (found) => {
        const usable = found.filter(
          (a) => !options.family || options.family === a.family || options.family === 0,
        );
        const bad = usable.find((a) => privateAddress(a.address));
        if (!usable.length)
          return callback(
            Object.assign(new Error(`${hostname} has no address`), { code: "ENOTFOUND" }),
            "",
          );
        if (bad && !allowPrivate) return callback(blocked(hostname, bad.address), "");
        if (options.all) return (callback as (e: null, a: typeof usable) => void)(null, usable);
        const first = usable[0] as { address: string; family: number };
        callback(null, first.address, first.family);
      },
      (error) => callback(error as NodeJS.ErrnoException, ""),
    );
  };
}
