import { beforeAll, describe, expect, it, vi } from "vitest";

beforeAll(() => {
  vi.stubGlobal("window", {
    location: { origin: "https://pragnatics.example", pathname: "/", search: "" },
  });
});

describe("safeNext", () => {
  it("keeps the app's screens, the approve page and an AI app's sign-in", async () => {
    const { safeNext } = await import("./auth.ts");
    for (const next of [
      "/p/x/overview?range=28d",
      "/approve?client_id=a",
      "/api/auth/oauth2/authorize?a=1",
    ])
      expect(safeNext(next)).toBe(next);
  });

  it("refuses other sites, however they are written", async () => {
    const { safeNext } = await import("./auth.ts");
    for (const next of [
      "//evil.example",
      "/\n/evil.example",
      "/\t/evil.example",
      "/\r/evil.example",
      "/\\evil.example",
      "https://evil.example",
      "/api/keys",
    ])
      expect(safeNext(next)).toBe("/");
  });
});
