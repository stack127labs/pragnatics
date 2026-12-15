import { describe, expect, it } from "vitest";
import { ApiError } from "./api.ts";
import {
  CONNECTOR_NAME_MAX,
  connectorNameError,
  isNameRefusal,
  suggestedName,
} from "./connector-name.ts";

describe("connector names", () => {
  it("takes 1 to 80 characters after trimming", () => {
    expect(connectorNameError("Example Umami")).toBeNull();
    expect(connectorNameError("  x  ")).toBeNull();
    expect(connectorNameError("a".repeat(CONNECTOR_NAME_MAX))).toBeNull();
    expect(connectorNameError(` ${"a".repeat(CONNECTOR_NAME_MAX)} `)).toBeNull();
    expect(connectorNameError("")).toBe("Enter a name");
    expect(connectorNameError("   ")).toBe("Enter a name");
    expect(connectorNameError("Example\nUmami")).toBe("Use one line, with no tabs");
    expect(connectorNameError("Example\tUmami")).toBe("Use one line, with no tabs");
    expect(connectorNameError("a".repeat(CONNECTOR_NAME_MAX + 1))).toBe(
      "Use 80 characters or fewer",
    );
  });

  it("suggests the project and service name, numbered when taken", () => {
    expect(suggestedName("Example", "umami")).toBe("Example Umami");
    expect(suggestedName(" Example ", "ga4", [])).toBe("Example GA4");
    expect(suggestedName("Example", "umami", ["example umami"])).toBe("Example Umami 2");
    expect(suggestedName("Example", "umami", ["Example Umami", "Example Umami 2"])).toBe(
      "Example Umami 3",
    );
    expect(suggestedName("Example", "gsc", ["Example Umami"])).toBe("Example Search Console");
  });

  it("never suggests a name the API would refuse", () => {
    const long = "x".repeat(100);
    const first = suggestedName(long, "github");
    expect(first).toHaveLength(CONNECTOR_NAME_MAX);
    expect(connectorNameError(first)).toBeNull();
    const second = suggestedName(long, "github", [first]);
    expect(second).toHaveLength(CONNECTOR_NAME_MAX);
    expect(second.endsWith(" 2")).toBe(true);
  });

  it("tells which refusals belong under the Name field", () => {
    expect(
      isNameRefusal(
        new ApiError(409, "Another connector in Example is already called X", "name_taken"),
      ),
    ).toBe(true);
    expect(isNameRefusal(new ApiError(400, "The name can be at most 80 characters"))).toBe(true);
    expect(isNameRefusal(new ApiError(400, 'Send "name" as text'))).toBe(true);
    expect(isNameRefusal(new ApiError(400, '"siteUrl" is not a site'))).toBe(false);
    expect(isNameRefusal(new ApiError(409, "Already in this project", "already_in_project"))).toBe(
      false,
    );
    expect(isNameRefusal(new Error("Network"))).toBe(false);
  });
});
