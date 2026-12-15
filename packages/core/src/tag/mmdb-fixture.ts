// Tests only: writes a tiny location database in the MaxMind DB format
// (https://maxmind.github.io/MaxMind-DB/), so tests never download one.
// IPv6 tree with 24-bit records; IPv4 networks sit under ::/96, where
// readers look them up. Values: text, whole numbers, maps and lists.

import { isIP } from "node:net";

type Value = string | number | Value[] | { [key: string]: Value };

const header = (type: number, size: number): Buffer => {
  const ext = type > 7;
  const first = (ext ? 0 : type) << 5;
  let sizeBytes: number[] = [];
  let low: number;
  if (size < 29) low = size;
  else if (size < 285) {
    low = 29;
    sizeBytes = [size - 29];
  } else if (size < 65821) {
    low = 30;
    const n = size - 285;
    sizeBytes = [n >> 8, n & 255];
  } else {
    low = 31;
    const n = size - 65821;
    sizeBytes = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  return Buffer.from([first | low, ...(ext ? [type - 7] : []), ...sizeBytes]);
};

const uint = (type: number, n: number | bigint): Buffer => {
  let v = BigInt(n);
  const bytes: number[] = [];
  while (v > 0n) {
    bytes.unshift(Number(v & 255n));
    v >>= 8n;
  }
  return Buffer.concat([header(type, bytes.length), Buffer.from(bytes)]);
};

function encode(value: Value | bigint): Buffer {
  if (typeof value === "bigint") return uint(9, value);
  if (typeof value === "string") {
    const b = Buffer.from(value, "utf8");
    return Buffer.concat([header(2, b.length), b]);
  }
  if (typeof value === "number") return uint(value <= 0xffff ? 5 : 6, value);
  if (Array.isArray(value)) return Buffer.concat([header(11, value.length), ...value.map(encode)]);
  const entries = Object.entries(value);
  return Buffer.concat([
    header(7, entries.length),
    ...entries.flatMap(([k, v]) => [encode(k), encode(v)]),
  ]);
}

const bitsOf = (network: string): number[] => {
  const [address = "", lengthText] = network.split("/");
  const family = isIP(address);
  if (!family) throw new Error(`Not a network: ${network}`);
  const bits: number[] = [];
  if (family === 4) {
    for (let i = 0; i < 96; i++) bits.push(0);
    for (const part of address.split("."))
      for (let i = 7; i >= 0; i--) bits.push((Number(part) >> i) & 1);
  } else {
    const [l = "", r = ""] = address.split("::");
    const left = l ? l.split(":") : [];
    const right = r ? r.split(":") : [];
    const groups = address.includes("::")
      ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
      : left;
    for (const g of groups) {
      const n = Number.parseInt(g, 16);
      for (let i = 15; i >= 0; i--) bits.push((n >> i) & 1);
    }
  }
  const length = Number(lengthText ?? (family === 4 ? 32 : 128)) + (family === 4 ? 96 : 0);
  return bits.slice(0, length);
};

interface Node {
  kids: [Node | number | null, Node | number | null];
  id?: number;
}

/**
 * A location database holding `records` (network → GeoIP2-style city record),
 * with the given database type ("DBIP-City-Lite", "GeoLite2-City").
 */
export function buildMmdb(
  records: Record<string, Value>,
  options: { databaseType?: string; buildEpoch?: Date } = {},
): Buffer {
  const data: Buffer[] = [];
  let dataSize = 0;
  const root: Node = { kids: [null, null] };
  for (const [network, record] of Object.entries(records)) {
    const offset = dataSize;
    const bytes = encode(record);
    data.push(bytes);
    dataSize += bytes.length;
    const bits = bitsOf(network);
    let node = root;
    bits.forEach((bit, i) => {
      const b = bit as 0 | 1;
      if (i === bits.length - 1)
        node.kids[b] = -1 - offset; // data, marked negative
      else {
        const next = node.kids[b];
        if (next && typeof next === "object") node = next;
        else {
          const made: Node = { kids: [null, null] };
          node.kids[b] = made;
          node = made;
        }
      }
    });
  }
  const nodes: Node[] = [];
  const number = (n: Node) => {
    n.id = nodes.length;
    nodes.push(n);
    for (const k of n.kids) if (k && typeof k === "object") number(k);
  };
  number(root);
  const count = nodes.length;
  const record = (k: Node | number | null) =>
    k === null ? count : typeof k === "object" ? (k.id as number) : count + 16 + (-1 - k);
  const tree = Buffer.alloc(count * 6);
  nodes.forEach((n, i) => {
    const [l, r] = n.kids.map(record) as [number, number];
    tree.writeUIntBE(l, i * 6, 3);
    tree.writeUIntBE(r, i * 6 + 3, 3);
  });
  const metadata = encode({
    binary_format_major_version: 2,
    binary_format_minor_version: 0,
    build_epoch: BigInt(Math.floor((options.buildEpoch ?? new Date()).getTime() / 1000)),
    database_type: options.databaseType ?? "DBIP-City-Lite",
    description: { en: "Pragnatics test fixture" },
    ip_version: 6,
    languages: ["en"],
    node_count: count,
    record_size: 24,
  } as unknown as Value);
  return Buffer.concat([
    tree,
    Buffer.alloc(16),
    ...data,
    Buffer.from([0xab, 0xcd, 0xef]),
    Buffer.from("MaxMind.com"),
    metadata,
  ]);
}

/** A city record as DB-IP Lite and GeoLite write them. */
export const cityRecord = (
  country: string,
  city: string,
  region?: { code?: string; name: string },
) => ({
  city: { names: { en: city } },
  country: { iso_code: country, names: { en: country } },
  ...(region
    ? {
        subdivisions: [
          { ...(region.code ? { iso_code: region.code } : {}), names: { en: region.name } },
        ],
      }
    : {}),
});
