import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import {
  CLIENT_IP_HEADER,
  limitKey,
  parseTrustProxy,
  plainAddress,
  rememberClientIp,
  resolveClientIp,
} from "./client-ip.ts";
import { toRequest } from "./web.ts";

const request = (socket: string, headers: Record<string, string> = {}) =>
  ({ socket: { remoteAddress: socket }, headers }) as unknown as IncomingMessage;

describe("the visitor's address (PRAGNATICS_TRUST_PROXY)", () => {
  it("none (the default) uses the connection and ignores every forwarded header", () => {
    for (const setting of [undefined, "", "none", " NONE "]) {
      const trust = parseTrustProxy(setting);
      expect(trust.mode).toBe("none");
      const spoofed = request("198.51.100.7", {
        "cf-connecting-ip": "203.0.113.1",
        "x-forwarded-for": "203.0.113.2",
      });
      expect(resolveClientIp(trust, spoofed)).toBe("198.51.100.7");
    }
    // An IPv4 visitor on a dual-stack socket.
    expect(resolveClientIp(parseTrustProxy("none"), request("::ffff:198.51.100.7"))).toBe(
      "198.51.100.7",
    );
  });

  it("cloudflare reads CF-Connecting-IP only from cloudflared on this machine or Cloudflare", () => {
    const trust = parseTrustProxy("cloudflare");
    const cf = { "cf-connecting-ip": "203.0.113.9" };
    // cloudflared on this machine (the tunnel).
    expect(resolveClientIp(trust, request("127.0.0.1", cf))).toBe("203.0.113.9");
    expect(resolveClientIp(trust, request("::1", cf))).toBe("203.0.113.9");
    expect(resolveClientIp(trust, request("::ffff:127.0.0.1", cf))).toBe("203.0.113.9");
    // Cloudflare's own addresses, IPv4 and IPv6.
    expect(resolveClientIp(trust, request("162.158.1.1", cf))).toBe("203.0.113.9");
    expect(resolveClientIp(trust, request("2606:4700::1", cf))).toBe("203.0.113.9");
    // Anyone else typing the header gets their own address.
    expect(resolveClientIp(trust, request("198.51.100.7", cf))).toBe("198.51.100.7");
    // No header, or a broken one: the connection.
    expect(resolveClientIp(trust, request("127.0.0.1"))).toBe("127.0.0.1");
    expect(resolveClientIp(trust, request("127.0.0.1", { "cf-connecting-ip": "x" }))).toBe(
      "127.0.0.1",
    );
    // X-Forwarded-For is not read in this mode.
    expect(resolveClientIp(trust, request("127.0.0.1", { "x-forwarded-for": "203.0.113.5" }))).toBe(
      "127.0.0.1",
    );
    // cloudflared in another container.
    const docker = parseTrustProxy("cloudflare, 172.16.0.0/12");
    expect(resolveClientIp(docker, request("172.18.0.5", cf))).toBe("203.0.113.9");
    expect(resolveClientIp(trust, request("172.18.0.5", cf))).toBe("172.18.0.5");
  });

  it("a proxy list reads X-Forwarded-For from the right, skipping the proxies", () => {
    const trust = parseTrustProxy("loopback,10.0.0.0/8");
    const xff = (value: string, socket = "127.0.0.1") =>
      resolveClientIp(trust, request(socket, { "x-forwarded-for": value }));
    expect(xff("203.0.113.5")).toBe("203.0.113.5");
    // A visitor typing a fake address on the left can't hide behind it.
    expect(xff("1.2.3.4, 203.0.113.5")).toBe("203.0.113.5");
    // Two proxies: the right-most address that is not one of them.
    expect(xff("1.2.3.4, 203.0.113.5, 10.1.2.3")).toBe("203.0.113.5");
    // Every hop a proxy: the left-most.
    expect(xff("10.0.0.9, 10.1.2.3")).toBe("10.0.0.9");
    // A broken hop: only the connection is believed.
    expect(xff("203.0.113.5, garbage")).toBe("127.0.0.1");
    // Not from a proxy: the header is ignored.
    expect(xff("203.0.113.5", "198.51.100.7")).toBe("198.51.100.7");
    // No header.
    expect(resolveClientIp(trust, request("10.2.3.4"))).toBe("10.2.3.4");
    // CF-Connecting-IP is not read in this mode.
    expect(
      resolveClientIp(trust, request("127.0.0.1", { "cf-connecting-ip": "203.0.113.9" })),
    ).toBe("127.0.0.1");
    // IPv6 proxies and single addresses.
    const v6 = parseTrustProxy("fd00::/8, 192.0.2.10");
    expect(resolveClientIp(v6, request("fd00::1", { "x-forwarded-for": "2001:db8::5" }))).toBe(
      "2001:db8::5",
    );
    expect(resolveClientIp(v6, request("192.0.2.10", { "x-forwarded-for": "203.0.113.5" }))).toBe(
      "203.0.113.5",
    );
    expect(resolveClientIp(v6, request("192.0.2.11", { "x-forwarded-for": "203.0.113.5" }))).toBe(
      "192.0.2.11",
    );
  });

  it("refuses a setting it can't read, saying what to write", () => {
    expect(() => parseTrustProxy("cloudfare")).toThrow(
      'PRAGNATICS_TRUST_PROXY has "cloudfare", which is not an address or a range like 10.0.0.0/8',
    );
    expect(() => parseTrustProxy("10.0.0.0/33")).toThrow("not an address or a range");
    expect(() => parseTrustProxy("10.0.0.0/8/1")).toThrow("not an address or a range");
    expect(() => parseTrustProxy("none,10.0.0.0/8")).toThrow('"none" can\'t be mixed');
  });
});

describe("one spelling per address", () => {
  it("writes IPv6 short and lower-case, and dual-stack IPv4 as plain IPv4", () => {
    for (const spelling of [
      "2001:db8::1",
      "2001:DB8::1",
      "2001:0db8:0:0:0:0:0:1",
      " 2001:db8:0::0:1 ",
    ])
      expect(plainAddress(spelling)).toBe("2001:db8::1");
    for (const spelling of [
      "203.0.113.5",
      "::ffff:203.0.113.5",
      "::FFFF:203.0.113.5",
      "::ffff:cb00:7105",
      "0:0:0:0:0:ffff:cb00:7105",
    ])
      expect(plainAddress(spelling)).toBe("203.0.113.5");
    expect(plainAddress("::1")).toBe("::1");
    expect(plainAddress("not an address")).toBe("not an address");
    expect(plainAddress("fe80::1%eth0")).toBe("fe80::1%eth0");
  });

  it("gives the same visitor whichever spelling the proxy or socket used", () => {
    const trust = parseTrustProxy("cloudflare");
    expect(resolveClientIp(trust, request("::1", { "cf-connecting-ip": "2001:DB8:0:0::1" }))).toBe(
      "2001:db8::1",
    );
    expect(resolveClientIp(parseTrustProxy("none"), request("0:0:0:0:0:0:0:1"))).toBe("::1");
    const xff = parseTrustProxy("loopback");
    expect(
      resolveClientIp(
        xff,
        request("::ffff:127.0.0.1", { "x-forwarded-for": "2001:0DB8::0001, 0:0:0:0:0:0:0:1" }),
      ),
    ).toBe("2001:db8::1");
  });

  it("counts the server's limit like Better Auth: IPv4 per address, IPv6 per /64", () => {
    expect(limitKey("203.0.113.5")).toBe("203.0.113.5");
    expect(limitKey("::ffff:203.0.113.5")).toBe("203.0.113.5");
    for (const ip of [
      "2001:db8:1:2::1",
      "2001:DB8:1:2:ffff:0:0:9",
      "2001:0db8:0001:0002:0000:0000:0000:0001",
    ])
      expect(limitKey(ip)).toBe("2001:db8:1:2::/64");
    expect(limitKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(limitKey("::1")).toBe("::/64");
    expect(limitKey("2001:db8::")).toBe("2001:db8::/64");
    expect(limitKey("unknown")).toBe("unknown");
  });
});

describe("the address Better Auth sees", () => {
  it("is the one the server worked out, never one the visitor sent", () => {
    const req = request("127.0.0.1", {
      "cf-connecting-ip": "203.0.113.9",
      [CLIENT_IP_HEADER]: "192.0.2.66",
    });
    // Before the handler works it out: the connection.
    expect(toRequest(req, "http://127.0.0.1:3999").headers.get(CLIENT_IP_HEADER)).toBe("127.0.0.1");
    rememberClientIp(req, resolveClientIp(parseTrustProxy("cloudflare"), req));
    expect(toRequest(req, "http://127.0.0.1:3999").headers.get(CLIENT_IP_HEADER)).toBe(
      "203.0.113.9",
    );
    const direct = request("198.51.100.7", { [CLIENT_IP_HEADER]: "192.0.2.66" });
    rememberClientIp(direct, resolveClientIp(parseTrustProxy("none"), direct));
    expect(toRequest(direct, "http://127.0.0.1:3999").headers.get(CLIENT_IP_HEADER)).toBe(
      "198.51.100.7",
    );
  });
});
