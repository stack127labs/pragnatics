import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { BlockedAddress, createConnector, UmamiClient } from "@pragnatics/connectors";
import { privateAddress } from "@pragnatics/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isPermanentFailure } from "./engine.ts";
import {
  type AddressLookup,
  assertPublicUmami,
  assertUmamiVersion,
  localHost,
  umamiUrl,
  withScheme,
} from "./setup.ts";

describe("Umami address", () => {
  it("uses https:// when no scheme is given, http:// for a local address", () => {
    expect(withScheme(" umami.example.com ")).toBe("https://umami.example.com");
    expect(withScheme("localhost:3000")).toBe("http://localhost:3000");
    expect(withScheme("127.0.0.1:3000/umami")).toBe("http://127.0.0.1:3000/umami");
    expect(withScheme("192.168.1.20")).toBe("http://192.168.1.20");
    expect(withScheme("umami:3000")).toBe("http://umami:3000");
    expect(withScheme("nas.local:3000")).toBe("http://nas.local:3000");
    expect(withScheme("[::1]:3000")).toBe("http://[::1]:3000");
    expect(withScheme("8.8.8.8:3000")).toBe("https://8.8.8.8:3000");
    expect(withScheme("http://umami.example.com")).toBe("http://umami.example.com");
    // A typed scheme is kept, even for a local address.
    expect(withScheme("https://localhost:3000")).toBe("https://localhost:3000");
    expect(umamiUrl("umami.example.com/")).toBe("https://umami.example.com");
    expect(umamiUrl("localhost:3000/")).toBe("http://localhost:3000");
    expect(umamiUrl("http://10.0.0.5:3000/umami/")).toBe("http://10.0.0.5:3000/umami");
  });

  it("tells local hosts from public ones", () => {
    for (const host of ["localhost", "a.localhost", "umami", "10.1.2.3", "172.20.0.1", "[fd00::1]"])
      expect(localHost(host), host).toBe(true);
    for (const host of ["example.com", "172.32.0.1", "1.1.1.1", "[2606:4700::1111]"])
      expect(localHost(host), host).toBe(false);
  });

  it("turns Umami Cloud's addresses into its API address", () => {
    for (const given of [
      "cloud.umami.is",
      "https://cloud.umami.is/websites/0f6e1d7c",
      "api.umami.is",
      "https://api.umami.is/v1/",
      "http://cloud.umami.is",
    ])
      expect(umamiUrl(given), given).toBe("https://api.umami.is/v1");
  });

  it("still refuses other schemes and credentials in the address", () => {
    expect(() => umamiUrl("ftp://umami.example.com")).toThrow(/https:\/\/ or http:\/\//);
    expect(() => umamiUrl("https://me:pw@umami.example.com")).toThrow(/own fields/);
    // A typed scheme is never read as a host name.
    expect(withScheme("http:/x")).toBe("http:/x");
    expect(umamiUrl("http:/x")).toBe("http://x");
    expect(() => umamiUrl("ftp:umami.example.com")).toThrow(/https:\/\/ or http:\/\//);
  });
});

describe("Umami version before keys", () => {
  /** A client whose public /api/config answers as given (no request is made). */
  const client = (legacy: boolean | Error) => {
    const c = new UmamiClient({ baseUrl: "https://umami.example.com", auth: { apiKey: "k" } });
    c.hasLegacyConfig = async () => {
      if (legacy instanceof Error) throw legacy;
      return legacy;
    };
    return c;
  };

  it("refuses Umami before 3.5.0 with what to do, before any key is tried", async () => {
    await expect(assertUmamiVersion(client(true))).rejects.toThrow(
      /older than 3\.5\.0.*Upgrade Umami to 3\.5\.0/,
    );
    await expect(assertUmamiVersion(client(false))).resolves.toBeUndefined();
    // An answer that proves nothing leaves it to the key checks.
    await expect(assertUmamiVersion(client(new Error("down")))).resolves.toBeUndefined();
  });
});

describe("Private Umami addresses for managers", () => {
  const lookup = (answers: Record<string, string[]>): AddressLookup => ({
    resolve: async (host) => {
      const found = answers[host];
      if (!found) throw new Error("ENOTFOUND");
      return found;
    },
    isPrivate: (a) => /^(127\.|10\.|192\.168\.|::1$|fd)/.test(a),
  });
  const dns = lookup({
    "umami.example.com": ["93.184.215.14"],
    "inside.example.com": ["10.0.0.7"],
    "mixed.example.com": ["93.184.215.14", "fd00::7"],
  });

  it("allows a public address and Umami Cloud", async () => {
    await expect(assertPublicUmami("umami.example.com", dns)).resolves.toBeUndefined();
    await expect(assertPublicUmami("https://8.8.8.8:3000", dns)).resolves.toBeUndefined();
    await expect(assertPublicUmami("cloud.umami.is", dns)).resolves.toBeUndefined();
  });

  it("refuses local names, private IPs and names that resolve to one", async () => {
    for (const address of [
      "localhost:3000",
      "umami:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "inside.example.com",
      "mixed.example.com",
    ])
      await expect(assertPublicUmami(address, dns), address).rejects.toThrow(
        /private or local address\. Only an admin/,
      );
  });

  it("says when the name can't be found", async () => {
    await expect(assertPublicUmami("missing.example.com", dns)).rejects.toThrow(
      /could not find missing\.example\.com/,
    );
  });
});

describe("Private Umami addresses at connection time (DNS rebinding)", () => {
  let server: Server;
  let port = 0;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      hits++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "PRIVATE", domain: "internal.example" }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("refuses the private address the name points at later, on every request", async () => {
    const address = `http://rebind.example:${port}`;
    // When the address is given, the name points at a public address...
    await expect(
      assertPublicUmami(address, {
        resolve: async () => ["93.184.215.14"],
        isPrivate: privateAddress,
      }),
    ).resolves.toBeUndefined();
    // ...then at this machine when the request is made: refused as it connects.
    const client = new UmamiClient({
      baseUrl: address,
      auth: { apiKey: "k" },
      publicOnly: true,
      resolve: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    await expect(client.website("4ccccccc-1111-4222-8333-444444444444")).rejects.toThrow(
      BlockedAddress,
    );
    await expect(client.hasLegacyConfig()).rejects.toThrow(/private or local address/);
    expect(hits).toBe(0);
  });

  it("checks what the sync builds from a connector's settings", async () => {
    const config = { baseUrl: `http://127.0.0.1:${port}`, websiteId: "w", importEvents: true };
    const secret = JSON.stringify({ apiKey: "k" });
    const guarded = createConnector(
      "umami",
      { ...config, publicOnly: true },
      secret,
    ) as unknown as {
      client: UmamiClient;
    };
    await expect(guarded.client.website("w")).rejects.toThrow(BlockedAddress);
    await expect(guarded.client.dateRange("w")).rejects.toThrow(BlockedAddress);
    // The sync fails at once (no grace period): the address won't fix itself.
    expect(isPermanentFailure(new BlockedAddress("x"))).toBe(true);
    expect(hits).toBe(0);
    // Allowed by an admin (or added before the check): it connects as given.
    const allowed = createConnector("umami", config, secret) as unknown as {
      client: UmamiClient;
    };
    expect(await allowed.client.website("w")).toEqual({
      name: "PRIVATE",
      domain: "internal.example",
    });
    expect(hits).toBe(1);
  });
});
