import { describe, expect, it } from "vitest";
import { safeNext } from "./sign-in.ts";

describe("safeNext", () => {
  it("keeps the app's own screens", () => {
    expect(safeNext("/p/my-site/overview")).toBe("/p/my-site/overview");
    expect(safeNext("/account")).toBe("/account");
  });

  it("refuses other sites and the server's addresses", () => {
    for (const next of [
      "//evil.example",
      "https://evil.example",
      "/\n/evil.example",
      "/api/keys",
      "/approve",
      "/x?y=1",
    ])
      expect(safeNext(next)).not.toBe(next);
  });

  it("answers at once for a long address that cannot match", () => {
    const started = performance.now();
    safeNext(`/${"a".repeat(40)}!`);
    safeNext(`/${"a/".repeat(5000)}`);
    expect(performance.now() - started).toBeLessThan(50);
  });
});
