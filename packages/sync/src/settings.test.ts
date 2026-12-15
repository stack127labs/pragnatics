import type { schema } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import { connectorSettings } from "./settings.ts";

describe("connector settings", () => {
  it("describes the GA4 page split limit as rows per request, not a day's cap", () => {
    const ga4 = {
      type: "ga4",
      config: { propertyId: "123" },
      hostnames: [],
      queryAllowlist: [],
      lowercasePaths: true,
      mergeSlashes: true,
      mergeHostnames: false,
    } as unknown as typeof schema.connectors.$inferSelect;
    const split = connectorSettings(ga4).find((s) => s.key === "splitLimit");
    expect(split?.unit).toBe("rows a request");
    expect(`${split?.label} ${split?.help}`).not.toMatch(/rows a day|per day|each day/i);
    expect(split?.help).toMatch(/pieces/);
  });
});
