// The Indexing page's rules (data.ts) for every setup: both search
// engines, Search Console only, Bing only, neither (website analytics only,
// such as GA4 or Umami), and a site the reader hasn't read.

import { describe, expect, it } from "vitest";
import {
  asPart,
  attentionSource,
  indexTiles,
  PROBLEM_LOOK,
  partChip,
  partOf,
  partRows,
  periodTip,
  problemsText,
  rowStatus,
  SITE_HEALTH_PARTS,
  type SiteHealthAnswer,
  shownPart,
  siteBingParts,
  siteCheckParts,
  siteGoogleParts,
} from "./data.ts";

const base: SiteHealthAnswer = {
  scope: { site: true },
  range: { start: "2026-11-09", end: "2026-12-09" },
  pages: { total: 1200, sitemapsReadAt: "2026-12-07T00:00:00.000Z" },
  google: {
    indexed: 40,
    notIndexed: 10,
    notInspected: 1150,
    inspected: 50,
    byStatus: { indexed: 40, not_indexed: 6, unknown: 4, redirect: 0, other: 0 },
    asOf: "2026-12-08",
  },
  bing: {
    inResults: 90,
    crawled: 120,
    neither: 1000,
    weeks: { from: "2026-11-13", to: "2026-12-03", count: 3 },
    inIndex: { count: 1100, day: "2026-12-07" },
  },
  site: { ok: 1150, redirects: 30, notFound: 12, errors: 3, blocked: 5, notRead: 0 },
  attention: {
    total: 60,
    byProblem: { error: 3, not_found: 12, blocked: 5, not_indexed: 6, unknown: 4, redirect: 30 },
    pages: [{ pageKey: "/x", url: "https://example.com/x", problems: ["not_found", "unknown"] }],
    more: true,
  },
  notes: [],
};
const both = { google: true, bing: true };
const tile = (tiles: ReturnType<typeof indexTiles>, id: string) => tiles.find((t) => t.id === id);

describe("the index tiles", () => {
  it("always shows all four, each with its source", () => {
    for (const has of [both, { google: false, bing: false }]) {
      const tiles = indexTiles(undefined, has);
      expect(tiles.map((t) => [t.id, t.source])).toEqual([
        ["sitemap", "Pragnatics"],
        ["google", "Google"],
        ["bing", "Bing"],
        ["problems", "Pragnatics"],
      ]);
    }
  });

  it("writes every number exactly, Google's out of the pages checked", () => {
    const tiles = indexTiles(base, both);
    // Broken pages: not found 12 + errors 3 + blocked 5; the 30 redirects open fine.
    expect(tiles.map((t) => t.value)).toEqual(["1,200", "40", "1,100", "20"]);
    expect(tile(tiles, "google")?.sub).toBe("of 50 checked");
    expect(tile(tiles, "bing")?.tip).toContain("7 Dec 2026");
    // Today's state, not a range: no tile has a change or a "vs".
    expect(tiles.every((t) => !("change" in t))).toBe(true);
  });

  it("says No data (never 0) with what to connect, without the search engines", () => {
    // Website analytics only (GA4, Umami or the tag): the site reader still counts.
    const a = { ...base, google: null, bing: null };
    const tiles = indexTiles(a, { google: false, bing: false });
    expect(tile(tiles, "sitemap")?.value).toBe("1,200");
    expect(tile(tiles, "problems")?.value).toBe("20");
    expect(tile(tiles, "google")).toMatchObject({ value: null });
    expect(tile(tiles, "google")?.tip).toMatch(/^Connect Google Search Console/);
    expect(tile(tiles, "bing")).toMatchObject({ value: null });
    expect(tile(tiles, "bing")?.tip).toMatch(/^Connect Bing/);
  });

  it("with Search Console only, or Bing only, fills that engine's tile alone", () => {
    const gscOnly = indexTiles({ ...base, bing: null }, { google: true, bing: false });
    expect(tile(gscOnly, "google")?.value).toBe("40");
    expect(tile(gscOnly, "bing")?.value).toBeNull();
    const bingOnly = indexTiles({ ...base, google: null }, { google: false, bing: true });
    expect(tile(bingOnly, "google")?.value).toBeNull();
    expect(tile(bingOnly, "bing")?.value).toBe("1,100");
  });

  it("with Search Console connected but nothing inspected yet, says so instead of 0", () => {
    const a = {
      ...base,
      google: {
        ...(base.google as NonNullable<SiteHealthAnswer["google"]>),
        indexed: 0,
        notIndexed: 0,
        inspected: 0,
        notInspected: 1200,
      },
    };
    const g = tile(indexTiles(a, both), "google");
    expect(g?.value).toBeNull();
    expect(g?.sub).toBeUndefined();
    expect(g?.tip).toContain("No pages inspected yet");
  });

  it("with Bing connected but no index count yet, says so", () => {
    const a = {
      ...base,
      bing: { ...(base.bing as NonNullable<SiteHealthAnswer["bing"]>), inIndex: null },
    };
    const b = tile(indexTiles(a, both), "bing");
    expect(b?.value).toBeNull();
    expect(b?.tip).toBe("Bing hasn't sent an index count yet.");
  });

  it("before the reader has any page, gives its reason on both reader tiles", () => {
    const reason = "Pragnatics reads the site's sitemaps once the project has a domain.";
    const a: SiteHealthAnswer = {
      ...base,
      pages: { total: 0, sitemapsReadAt: null, reason },
      site: null,
    };
    const tiles = indexTiles(a, both);
    expect(tile(tiles, "sitemap")).toMatchObject({ value: null, tip: reason });
    expect(tile(tiles, "problems")).toMatchObject({ value: null, tip: reason });
  });

  it("with sitemap pages but none read yet, has no problems count", () => {
    const p = tile(indexTiles({ ...base, site: null }, both), "problems");
    expect(p?.value).toBeNull();
    expect(p?.tip).toContain("hasn't read the site's pages yet");
    expect(p?.dot).toBeUndefined();
  });

  it("counts broken pages only, with a red dot for errors, else amber, and none at 0", () => {
    const site = base.site as NonNullable<SiteHealthAnswer["site"]>;
    const p = tile(indexTiles(base, both), "problems");
    expect(p?.label).toBe("Broken pages");
    expect(p?.tip).toBe(
      "Sitemap pages that aren't found, answer with an error or failed read, or that robots.txt blocks, when Pragnatics last read them.",
    );
    expect(p?.dot).toBe("var(--chart-status-destructive)");
    const noErrors = tile(indexTiles({ ...base, site: { ...site, errors: 0 } }, both), "problems");
    expect(noErrors).toMatchObject({ value: "17", dot: "var(--chart-status-warning)" });
    // Only redirects: nothing is broken.
    const fine = { ...site, notFound: 0, errors: 0, blocked: 0 };
    const none = tile(indexTiles({ ...base, site: fine }, both), "problems");
    expect(none?.value).toBe("0");
    expect(none?.dot).toBeUndefined();
  });
});

describe("the index bars", () => {
  it("are the group dashboard's bars over every sitemap page", () => {
    // Google's own answers, each only when some page has it (no redirects or other here).
    expect(siteGoogleParts(base).map((p) => [p.id, p.count])).toEqual([
      ["indexed", 40],
      ["not_indexed", 6],
      ["unknown", 4],
      ["not_inspected", 1150],
    ]);
    const bing = siteBingParts(base);
    expect(bing.map((p) => [p.id, p.count])).toEqual([
      ["in_results", 90],
      ["crawled", 110],
      ["neither", 1000],
    ]);
    expect(siteCheckParts(base).map((p) => p.id)).toEqual([
      "ok",
      "redirects",
      "not_found",
      "errors",
      "blocked",
      "not_read",
    ]);
  });

  it("have no parts for an engine that isn't connected, or before any read", () => {
    const a = { ...base, google: null, bing: null, site: null };
    expect(siteGoogleParts(a)).toEqual([]);
    expect(siteBingParts(a)).toEqual([]);
    expect(siteCheckParts(a)).toEqual([]);
    expect(siteGoogleParts(undefined)).toEqual([]);
  });
});

describe("the attention list", () => {
  it("names each problem in plain words, worst first", () => {
    expect(problemsText(["not_found", "unknown"])).toBe("Not found, Unknown to Google");
    expect(Object.values(PROBLEM_LOOK).every((l) => l.label && l.color)).toBe(true);
  });

  it("names Google as a source only with Search Console", () => {
    expect(attentionSource(true)).toBe("Pragnatics + Google");
    expect(attentionSource(false)).toBe("Pragnatics");
  });
});

describe("a bar row's pages", () => {
  it("maps each bar's rows to the API's parts and back", () => {
    expect(asPart("google", "redirect")).toBe("google.redirect");
    expect(asPart("bing", "in_results")).toBe("bing.in_results");
    expect(asPart("site", "not_found")).toBe("site.not_found");
    expect(asPart("site", "nothing")).toBeNull();
    for (const part of SITE_HEALTH_PARTS) {
      const { bar, id } = partOf(part);
      expect(asPart(bar, id)).toBe(part);
    }
    // Every row the bars show is a part the list can show.
    for (const [bar, parts] of [
      ["google", siteGoogleParts(base)],
      ["bing", siteBingParts(base)],
      ["site", siteCheckParts(base)],
    ] as const)
      for (const p of parts) expect(asPart(bar, p.id)).not.toBeNull();
  });

  it("shows a part only for a connected engine (the site check always)", () => {
    expect(shownPart("site.errors", [])).toBe("site.errors");
    expect(shownPart("google.unknown", ["bing"])).toBeNull();
    expect(shownPart("google.unknown", ["google"])).toBe("google.unknown");
    expect(shownPart("bing.neither", ["google", "bing"])).toBe("bing.neither");
    expect(shownPart(undefined, ["google"])).toBeNull();
  });

  it("names the chip with its bar and count", () => {
    expect(partChip(base, "site.not_found")).toBe("Not found · 12");
    expect(partChip(base, "google.unknown")).toBe("Google: Unknown to Google · 4");
    expect(partChip(base, "bing.crawled")).toBe("Bing: Crawled, not in top results · 110");
    // The list's own total, when the answer is that part's.
    const listed: SiteHealthAnswer = {
      ...base,
      list: { part: "site.not_found", total: 13, pages: [], more: false },
    };
    expect(partChip(listed, "site.not_found")).toBe("Not found · 13");
    expect(partChip(undefined, "google.redirect")).toBe("Google: Redirects");
  });

  it("says what each row is, never blank, and a failed read as such", () => {
    const page = { pageKey: "/a", url: "https://example.com/a" };
    expect(rowStatus({ ...page, problems: ["not_found", "unknown"] }, null)).toEqual({
      label: "Not found, Unknown to Google",
      color: PROBLEM_LOOK.not_found.color,
    });
    expect(rowStatus({ ...page, problems: ["error"], failedRead: true }, "site.errors").label).toBe(
      "Failed to read",
    );
    expect(rowStatus({ ...page, problems: ["error"], status: 503 }, "site.errors").label).toBe(
      "Error",
    );
    expect(rowStatus({ ...page, problems: [] }, "site.ok").label).toBe("Opens fine");
    expect(rowStatus({ ...page, problems: [] }, "google.indexed").label).toBe("Indexed");
    expect(rowStatus({ ...page, problems: [] }, "bing.in_results").label).toBe("In Bing results");
    for (const part of SITE_HEALTH_PARTS)
      expect(rowStatus({ ...page, problems: [] }, part).label).not.toBe("");
  });

  it("lists the answer's part, or the matching attention rows from an older answer", () => {
    const rows = [
      { pageKey: "/a", url: "https://example.com/a", problems: ["not_found" as const] },
      { pageKey: "/b", url: "https://example.com/b", problems: ["redirect" as const] },
    ];
    const listed: SiteHealthAnswer = {
      ...base,
      list: { part: "site.not_found", total: 12, pages: [rows[0]], more: true },
    };
    expect(partRows(listed, "site.not_found")).toEqual(listed.list);
    const older: SiteHealthAnswer = { ...base, attention: { ...base.attention, pages: rows } };
    expect(partRows(older, "site.redirects").pages.map((r) => r.pageKey)).toEqual(["/b"]);
    // No problem names a fine page: nothing rather than the wrong rows.
    expect(partRows(older, "site.ok")).toEqual({ pages: [], total: 0, more: false });
  });
});

describe("the period line's tip", () => {
  const withWeeks = (from: string, to: string): SiteHealthAnswer => ({
    ...base,
    bing: {
      ...(base.bing as NonNullable<SiteHealthAnswer["bing"]>),
      weeks: { from, to, count: 2 },
    },
  });
  const crawlDays = { start: "2026-05-23", end: "2026-12-07" };

  it("says only whose days they are when the counted weeks are inside the shown days", () => {
    expect(periodTip(withWeeks("2026-11-20", "2026-12-03"), crawlDays)).toBe(
      "Days are UTC days, as Bing gives them.",
    );
    expect(periodTip(undefined, crawlDays)).toBe("Days are UTC days, as Bing gives them.");
    expect(periodTip(withWeeks("2025-10-03", "2026-12-03"), undefined)).toBe(
      "Days are UTC days, as Bing gives them.",
    );
  });

  it("names the weeks in one sentence when they reach before the shown days", () => {
    expect(periodTip(withWeeks("2025-10-03", "2026-12-03"), crawlDays)).toBe(
      "Days are UTC days, as Bing gives them. Pages in Bing's top 100 count its weeks 3 Oct 2025 – 3 Dec 2026.",
    );
  });
});
