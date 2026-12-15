import { describe, expect, it, vi } from "vitest";
import {
  apiSnippet,
  chipText,
  draftFromGroup,
  emptyDraft,
  type GroupDraft,
  hasWays,
  isPageLine,
  isUnlisted,
  lineNumbers,
  listedBodies,
  MAX_PREVIEW_PAGES,
  methodBodies,
  pasteFromListed,
  planSave,
  previewBatches,
  readPageLines,
  reaskAfter,
  receivedUnit,
  relistPage,
  removeRow,
  replaceRules,
  rowBodies,
  rowText,
  runSave,
  type SaveApi,
  sameSitemap,
  sitemapReading,
  sourceRows,
  sumPreviews,
  swapRule,
  totalBodies,
  unlistBody,
  unlistPage,
} from "./group-setup.ts";
import { type GroupRule, type PageGroup, type PreviewAnswer, sameRule } from "./page-groups.ts";

const blog: GroupRule = { kind: "starts_with", value: "/blog" };
const guides: GroupRule = { kind: "contains", value: "guide" };
const drafts: GroupRule = { kind: "exclude_starts_with", value: "/blog/drafts" };

const saved: PageGroup = {
  id: "g1",
  name: "Blog",
  rules: [blog, { kind: "sitemap", value: "blog.xml" }, drafts],
  pages: { manual: 3, import: 12 },
};

const draft = (over: Partial<GroupDraft> = {}): GroupDraft => ({ ...emptyDraft("Blog"), ...over });

describe("the draft", () => {
  it("reads a saved group: path rules, sitemaps, exclude rules, and API when a script sent pages", () => {
    expect(draftFromGroup(saved)).toEqual({
      name: "Blog",
      includes: [blog],
      sitemaps: [{ value: "blog.xml" }],
      excludes: [drafts],
      pages: [],
      unlist: {},
      api: true,
    });
    expect(draftFromGroup({ ...saved, pages: {} }).api).toBe(false);
  });

  it("needs at least one way in; API counts, exclude rules alone don't", () => {
    expect(hasWays(null, draft())).toBe(false);
    expect(hasWays(null, draft({ excludes: [drafts] }))).toBe(false);
    expect(hasWays(null, draft({ api: true }))).toBe(true);
    expect(hasWays(null, draft({ pages: ["/a"] }))).toBe(true);
    // A saved group's listed pages count until the draft takes them all off.
    const bare = { ...saved, rules: [] };
    expect(hasWays(bare, draft())).toBe(true);
    expect(hasWays(bare, draft({ unlist: { manual: true, import: true } }))).toBe(false);
  });

  it("keeps pages taken off when Change them opens Paste a list", () => {
    const local = unlistPage(draft({ pages: ["/new"] }), "manual", "/old");
    const next = pasteFromListed(local);
    expect(next.start).toEqual(["/new"]);
    expect(isUnlisted(next.draft, "manual", "/old")).toBe(true);
  });

  it("takes single saved pages off and puts them back", () => {
    const d = unlistPage(draft(), "manual", "/a");
    expect(isUnlisted(d, "manual", "/a")).toBe(true);
    expect(unlistPage(d, "manual", "/a")).toBe(d);
    expect(relistPage(d, "manual", "/a").unlist).toEqual({});
    expect(isUnlisted(draft({ unlist: { import: true } }), "import", "/x")).toBe(true);
  });

  it("puts a method's rules in place of the one its Edit opened", () => {
    const list = [blog, guides];
    const docs: GroupRule = { kind: "starts_with", value: "/docs" };
    expect(replaceRules(list, [blog], [docs, guides], sameRule)).toEqual([docs, guides]);
    expect(replaceRules(list, [], [docs, blog], sameRule)).toEqual([blog, guides, docs]);
    expect(replaceRules(list, [guides], [], sameRule)).toEqual([blog]);
  });

  it("keeps a rule as the API stored it", () => {
    const d = draft({
      includes: [{ kind: "starts_with", value: "/Blog/" }],
      sitemaps: [{ value: "/b.xml", refreshHours: 6 }],
    });
    const sent: GroupRule = { kind: "starts_with", value: "/Blog/" };
    expect(swapRule(d, sent, { kind: "starts_with", value: "/blog" }).includes).toEqual([blog]);
    expect(
      swapRule(
        d,
        { kind: "sitemap", value: "/b.xml", refreshHours: 6 },
        { kind: "sitemap", value: "b.xml", refreshHours: 6 },
      ).sitemaps,
    ).toEqual([{ value: "b.xml", refreshHours: 6 }]);
    expect(swapRule(d, sent, { ok: true })).toBe(d);
  });
});

describe("Pages come from", () => {
  it("lists path rules, sitemaps, listed pages by way, then exclude rules", () => {
    const rows = sourceRows(saved, draftFromGroup(saved));
    expect(rows.map((r) => r.id)).toEqual([
      "rule starts_with /blog",
      "sitemap blog.xml",
      "listed manual",
      "listed import",
      "exclude exclude_starts_with /blog/drafts",
    ]);
    expect(rows.map((r) => rowText(r))).toEqual([
      { text: "Path starts with", value: "/blog" },
      { text: "Sitemap", value: "/blog.xml" },
      { text: "Pages added by hand" },
      { text: "Sent by API" },
      { text: "Leaves out: starts with", value: "/blog/drafts" },
    ]);
  });

  it("shows new pages and a picked API on a new group", () => {
    expect(sourceRows(null, draft({ pages: ["/a"], api: true })).map((r) => r.id)).toEqual([
      "listed manual",
      "listed import",
    ]);
  });

  it("shows pages read from sitemaps only when no sitemap rule is left", () => {
    const g = { ...saved, pages: { sitemap: 40, redirect: 2 } };
    const ids = (d: GroupDraft) => sourceRows(g, d).map((r) => r.id);
    expect(ids(draftFromGroup(g))).toContain("listed redirect");
    expect(ids(draftFromGroup(g))).not.toContain("listed sitemap");
    expect(ids({ ...draftFromGroup(g), sitemaps: [] })).toContain("listed sitemap");
  });

  it("shows a sitemap file decoded, and knows it in any spelling", () => {
    const g = { ...saved, rules: [{ kind: "sitemap" as const, value: "nested/caf%C3%A9.xml" }] };
    const [row] = sourceRows(g, draftFromGroup(g));
    expect(row && rowText(row)).toEqual({ text: "Sitemap", value: "/nested/café.xml" });
    expect(sameSitemap("/nested/café.xml", "nested/caf%C3%A9.xml")).toBe(true);
    expect(sameSitemap("/nested/café.xml", "nested/cafe.xml")).toBe(false);
    expect(chipText({ kind: "sitemap", value: "caf%C3%A9.xml" })).toBe("Sitemap café.xml");
    // Picked again in another spelling: nothing to save.
    expect(
      planSave(g, { ...draftFromGroup(g), sitemaps: [{ value: "/nested/café.xml" }] }).map(
        (s) => s.kind,
      ),
    ).toEqual([]);
    // Changing only a sitemap's refresh interval updates it in place via addRule (no removeRule).
    expect(
      planSave(g, {
        ...draftFromGroup(g),
        sitemaps: [{ value: "/nested/café.xml", refreshHours: 6 }],
      }),
    ).toEqual([
      { kind: "addRule", rule: { kind: "sitemap", value: "/nested/café.xml", refreshHours: 6 } },
    ]);
    // Custom refresh interval shows in the row text; default 24h omits it.
    const timed = {
      ...saved,
      rules: [{ kind: "sitemap" as const, value: "blog.xml", refreshHours: 6 }],
    };
    const [timedRow] = sourceRows(timed, draftFromGroup(timed));
    expect(timedRow && rowText(timedRow)).toEqual({
      text: "Sitemap (every 6 hours)",
      value: "/blog.xml",
    });
    // Resetting back to default 24h updates in place without removeRule.
    expect(
      planSave(timed, { ...draftFromGroup(timed), sitemaps: [{ value: "blog.xml" }] }),
    ).toEqual([{ kind: "addRule", rule: { kind: "sitemap", value: "blog.xml" } }]);
    // Full sitemap URLs stay full URLs (no leading slash prepended) and match case-insensitively on host.
    const full = {
      ...saved,
      rules: [{ kind: "sitemap" as const, value: "https://example.com/custom-sitemap.xml" }],
    };
    const [fullRow] = sourceRows(full, draftFromGroup(full));
    expect(fullRow && rowText(fullRow)).toEqual({
      text: "Sitemap",
      value: "https://example.com/custom-sitemap.xml",
    });
    expect(fullRow && rowText(fullRow, ["example.com"])).toEqual({
      text: "Sitemap",
      value: "/custom-sitemap.xml",
    });
    expect(fullRow && rowText(fullRow, ["other.example.com", "example.com"])).toEqual({
      text: "Sitemap",
      value: "https://example.com/custom-sitemap.xml",
    });
    expect(
      sameSitemap(
        "https://EXAMPLE.com/custom-sitemap.xml#x",
        "https://example.com/custom-sitemap.xml",
      ),
    ).toBe(true);
  });

  it("shows breadcrumbs as a row that can't be edited, with its own count", () => {
    const g: PageGroup = {
      id: "g2",
      name: "Setup",
      rules: [drafts],
      pages: { breadcrumb: 120 },
      breadcrumbLevel: 2,
    };
    const d = draftFromGroup(g);
    const rows = sourceRows(g, d);
    expect(rows.map((r) => r.id)).toEqual([
      "breadcrumb",
      "exclude exclude_starts_with /blog/drafts",
    ]);
    const [crumbs] = rows;
    expect(crumbs && rowText(crumbs)).toEqual({ text: "From breadcrumbs, level 2" });
    expect(crumbs && removeRow(d, crumbs)).toBe(d);
    expect(crumbs && rowBodies("g2", d, crumbs)).toEqual([
      {
        rules: [drafts],
        pages: [],
        group: "g2",
        unlist: ["manual", "import", "sitemap", "redirect"].map((source) => ({ source })),
      },
    ]);
    // Its pages are a way in, so it can be saved (renamed) on its own.
    expect(hasWays(g, d)).toBe(true);
    // Not a saved group's breadcrumbs: no row.
    expect(sourceRows(null, d).map((r) => r.id)).toEqual([
      "exclude exclude_starts_with /blog/drafts",
    ]);
  });

  it("removes a row: a rule, or a whole way of listed pages", () => {
    const d = draftFromGroup(saved);
    const rows = sourceRows(saved, d);
    expect(removeRow(d, rows[0] as never).includes).toEqual([]);
    expect(removeRow(d, rows[1] as never).sitemaps).toEqual([]);
    const noManual = removeRow({ ...d, pages: ["/new"] }, rows[2] as never);
    expect(noManual.unlist.manual).toBe(true);
    expect(noManual.pages).toEqual([]);
    const noApi = removeRow(d, rows[3] as never);
    expect(noApi.api).toBe(false);
    expect(sourceRows(saved, noApi).map((r) => r.id)).not.toContain("listed import");
    expect(removeRow(d, rows[4] as never).excludes).toEqual([]);
  });
});

describe("previews", () => {
  const all = ["manual", "import", "sitemap", "redirect", "breadcrumb"].map((source) => ({
    source,
  }));

  it("counts the whole draft: rules, the saved group less what is taken off, and new pages", () => {
    const d = { ...draftFromGroup(saved), pages: ["/new"], unlist: { manual: ["/old"] } };
    expect(totalBodies("g1", d)).toEqual([
      {
        rules: [blog, { kind: "sitemap", value: "blog.xml" }, drafts],
        pages: ["/new"],
        group: "g1",
        unlist: [{ source: "manual", pages: ["/old"] }],
      },
    ]);
    expect(totalBodies(null, draft({ includes: [blog] }))).toEqual([{ rules: [blog], pages: [] }]);
  });

  it("counts a list of up to 50,000 pages in one preview, so each page counts once", () => {
    // /p/0 and /p/0/ are one page: one preview lets the API count it once.
    const pages = [...Array.from({ length: 10_000 }, (_, i) => `/p/${i}`), "/p/0/"];
    const parts = totalBodies("g1", draft({ includes: [blog], pages }));
    expect(parts).toHaveLength(1);
    expect(parts[0]?.pages).toHaveLength(10_001);
    expect(parts[0]?.rules).toEqual([blog]);
  });

  it("counts a longer list in parts of 50,000 pages or 4 MB", () => {
    const pages = Array.from({ length: 120_000 }, (_, i) => `/p/${i}`);
    const parts = totalBodies(null, draft({ includes: [blog], excludes: [drafts], pages }));
    expect(parts.map((b) => b.pages?.length)).toEqual([50_000, 50_000, 20_000]);
    expect(parts[1]?.rules).toEqual([drafts]);
    expect(MAX_PREVIEW_PAGES).toBe(50_000);
    // Long URLs: a part stops before 4 MB.
    const long = Array.from(
      { length: 30_000 },
      (_, i) => `https://site.com/${"x".repeat(200)}/${i}`,
    );
    const byBytes = previewBatches(long);
    expect(byBytes.length).toBe(2);
    expect(byBytes.flat()).toEqual(long);
    for (const part of byBytes) expect(JSON.stringify(part).length).toBeLessThan(4_000_000);
    // Quotes grow when JSON escapes them: parts are measured as sent.
    const quoted = Array.from({ length: 30_000 }, (_, i) => `/${'"'.repeat(100)}/${i}`);
    const byJson = previewBatches(quoted);
    expect(byJson.flat()).toEqual(quoted);
    for (const part of byJson)
      expect(new TextEncoder().encode(JSON.stringify(part)).length).toBeLessThan(4_000_000);
  });

  it("counts one row: a rule alone with the exclude rules, or one way's listed pages", () => {
    const d = draftFromGroup(saved);
    const [rule, , manual, , out] = sourceRows(saved, d);
    expect(rowBodies("g1", d, rule as never)).toEqual([
      { rules: [blog, drafts], group: "g1", unlist: all },
    ]);
    expect(rowBodies("g1", d, manual as never)).toEqual([
      {
        rules: [drafts],
        pages: [],
        group: "g1",
        unlist: all.filter((u) => u.source !== "manual"),
      },
    ]);
    // An exclude row: the whole draft with that exclude rule only (its count is what it leaves out).
    expect(rowBodies("g1", d, out as never)[0]?.rules).toEqual([
      blog,
      { kind: "sitemap", value: "blog.xml" },
      drafts,
    ]);
  });

  it("counts a way's pages less the ones taken off, with the new pages for manual", () => {
    const d = draft({ pages: ["/new"], unlist: { manual: ["/old"] } });
    expect(listedBodies("g1", d, "manual")[0]?.unlist).toContainEqual({
      source: "manual",
      pages: ["/old"],
    });
    expect(listedBodies(null, d, "manual")).toEqual([{ rules: [], pages: ["/new"] }]);
    expect(listedBodies(null, d, "import")).toEqual([]);
  });

  it("counts what a method brings in, less the exclude rules", () => {
    expect(methodBodies(null, { rules: [] }, [drafts])).toEqual([]);
    expect(methodBodies(null, { rules: [blog] }, [drafts])).toEqual([{ rules: [blog, drafts] }]);
    expect(methodBodies("g1", { pages: ["/a"] }, [])).toEqual([
      { rules: [], pages: ["/a"], group: "g1", unlist: all },
    ]);
  });

  it("says what the draft takes off", () => {
    expect(unlistBody(draft({ unlist: { manual: true, import: ["/x"] } }))).toEqual([
      { source: "manual" },
      { source: "import", pages: ["/x"] },
    ]);
  });

  it("adds up previews; any not answered yet is no number", () => {
    const a = (pages: number, pageviews: number | null, excluded = 0) =>
      ({
        pages,
        pageviews,
        sample: [],
        excluded: { count: excluded, sample: [] },
        invalid: { count: 0, examples: [] },
        meta: { connector: null, range: null, notes: ["n"] },
      }) as PreviewAnswer;
    expect(sumPreviews([a(2, 10, 1), a(3, 5)])).toEqual({
      pages: 5,
      pageviews: 15,
      excluded: 1,
      notes: ["n"],
      reading: null,
    });
    expect(sumPreviews([a(2, null), a(3, 5)])?.pageviews).toBeNull();
    expect(sumPreviews([a(2, 10), undefined])).toBeNull();
    expect(sumPreviews([])).toBeNull();
  });

  it("asks again while a sitemap file is read, and less often while the site reader is busy", () => {
    const a = (...states: ("read" | "reading" | "busy" | "failed")[]) =>
      ({
        pages: 1,
        pageviews: 0,
        sample: [],
        excluded: { count: 0, sample: [] },
        invalid: { count: 0, examples: [] },
        sitemaps: states.map((state, i) => ({ file: `s${i}.xml`, state, pages: 1, note: null })),
        meta: { connector: null, range: null, notes: [] },
      }) as PreviewAnswer;
    expect(reaskAfter(a("read", "reading"))).toBe(3_000);
    expect(reaskAfter(a("busy", "failed"))).toBe(15_000);
    expect(reaskAfter(a("read", "failed"))).toBe(false);
    expect(reaskAfter(undefined)).toBe(false);
    expect(sitemapReading(a("busy"))).toBe("busy");
    expect(sumPreviews([a("busy"), a("reading")])?.reading).toBe("reading");
    expect(sumPreviews([a("read"), a("busy")])?.reading).toBe("busy");
  });
});

describe("saving", () => {
  it("makes a new group, adds its rules, then its pages in calls of 10,000", () => {
    const pages = Array.from({ length: 12_000 }, (_, i) => `/p/${i}`);
    const steps = planSave(null, draft({ includes: [blog], excludes: [drafts], pages }));
    expect(steps.map((s) => s.kind)).toEqual([
      "create",
      "addRule",
      "addRule",
      "addPages",
      "addPages",
    ]);
    expect(steps[0]).toEqual({ kind: "create", name: "Blog" });
  });

  it("edits a saved group: rename, removals first, then additions and taking pages off", () => {
    const d = {
      ...draftFromGroup(saved),
      name: "Articles",
      includes: [guides],
      sitemaps: [{ value: "/blog.xml" }],
      unlist: { manual: ["/old"], import: true as const },
    };
    expect(planSave(saved, d)).toEqual([
      { kind: "rename", name: "Articles" },
      { kind: "removeRule", rule: blog },
      { kind: "addRule", rule: guides },
      { kind: "unlistPages", source: "manual", pages: ["/old"] },
      { kind: "unlistSource", source: "import" },
    ]);
  });

  it("does nothing for an unchanged group", () => {
    expect(planSave(saved, draftFromGroup(saved))).toEqual([]);
  });

  it("takes off a way's pages even when the cached group has none listed that way", () => {
    // Made on the API screen, then a script sent pages: the cached group still says none.
    const made: PageGroup = { id: "g2", name: "Blog", rules: [], pages: {} };
    const d = removeRow(
      { ...draft({ api: true }), includes: [blog] },
      {
        id: "listed import",
        kind: "listed",
        source: "import",
      },
    );
    expect(planSave(made, d)).toEqual([
      { kind: "addRule", rule: blog },
      { kind: "unlistSource", source: "import" },
    ]);
    expect(planSave(made, draft({ unlist: { manual: ["/old"] } }))).toEqual([
      { kind: "unlistPages", source: "manual", pages: ["/old"] },
    ]);
  });

  it("saves an edit that takes every way off", () => {
    const d = draft({ unlist: { manual: true, import: true } });
    expect(hasWays(saved, d)).toBe(false);
    expect(planSave(saved, d)).toEqual([
      { kind: "removeRule", rule: blog },
      { kind: "removeRule", rule: { kind: "sitemap", value: "blog.xml" } },
      { kind: "removeRule", rule: drafts },
      { kind: "unlistSource", source: "manual" },
      { kind: "unlistSource", source: "import" },
    ]);
  });

  const calls = (fail?: string): SaveApi => ({
    create: vi.fn(async () => ({ id: "new" })),
    rename: vi.fn(async () => ({})),
    addRule: vi.fn(async (_p, _g, rule: GroupRule) =>
      rule.value === fail ? Promise.reject(new Error("Refused")) : rule,
    ),
    removeRule: vi.fn(async () => ({})),
    addPages: vi.fn(async (_p, _g, pages: string[]) => {
      if (pages.includes(fail ?? "")) throw new Error("Too slow");
      return {
        added: pages.length,
        alreadyThere: 0,
        pages: pages.length,
        invalid: { count: 1, examples: [] },
      };
    }),
    unlistPages: vi.fn(async () => ({})),
    unlistSource: vi.fn(async () => ({})),
  });

  it("runs every step and answers the new group's ID", async () => {
    const d = draft({ includes: [blog], pages: ["/a", "/b"] });
    const api = calls();
    const done = vi.fn();
    const r = await runSave(api, "p1", null, planSave(null, d), d, done);
    expect(r).toMatchObject({ groupId: "new", error: null, invalid: 1 });
    expect(r.saved).toEqual({ id: "new", name: "Blog", rules: [blog], pages: { manual: 2 } });
    expect(r.draft.pages).toEqual([]);
    expect(api.addRule).toHaveBeenCalledWith("p1", "new", blog);
    expect(done).toHaveBeenLastCalledWith(3, 3);
  });

  it("stops at a step that fails, says which, and keeps what is left", async () => {
    const pages = Array.from({ length: 10_001 }, (_, i) => `/p/${i}`);
    const d = draft({ includes: [blog], pages });
    const r = await runSave(calls("/p/10000"), "p1", null, planSave(null, d), d);
    expect(r.groupId).toBe("new");
    expect(r.error).toBe("Adding pages 10,001–10,001: Too slow");
    // The first 10,000 went through; only the last page is left to send.
    expect(r.draft.pages).toEqual(["/p/10000"]);
    // Pressing the button again: no new group, only what is left.
    const again = planSave({ id: "new", name: "Blog", rules: [blog], pages: {} }, r.draft);
    expect(again).toEqual([{ kind: "addPages", pages: ["/p/10000"] }]);
  });

  it("keeps what went through, so a retry after a failed refresh sends only the rest", async () => {
    const d = {
      ...draftFromGroup(saved),
      includes: [guides],
      unlist: { import: true as const },
      pages: ["/a"],
    };
    const api = calls("/a");
    const first = await runSave(api, "p1", saved, planSave(saved, d), d);
    expect(first.error).toBe("Adding pages 1–1: Too slow");
    expect(first.saved).toEqual({
      ...saved,
      rules: [{ kind: "sitemap", value: "blog.xml" }, drafts, guides],
      pages: { manual: 3 },
    });
    // The groups couldn't be read again: the retry plans against first.saved,
    // so the removed rule and the taken-off way are not sent twice.
    expect(planSave(first.saved, first.draft)).toEqual([{ kind: "addPages", pages: ["/a"] }]);
    // A group made by a save that then stopped is not made twice.
    const fresh = draft({ includes: [blog] });
    const made = await runSave(calls("/blog"), "p1", null, planSave(null, fresh), fresh);
    expect(made.saved).toEqual({ id: "new", name: "Blog", rules: [], pages: {} });
    expect(planSave(made.saved, made.draft)).toEqual([{ kind: "addRule", rule: blog }]);
  });

  it("names a refused rule", async () => {
    const d = draft({ includes: [blog, guides] });
    const r = await runSave(calls("guide"), "p1", null, planSave(null, d), d);
    expect(r.error).toBe('Adding the rule "Contains guide": Refused');
  });
});

describe("pasted and uploaded lists", () => {
  it("takes paths and full URLs only", () => {
    expect(isPageLine("/about")).toBe(true);
    expect(isPageLine("https://example.com/docs")).toBe(true);
    expect(isPageLine("example.com/docs")).toBe(false);
    expect(isPageLine("https://")).toBe(false);
  });

  it("reads one per line, drops blanks and repeats, and keeps bad lines with their numbers", () => {
    const read = readPageLines("/a\r\n\n  https://example.com/b  \n/a\nnot a page\n");
    expect(read).toEqual({
      pages: ["/a", "https://example.com/b"],
      invalid: [{ line: 5, text: "not a page" }],
      header: false,
      lines: 4,
    });
  });

  it("takes a CSV file's first column and skips its header", () => {
    const csv = 'url,title\n"/a",A\nhttps://example.com/b?x=1,"B, b"\n"/c ""q""",C\n/a,again';
    const read = readPageLines(csv, { columns: true });
    expect(read.pages).toEqual(["/a", "https://example.com/b?x=1", '/c "q"']);
    expect(read.header).toBe(true);
  });

  it("takes a pasted spreadsheet column (tabs) and drops a byte order mark", () => {
    expect(readPageLines("﻿Page\tViews\n/a\t10\n/b\t5").pages).toEqual(["/a", "/b"]);
  });

  it("keeps every line of a long list", () => {
    const text = Array.from({ length: 25_000 }, (_, i) => `/p/${i}`).join("\n");
    expect(readPageLines(text).pages).toHaveLength(25_000);
  });

  it("names bad lines' numbers", () => {
    expect(lineNumbers([{ line: 4 }])).toBe("line 4");
    expect(lineNumbers([{ line: 4 }, { line: 9 }, { line: 12 }])).toBe("lines 4, 9 and 12");
    expect(lineNumbers([1, 2, 3, 4, 5].map((line) => ({ line })))).toBe("lines 1, 2, 3 and 2 more");
  });
});

describe("the API's code", () => {
  const where = { origin: "https://stats.example.com/", projectId: "p1", groupId: "g1" };
  const url = "https://stats.example.com/api/projects/p1/groups/g1/pages";

  it("has the real address, a key from the environment and a sample page", () => {
    for (const lang of ["curl", "javascript", "python"] as const) {
      const code = apiSnippet(lang, where);
      expect(code).toContain(url);
      expect(code).toContain("PRAGNATICS_KEY");
      expect(code).toContain("/blog/new-post");
    }
    expect(apiSnippet("curl", where)).toMatch(/^curl -X POST /);
    expect(apiSnippet("javascript", where)).toContain(
      `Authorization: \`Bearer \${process.env.PRAGNATICS_KEY}\``,
    );
    expect(apiSnippet("python", where)).toContain("requests.post(");
  });
});

describe("pages received from the API", () => {
  it("says how many pages the script has sent", () => {
    expect(receivedUnit(0)).toBe("pages received yet");
    expect(receivedUnit(undefined)).toBe("pages received yet");
    expect(receivedUnit(1)).toBe("page received");
    expect(receivedUnit(12)).toBe("pages received");
  });
});
