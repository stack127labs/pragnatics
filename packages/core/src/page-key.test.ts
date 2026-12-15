import { describe, expect, it } from "vitest";
import {
  adPageKey,
  buildPageKey,
  canonicalPath,
  caseVariants,
  keptParamNames,
  normalizeHost,
  pageKeyOf,
  pathRuleValue,
  searchSpellings,
  storedPageKey,
} from "./page-key.ts";

const site = { hostnames: ["example.com"], lowercasePaths: true, queryAllowlist: [] as string[] };

describe("buildPageKey", () => {
  it("normalizes paths the same way for every connector", () => {
    const key = (path: string, query?: string) =>
      buildPageKey({ hostname: "example.com", path, query }, site).pageKey;
    expect(key("/Blog/Post/")).toBe("/blog/post");
    expect(key("/blog/post#section")).toBe("/blog/post");
    expect(key("/blog//post")).toBe("/blog/post");
    expect(key("/index.html")).toBe("/");
    expect(key("/docs/index.html")).toBe("/docs");
    expect(key("/")).toBe("/");
    expect(key("/blog/post", "utm_source=x&ref=y")).toBe("/blog/post");
  });

  it("treats www and other ports as the same site", () => {
    expect(buildPageKey({ hostname: "www.example.com", path: "/a" }, site)).toEqual({
      pageKey: "/a",
      matched: true,
    });
    expect(buildPageKey({ hostname: "example.com:8080", path: "/a" }, site).pageKey).toBe("/a");
  });

  it("keeps allowlisted query parameters in a stable order", () => {
    const settings = { ...site, queryAllowlist: ["page", "id"] };
    expect(
      buildPageKey({ hostname: "example.com", path: "/list", query: "?page=2&x=1&id=7" }, settings)
        .pageKey,
    ).toBe("/list?id=7&page=2");
    // A query inside the path (GA4's page path with its query) is read the same way.
    expect(buildPageKey({ path: "/list?x=1&id=7" }, settings).pageKey).toBe("/list?id=7");
  });

  it("puts other hostnames in the unmatched bucket", () => {
    expect(buildPageKey({ hostname: "copy-site.net", path: "/a" }, site)).toEqual({
      pageKey: "copy-site.net/a",
      matched: false,
    });
  });

  it("can keep the path's case (a case-sensitive site)", () => {
    const exact = { ...site, lowercasePaths: false };
    expect(buildPageKey({ path: "/About" }, exact).pageKey).toBe("/About");
    expect(buildPageKey({ path: "/about" }, exact).pageKey).toBe("/about");
    expect(buildPageKey({ path: "/Guide" }, exact).pageKey).not.toBe(
      buildPageKey({ path: "/guide" }, exact).pageKey,
    );
  });

  it("can keep /page and /page/ apart (a trailing-slash app)", () => {
    const apart = { ...site, mergeSlashes: false };
    expect(buildPageKey({ path: "/report" }, apart).pageKey).toBe("/report");
    expect(buildPageKey({ path: "/report/" }, apart).pageKey).toBe("/report/");
    expect(buildPageKey({ path: "/index.html" }, apart).pageKey).toBe("/index.html");
    expect(buildPageKey({ path: "/" }, apart).pageKey).toBe("/");
    // Runs of slashes are still one slash.
    expect(buildPageKey({ path: "/report//" }, apart).pageKey).toBe("/report/");
    // The default merges them.
    expect(buildPageKey({ path: "/report/" }, site).pageKey).toBe("/report");
  });

  describe("several hostnames", () => {
    const two = { ...site, hostnames: ["shop.example.com", "docs.example.com"] };
    it("keeps the hostname of every hostname after the first", () => {
      expect(buildPageKey({ hostname: "shop.example.com", path: "/help" }, two)).toEqual({
        pageKey: "/help",
        matched: true,
      });
      expect(
        buildPageKey(
          { hostname: "docs.example.com", path: "/help" },
          { ...two, mergeHostnames: false },
        ),
      ).toEqual({ pageKey: "docs.example.com/help", matched: true });
    });
    it("merges them when asked, and when the setting is left out (the old rule)", () => {
      expect(
        buildPageKey(
          { hostname: "docs.example.com", path: "/help" },
          { ...two, mergeHostnames: true },
        ).pageKey,
      ).toBe("/help");
      expect(buildPageKey({ hostname: "docs.example.com", path: "/help" }, two).pageKey).toBe(
        "/help",
      );
    });
    it("always treats www and the bare hostname as one", () => {
      const www = { ...site, hostnames: ["www.example.com"], mergeHostnames: false };
      for (const hostname of ["example.com", "www.example.com", "WWW.Example.com"])
        expect(buildPageKey({ hostname, path: "/a" }, www).pageKey).toBe("/a");
      const both = {
        ...site,
        hostnames: ["example.com", "www.example.com"],
        mergeHostnames: false,
      };
      expect(buildPageKey({ hostname: "www.example.com", path: "/a" }, both).pageKey).toBe("/a");
    });
  });

  describe("one spelling of every path", () => {
    it("decodes encoded UTF-8 and plain characters", () => {
      const key = (path: string) => buildPageKey({ path }, site).pageKey;
      expect(key("/caf%C3%A9")).toBe("/café");
      expect(key("/caf%c3%a9")).toBe("/café");
      expect(key("/café")).toBe("/café");
      expect(key("/CAFÉ")).toBe("/café");
      expect(key("/%E0%A4%B9%E0%A4%BF%E0%A4%82%E0%A4%A6%E0%A5%80")).toBe("/हिंदी");
      expect(key("/%41bout")).toBe("/about");
    });
    it("keeps reserved characters encoded, with capital hex", () => {
      expect(canonicalPath("/a%2fb")).toBe("/a%2Fb");
      expect(buildPageKey({ path: "/A%2fB" }, site).pageKey).toBe("/a%2Fb");
      expect(canonicalPath("/100%25")).toBe("/100%25");
      expect(canonicalPath("/a%3Fb")).toBe("/a%3Fb");
    });
    it("encodes spaces and characters a path can't hold", () => {
      expect(canonicalPath("/my page")).toBe("/my%20page");
      expect(canonicalPath("/my%20page")).toBe("/my%20page");
    });
    it("keeps broken encodings as they are", () => {
      expect(canonicalPath("/a%C3")).toBe("/a%C3");
      expect(canonicalPath("/a%zz")).toBe("/a%zz");
      expect(canonicalPath("/a%")).toBe("/a%");
    });
    it("gives a URL's own encoding the same key", () => {
      const fromUrl = pageKeyOf("https://www.example.com/caf%C3%A9/", site);
      expect(fromUrl).toBe("/café");
      expect(pageKeyOf("/café?id=1", site)).toBe("/café");
      expect(pageKeyOf("(not set)", site)).toBe("(not set)");
    });
  });
});

describe("caseVariants", () => {
  it("finds the same path in two spellings", () => {
    expect(caseVariants(["/a", "/Guide", "/b", "/guide"])).toEqual(["/Guide", "/guide"]);
    expect(caseVariants(["/a", "/b", "/a?x=1"])).toBeNull();
    expect(caseVariants(["/caf%C3%A9", "/café"])).toBeNull();
  });
});

describe("hostnames in every spelling", () => {
  it("makes international hostnames one site in either form, and drops a trailing dot", () => {
    expect(normalizeHost("bücher.example")).toBe("xn--bcher-kva.example");
    expect(normalizeHost("WWW.Bücher.Example")).toBe("xn--bcher-kva.example");
    expect(normalizeHost("xn--bcher-kva.example")).toBe("xn--bcher-kva.example");
    expect(normalizeHost("EXAMPLE.COM.:443")).toBe("example.com");
    expect(normalizeHost("www.example.com.")).toBe("example.com");
    const shop = {
      hostnames: ["bücher.example", "docs.bücher.example"],
      lowercasePaths: true,
      queryAllowlist: [] as string[],
      mergeHostnames: false,
    };
    expect(buildPageKey({ hostname: "xn--bcher-kva.example", path: "/a" }, shop)).toEqual({
      pageKey: "/a",
      matched: true,
    });
    expect(buildPageKey({ hostname: "docs.xn--bcher-kva.example.", path: "/a" }, shop)).toEqual({
      pageKey: "docs.xn--bcher-kva.example/a",
      matched: true,
    });
    expect(buildPageKey({ hostname: "EXAMPLE.COM.:443", path: "/a" }, site)).toEqual({
      pageKey: "/a",
      matched: true,
    });
  });
});

describe("encoded characters that are easy to lose", () => {
  it("keeps an encoded U+FEFF as a character of the path", () => {
    expect(canonicalPath("/a%EF%BB%BFb")).toBe("/a﻿b");
    expect(canonicalPath("/%EF%BB%BF")).toBe("/﻿");
    expect(canonicalPath("/a%EF%BB%BFb")).not.toBe(canonicalPath("/ab"));
  });
});

describe("keys and rules kept without their URL", () => {
  it("builds a stored key again with other rules", () => {
    const merged = {
      ...site,
      hostnames: ["example.com", "docs.example.com"],
      mergeHostnames: true,
    };
    expect(storedPageKey("/Guide", site)).toBe("/guide");
    expect(storedPageKey("/caf%c3%a9", site)).toBe("/café");
    expect(storedPageKey("docs.example.com/Help", merged)).toBe("/help");
    expect(storedPageKey("other.example/help", site)).toBe("other.example/help");
    expect(storedPageKey("(not set)", site)).toBe("(not set)");
  });

  it("writes path rule values like page keys", () => {
    expect(pathRuleValue("starts_with", "/caf%C3%A9/", site)).toBe("/café");
    expect(pathRuleValue("exclude_starts_with", "/Blog/", site)).toBe("/blog");
    expect(pathRuleValue("contains", "a%2fb", site)).toBe("a%2Fb");
    expect(pathRuleValue("ends_with", "/Post/", { ...site, lowercasePaths: false })).toBe("/Post/");
  });
});

describe("keptParamNames", () => {
  it("matches a query exactly when the page key keeps a parameter of it", () => {
    const allowlist = ["id", "page.no", "a+b", "ü", "x%y", "q%41"];
    const rules = { ...site, queryAllowlist: allowlist };
    const re = new RegExp(`(^|[?&])${keptParamNames(allowlist)}(=|&|$)`);
    const keeps = (query: string) => buildPageKey({ path: "/p", query }, rules).pageKey !== "/p";
    const queries = [
      "id=1",
      "%69d=1",
      "%69%64=1",
      "i%64",
      "%49d=1",
      "ID=1",
      "a=1&id=2",
      "a=1&%69D=2",
      "xid=1",
      "id2=1",
      "%75tm_source=ad",
      "utm_source=ad&gclid=1",
      "page.no=2",
      "pagexno=2",
      "page%2eno=2",
      "page%2Eno=2",
      "a+b=1",
      "a%2Bb=1",
      "a%2bb=1",
      "a%20b=1",
      "%C3%BC=1",
      "%c3%bc=1",
      "ü=1",
      "u=1",
      "x%y=1",
      "x%25y=1",
      "q%41=1",
      "q%2541=1",
      "q%4%31=1",
      "q%%341=1",
      "q%%34%31=1",
      "q%25%34%31=1",
      "q%2541%=1",
      "qA=1",
      "a=id",
      "a=%69d",
      "id",
      "&id=1",
    ];
    const wrong = queries.filter((q) => re.test(q) !== keeps(q));
    expect(wrong).toEqual([]);
    // Both sides happen in the list.
    expect(queries.filter((q) => re.test(q)).length).toBeGreaterThan(10);
    expect(queries.filter((q) => !re.test(q)).length).toBeGreaterThan(10);
  });

  it("reads a % in a name as URLSearchParams does, in every spelling", () => {
    // Every query of up to 6 characters from these, as `NAME=1`: the pattern
    // matches exactly the ones whose key keeps the name.
    const allowlist = ["q%41", "%a", "1%", "%%a2"];
    const rules = { ...site, queryAllowlist: allowlist };
    const re = new RegExp(`(^|[?&])${keptParamNames(allowlist)}(=|&|$)`);
    const keeps = (query: string) => buildPageKey({ path: "/p", query }, rules).pageKey !== "/p";
    const letters = ["%", "q", "4", "1", "3", "2", "5", "a"];
    const wrong: string[] = [];
    let kept = 0;
    const walk = (name: string) => {
      const query = `${name}=1`;
      const want = keeps(query);
      if (want) kept++;
      if (re.test(query) !== want) wrong.push(query);
      if (name.length < 6) for (const l of letters) walk(name + l);
    };
    walk("");
    expect(wrong).toEqual([]);
    expect(kept).toBeGreaterThan(10);
  });
  it("agrees with URLSearchParams on a name with a % and a character past ASCII", () => {
    // URLSearchParams reads `é%4%31` byte by byte (`\uFFFD%41`): no match.
    const allowlist = ["é%41", "é%", "%é", "é%zA", "💡%4%", "ü%a"];
    const rules = { ...site, queryAllowlist: allowlist };
    const re = new RegExp(`(^|[?&])${keptParamNames(allowlist)}(=|&|$)`);
    const keeps = (query: string) => buildPageKey({ path: "/p", query }, rules).pageKey !== "/p";
    expect([re.test("é%4%31=1"), keeps("é%4%31=1")]).toEqual([false, false]);
    expect([re.test("%C3%A9%4%31=1"), keeps("%C3%A9%4%31=1")]).toEqual([true, true]);
    expect([re.test("é%2541=1"), keeps("é%2541=1")]).toEqual([true, true]);
    expect([re.test("é%=1"), keeps("é%=1")]).toEqual([true, true]);
    // Every query of up to 4 pieces from these, as `NAME=1`.
    const pieces = ["%", "é", "%C3%A9", "%c3", "4", "1", "a", "z", "%25", "%34", "%31", "💡", "ü"];
    const wrong: string[] = [];
    let kept = 0;
    const walk = (name: string, depth: number) => {
      const query = `${name}=1`;
      const want = keeps(query);
      if (want) kept++;
      if (re.test(query) !== want) wrong.push(query);
      if (depth < 4) for (const p of pieces) walk(name + p, depth + 1);
    };
    walk("", 0);
    expect(wrong).toEqual([]);
    expect(kept).toBeGreaterThan(10);
  });
});

describe("ad network pages (adPageKey: the ad sync and the re-count)", () => {
  const rules = {
    hostnames: ["example.com"],
    lowercasePaths: true,
    queryAllowlist: [],
    mergeSlashes: true,
    mergeHostnames: false,
  };
  it.each([
    // [page as the network gives it, key]
    ["https://www.example.com/Blog/", "/blog"],
    ["http://example.com/a?utm_source=x#top", "/a"],
    ["https://other.example.org/a", "other.example.org/a"],
    ["https://example.com:8080/x", "/x"],
    ["/Blog/", "/blog"],
    // No scheme: an address on the site, as a browser reads a link.
    ["example.com/x", "/example.com/x"],
    ["slug/x", "/slug/x"],
    ["//example.com/z", "/z"],
    ["//cdn.example.org/z", "cdn.example.org/z"],
    ["/a b", "/a%20b"],
    ["/a/../b", "/b"],
    ["?p=1", "/"],
    ["", "/"],
    ["https://[broken", "https://[broken"],
  ])("%s is %s", (page, key) => {
    expect(adPageKey(page, rules)).toBe(key);
  });
});

describe("searching page keys (searchSpellings)", () => {
  it("finds a key in its stored spelling as typed in words", () => {
    expect(searchSpellings("99 Nights")).toEqual(["99 nights", "99%20nights"]);
    expect(searchSpellings("caf%C3%A9")).toEqual(["caf%c3%a9", "café"]);
    expect(searchSpellings("/blog")).toEqual(["/blog"]);
    expect(searchSpellings("%E2%81%A0")).toEqual(["%e2%81%a0", "\u2060"]);
  });
});
