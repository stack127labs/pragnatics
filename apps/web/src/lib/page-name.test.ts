import { describe, expect, it } from "vitest";
import { searchRows } from "./full-list.ts";
import { shownName } from "./page-name.ts";

describe("page names as shown", () => {
  it("shows encoded spaces as spaces", () => {
    expect(shownName("/99%20nights%20in%20the%20forest")).toBe("/99 nights in the forest");
    expect(shownName("docs.example.com/a%20b")).toBe("docs.example.com/a b");
    expect(shownName("/café")).toBe("/café");
  });

  it("shows characters that look like nothing or a space, so two keys never look the same", () => {
    expect(shownName("/a⁠b")).toBe("/a%E2%81%A0b");
    expect(shownName("/a​b")).toBe("/a%E2%80%8Bb");
    expect(shownName("/a b")).toBe("/a%C2%A0b");
    expect(shownName("/a%20b")).not.toBe(shownName("/a b"));
    expect(shownName("/a⁠b")).not.toBe(shownName("/ab"));
  });

  it("never shows two page keys alike: a plain space in a key shows as %20", () => {
    expect(shownName("/a b")).toBe("/a%20b");
    expect(shownName("/a%20b")).toBe("/a b");
    expect(shownName("/a b%20c")).toBe("/a%20b c");
    // Not a page key: as it is.
    expect(shownName("(not set)")).toBe("(not set)");
    expect(shownName("Google Ads")).toBe("Google Ads");
  });

  it("finds a page by its name as shown", () => {
    const rows = [
      { name: "/99%20nights", values: {} },
      { name: "/other", values: {} },
    ];
    expect(searchRows(rows, "99 nights").map((r) => r.name)).toEqual(["/99%20nights"]);
    expect(searchRows(rows, "99%20").map((r) => r.name)).toEqual(["/99%20nights"]);
  });
});
