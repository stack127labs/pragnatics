// The page report's address reading (resolvePageInput): every way a page can be written
// gives the page key the project's page rules give its stored rows.

import type { PageRules } from "@pragnatics/db";
import { describe, expect, it } from "vitest";
import { resolvePageInput } from "./page-report.ts";

const rules: PageRules = {
  hostnames: ["example.com", "docs.example.com"],
  lowercasePaths: true,
  queryAllowlist: ["id"],
  mergeSlashes: true,
  mergeHostnames: false,
};
const key = (input: string, r = rules) => resolvePageInput(r, input).pageKey;

describe("reading a page address", () => {
  it("gives one page key for http and https, www., a trailing slash and letter case", () => {
    for (const input of [
      "https://example.com/Blog/Post/",
      "http://www.example.com/blog/post",
      "HTTPS://WWW.EXAMPLE.COM/blog/post#comments",
      "https://user:pw@example.com:443/blog/post/index.html",
      "example.com/blog/post",
      "www.example.com/blog/post/",
      "//example.com/blog/post",
      "/blog/post",
      "blog/post/",
      "/Blog/Post?utm_source=x",
    ])
      expect(key(input), input).toBe("/blog/post");
  });

  it("keeps allowlisted query parameters, sorted, and drops the rest", () => {
    expect(key("https://example.com/item?utm_source=x&id=7")).toBe("/item?id=7");
    expect(key("/item?b=1&id=7")).toBe("/item?id=7");
    expect(key("/item?ref=1")).toBe("/item");
  });

  it("keeps other hostnames of the site in the key unless the rules merge them", () => {
    expect(key("https://docs.example.com/Help")).toBe("docs.example.com/help");
    expect(key("docs.example.com/help", { ...rules, mergeHostnames: true })).toBe("/help");
  });

  it("follows the project's rules on case and slashes", () => {
    const strict = { ...rules, lowercasePaths: false, mergeSlashes: false };
    expect(key("https://example.com/Blog/", strict)).toBe("/Blog/");
    expect(key("/caf%C3%A9")).toBe("/café");
  });

  it("says a page on another site isn't on the project's sites", () => {
    const r = resolvePageInput(rules, "https://other.example/blog");
    expect(r).toMatchObject({ onSite: false, pageKey: null, url: "https://other.example/blog" });
    expect(r.reason).toMatch(/other\.example isn't one of this project's sites/);
    expect(resolvePageInput(rules, "shop.example.net/x").onSite).toBe(false);
  });

  it("reads a path that looks like a file name as a path", () => {
    expect(key("index.html/x")).toBe("/index.html/x");
    expect(key("about.php")).toBe("/about.php");
  });

  it("gives an address for a path on the main hostname, none without hostnames", () => {
    expect(resolvePageInput(rules, "/a b").url).toBe("https://example.com/a%20b");
    const none = resolvePageInput({ ...rules, hostnames: [] }, "/x");
    expect(none).toMatchObject({ pageKey: "/x", url: null, onSite: true });
    // Without hostnames every site is the project's.
    expect(resolvePageInput({ ...rules, hostnames: [] }, "https://any.example/x").onSite).toBe(
      true,
    );
  });

  it("refuses empty, too long and other kinds of links", () => {
    expect(() => resolvePageInput(rules, "  ")).toThrow(/Send url/);
    expect(() => resolvePageInput(rules, `/${"a".repeat(2000)}`)).toThrow(/at most 2000/);
    expect(() => resolvePageInput(rules, "mailto:a@example.com")).toThrow(/not another kind/);
    expect(() => resolvePageInput(rules, "javascript:alert(1)")).toThrow(/not another kind/);
  });
});
