import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type GroupRule,
  groupId,
  groupName,
  groupNumbersQuery,
  groupRuleLine,
  groupSummary,
  howText,
  inBatches,
  listedParts,
  nameError,
  pageRange,
  parseCustomRefresh,
  refreshLabel,
  ruleText,
  sitemapKey,
  sitemapLabel,
  sitemapOptions,
  sitemapShown,
  sitemapTaken,
  siteNoteQuery,
  splitRefreshHours,
  typedRule,
  typedSitemap,
  unknownGroupsNote,
  views,
  viewsText,
} from "./page-groups.ts";

const groups = [
  { id: "6f1c-setup", name: "Setup" },
  { id: "7a2d-blog", name: "Blog" },
];

describe("group names for chips and pickers", () => {
  it("shows a group's name for its ID", () => {
    expect(groupName(groups, "6f1c-setup")).toBe("Setup");
  });
  it("shows an old link's name as it is, and says when no group has a value", () => {
    expect(groupName(groups, "Blog")).toBe("Blog");
    expect(groupName(groups, "Old name")).toBe('Unknown group "Old name"');
    // Groups not loaded yet: the value as it is.
    expect(groupName(undefined, "6f1c-setup")).toBe("6f1c-setup");
    expect(unknownGroupsNote(groups, ["6f1c-setup", "Blog"])).toBeNull();
    expect(unknownGroupsNote(undefined, ["Old name"])).toBeNull();
    expect(unknownGroupsNote(groups, ["Old name"])).toBe(
      'No page group named "Old name", so the filter matches no pages. It may have been renamed or deleted: remove the filter and pick the group again.',
    );
    expect(unknownGroupsNote(groups, ["Old", "Gone"])).toBe(
      'No page groups named "Old", "Gone", so the filter matches no pages. They may have been renamed or deleted: remove the filter and pick the group again.',
    );
    // Some values are groups: only the unknown ones match nothing.
    expect(unknownGroupsNote(groups, ["Old name", "Setup"])).toBe(
      'No page group named "Old name", so that value matches no pages; the filter shows the pages of the other groups picked. It may have been renamed or deleted: take it off the filter and pick the group again.',
    );
  });
  it("turns an old link's name into the ID, so the picker ticks it", () => {
    expect(groupId(groups, "Setup")).toBe("6f1c-setup");
    expect(groupId(groups, "6f1c-setup")).toBe("6f1c-setup");
    expect(groupId(groups, "Nope")).toBe("Nope");
    expect(groupId(undefined, "Setup")).toBe("Setup");
  });
});

describe("rule words", () => {
  it("names include, sitemap and exclude rules", () => {
    expect(ruleText({ kind: "starts_with", value: "/setup" })).toBe("Starts with /setup");
    expect(ruleText({ kind: "sitemap", value: "blog.xml" })).toBe("In sitemap blog.xml");
    expect(ruleText({ kind: "exclude_exact", value: "/old" })).toBe("Leaves out: is exactly /old");
  });
  it("reads the API's how", () => {
    expect(howText("manual")).toBe("Added by hand");
    expect(howText("import")).toBe("Imported");
    expect(howText("redirect")).toBe("Moved URL");
    expect(howText("listed")).toBe("Listed");
    expect(howText("breadcrumb")).toBe("From breadcrumbs");
    expect(howText("rule: ends_with .html")).toBe("Ends with .html");
    expect(howText("rule: sitemap blog.xml")).toBe("In sitemap blog.xml");
    expect(howText("rule: exclude_starts_with /setup/old")).toBe(
      "Leaves out: starts with /setup/old",
    );
    expect(howText("rule: near /x")).toBe("rule: near /x");
  });
  it("counts listed pages by source, without breadcrumbs", () => {
    expect(listedParts({ manual: 1, import: 1200, sitemap: 3, breadcrumb: 9 })).toEqual([
      "1 added by hand",
      "1,200 imported",
      "3 from sitemaps",
    ]);
    expect(listedParts({ redirect: 1 })).toEqual(["1 moved URL"]);
  });
});

describe("groupRuleLine", () => {
  it("names only the rules, no counts", () => {
    expect(
      groupRuleLine({
        rules: [
          { kind: "exclude_exact", value: "/setup/old" },
          { kind: "sitemap", value: "setup.xml" },
          { kind: "starts_with", value: "/setup" },
        ],
        pages: { sitemap: 2012, redirect: 11 },
      }),
    ).toBe("Starts with /setup · In sitemap setup.xml · Leaves out: is exactly /setup/old");
  });
  it("says how listed pages got in when there is no rule", () => {
    expect(groupRuleLine({ rules: [], pages: { manual: 3, redirect: 1 } })).toBe(
      "Added by hand · Moved URLs",
    );
    expect(groupRuleLine({ rules: [], pages: {} })).toBe("No rules or pages yet");
  });
  it("names breadcrumbs without their count", () => {
    expect(groupRuleLine({ rules: [], pages: { breadcrumb: 1200 }, breadcrumbLevel: 2 })).toBe(
      "From breadcrumbs, level 2",
    );
  });
});

describe("groupSummary", () => {
  it("says how pages get in: includes, sitemaps, listed, then excludes", () => {
    expect(
      groupSummary({
        rules: [
          { kind: "exclude_exact", value: "/setup/old" },
          { kind: "sitemap", value: "setup.xml" },
          { kind: "starts_with", value: "/setup" },
        ],
        pages: { manual: 2 },
      }),
    ).toBe(
      "Starts with /setup · In sitemap setup.xml · 2 added by hand · Leaves out: is exactly /setup/old",
    );
  });
  it("names a few rules and counts the rest", () => {
    const rules: GroupRule[] = Array.from({ length: 50 }, (_, i) => ({
      kind: "contains",
      value: `x${i}`,
    }));
    expect(groupSummary({ rules, pages: {} })).toBe(
      "Contains x0 · Contains x1 · Contains x2 · + 47 more",
    );
  });
  it("says so with no rules or pages", () => {
    expect(groupSummary({ rules: [], pages: {} })).toBe("No rules or pages yet");
  });
  it("says where a group made from breadcrumbs gets its pages", () => {
    expect(groupSummary({ rules: [], pages: { breadcrumb: 1200 }, breadcrumbLevel: 2 })).toBe(
      "From breadcrumbs, level 2: 1,200 pages",
    );
    expect(groupSummary({ rules: [], pages: {}, breadcrumbLevel: 3 })).toBe(
      "From breadcrumbs, level 3: 0 pages",
    );
    // Another group with a breadcrumb's name gets its pages too.
    expect(
      groupSummary({
        rules: [{ kind: "starts_with", value: "/setup" }],
        pages: { breadcrumb: 1, manual: 2 },
        breadcrumbLevel: null,
      }),
    ).toBe("From breadcrumbs: 1 page · Starts with /setup · 2 added by hand");
  });
  it("shows sitemap files decoded, as people read them", () => {
    expect(
      groupSummary({ rules: [{ kind: "sitemap", value: "nested/caf%C3%A9.xml" }], pages: {} }),
    ).toBe("In sitemap nested/café.xml");
    expect(sitemapShown("caf%C3%A9.xml")).toBe("café.xml");
    // Escapes that aren't text, and broken ones, stay.
    expect(sitemapShown("a%2Fb.xml")).toBe("a%2Fb.xml");
    expect(sitemapShown("bad%E9.xml")).toBe("bad%E9.xml");
    expect(howText("rule: sitemap caf%C3%A9.xml")).toBe("In sitemap café.xml");
    // Path rules stay as stored.
    expect(ruleText({ kind: "starts_with", value: "/caf%C3%A9" })).toBe("Starts with /caf%C3%A9");
  });
});

describe("numbers", () => {
  it("shows pageviews, or a dash when they can't be counted", () => {
    expect(views(18234)).toBe("18,234");
    expect(views(0)).toBe("0");
    expect(views(null)).toBe("—");
    expect(views(undefined)).toBe("—");
    expect(viewsText(1)).toBe("1 pageview");
    expect(viewsText(2)).toBe("2 pageviews");
    expect(viewsText(0)).toBe("0 pageviews");
    expect(viewsText(null)).toBe("— pageviews");
  });
  it("says which pages a screen shows", () => {
    expect(pageRange(0, 50, 431)).toBe("1–50 of 431");
    expect(pageRange(400, 31, 431)).toBe("401–431 of 431");
    expect(pageRange(0, 0, 0)).toBe("0 of 0");
    expect(pageRange(0, 50, 50_000)).toBe("1–50 of 50,000");
  });
});

describe("typed rules", () => {
  it("checks a typed rule", () => {
    expect(typedRule("starts_with", "  ")).toEqual({});
    expect(typedRule("contains", " guide ")).toEqual({
      rule: { kind: "contains", value: "guide" },
    });
    expect(typedRule("exclude_exact", "old-page").error).toBeTruthy();
    expect(typedRule("exclude_exact", "https://x.com/old").rule?.value).toBe("https://x.com/old");
    expect(typedRule("ends_with", "x".repeat(2001)).error).toBeTruthy();
  });
});

describe("sitemaps", () => {
  const answer = {
    sitemaps: [
      {
        path: "/sitemap.xml",
        bing: null,
        google: { listed: true, url: "https://a.com/sitemap.xml", isIndex: true, urls: 80 },
      },
      {
        path: "/docs.xml",
        bing: { listed: true, url: "https://a.com/docs.xml", isIndex: false, urlCount: 12 },
        google: null,
      },
      {
        path: "/blog.xml",
        bing: null,
        google: { listed: true, url: "https://a.com/blog.xml", isIndex: false, urls: 40 },
      },
    ],
  };
  it("lists files with their URL counts, index files last", () => {
    expect(sitemapOptions(answer)).toEqual([
      { path: "/blog.xml", urls: 40, isIndex: false },
      { path: "/docs.xml", urls: 12, isIndex: false },
      { path: "/sitemap.xml", urls: 80, isIndex: true },
    ]);
    expect(sitemapOptions(null)).toEqual([]);
  });
  it("labels index files, which a rule can take too", () => {
    const [codes, , index] = sitemapOptions(answer);
    expect(index && sitemapLabel(index, false)).toBe("index · 80 URLs");
    expect(sitemapLabel({ path: "/all.xml", urls: null, isIndex: true }, false)).toBe("index");
    expect(sitemapLabel({ path: "/one.xml", urls: 1, isIndex: false }, false)).toBe("1 URL");
    expect(codes && sitemapLabel(codes, false)).toBe("40 URLs");
    expect(index && sitemapLabel(index, true)).toBe("already added");
  });
  it("merges site-reader sitemaps with Search Console/Bing, keeping non-primary hosts as full URLs", () => {
    const siteFiles = [
      { url: "https://a.com/blog.xml", pages: 40 },
      { url: "https://a.com/guides.xml", pages: 18 },
      { url: "https://docs.a.com/sitemap.xml", pages: 25 },
    ];
    expect(sitemapOptions(answer, siteFiles, ["a.com", "docs.a.com"])).toEqual([
      { path: "/blog.xml", urls: 40, isIndex: false },
      { path: "/docs.xml", urls: 12, isIndex: false },
      { path: "/guides.xml", urls: 18, isIndex: false },
      { path: "https://docs.a.com/sitemap.xml", urls: 25, isIndex: false },
      { path: "/sitemap.xml", urls: 80, isIndex: true },
    ]);
    // Without Search Console or Bing, site-reader files still list cleanly.
    expect(sitemapOptions(null, siteFiles, ["a.com", "docs.a.com"])).toEqual([
      { path: "/blog.xml", urls: 40, isIndex: false },
      { path: "/guides.xml", urls: 18, isIndex: false },
      { path: "https://docs.a.com/sitemap.xml", urls: 25, isIndex: false },
    ]);
  });
  it("knows a file a rule already takes (stored as path or full URL, in any spelling)", () => {
    const rules: GroupRule[] = [{ kind: "sitemap", value: "blog.xml" }];
    expect(sitemapTaken(rules, "/blog.xml")).toBe(true);
    expect(sitemapTaken(rules, "/docs.xml")).toBe(false);
    expect(sitemapTaken(rules, "https://example.com/blog.xml", ["example.com"])).toBe(true);
    expect(sitemapTaken(rules, "https://www.example.com/blog.xml", ["example.com"])).toBe(true);
    expect(sitemapTaken(rules, "https://docs.example.com/blog.xml", ["example.com"])).toBe(false);
    // Reverse: rule stored as full URL matches path on the primary domain.
    const fullRule: GroupRule[] = [{ kind: "sitemap", value: "https://example.com/blog.xml" }];
    expect(sitemapTaken(fullRule, "/blog.xml", ["example.com"])).toBe(true);
    expect(sitemapTaken(fullRule, "https://EXAMPLE.com/blog.xml#x")).toBe(true);
    // In any spelling.
    const cafe: GroupRule[] = [{ kind: "sitemap", value: "caf%C3%A9.xml" }];
    expect(sitemapTaken(cafe, "/café.xml")).toBe(true);
    expect(sitemapTaken(cafe, "/caf%C3%A9.xml")).toBe(true);
    expect(sitemapKey("https://EXAMPLE.com/caf%C3%A9.xml#top")).toBe(
      "https://example.com/café.xml",
    );
  });
  it("parses manually entered sitemap URLs and paths", () => {
    const hosts = ["example.com", "docs.example.com"];
    expect(typedSitemap("", hosts)).toEqual({});
    expect(typedSitemap("/blog-sitemap.xml", hosts)).toEqual({
      value: "/blog-sitemap.xml",
      host: null,
      sameDomain: true,
    });
    expect(typedSitemap("sitemaps/blog.xml", hosts)).toEqual({
      value: "/sitemaps/blog.xml",
      host: null,
      sameDomain: true,
    });
    expect(typedSitemap("https://example.com/custom.xml#x", hosts)).toEqual({
      value: "https://example.com/custom.xml",
      host: "example.com",
      sameDomain: true,
    });
    expect(typedSitemap("https://www.example.com/custom.xml", hosts)).toEqual({
      value: "https://www.example.com/custom.xml",
      host: "www.example.com",
      sameDomain: true,
    });
    expect(typedSitemap("example.com/custom.xml", hosts)).toEqual({
      value: "https://example.com/custom.xml",
      host: "example.com",
      sameDomain: true,
    });
    expect(typedSitemap("https://other.com/sitemap.xml", hosts)).toEqual({
      value: "https://other.com/sitemap.xml",
      host: "other.com",
      sameDomain: false,
    });
    expect(typedSitemap("v1.2/sitemap.xml", hosts)).toEqual({
      value: "/v1.2/sitemap.xml",
      host: null,
      sameDomain: true,
    });
    expect(typedSitemap("https://example.com/", hosts).error).toBeTruthy();
    expect(typedSitemap("https://example", hosts).error).toBeTruthy();
    expect(typedSitemap("ftp://example.com/sitemap.xml", hosts).error).toBeTruthy();
    expect(typedSitemap("//example.com/sitemap.xml", hosts).error).toBeTruthy();
    expect(typedSitemap("/bad sitemap.xml", hosts).error).toBeTruthy();
    expect(typedSitemap("/", hosts).error).toBeTruthy();
  });
  it("formats and parses sitemap auto-update intervals (1 hour to 30 days)", () => {
    expect(refreshLabel()).toBe("every day");
    expect(refreshLabel(24)).toBe("every day");
    expect(refreshLabel(1)).toBe("every hour");
    expect(refreshLabel(6)).toBe("every 6 hours");
    expect(refreshLabel(72)).toBe("every 3 days");
    expect(refreshLabel(168)).toBe("every week");
    expect(splitRefreshHours(6)).toEqual({ amount: 6, unit: "hours" });
    expect(splitRefreshHours(72)).toEqual({ amount: 3, unit: "days" });
    expect(parseCustomRefresh("1", "hours")).toEqual({ hours: 1 });
    expect(parseCustomRefresh("7", "days")).toEqual({ hours: 168 });
    expect(parseCustomRefresh("30", "days")).toEqual({ hours: 720 });
    expect(parseCustomRefresh("0", "hours").error).toBeTruthy();
    expect(parseCustomRefresh("31", "days").error).toBeTruthy();
    expect(parseCustomRefresh("721", "hours").error).toBeTruthy();
    expect(parseCustomRefresh("1.5", "hours").error).toBeTruthy();
  });
});

describe("adding pages", () => {
  it("sends long lists in calls of at most 10,000", () => {
    const list = Array.from({ length: 25_000 }, (_, i) => i);
    expect(inBatches(list).map((b) => b.length)).toEqual([10_000, 10_000, 5_000]);
    expect(inBatches([])).toEqual([]);
  });
});

describe("nameError", () => {
  it("needs 1 to 200 characters", () => {
    expect(nameError("  ")).toBeTruthy();
    expect(nameError("Setup")).toBeNull();
    expect(nameError("x".repeat(201))).toBeTruthy();
  });
  it("refuses a name that looks like a group ID", () => {
    expect(nameError(" 6F1C0000-0000-4000-8000-000000000001 ")).toMatch("look like a group ID");
    expect(nameError("6f1c0000-setup")).toBeNull();
  });
});

describe("the site reader's note", () => {
  afterEach(() => vi.unstubAllGlobals());
  const answer = (body: unknown) => {
    const fetch = vi.fn(
      async (_url: string) => new Response(JSON.stringify(body), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };
  const note = (projectId = "p1") => {
    const q = siteNoteQuery(projectId);
    return (q.queryFn as () => Promise<string | null>)();
  };

  it("reads the note from the project's site status, or none", async () => {
    const fetch = answer({ in_sitemap: 3, note: "This site asks for a 30-second wait." });
    expect(await note()).toBe("This site asks for a 30-second wait.");
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/projects/p1/site");
    answer({ in_sitemap: 3, note: null });
    expect(await note()).toBeNull();
    // A project the reader never read: no status row.
    answer(null);
    expect(await note()).toBeNull();
  });
});

describe("a group's page counts", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("are counted from the page's Source, each Source its own answer", async () => {
    const fetch = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify({ groups: [{ id: "g1", numbers: { pages: 1 } }] }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const tag = groupNumbersQuery("p1", "c 2");
    const n = await (tag.queryFn as () => Promise<{ numbers: Map<string, unknown> }>)();
    expect(fetch.mock.calls[0]?.[0]).toBe("/api/projects/p1/groups?connector=c%202");
    expect(n.numbers.get("g1")).toEqual({ pages: 1 });
    await (groupNumbersQuery("p1").queryFn as () => Promise<unknown>)();
    expect(fetch.mock.calls[1]?.[0]).toBe("/api/projects/p1/groups");
    expect(tag.queryKey).not.toEqual(groupNumbersQuery("p1", "c3").queryKey);
    expect(tag.queryKey).not.toEqual(groupNumbersQuery("p1").queryKey);
  });
});
