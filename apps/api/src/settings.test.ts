import { describe, expect, it } from "vitest";
import { localUrl, readServerSettings } from "./settings.ts";

describe("server settings", () => {
  it("has defaults for this machine only", () => {
    const s = readServerSettings({});
    expect(s).toMatchObject({
      port: 3100,
      host: "127.0.0.1",
      publicUrl: "http://127.0.0.1:3100",
      publicUrlSet: false,
      trustProxy: { mode: "none" },
      localUrl: "http://127.0.0.1:3100",
    });
  });

  it("reads every setting and keeps the public address as browsers send it", () => {
    const s = readServerSettings({
      PRAGNATICS_API_PORT: "8080",
      PRAGNATICS_API_HOST: "0.0.0.0",
      PRAGNATICS_PUBLIC_URL: "https://Analytics.Example.com:443/",
      PRAGNATICS_TRUST_PROXY: "cloudflare",
    });
    expect(s).toMatchObject({
      port: 8080,
      host: "0.0.0.0",
      publicUrl: "https://analytics.example.com",
      publicUrlSet: true,
      trustProxy: { mode: "cloudflare" },
      localUrl: "http://127.0.0.1:8080",
    });
  });

  it("refuses settings that can't work, saying why", () => {
    expect(() => readServerSettings({ PRAGNATICS_API_PORT: "http" })).toThrow(
      'PRAGNATICS_API_PORT must be a port number from 1 to 65535, not "http"',
    );
    expect(() => readServerSettings({ PRAGNATICS_API_PORT: "70000" })).toThrow(
      "PRAGNATICS_API_PORT",
    );
    expect(() => readServerSettings({ PRAGNATICS_PUBLIC_URL: "analytics.example.com" })).toThrow(
      "PRAGNATICS_PUBLIC_URL must be the full address people open",
    );
    expect(() => readServerSettings({ PRAGNATICS_PUBLIC_URL: "ftp://example.com" })).toThrow(
      "must start with http:// or https://",
    );
    expect(() =>
      readServerSettings({ PRAGNATICS_PUBLIC_URL: "https://example.com/analytics" }),
    ).toThrow("can't run under a sub-path");
    expect(() => readServerSettings({ PRAGNATICS_TRUST_PROXY: "maybe" })).toThrow(
      "PRAGNATICS_TRUST_PROXY",
    );
  });

  it("reaches itself where it listens, for the MCP's signing keys", () => {
    expect(localUrl("127.0.0.1", 3200)).toBe("http://127.0.0.1:3200");
    // Only on a LAN or Tailscale address: that address, not 127.0.0.1.
    expect(localUrl("100.64.0.10", 3200)).toBe("http://100.64.0.10:3200");
    expect(localUrl("192.168.1.20", 3200)).toBe("http://192.168.1.20:3200");
    // Every address: this machine's loopback.
    expect(localUrl("0.0.0.0", 3200)).toBe("http://127.0.0.1:3200");
    expect(localUrl("::", 3200)).toBe("http://[::1]:3200");
    expect(localUrl("[::]", 3200)).toBe("http://[::1]:3200");
    expect(localUrl("fd7a:115c:a1e0::1", 3200)).toBe("http://[fd7a:115c:a1e0::1]:3200");
    expect(localUrl("localhost", 3200)).toBe("http://localhost:3200");
  });
});
