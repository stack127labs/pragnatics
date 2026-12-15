import { describe, expect, it } from "vitest";
import type { AdsPageAnswer, AdsTotalsAnswer } from "./ads-page.ts";
import { ApiError } from "./api.ts";
import type { BingTotalsAnswer } from "./bing-page.ts";
import type { GscTotalsAnswer } from "./gsc-page.ts";
import {
  addRecent,
  BACKLINKS_TOP_ONLY,
  type BingPageAnswer,
  backlinksLine,
  backlinksView,
  bingPageTotals,
  bingStatusText,
  boxKey,
  bucket,
  canonicalText,
  checkErrorText,
  checkProblem,
  checkView,
  clockText,
  connectLine,
  currencyNote,
  engineSteps,
  engineTotals,
  inspectionHistory,
  type LiveCheck,
  looksLikeUrl,
  mergeTerms,
  networkRevenue,
  type PageReport,
  pageViewsOf,
  RECENT_MAX,
  readRecent,
  recentOptions,
  redirectOf,
  redirectRows,
  revenueByCurrency,
  revenueDaysLine,
  revenueEmptyText,
  revenueTiles,
  SEARCH_BING_POSITION_ID,
  SEARCH_CLICKS_ID,
  SEARCH_POSITION_ID,
  saveRecent,
  searchTiles,
  seoChecklist,
  serpCrumb,
  sizeText,
  spanText,
  statusChips,
  statusText,
  stepsOf,
  suggestionOptions,
  suggestPath,
  TOO_BIG_TEXT,
  weightedPosition,
} from "./page-report.ts";
import { pageSearch, parsePageReportSearch, timeFrameOf, withPage } from "./page-report-search.ts";

const SOURCES = { analytics: true, gsc: true, bing: true, ads: true, siteReader: true };

const report = (over: Partial<PageReport> = {}): PageReport => ({
  input: "/blog/x",
  pageKey: "/blog/x",
  url: "https://example.com/blog/x",
  onSite: true,
  groups: [],
  sources: SOURCES,
  siteReader: null,
  google: null,
  bing: null,
  backlinks: null,
  ...over,
});

const check = (over: Partial<LiveCheck> = {}): LiveCheck => ({
  checkedAt: "2026-12-07T14:03:00Z",
  cached: false,
  url: "https://example.com/blog/x",
  finalUrl: "https://example.com/blog/x",
  chain: [{ url: "https://example.com/blog/x", status: 200 }],
  status: 200,
  responseMs: 340,
  bytes: 86000,
  contentType: "text/html",
  canonical: "https://example.com/blog/x",
  robotsMeta: "index, follow",
  xRobotsTag: null,
  lang: "en",
  title: "How to pick a tent",
  description: "A short guide.",
  h1: ["How to pick a tent"],
  schemaTypes: ["Article"],
  og: { title: "t", description: "d", image: "https://example.com/i.png" },
  ...over,
});

// ---------------------------------------------------------------------------

describe("the address", () => {
  it("keeps the page as one text and the time frame, and drops filters", () => {
    const s = parsePageReportSearch({
      page: "/blog/x",
      range: "7d",
      compare: "year",
      country: "US",
      not_device: "tablet",
    });
    expect(s.page).toBe("/blog/x");
    expect(s.range).toBe("7d");
    expect(s.compare).toBe("year");
    // Present but undefined, so the router doesn't keep the typed value.
    expect("country" in s && s.country === undefined).toBe(true);
    expect(s.not_device).toBeUndefined();
  });

  it("reads a full address, a repeated key and an empty page", () => {
    expect(parsePageReportSearch({ page: "https://example.com/a?b=1" }).page).toBe(
      "https://example.com/a?b=1",
    );
    expect(parsePageReportSearch({ page: ["/a", "/b"] }).page).toBe("/a");
    expect(parsePageReportSearch({ page: "  " }).page).toBeUndefined();
    expect(parsePageReportSearch({}).range).toBeUndefined();
  });

  it("changes the page and keeps the time frame", () => {
    const s = parsePageReportSearch({ page: "/a", range: "90d" });
    expect(withPage(s, "/b")).toMatchObject({ page: "/b", range: "90d" });
    expect(withPage(s, null).page).toBeUndefined();
  });

  it("filters the numbers by the page's key, never the typed text", () => {
    const s = parsePageReportSearch({ page: "https://example.com/a", range: "7d" });
    expect(pageSearch(s, "/a")).toEqual({ range: "7d", page: ["/a"] });
    expect(timeFrameOf(s)).toEqual({ range: "7d" });
  });

  it("tells a pasted address from part of a path", () => {
    expect(looksLikeUrl("https://example.com/x")).toBe(true);
    expect(looksLikeUrl("example.com/x")).toBe(true);
    expect(looksLikeUrl("/blog/how")).toBe(false);
    expect(looksLikeUrl("how-to")).toBe(false);
  });
});

describe("the search box", () => {
  it("lists suggestions in the API's order, with their views", () => {
    const o = suggestionOptions([
      { pageKey: "/a", url: null, views: 2140 },
      { pageKey: "/b", url: "", views: 1 },
      { pageKey: "/known", url: "", views: 0 },
    ]);
    expect(o.map((x) => x.value)).toEqual(["/a", "/b", "/known"]);
    expect(o.map((x) => x.detail)).toEqual(["2,140 views", "1 view", "0 views"]);
  });

  it("shows no count when the project has no analytics answer", () => {
    const o = suggestionOptions([{ pageKey: "/a", url: null, views: null }]);
    expect(o[0]).toEqual({ value: "/a", label: "/a" });
  });

  it("asks for suggestions with the text and a limit of 8", () => {
    expect(suggestPath("p 1", "/blog how")).toBe(
      "/projects/p%201/page-report/suggest?q=%2Fblog%20how&limit=8",
    );
  });

  it("moves with the arrows, wrapping through the text", () => {
    const at = (active: number, key: string, open = true) =>
      boxKey(key, { active, count: 3, open, text: "/b" });
    expect(at(-1, "ArrowDown")).toEqual({ type: "move", active: 0 });
    expect(at(2, "ArrowDown")).toEqual({ type: "move", active: -1 });
    expect(at(-1, "ArrowUp")).toEqual({ type: "move", active: 2 });
    expect(at(0, "ArrowUp")).toEqual({ type: "move", active: -1 });
    // A closed list opens on the first (or last) row.
    expect(at(-1, "ArrowDown", false)).toEqual({ type: "move", active: 0 });
    expect(at(-1, "ArrowUp", false)).toEqual({ type: "move", active: 2 });
    expect(boxKey("ArrowDown", { active: -1, count: 0, open: true, text: "x" }).type).toBe("none");
  });

  it("opens the active row, else the typed text; Escape closes", () => {
    const s = { active: 1, count: 3, open: true, text: " https://example.com/x " };
    expect(boxKey("Enter", s)).toEqual({ type: "pick", index: 1 });
    expect(boxKey("Enter", { ...s, active: -1 })).toEqual({
      type: "open",
      value: "https://example.com/x",
    });
    expect(boxKey("Enter", { ...s, open: false })).toEqual({
      type: "open",
      value: "https://example.com/x",
    });
    expect(boxKey("Enter", { ...s, active: -1, text: "  " }).type).toBe("none");
    expect(boxKey("Escape", s)).toEqual({ type: "close" });
    expect(boxKey("Escape", { ...s, open: false }).type).toBe("none");
    expect(boxKey("a", s).type).toBe("none");
  });
});

describe("recent searches", () => {
  const memory = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
    };
  };

  it("keeps each once, newest first, at most RECENT_MAX", () => {
    let list: string[] = [];
    for (const v of ["/a", "/b", "/a", "/c", "/d", "/e", "/f", "/g"]) list = addRecent(list, v);
    expect(list).toHaveLength(RECENT_MAX);
    expect(list[0]).toBe("/g");
    expect(list.filter((v) => v === "/a")).toHaveLength(1);
  });

  it("saves per project and reads back", () => {
    const store = memory();
    saveRecent("p1", "/a", store);
    saveRecent("p1", "/b", store);
    saveRecent("p2", "/z", store);
    expect(readRecent("p1", store)).toEqual(["/b", "/a"]);
    expect(readRecent("p2", store)).toEqual(["/z"]);
    expect(recentOptions(["/a"])).toEqual([{ value: "/a", label: "/a", detail: "Recent" }]);
  });

  it("survives blocked or broken storage", () => {
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(readRecent("p1", throwing)).toEqual([]);
    expect(saveRecent("p1", "/a", throwing)).toEqual(["/a"]);
    expect(readRecent("p1", { getItem: () => "{not json", setItem: () => {} })).toEqual([]);
    expect(readRecent("p1", { getItem: () => '[1, "/a", ""]', setItem: () => {} })).toEqual(["/a"]);
    expect(readRecent("p1", null)).toEqual([]);
  });
});

describe("sections: connected or not", () => {
  const none = { analytics: false, gsc: false, bing: false, ads: false, siteReader: false };

  it("says what to connect when the source is missing", () => {
    expect(connectLine("traffic", none)).toMatch(/Connect Umami/);
    expect(connectLine("search", none)).toMatch(/Search Console or Bing/);
    expect(connectLine("indexing", none)).toMatch(/indexed/);
    expect(connectLine("revenue", none)).toMatch(/ad network/);
    expect(connectLine("links", none)).toBe("Connect Bing to see the sites that link here.");
  });

  it("shows nothing to connect when the source is there", () => {
    for (const id of ["traffic", "search", "indexing", "revenue", "links"] as const)
      expect(connectLine(id, SOURCES)).toBeNull();
    expect(connectLine("search", { ...none, bing: true })).toBeNull();
    expect(connectLine("indexing", { ...none, siteReader: true })).toBeNull();
    // Technical and SEO read the page itself.
    expect(connectLine("technical", none)).toBeNull();
    expect(connectLine("seo", none)).toBeNull();
  });

  it("backlinks: Bing's list, the server's text, or what to connect", () => {
    expect(
      backlinksView(
        report({
          backlinks: {
            source: "bing",
            total: 36,
            siteCount: 25,
            sites: [{ domain: "a.example", links: 9 }],
          },
        }),
      ),
    ).toMatchObject({ state: "list", total: 36, siteCount: 25 });
    // The line counts every linking site, not only the 20 listed.
    expect(backlinksLine(120, 50)).toBe("120 links from 50 sites");
    expect(
      backlinksView(report({ backlinks: { unavailable: "Bing hasn't read links yet." } })),
    ).toEqual({ state: "unavailable", text: "Bing hasn't read links yet." });
    expect(backlinksView(report({ sources: { ...none, gsc: true } }))).toEqual({
      state: "connect",
      text: "Google's API gives no backlinks. Connect Bing to see the sites that link here.",
    });
    expect(backlinksView(report())).toEqual({ state: "none" });
  });

  it("backlinks: 0 isn't 'no links': Bing lists links for its most-linked pages only", () => {
    expect(
      backlinksView(report({ backlinks: { source: "bing", total: 0, siteCount: 0, sites: [] } })),
    ).toEqual({
      state: "unavailable",
      text: BACKLINKS_TOP_ONLY,
    });
    expect(BACKLINKS_TOP_ONLY).toMatch(/It lists links for a site's most-linked pages only/);
  });
});

describe("the chips", () => {
  it("status, both engines, sitemap and groups, problems in amber or red", () => {
    const chips = statusChips(
      report({
        google: { indexed: true } as PageReport["google"],
        bing: { indexed: null, status: "discovered" } as PageReport["bing"],
        siteReader: { inSitemap: false, status: 200 } as PageReport["siteReader"],
        groups: [{ id: "g1", name: "Blog" }],
      }),
      check({ status: 404 }),
    );
    expect(chips.map((c) => [c.label, c.tone, c.section ?? c.groupId])).toEqual([
      ["404 Not found", "bad", "technical"],
      ["Indexed by Google", "good", "indexing"],
      ["Discovered by Bing", "neutral", "indexing"],
      // A 404 page doesn't belong in a sitemap: not a problem to flag.
      ["Not in sitemap", "neutral", "indexing"],
      ["Blog", "neutral", "g1"],
    ]);
  });

  it("a redirecting address: its own 3xx status in amber, never the destination's 200", () => {
    const moved = check({
      url: "https://example.com/old",
      finalUrl: "https://example.com/new",
      chain: [
        { url: "https://example.com/old", status: 301 },
        { url: "https://example.com/new", status: 200 },
      ],
      status: 200,
    });
    expect(redirectOf(moved)).toEqual({ status: 301, to: "https://example.com/new" });
    const chips = statusChips(
      report({ siteReader: { inSitemap: false, status: 200 } as PageReport["siteReader"] }),
      moved,
    );
    expect(chips[0]).toMatchObject({ label: "301 Moved", tone: "warn", section: "technical" });
    expect(chips.find((c) => c.id === "sitemap")?.tone).toBe("neutral");
    // One answer, or a first answer that isn't a redirect: not a redirect.
    expect(redirectOf(check({ status: 200 }))).toBeNull();
    expect(redirectOf(null)).toBeNull();
  });

  it("uses the site reader's status before the live check, and leaves out sources not connected", () => {
    const chips = statusChips(
      report({
        sources: { ...SOURCES, gsc: false, bing: false },
        siteReader: { inSitemap: true, status: 301 } as PageReport["siteReader"],
      }),
      null,
    );
    expect(chips.map((c) => [c.label, c.tone])).toEqual([
      ["301 Moved", "warn"],
      ["In sitemap", "neutral"],
    ]);
  });

  it("Bing's chip says what Bing's numbers show, never 'not indexed'", () => {
    const label = (bing: Partial<NonNullable<PageReport["bing"]>> | null) =>
      statusChips(report({ bing: bing as PageReport["bing"] }), null).find((c) => c.id === "bing");
    expect(label({ indexed: true, status: "in_results" })).toMatchObject({
      label: "In Bing results",
      tone: "good",
    });
    expect(label({ indexed: null, status: "crawled" })?.label).toBe("Crawled by Bing");
    expect(label({ indexed: null, status: null })).toMatchObject({
      label: "Bing: no data yet",
      tone: "neutral",
    });
    expect(bingStatusText({ status: "in_results" } as PageReport["bing"])).toBe(
      "Shown in Bing search results",
    );
    expect(bingStatusText({ status: "discovered" } as PageReport["bing"])).toBe(
      "Found by Bing, no crawl date given",
    );
    expect(bingStatusText(null)).toBe("Bing hasn't given search or crawl data for this page");
  });

  it("Google's chip: an inspected page with no known state isn't 'not inspected'", () => {
    const label = (google: Partial<NonNullable<PageReport["google"]>>) =>
      statusChips(report({ google: google as PageReport["google"] }), null).find(
        (c) => c.id === "google",
      )?.label;
    expect(label({ indexed: null, inspectedAt: null })).toBe("Google: not inspected");
    expect(label({ indexed: null, inspectedAt: "2026-11-27" })).toBe(
      "Google: inspected, state unknown",
    );
    expect(label({ indexed: false, inspectedAt: "2026-11-27" })).toBe("Not indexed by Google");
  });

  it("a page over 2 MB: its status isn't known, and the line says why", () => {
    const big = check({
      status: null,
      chain: [],
      error: "The page is larger than 2 MB, so it wasn't read.",
    });
    expect(statusChips(report(), big)[0]).toMatchObject({
      label: "Too large to read",
      tone: "bad",
    });
    expect(checkProblem(big)).toEqual({ text: TOO_BIG_TEXT, unread: true, tooBig: true });
    // After a redirect, the redirect's status isn't the page's.
    const moved = check({
      status: 301,
      chain: [{ url: "https://example.com/a", status: 301 }],
      error: "The page is larger than 2 MB, so it wasn't read.",
    });
    expect(statusChips(report(), moved)[0]?.label).toBe("Too large to read");
    // Not a web page: the page answered, so its status stands.
    const pdf = check({ status: 200, error: "This isn't a web page (application/pdf)." });
    expect(checkProblem(pdf)).toMatchObject({ unread: false, tooBig: false });
    expect(statusChips(report(), pdf)[0]?.label).toBe("200 OK");
    expect(checkProblem(check())).toBeNull();
  });

  it("a page that didn't load is red", () => {
    expect(statusChips(report(), check({ status: null, error: "Timed out" }))[0]).toMatchObject({
      label: "Didn't load",
      tone: "bad",
    });
    expect(statusText(503)).toBe("503 Unavailable");
    expect(statusText(299)).toBe("299");
  });
});

describe("the live check", () => {
  it("checking, done, failed and idle", () => {
    const base = { isPending: false, isError: false, error: null, data: undefined };
    expect(checkView({ ...base, isPending: true })).toEqual({ state: "checking" });
    expect(checkView({ ...base, data: check() }).state).toBe("done");
    expect(checkView(base)).toEqual({ state: "idle" });
    expect(
      checkView({
        ...base,
        isError: true,
        error: new ApiError(429, "Checked 5 times this minute. Wait 40 seconds."),
      }),
    ).toEqual({ state: "failed", message: "Checked 5 times this minute. Wait 40 seconds." });
  });

  it("a 429 shows the server's text; other failures a plain line", () => {
    expect(checkErrorText(new ApiError(429, ""))).toBe("Checked too often. Try again in a minute.");
    expect(checkErrorText(new ApiError(500, "The page didn't answer."))).toBe(
      "The page didn't answer.",
    );
    expect(checkErrorText(new Error("x"))).toBe("The page couldn't be checked just now.");
  });

  it("writes the time, size and canonical plainly", () => {
    expect(clockText("2026-12-07T14:03:00Z", "UTC")).toBe("14:03");
    expect(clockText("2026-12-07T14:03:00Z", "Asia/Kolkata")).toBe("19:33");
    expect(sizeText(86000)).toBe("84 KB");
    expect(sizeText(512)).toBe("512 B");
    expect(sizeText(2_500_000)).toBe("2.4 MB");
    expect(canonicalText("https://example.com/x/", "https://example.com/x")).toBe("Self");
    expect(canonicalText("https://example.com/y", "https://example.com/x")).toBe("example.com/y");
    expect(canonicalText(null, "https://example.com/x")).toBe("None");
  });

  it("lists old addresses (page keys) that land here once each", () => {
    expect(
      redirectRows({
        redirectsHere: ["/old", "/old2", "/old"],
      } as PageReport["siteReader"]),
    ).toEqual(["/old", "/old2"]);
    expect(redirectRows(null)).toEqual([]);
  });

  it("Google's answers: newest first, the URL only when the page has several", () => {
    const rows = [
      { page: "https://a.com/x", day: "2026-11-20", verdict: "FAIL", coverageState: "Crawled" },
      { page: "https://a.com/x", day: "2026-11-27", verdict: "PASS", coverageState: null },
    ];
    expect(inspectionHistory(rows).map((h) => [h.day, h.text, h.url])).toEqual([
      ["2026-11-27", "PASS", null],
      ["2026-11-20", "Crawled", null],
    ]);
    const two = inspectionHistory([
      ...rows,
      { ...rows[0], page: "http://a.com/x", day: "2026-11-01" } as (typeof rows)[0],
    ]);
    expect(two.at(-1)?.url).toBe("http://a.com/x");
    expect(inspectionHistory(undefined)).toEqual([]);
  });
});

describe("the SEO checklist", () => {
  const item = (c: LiveCheck, id: string) => seoChecklist(c).find((i) => i.id === id);

  it("all fine", () => {
    expect(seoChecklist(check()).every((i) => i.ok)).toBe(true);
    expect(item(check(), "title")?.text).toBe("Title · 18 characters");
    expect(item(check(), "og")?.text).toBe(
      "Social preview: title, description and image (Open Graph)",
    );
  });

  it("warns on a description longer than 155 characters", () => {
    expect(item(check({ description: "a".repeat(155) }), "description")?.ok).toBe(true);
    const long = item(check({ description: "a".repeat(172) }), "description");
    expect(long).toEqual({
      id: "description",
      ok: false,
      text: "Meta description · 172 characters, may be cut",
      // The reason is the line's ⓘ, not words on the line.
      tip: "Search results may cut a description after about 155 characters.",
    });
    expect(item(check({ description: null }), "description")?.text).toBe("No meta description");
  });

  it("counts characters, not bytes", () => {
    expect(item(check({ title: "Café ☕" }), "title")?.text).toBe("Title · 6 characters");
    expect(item(check({ title: "x".repeat(61) }), "title")?.ok).toBe(false);
    expect(item(check({ title: "" }), "title")?.text).toBe("No title");
  });

  it("exactly one H1", () => {
    expect(item(check({ h1: [] }), "h1")).toMatchObject({
      ok: false,
      text: "No main heading (H1)",
    });
    expect(item(check({ h1: ["a", "b"] }), "h1")).toMatchObject({
      ok: false,
      text: "2 main headings (H1): use one",
    });
  });

  it("schema types and Open Graph", () => {
    expect(item(check({ schemaTypes: ["Article", "BreadcrumbList"] }), "schema")?.text).toBe(
      "Structured data: Article, BreadcrumbList",
    );
    expect(item(check({ schemaTypes: [] }), "schema")).toMatchObject({
      ok: false,
      text: "No structured data (schema)",
    });
    expect(item(check({ og: { title: "t", description: "d", image: null } }), "og")?.text).toBe(
      "Social preview has no image (Open Graph)",
    );
    expect(item(check({ og: { title: null, description: "d", image: null } }), "og")?.text).toBe(
      "Social preview has no title and image (Open Graph)",
    );
    expect(item(check({ og: { title: null, description: null, image: "" } }), "og")?.text).toBe(
      "No social preview tags (Open Graph)",
    );
  });

  it("the search result's breadcrumb", () => {
    expect(serpCrumb("https://www.example.com/blog/how-to-pick-a-tent")).toBe(
      "example.com › blog › how-to-pick-a-tent",
    );
    expect(serpCrumb("not a url")).toBe("not a url");
  });
});

describe("search: both engines", () => {
  it("adds clicks and impressions, keeps positions apart", () => {
    const t = engineTotals(
      { clicks: 100, impressions: 4000, ctr: 0.025, position: 6.1 },
      { clicks: 20, impressions: 1000, ctr: 0.02, position: 8.9, atLeast: true },
    );
    expect(t).toMatchObject({ clicks: 120, impressions: 5000, ctr: 0.024, atLeast: true });
    expect(t?.google?.position).toBe(6.1);
    expect(t?.bing?.position).toBe(8.9);
    expect(engineTotals(null, undefined)).toBeNull();
  });

  it("weights position by impressions", () => {
    expect(
      weightedPosition([
        { position: 6, impressions: 3000 },
        { position: 10, impressions: 1000 },
      ]),
    ).toBe(7);
    expect(weightedPosition([{ position: null, impressions: 10 }])).toBeNull();
  });

  it("merges search terms by term, most clicks in all first", () => {
    const merged = mergeTerms(
      [
        { name: "how to pick a tent", clicks: 402, position: 3.2 },
        { name: "tent size guide", clicks: 96, position: 11.4 },
      ],
      [
        { name: "How to pick a  tent ", clicks: 61, position: 4.1, atLeast: true },
        { name: "camping tent guide", clicks: 120, position: 6, atLeast: true },
      ],
    );
    expect(
      merged.map((m) => [
        m.term,
        m.googleClicks,
        m.googlePosition,
        m.bingClicks,
        m.bingPosition,
        m.total,
      ]),
    ).toEqual([
      ["how to pick a tent", 402, 3.2, 61, 4.1, 463],
      ["camping tent guide", null, null, 120, 6, 120],
      ["tent size guide", 96, 11.4, null, null, 96],
    ]);
    expect(merged[0]?.bingAtLeast).toBe(true);
    expect(merged[2]?.bingAtLeast).toBe(false);
  });

  it("charts by Bing's weeks with Bing, by day with Google alone", () => {
    const days = [
      { date: "2026-11-02", clicks: 5, impressions: 100, ctr: 0.05, position: 5, fresh: false },
      { date: "2026-11-03", clicks: 7, impressions: 100, ctr: 0.07, position: 5, fresh: false },
      { date: "2026-11-10", clicks: 4, impressions: 100, ctr: 0.04, position: 5, fresh: false },
    ];
    const weeks = [
      {
        week: "2026-11-07",
        from: "2026-10-31",
        to: "2026-11-06",
        clicks: 3,
        impressions: 50,
        ctr: 0.06,
        position: 9,
      },
    ];
    // Google's 10 Nov is after Bing's last week: a Google-only step of its own, never dropped.
    expect(engineSteps(days, weeks)).toEqual({
      step: "week",
      points: [
        { time: "2026-10-31", google: 12, bing: 3 },
        { time: "2026-11-07", google: 4, bing: null },
      ],
      googleOnly: true,
    });
    expect(engineSteps(days, undefined).step).toBe("day");
    expect(engineSteps(days, []).points).toHaveLength(3);
  });

  it("the search chart's bars add up to the tiles: Google's days before and after Bing's weeks", () => {
    const day = (date: string, clicks: number) => ({
      date,
      clicks,
      impressions: 100,
      ctr: null,
      position: 5,
      fresh: false,
    });
    const days = [
      day("2026-10-28", 1),
      day("2026-10-30", 2),
      day("2026-11-01", 10),
      day("2026-11-13", 5),
      day("2026-11-20", 7),
    ];
    const week = (from: string, to: string, clicks: number | null) => ({
      week: to,
      from,
      to,
      clicks,
      impressions: clicks,
      ctr: null,
      position: null,
    });
    const steps = engineSteps(days, [
      week("2026-10-31", "2026-11-06", 3),
      week("2026-11-07", "2026-11-13", 4),
    ]);
    expect(steps.points).toEqual([
      { time: "2026-10-24", google: 3, bing: null },
      { time: "2026-10-31", google: 10, bing: 3 },
      { time: "2026-11-07", google: 5, bing: 4 },
      { time: "2026-11-14", google: 7, bing: null },
    ]);
    const google = steps.points.reduce((n, p) => n + (p.google ?? 0), 0);
    expect(google).toBe(days.reduce((n, d) => n + d.clicks, 0));
  });

  it("charts Google by day when Bing has no numbers in the range", () => {
    const days = [
      { date: "2026-11-02", clicks: 5, impressions: 100, ctr: 0.05, position: 5, fresh: false },
    ];
    const empty = {
      week: "2026-11-07",
      from: "2026-10-31",
      to: "2026-11-06",
      clicks: null,
      impressions: null,
      ctr: null,
      position: null,
    };
    expect(engineSteps(days, [empty])).toEqual({
      step: "day",
      points: [{ time: "2026-11-02", google: 5, bing: null }],
      googleOnly: false,
    });
  });
});

describe("revenue: never across currencies", () => {
  const page = (revenue: string | null, currency: string, pageviews = 2000): AdsPageAnswer =>
    ({
      currency,
      totals: { revenue, pageviews },
      days: [],
      meta: { currency },
    }) as unknown as AdsPageAnswer;
  const site = (revenue: string, currency: string): AdsTotalsAnswer =>
    ({ currency, totals: { revenue } }) as unknown as AdsTotalsAnswer;

  it("marks a page's revenue at least when the network left pages out, and says why there is none", () => {
    const partial = {
      ...page("19.19", "USD"),
      totals: { revenue: "19.19", pageviews: 2000, atLeast: true },
    };
    const [g] = revenueByCurrency([
      networkRevenue("a", "Network A", partial as AdsPageAnswer, site("859.93", "USD")),
    ]);
    expect(g?.atLeast).toBe(true);
    expect(g?.networks[0]?.atLeast).toBe(true);
    const today = {
      ...page(null, "USD"),
      meta: {
        currency: "USD",
        range: { start: "2026-12-07", end: "2026-12-08", noData: true },
        newestDay: "2026-12-06",
        firstDay: "2026-03-05",
      },
    } as unknown as AdsPageAnswer;
    expect(revenueEmptyText([networkRevenue("a", "Network A", today, undefined)])).toBe(
      "No ad revenue for 7 Dec 2026 yet. The newest day is 6 Dec 2026.",
    );
    expect(revenueEmptyText([networkRevenue("a", "Network A", page(null, "USD"), undefined)])).toBe(
      "No ad revenue from this page in this range.",
    );
  });

  it("adds networks in one currency, with RPM and share of site", () => {
    const groups = revenueByCurrency([
      networkRevenue("a", "Network A", page("30.00", "USD"), site("1000.00", "USD")),
      networkRevenue("b", "Network B", page("10.00", "USD"), site("600.00", "USD")),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ currency: "USD", revenue: 40, rpm: 20, share: 2.5 });
    expect(groups[0]?.networks.map((n) => n.name)).toEqual(["Network A", "Network B"]);
    expect(currencyNote(groups)).toBeNull();
  });

  it("keeps different currencies apart, with a note", () => {
    const groups = revenueByCurrency([
      networkRevenue("a", "Network A", page("30.00", "USD"), site("1000.00", "USD")),
      networkRevenue("b", "Network B", page("50.00", "EUR"), site("900.00", "EUR")),
      networkRevenue("c", "Network C", undefined, site("10.00", "USD")),
    ]);
    expect(groups.map((g) => [g.currency, g.revenue, g.rpm])).toEqual([
      ["EUR", 50, 25],
      ["USD", 30, 15],
    ]);
    expect(currencyNote(groups)).toMatch(/different currencies \(EUR, USD\).*never added up/);
  });

  it("no RPM without views; no share without the site's revenue", () => {
    const [g] = revenueByCurrency([
      networkRevenue("a", "A", page("5.00", "USD", null as unknown as number), undefined),
    ]);
    expect(g?.rpm).toBeNull();
    expect(g?.share).toBeNull();
  });

  it("networks on different days: RPM per network over its own days, no overall RPM", () => {
    const on = (revenue: string, pageviews: number, from: string, to: string) =>
      ({
        currency: "USD",
        totals: { revenue, pageviews },
        days: [],
        meta: { currency: "USD", from, to },
      }) as unknown as AdsPageAnswer;
    const networks = [
      networkRevenue("a", "Mediavine", on("30.00", 2000, "2026-11-08", "2026-12-05"), undefined),
      networkRevenue("b", "Ezoic", on("10.00", 1000, "2026-11-08", "2026-12-03"), undefined),
    ];
    const [g] = revenueByCurrency(networks);
    expect(g).toMatchObject({ revenue: 40, rpm: null, rpmApart: true, views: null });
    expect(g?.networks.map((n) => [n.name, n.rpm])).toEqual([
      ["Mediavine", 15],
      ["Ezoic", 10],
    ]);
    expect(pageViewsOf(networks)).toBeNull();
    expect(revenueDaysLine(networks)).toBe(
      "Revenue for Mediavine 8 Nov – 5 Dec, Ezoic 8 Nov – 3 Dec (ad networks report a few days late)",
    );
    // The same days: one overall RPM over the summed revenue, and one range.
    const same = [
      networkRevenue("a", "Mediavine", on("30.00", 2000, "2026-11-08", "2026-12-05"), undefined),
      networkRevenue("b", "Ezoic", on("10.00", 2000, "2026-11-08", "2026-12-05"), undefined),
    ];
    expect(revenueByCurrency(same)[0]).toMatchObject({ rpm: 20, rpmApart: false, views: 2000 });
    expect(pageViewsOf(same)).toBe(2000);
    expect(revenueDaysLine(same)).toBe(
      "Revenue for 8 Nov – 5 Dec (ad networks report a few days late)",
    );
    expect(spanText("2026-12-28", "2027-01-03")).toBe("28 Dec 2026 – 3 Jan 2027");
  });

  it("the Quick glance tiles show no sum in mixed currencies", () => {
    const networks = [
      networkRevenue("a", "A", page("30.00", "USD"), undefined),
      networkRevenue("b", "B", page("50.00", "EUR"), undefined),
    ];
    const tiles = revenueTiles({
      groups: revenueByCurrency(networks),
      networks,
      viewsByStep: new Map(),
      starts: [],
      step: "day",
    });
    expect(tiles.map((t) => [t.id, t.value, t.sub])).toEqual([
      ["revenue", null, "2 currencies"],
      ["rpm", null, "2 currencies"],
    ]);
  });
});

describe("the extra Quick glance tiles", () => {
  const gsc = {
    totals: { clicks: 100, impressions: 3000, ctr: 0.033, position: 6 },
    previous: { clicks: 80, impressions: 2500, ctr: 0.032, position: 7 },
    days: [
      { date: "2026-11-02", clicks: 60, impressions: 2000, ctr: 0.03, position: 6, fresh: false },
      { date: "2026-11-09", clicks: 40, impressions: 1000, ctr: 0.04, position: 6, fresh: true },
    ],
  } as unknown as GscTotalsAnswer;
  const bing = {
    totals: { clicks: 20, impressions: 1000, ctr: 0.02, position: 10 },
    previous: null,
    weeks: [
      {
        week: "2026-11-07",
        from: "2026-10-31",
        to: "2026-11-06",
        clicks: 20,
        impressions: 1000,
        ctr: 0.02,
        position: 10,
      },
    ],
  } as unknown as BingTotalsAnswer;

  it("search clicks add up across engines; each engine's position on its own tile", () => {
    const [clicks, position, bingPosition] = searchTiles({
      google: gsc,
      bing,
      hasGoogle: true,
      hasBing: true,
      starts: ["2026-11-02T00:00", "2026-11-09T00:00"],
      step: "week",
      compare: "previous",
    });
    expect(clicks).toMatchObject({
      id: SEARCH_CLICKS_ID,
      value: "120",
      // Bing has no earlier numbers: no change from Google's alone.
      source: "Google + Bing",
      sub: "no earlier Bing data",
      earlier: null,
      change: null,
      step: "week",
    });
    // Never one number for both engines: each ranks the page its own way.
    expect(position).toMatchObject({
      id: SEARCH_POSITION_ID,
      source: "Google",
      reverseAxis: true,
      better: "down",
    });
    expect(position?.value).toBe("6.0");
    expect(bingPosition).toMatchObject({
      id: SEARCH_BING_POSITION_ID,
      source: "Bing",
      value: "10.0",
      step: "week",
      current: [{ time: "2026-10-31", value: 10 }],
    });
    // By Bing's weeks: Google's days in that week added to Bing's, and Google's later
    // day in a step of its own, so the chart adds up to the tile's 120.
    expect(clicks?.current).toEqual([
      { time: "2026-10-31", value: 80 },
      { time: "2026-11-07", value: 40 },
    ]);
  });

  it("no false increase when an engine has no earlier numbers", () => {
    const google = {
      ...gsc,
      totals: { clicks: 100, impressions: 3000, ctr: 0.033, position: 6 },
      previous: { clicks: 100, impressions: 3000, ctr: 0.033, position: 6 },
    } as unknown as GscTotalsAnswer;
    const input = {
      google,
      bing: { ...bing, totals: { ...bing.totals, clicks: 50 }, previous: null },
      hasGoogle: true,
      hasBing: true,
      starts: [],
      step: "day" as const,
      compare: "previous" as const,
    };
    const [clicks] = searchTiles(input as Parameters<typeof searchTiles>[0]);
    expect(clicks?.value).toBe("150");
    expect(clicks?.change).toBeNull();
    expect(clicks?.earlier).toBeNull();
    expect(clicks?.source).toBe("Google + Bing");
    expect(clicks?.sub).toBe("no earlier Bing data");
    // Both engines in both periods: compared as before.
    const [both] = searchTiles({
      ...input,
      bing: { ...input.bing, previous: { ...bing.totals, clicks: 50 } },
    } as Parameters<typeof searchTiles>[0]);
    expect(both?.change).toBe(0);
    expect(both?.earlier).toBe("150");
    expect(both?.source).toBe("Google + Bing");
    expect(both?.sub).toBeUndefined();
    // Bing earlier but not now: no fall from losing an engine.
    const [lost] = searchTiles({
      ...input,
      bing: { ...input.bing, totals: null, previous: { ...bing.totals, clicks: 50 } },
    } as Parameters<typeof searchTiles>[0]);
    expect(lost?.change).toBeNull();
    expect(lost?.sub).toBe("no current Bing data");
  });

  it("no % change when an engine's two periods have data for different numbers of days", () => {
    // 20 clicks in 2 days of Google data, 50 in 5 days: never −60%.
    const google = {
      ...gsc,
      meta: {
        previous: { start: "2026-10-27", end: "2026-11-01", noData: false, days: 5, partial: true },
      },
      totals: { clicks: 20, impressions: 400, ctr: 0.05, position: 6 },
      previous: { clicks: 50, impressions: 1000, ctr: 0.05, position: 6 },
    } as unknown as GscTotalsAnswer;
    const input = {
      google,
      bing: undefined,
      hasGoogle: true,
      hasBing: false,
      starts: [],
      step: "day" as const,
      compare: "previous" as const,
    };
    const [clicks] = searchTiles(input);
    expect(clicks?.change).toBeNull();
    expect(clicks?.earlier).toBe("50 in 5 days");
    expect(clicks?.source).toBe("Google");
    expect(clicks?.sub).toBeUndefined();
    // Both engines: no change, and the note names the engine.
    const [both] = searchTiles({
      ...input,
      hasBing: true,
      bing: { ...bing, previous: { ...bing.totals } },
    } as Parameters<typeof searchTiles>[0]);
    expect(both?.change).toBeNull();
    expect(both?.earlier).toBe("70");
    expect(both?.sub).toBe("earlier Google data covers 5 days");
    // Same coverage: compared as before.
    const even = {
      ...google,
      meta: { previous: { ...google.meta.previous, days: 2, partial: undefined } },
    } as unknown as GscTotalsAnswer;
    const [same] = searchTiles({ ...input, google: even });
    expect(same?.change).toBe(-60);
    expect(same?.earlier).toBe("50");
  });

  it("marks Bing's compared weeks as uneven when they are not as many as the range's", () => {
    const week = (w: string) => ({
      week: w,
      clicks: 10,
      impressions: 100,
      ctr: 0.1,
      position: 5,
      atLeast: false,
    });
    const answer = (count: number, weeks: string[]) =>
      ({
        meta: {
          range: { start: "2026-10-01", end: "2026-11-01", noData: false },
          weeks: { from: "2026-10-02", to: "2026-10-29", count },
        },
        page: "/a",
        weeks: weeks.map(week),
        terms: [],
      }) as unknown as Parameters<typeof bingPageTotals>[0];
    const t = bingPageTotals(answer(4, ["a", "b", "c", "d"]), answer(2, ["e", "f"]));
    expect(t.meta.previous).toMatchObject({ partial: true, weeks: { count: 2 } });
    const [clicks] = searchTiles({
      google: undefined,
      bing: t,
      hasGoogle: false,
      hasBing: true,
      starts: [],
      step: "day",
      compare: "previous",
    });
    expect(clicks?.change).toBeNull();
    expect(clicks?.earlier).toBe("20 in 2 weeks");
    const even = bingPageTotals(answer(2, ["a", "b"]), answer(2, ["e", "f"]));
    expect(even.meta.previous?.partial).toBeUndefined();
  });

  it("no % change from or to an 'at least' number", () => {
    const [clicks] = searchTiles({
      google: undefined,
      bing: {
        ...bing,
        totals: { ...bing.totals, atLeast: true },
        previous: { clicks: 10, impressions: 500, ctr: 0.02, position: 9, atLeast: false },
      } as unknown as BingTotalsAnswer,
      hasGoogle: false,
      hasBing: true,
      starts: [],
      step: "day",
      compare: "previous",
    });
    expect(clicks?.value).toBe("≥20");
    expect(clicks?.earlier).toBe("10");
    expect(clicks?.change).toBeNull();
  });

  it("with Google alone, follows the traffic chart's steps", () => {
    const [clicks] = searchTiles({
      google: gsc,
      bing: undefined,
      hasGoogle: true,
      hasBing: false,
      starts: ["2026-11-01T00:00", "2026-11-08T00:00"],
      step: "week",
      compare: "previous",
    });
    expect(clicks?.step).toBeUndefined();
    expect(clicks?.change).toBe(25);
    expect(clicks?.current).toEqual([
      { time: "2026-11-01", value: 60 },
      { time: "2026-11-08", value: 40, fresh: true },
    ]);
  });

  it("by day when the traffic chart is by hour", () => {
    expect(stepsOf(["2026-11-01T10:00"], "hour")).toBeNull();
    const [clicks] = searchTiles({
      google: gsc,
      bing: undefined,
      hasGoogle: true,
      hasBing: false,
      starts: ["2026-11-02T10:00"],
      step: "hour",
      compare: "none",
    });
    expect(clicks?.step).toBe("day");
    expect(clicks?.earlier).toBeNull();
    expect(clicks?.current.map((p) => p.time)).toEqual(["2026-11-02", "2026-11-09"]);
  });

  it("revenue and RPM in one currency follow the traffic steps", () => {
    const answer = {
      currency: "USD",
      totals: { revenue: "6.00", pageviews: 300 },
      meta: { currency: "USD" },
      days: [
        { date: "2026-11-01", revenue: "2.00", fresh: false },
        { date: "2026-11-02", revenue: "1.00", fresh: false },
        { date: "2026-11-08", revenue: "3.00", fresh: true },
      ],
    } as unknown as AdsPageAnswer;
    const networks = [networkRevenue("a", "A", answer, undefined)];
    const [revenue, rpm] = revenueTiles({
      groups: revenueByCurrency(networks),
      networks,
      viewsByStep: new Map([
        ["2026-11-01", 100],
        ["2026-11-08", 200],
      ]),
      starts: ["2026-11-01T00:00", "2026-11-08T00:00"],
      step: "week",
    });
    expect(revenue?.value).toBe("$6.00");
    expect(rpm?.value).toBe("$20.00");
    expect(revenue?.current).toEqual([
      { time: "2026-11-01", value: 3 },
      { time: "2026-11-08", value: 3, fresh: true },
    ]);
    expect(rpm?.current.map((p) => p.value)).toEqual([30, 15]);
  });

  it("gives no RPM for a step the networks only partly cover (they report late)", () => {
    const answer = {
      currency: "USD",
      totals: { revenue: "6.00", pageviews: 300 },
      meta: { currency: "USD", from: "2026-11-01", to: "2026-11-12" },
      days: [
        { date: "2026-11-01", revenue: "2.00", fresh: false },
        { date: "2026-11-02", revenue: "1.00", fresh: false },
        { date: "2026-11-08", revenue: "3.00", fresh: true },
      ],
    } as unknown as AdsPageAnswer;
    const networks = [networkRevenue("a", "A", answer, undefined)];
    const [revenue, rpm] = revenueTiles({
      groups: revenueByCurrency(networks),
      networks,
      viewsByStep: new Map([
        ["2026-11-01", 100],
        ["2026-11-08", 200],
      ]),
      starts: ["2026-11-01T00:00", "2026-11-08T00:00"],
      step: "week",
    });
    // Week of 8 Nov runs to 14 Nov; revenue only to 12 Nov: its revenue still shows, its RPM doesn't.
    expect(revenue?.current.map((p) => p.value)).toEqual([3, 3]);
    expect(rpm?.current.map((p) => p.value)).toEqual([30, null]);
  });

  it("puts each day in the last step that starts on or before it", () => {
    const b = bucket(
      [{ date: "2026-10-30" }, { date: "2026-11-03" }, { date: "2026-11-01" }],
      ["2026-11-01", "2026-11-03"],
    );
    expect(b.map((s) => [s.time, s.days.map((d) => d.date)])).toEqual([
      ["2026-11-01", ["2026-11-01"]],
      ["2026-11-03", ["2026-11-03"]],
    ]);
    expect(
      bucket([{ date: "2026-11-02" }, { date: "2026-11-01" }], null).map((s) => s.time),
    ).toEqual(["2026-11-01", "2026-11-02"]);
  });
});

describe("Bing's numbers for one page", () => {
  const answer = (weeks: BingPageAnswer["weeks"], count = 3): BingPageAnswer => ({
    meta: { weeks: { from: "2026-10-31", to: "2026-11-20", count } } as BingPageAnswer["meta"],
    page: "/a",
    weeks,
    terms: [],
  });
  const row = (week: string, clicks: number, impressions: number, atLeast = false) => ({
    page: "https://a.com/a",
    week,
    clicks,
    impressions,
    position: 4,
    atLeast,
  });

  it("sums the weeks, every counted week charted, a missing week makes it at least", () => {
    const t = bingPageTotals(answer([row("2026-11-07", 2, 40), row("2026-11-14", 3, 60)]));
    expect(t.totals).toEqual({
      clicks: 5,
      impressions: 100,
      ctr: 0.05,
      position: 4,
      atLeast: true,
    });
    expect(t.weeks.map((w) => [w.week, w.from, w.to, w.clicks])).toEqual([
      ["2026-11-07", "2026-10-31", "2026-11-06", 2],
      ["2026-11-14", "2026-11-07", "2026-11-13", 3],
      ["2026-11-21", "2026-11-14", "2026-11-20", null],
    ]);
    expect(t.previous).toBeUndefined();
  });

  it("weeks from search terms are at least; no rows is no numbers", () => {
    const all = ["2026-11-07", "2026-11-14", "2026-11-21"];
    expect(bingPageTotals(answer(all.map((w) => row(w, 1, 10)))).totals?.atLeast).toBe(false);
    expect(bingPageTotals(answer(all.map((w, i) => row(w, 1, 10, i === 0)))).totals?.atLeast).toBe(
      true,
    );
    expect(bingPageTotals(answer([])).totals).toBeNull();
    expect(bingPageTotals(answer([]), answer([row("2026-11-07", 1, 10)])).previous?.clicks).toBe(1);
  });
});
