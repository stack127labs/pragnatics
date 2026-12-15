import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Ga4Client, ga4Config } from "@pragnatics/connectors";
import { buildPageKey, canonicalPath, encryptSecret } from "@pragnatics/core";
import { addDays, today } from "@pragnatics/core/range";
import { projectDaysAsk } from "@pragnatics/core/zone-ask";
import {
  type AnalyticsConnectorRow,
  addTestConnector,
  analyticsConnector,
  createDb,
  type Database,
  resetDatabase,
  schema,
} from "@pragnatics/db";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  askGroupVisitorsAhead,
  GROUP_TODAY_MAX,
  GROUP_TOP,
  GROUP_TURN_MS,
  groupOrder,
} from "./ga4-group-visitors.ts";
import {
  aheadRanges,
  askRangeVisitorsAhead,
  GA4_REGEX_MAX_CHARS,
  GA4_REGEX_MAX_EXPRESSIONS,
  GA4_REGEX_MAX_TOTAL_CHARS,
  ga4RangeVisitors,
  LEFT_OUT_MS,
  NOT_ISO_WEEKS,
  PAGE_VIEWS,
  pageKeyPattern,
  type RangeFilter,
  rangeQuestion,
  regexParts,
  regexSize,
  type StepVisitorsAsk,
  spellings,
  stepSpan,
  stepStart,
} from "./ga4-range-visitors.ts";

// No real waiting for retries in tests.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const url = process.env.TEST_DATABASE_URL;
const secretKey = randomBytes(32).toString("base64");
const PROPERTY = "412345678";
/** A throwaway key made for the test; never a real one. */
const KEY = {
  client_email: "pragnatics@example.iam.gserviceaccount.com",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
};

/** A GA4 pattern (RE2, full match) as a JavaScript RegExp, for checking it. */
function asRegExp(pattern: string, caseSensitive: boolean) {
  const js = pattern.replaceAll("(?i:index\\.html?)", "[iI][nN][dD][eE][xX]\\.[hH][tT][mM][lL]?");
  return new RegExp(`^(?:${js})$`, caseSensitive ? "" : "i");
}

/** GA4's filter expression, as far as range questions use it. */
interface Expr {
  andGroup?: { expressions: Expr[] };
  orGroup?: { expressions: Expr[] };
  notExpression?: Expr;
  filter?: {
    fieldName: string;
    inListFilter?: { values: string[]; caseSensitive: boolean };
    stringFilter?: { matchType: string; value: string; caseSensitive: boolean };
  };
}
/**
 * Whether GA4 would keep a row (one event) with these dimension values under
 * a filter expression. A row without an eventName is a page_view.
 */
function meets(expr: unknown, row: Record<string, string>): boolean {
  const e = expr as Expr | null;
  if (!e) return true;
  if (e.andGroup) return e.andGroup.expressions.every((x) => meets(x, row));
  if (e.orGroup) return e.orGroup.expressions.some((x) => meets(x, row));
  if (e.notExpression) return !meets(e.notExpression, row);
  const f = e.filter;
  if (!f) throw new Error("unknown filter expression");
  const value = row[f.fieldName] ?? (f.fieldName === "eventName" ? "page_view" : "");
  if (f.inListFilter) {
    const cs = f.inListFilter.caseSensitive;
    return f.inListFilter.values.some((v) =>
      cs ? v === value : v.toLowerCase() === value.toLowerCase(),
    );
  }
  if (!f.stringFilter) throw new Error("unknown filter");
  const { matchType, value: wanted, caseSensitive } = f.stringFilter;
  if (matchType === "FULL_REGEXP") return asRegExp(wanted, caseSensitive).test(value);
  const [a, b] = caseSensitive ? [value, wanted] : [value.toLowerCase(), wanted.toLowerCase()];
  if (matchType === "EXACT") return a === b;
  if (matchType === "BEGINS_WITH") return a.startsWith(b);
  if (matchType === "ENDS_WITH") return a.endsWith(b);
  return a.includes(b);
}

/** A page key test as the stats layer runs it (packages/stats filters.ts, matchValue). */
function keyMatch(op: string, key: string, value: string): boolean {
  const keyed = canonicalPath(value);
  if (keyed !== value && keyMatch(op, key, keyed)) return true;
  if (op === "is") return key === value;
  if (op === "starts_with") return key === value || key.startsWith(`${value.replace(/\/+$/, "")}/`);
  if (op === "ends_with") return key.endsWith(value);
  return key.includes(value);
}

describe("page key filters as GA4 page path filters", () => {
  const PATHS = [
    "/",
    "//",
    "/index.html",
    "/INDEX.HTM",
    "//index.html",
    "/index.html/",
    "/a",
    "/A",
    "/a/",
    "/a//",
    "/a/index.html",
    "/a//index.html",
    "/a/index.html/",
    "/a/index.html/index.html",
    "/a/b",
    "/a//b/",
    "/a/b/index.html",
    "/ab",
    "/a/index",
    "/blog",
    "/blog/x",
    "/blog-old",
    "/x/blog",
    "/docs/setup",
    "/setup/reviews/",
    "/a.b",
    "/axb",
    // Other spellings of one page: encoded UTF-8 in either case of hex, a
    // byte kept encoded, a space. (Encoded letters and digits, which browsers
    // and GA4 never write in a path, are left out on purpose: ENCODED_LETTERS.)
    "/%2562",
    "/caf%C3%A9",
    "/caf%c3%a9",
    "/café",
    "/CAF%C3%89",
    "/a%2Fb",
    "/a%2fb",
    "/a b",
    "/a%20b",
    "(not set)",
  ];
  // No "": the empty value means "no value", never asked (tested below).
  const VALUES = [
    "/",
    "/a",
    "/a/",
    "a",
    "a/",
    "/a/b",
    "index",
    "index.html",
    "html",
    "/index.html",
    "/a/index.html",
    "b/",
    "/blog",
    "/blog/",
    "x",
    "/A",
    "A",
    "(not set)",
    "set)",
    "/a.b",
    "//a",
    "/a?x=1",
    "setup-",
    "/reviews",
    "/ab",
    "b",
    "2",
    "/café",
    "é",
    "/a%2Fb",
    "%2F",
    "/a%20b",
    "/a b",
    "a b",
    "/caf%C3%A9",
    "/caf%c3%a9/",
  ];

  it("matches exactly the GA4 paths whose page key passes the test, for every rule", async () => {
    const wrong: string[] = [];
    for (const lowercasePaths of [true, false]) {
      const settings = { hostnames: [], lowercasePaths, queryAllowlist: [] };
      for (const op of ["is", "starts_with", "ends_with", "contains"] as const)
        for (const value of VALUES) {
          const q = await rangeQuestion({} as Database, {
            projectId: "p",
            connector: {
              id: "c",
              type: "ga4",
              config: {},
              hostnames: [],
              lowercasePaths,
              queryAllowlist: [],
            },
            filters: [{ field: "page", op, values: [value] }],
          });
          if (typeof q === "string") throw new Error(q);
          for (const path of PATHS) {
            const key = path.startsWith("/") ? buildPageKey({ path }, settings).pageKey : path;
            const want = keyMatch(op, key, value);
            const got = !q.never && meets(q.filter, { pagePath: path });
            if (got !== want)
              wrong.push(`${lowercasePaths ? "lower" : "case"} ${op} "${value}" ${path}: ${got}`);
          }
        }
    }
    expect(wrong).toEqual([]);
  });

  // Paths with an encoded letter or digit: their key decodes it (`/a%62` is
  // `/ab`), but GA4 is asked for letters and digits only as themselves, since
  // browsers and GA4 never encode them in a path. So such a path is matched
  // only by a test whose pattern needs no decoding (a value written the same
  // way, or one that matches any path).
  const ENCODED_LETTERS = ["/a%62", "/%61b", "/%41", "/x%62/y"];

  it("never asks GA4 for rows with no value (the empty filter value): its filter can't take exactly them", async () => {
    const connector = {
      id: "c",
      type: "ga4",
      config: {},
      hostnames: [],
      lowercasePaths: false,
      queryAllowlist: [],
    };
    for (const filter of [
      { field: "country", values: [""] },
      { field: "region", values: ["Ohio", ""] },
      { field: "utm_source", values: [""], not: true },
      { field: "channel", values: [""] },
      { field: "page", values: [""] },
    ]) {
      const q = await rangeQuestion({} as Database, {
        projectId: "p",
        connector,
        filters: [filter],
      });
      expect(q, filter.field).toEqual(
        expect.stringMatching(/^GA4 cannot be asked for rows with no /),
      );
    }
    expect(
      await rangeQuestion({} as Database, {
        projectId: "p",
        connector,
        filters: [{ field: "utm_source", values: [""] }],
      }),
    ).toBe("GA4 cannot be asked for rows with no utm source");
  });

  it("asks letters and digits only as themselves: encoded ones are left out", async () => {
    const q = await rangeQuestion({} as Database, {
      projectId: "p",
      connector: {
        id: "c",
        type: "ga4",
        config: {},
        hostnames: [],
        lowercasePaths: false,
        queryAllowlist: [],
      },
      filters: [{ field: "page", op: "is", values: ["/ab", "/A", "/xb/y"] }],
    });
    if (typeof q === "string") throw new Error(q);
    expect(ENCODED_LETTERS.map((path) => meets(q.filter, { pagePath: path }))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    for (const path of ["/ab", "/A", "/xb/y", "/ab/", "/ab/index.html"])
      expect(meets(q.filter, { pagePath: path }), path).toBe(true);
    // A value written encoded is asked as written too (the stats layer reads
    // it both ways): the same path GA4 gives.
    const raw = await rangeQuestion({} as Database, {
      projectId: "p",
      connector: {
        id: "c",
        type: "ga4",
        config: {},
        hostnames: [],
        lowercasePaths: false,
        queryAllowlist: [],
      },
      filters: [{ field: "page", op: "is", values: ["/a%62"] }],
    });
    if (typeof raw === "string") throw new Error(raw);
    expect(meets(raw.filter, { pagePath: "/a%62" })).toBe(true);
    expect(meets(raw.filter, { pagePath: "/ab" })).toBe(true);
  });

  it("matches several keys in one pattern", () => {
    // ASCII letters, digits and -._~ as themselves only: never encoded in a path.
    expect(pageKeyPattern("is", "/a")).toBe("/+a");
    expect(pageKeyPattern("is", "/a-b_c.d~e/9")).toBe("/+a-b_c\\.d~e/+9");
    expect(pageKeyPattern("is", "/é")).toBe("/+(?:é|%[Cc]3%[Aa]9)");
    // Ignoring case: GA4's match takes `A` for `a`; outside ASCII the
    // capital's encoded spellings too.
    expect(pageKeyPattern("is", "/a", true)).toBe("/+a");
    expect(pageKeyPattern("is", "/é", true)).toBe("/+(?:é|%C3%A9|%C3%89)");
    // A byte the key keeps encoded: either case of hex, and a space as itself.
    expect(pageKeyPattern("is", "/a%2Fb")).toBe("/+a%2[Ff]b");
    expect(pageKeyPattern("is", "/a%20b")).toBe("/+a(?:%20| )b");
    // Never inside an encoded byte: `/%62` (`/b`) has no `2`.
    // Never inside an encoded byte the key decodes (`/%62` is `/b`, no `2`),
    // but inside one it keeps (`/a%2Fb` has a `2`).
    const two = asRegExp(pageKeyPattern("contains", "2") as string, true);
    expect(["/%62", "/a%2Fb", "/a b", "/2"].map((p) => two.test(p))).toEqual([
      false,
      true,
      true,
      true,
    ]);
    expect(pageKeyPattern("is", "/")).toBe("");
    // Never the key of a GA4 path: a query string, a run of slashes, a trailing slash.
    expect(pageKeyPattern("is", "/a?x=1")).toBeNull();
    expect(pageKeyPattern("is", "//a")).toBeNull();
    expect(pageKeyPattern("is", "/a/")).toBeNull();
  });
});

describe("long page lists in one GA4 question", () => {
  const connector = {
    id: "c",
    type: "ga4",
    config: {},
    hostnames: ["example.com"],
    lowercasePaths: true,
    queryAllowlist: [],
  };
  /** Neutral page keys about as long as a real site's (45 characters on average). */
  const keys = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      i % 50 === 7
        ? `/guides/café-${i}/how-to-pick-a-good-one`
        : `/guides/topic-${i}/how-to-pick-a-good-one-${i % 7}`,
    );
  const ask = (values: string[]) =>
    rangeQuestion({} as Database, {
      projectId: "p",
      connector,
      filters: [{ field: "page", values }],
    });
  /** Every FULL_REGEXP expression's pattern in a filter. */
  const patterns = (expr: unknown): string[] => {
    const out: string[] = [];
    const walk = (e: unknown) => {
      if (!e || typeof e !== "object") return;
      const f = (e as Expr).filter?.stringFilter;
      if (f?.matchType === "FULL_REGEXP") out.push(f.value);
      for (const v of Object.values(e)) (Array.isArray(v) ? v : [v]).forEach(walk);
    };
    walk(expr);
    return out;
  };

  it("splits alternatives into patterns that each fit, in order, every one once", () => {
    const alternatives = Array.from({ length: 3000 }, (_, i) => `/+p${i}`);
    const parts = regexParts(alternatives, "/*");
    if (typeof parts === "string") throw new Error(parts);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(`${p}/*`.length).toBeLessThanOrEqual(GA4_REGEX_MAX_CHARS);
    expect(parts.flatMap((p) => p.slice(3, -1).split("|"))).toEqual(alternatives);
    // One alternative alone too long: why.
    expect(regexParts(["x".repeat(GA4_REGEX_MAX_CHARS)], "")).toEqual(
      expect.stringContaining("one page test is too long"),
    );
    expect(regexParts([], "")).toEqual([]);
  });

  it("asks a 2,000-page list in one question: an orGroup of patterns under every limit", async () => {
    const list = keys(2000);
    const q = await ask(list);
    if (typeof q === "string") throw new Error(q);
    const size = regexSize(q.filter);
    expect(size.expressions).toBeGreaterThan(1);
    expect(size.expressions).toBeLessThanOrEqual(GA4_REGEX_MAX_EXPRESSIONS);
    expect(size.chars).toBeLessThanOrEqual(GA4_REGEX_MAX_TOTAL_CHARS);
    for (const p of patterns(q.filter)) expect(p.length).toBeLessThanOrEqual(GA4_REGEX_MAX_CHARS);
    // Each page's own pattern, not every character's spellings: about as
    // long as the keys themselves.
    const plain = list.join("").length;
    expect(size.chars).toBeLessThan(plain * 1.3);
    // The patterns are alternatives of one orGroup, with the hostname test.
    const and = (q.filter as Expr).andGroup?.expressions ?? [];
    expect(and[0]?.orGroup?.expressions).toHaveLength(size.expressions);
    expect(and[1]?.filter?.fieldName).toBe("hostName");
    // The same paths as one pattern would match: every page in any spelling
    // GA4 gives, nothing else.
    const host = { hostName: "example.com" };
    for (const k of list.filter((_, i) => i % 37 === 0)) {
      expect(meets(q.filter, { ...host, pagePath: k }), k).toBe(true);
      expect(meets(q.filter, { ...host, pagePath: `${k.toUpperCase()}/` }), k).toBe(true);
      expect(meets(q.filter, { ...host, pagePath: `${k}/index.html` }), k).toBe(true);
      expect(meets(q.filter, { ...host, pagePath: `${k}x` }), k).toBe(false);
    }
    expect(
      meets(q.filter, { ...host, pagePath: "/guides/caf%C3%A9-7/how-to-pick-a-good-one" }),
    ).toBe(true);
    expect(meets(q.filter, { ...host, pagePath: "/other" })).toBe(false);
  });

  it("keeps the range with the reason when a list is over the limits for one question", async () => {
    const q = await ask(keys(5000));
    expect(q).toEqual(expect.stringContaining("the page filter is too long to send to GA4"));
    expect(q).toEqual(expect.stringContaining("200,000"));
  });

  it("splits tests that may end in an index end the same way, the two ways apart", async () => {
    const values = Array.from({ length: 400 }, (_, i) => `/section-${i}/long-path-segment-${i}`);
    const q = await rangeQuestion({} as Database, {
      projectId: "p",
      connector: { ...connector, hostnames: [] },
      filters: [{ field: "page", op: "starts_with", values }],
    });
    if (typeof q === "string") throw new Error(q);
    const all = patterns(q.filter);
    expect(all.length).toBeGreaterThan(3);
    for (const p of all) expect(p.length).toBeLessThanOrEqual(GA4_REGEX_MAX_CHARS);
    for (const path of ["/section-5/long-path-segment-5/x", "/section-399/long-path-segment-399/"])
      expect(meets(q.filter, { pagePath: path }), path).toBe(true);
    expect(meets(q.filter, { pagePath: "/section-5/long-path-segment-6/x" })).toBe(false);
  });
});

describe("international hostnames in GA4 filters", () => {
  it("asks for both forms of the hostname, as GA4 may give either", async () => {
    const q = await rangeQuestion({} as Database, {
      projectId: "p",
      connector: {
        id: "c",
        type: "ga4",
        config: {},
        hostnames: ["Bücher.example."],
        lowercasePaths: true,
        queryAllowlist: [],
      },
      filters: [{ field: "page", values: ["/a"] }],
    });
    if (typeof q === "string") throw new Error(q);
    for (const hostName of ["xn--bcher-kva.example", "bücher.example", "www.bücher.example"])
      expect(meets(q.filter, { pagePath: "/a", hostName })).toBe(true);
    expect(meets(q.filter, { pagePath: "/a", hostName: "other.example" })).toBe(false);
  });
});

describe("channel filters as GA4 channel groups", () => {
  const question = (filter: RangeFilter) =>
    rangeQuestion({} as Database, {
      projectId: "p",
      connector: {
        id: "c",
        type: "ga4",
        config: {},
        hostnames: [],
        lowercasePaths: true,
        queryAllowlist: [],
      },
      filters: [filter],
    });
  const users = async (filter: RangeFilter, group: string) => {
    const q = await question(filter);
    if (typeof q === "string") throw new Error(q);
    return !q.never && meets(q.filter, { sessionDefaultChannelGroup: group });
  };

  it("runs every test on the stored channel values, as the stats layer does", async () => {
    // contains, starts and ends with: the channels whose name passes.
    expect(
      await users({ field: "channel", op: "contains", values: ["rganic"] }, "Organic Shopping"),
    ).toBe(true);
    expect(await users({ field: "channel", op: "starts_with", values: ["Pa"] }, "Display")).toBe(
      true,
    );
    expect(await users({ field: "channel", op: "starts_with", values: ["Pa"] }, "Direct")).toBe(
      false,
    );
    expect(await users({ field: "channel", op: "ends_with", values: ["ect"] }, "Direct")).toBe(
      true,
    );
    // A value no stored channel has: nobody; with not: everybody.
    expect(await question({ field: "channel", values: ["Nothing"] })).toMatchObject({
      never: true,
    });
    expect(await question({ field: "channel", values: ["Nothing"], not: true })).toMatchObject({
      key: "site",
      never: false,
    });
    // GA4's (other) row is no group a user is in: a test it passes cannot be
    // asked (not 0, and not the whole site with not).
    for (const filter of [
      { field: "channel", op: "contains", values: ["other"] },
      { field: "channel", op: "contains", values: ["other"], not: true },
      { field: "channel", values: ["(other)"] },
    ] as RangeFilter[])
      expect(typeof (await question(filter)), JSON.stringify(filter)).toBe("string");
    expect(await users({ field: "channel", values: ["Paid"], not: true }, "Display")).toBe(false);
    expect(await users({ field: "channel", values: ["Paid"], not: true }, "Email")).toBe(true);
  });

  it("keeps the range for Referral and its negation: the sync stores GA4's empty value apart", async () => {
    // Referral is every GA4 group that is not another channel, but GA4's
    // empty value is stored as "" (not Referral). GA4's filter cannot leave
    // out only the empty value, so asking would count visitors Referral's
    // stored rows exclude (and not Referral would miss them).
    for (const filter of [
      { field: "channel", values: ["Referral"] },
      { field: "channel", values: ["Referral"], not: true },
      { field: "channel", values: ["Referral", "Direct"] },
      { field: "channel", op: "ends_with", values: ["ral"] },
    ] as RangeFilter[])
      expect(await question(filter), JSON.stringify(filter)).toEqual(
        expect.stringContaining("Referral"),
      );
    // Other channels are still asked.
    expect(await users({ field: "channel", values: ["Direct"] }, "Direct")).toBe(true);
    expect(await users({ field: "channel", values: ["Direct"] }, "")).toBe(false);
  });
});

describe("event filters", () => {
  const question = (filter: RangeFilter) =>
    rangeQuestion({} as Database, {
      projectId: "p",
      connector: {
        id: "c",
        type: "ga4",
        config: {},
        hostnames: [],
        lowercasePaths: true,
        queryAllowlist: [],
      },
      filters: [filter],
    });

  it("keeps the range for not an event: raw days count visits with no such event, GA4 only other events", async () => {
    expect(await question({ field: "event", values: ["signup"], not: true })).toEqual(
      expect.stringContaining("without an event"),
    );
    // An event itself is still asked.
    const q = await question({ field: "event", values: ["signup"] });
    if (typeof q === "string") throw new Error(q);
    expect(meets(q.filter, { eventName: "signup" })).toBe(true);
  });
});

describe("chart steps as GA4's time dimensions", () => {
  it("reads GA4's keys as the step's first day, ISO weeks from the week with 4 January", () => {
    expect(stepStart("week", "202601")).toBe("2025-12-29");
    expect(stepStart("week", "202640")).toBe("2026-09-28");
    expect(stepStart("week", "202053")).toBe("2020-12-28");
    expect(stepStart("week", "202101")).toBe("2021-01-04");
    expect(stepStart("month", "202611")).toBe("2026-11-01");
    expect(stepStart("day", "2026-11-03")).toBe("2026-11-03");
    expect(stepStart("week", "2026-W01")).toBeNull();
  });

  it("cuts the steps at the range's edges, as the chart does", () => {
    const range = { start: "2026-10-01", end: "2026-11-25" };
    expect(stepSpan("week", "2026-09-28", range)).toEqual({
      start: "2026-10-01",
      end: "2026-10-05",
    });
    expect(stepSpan("week", "2026-11-23", range)).toEqual({
      start: "2026-11-23",
      end: "2026-11-25",
    });
    expect(stepSpan("month", "2026-10-01", range)).toEqual({
      start: "2026-10-01",
      end: "2026-11-01",
    });
    expect(stepSpan("day", "2026-11-25", range)).toBeNull();
  });
});

describe("the presets asked ahead", () => {
  it("leaves out days, weeks and months, raw-only ranges and days before the first", () => {
    const now = new Date("2026-11-24T15:00:00Z");
    const ranges = aheadRanges(["America/New_York"], now, "2026-09-29", []);
    const keys = ranges.map((r) => `${r.start} ${r.end}`);
    expect(keys).toContain("2026-10-26 2026-11-25"); // last 30 days
    expect(keys).toContain("2026-11-01 2026-11-25"); // this month so far
    expect(keys).toContain("2026-11-23 2026-11-25"); // this week so far
    expect(keys).not.toContain("2026-11-16 2026-11-23"); // last week: stored
    expect(keys).not.toContain("2026-10-01 2026-11-01"); // last month: stored
    expect(keys).not.toContain("2026-11-24 2026-11-25"); // today: stored
    expect(ranges.every((r) => r.end > "2026-09-29")).toBe(true);
    // Raw days only: the stats count them from single visits.
    const raw = aheadRanges(["America/New_York"], now, "2026-09-29", [
      ["2026-11-01", "2026-11-24"],
    ]);
    expect(raw.map((r) => `${r.start} ${r.end}`)).not.toContain("2026-11-18 2026-11-25");
    // Another project's time zone adds its own days.
    const two = aheadRanges(
      ["America/New_York", "Asia/Kolkata"],
      new Date("2026-11-25T02:00:00Z"),
      null,
      [],
    );
    expect(two.map((r) => `${r.start} ${r.end}`)).toEqual(
      expect.arrayContaining(["2026-10-26 2026-11-25", "2026-10-27 2026-11-26"]),
    );
    // With hours, a project in another zone asks its exact hours, and keeps
    // the same dates as whole property days to ask when those are incomplete.
    const exact = aheadRanges(
      ["America/New_York", "Asia/Kolkata"],
      new Date("2026-11-25T02:00:00Z"),
      "2025-10-01",
      [],
      { propertyTz: "America/New_York", zoneOn: () => "America/New_York" },
    );
    const all = exact.find((r) => r.window && r.plain?.start === "2025-10-01");
    expect(all).toMatchObject({
      start: "2025-09-30",
      plain: { start: "2025-10-01", end: "2026-11-26" },
    });
    // A whole stored day of the project is asked with hours, but never plain.
    const day = exact.find((r) => r.window?.from === "2026-11-24T18:30:00.000Z");
    expect(day?.window?.to).toBe("2026-11-25T18:30:00.000Z");
    expect(day?.plain).toBeUndefined();
    // A project whose weeks start on Sunday: its last week is not an ISO week, so it is asked.
    const sunday = aheadRanges([{ tz: "America/New_York", weekStart: 0 }], now, "2026-09-29", []);
    const sundayKeys = sunday.map((r) => `${r.start} ${r.end}`);
    expect(sundayKeys).toContain("2026-11-15 2026-11-22"); // last week, Sunday to Saturday
    expect(sundayKeys).toContain("2026-11-22 2026-11-25"); // this week so far
  });
});

// ---------------------------------------------------------------------------
// A local GA4 that answers range reports.
// ---------------------------------------------------------------------------

type Body = {
  dateRanges: { startDate: string; endDate: string }[];
  metrics: { name: string }[];
  dimensions?: unknown[];
  dimensionFilter?: unknown;
};
let server: Server;
let base = "";
let calls: Body[] = [];
let users = 1234;
/** GA4's sessions of a report without a time dimension. */
let sessions = 2345;
/** A report without a time dimension answers its one row (false: no row). */
let totalRow = true;
/** The rows a report with a time dimension answers: [GA4's key, users, sessions (else users × 2)]. */
let stepRows: ([string, number] | [string, number, number])[] = [];
let remaining = 150_000;
/** GA4's response metadata (thresholding, sampling, …) and rows past the page. */
let metadata: Record<string, unknown> | null = null;
let moreRows = 0;
/** Metadata per request, before `metadata`. */
let metadataFor: ((body: Body) => Record<string, unknown> | null) | null = null;
let reply: ((body: Body) => { status: number; body: unknown } | "hang" | null) | null = null;
/** GA4 answers report requests this late (ms). */
let delay = 0;
/** Every report GA4 was asked: a batch's one by one (`batch`: in a batchRunReports request). */
const reports = () =>
  calls.flatMap((c) => {
    const list = (c as unknown as { requests?: Body[] }).requests;
    return list ? list.map((r) => ({ ...r, batch: true })) : [{ ...c, batch: false }];
  });

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => {
      text += c;
    });
    req.on("end", () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url === "/token") return send(200, { access_token: "t", expires_in: 3599 });
      const body = JSON.parse(text || "{}") as Body;
      calls.push(body);
      if (delay) {
        const wait = delay;
        delay = 0;
        setTimeout(() => answer(body), wait);
        return;
      }
      answer(body);
    });
    const answer = (body: Body) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const special = reply?.(body);
      if (special === "hang") return; // never answers
      if (special) return send(special.status, special.body);
      // Several reports at once (chart steps of exact hours): each its own users and sessions.
      if (req.url?.endsWith(":batchRunReports")) {
        const list = (body as unknown as { requests: Body[] }).requests;
        return send(200, {
          reports: list.map((r, i) => ({
            metricHeaders: r.metrics.map((m) => ({ name: m.name, type: "TYPE_INTEGER" })),
            rows: [
              {
                metricValues: r.metrics.map((m) => ({
                  value: String(m.name === "sessions" ? 200 + i : 100 + i),
                })),
              },
            ],
            rowCount: 1,
            ...((metadataFor?.(r) ?? metadata) ? { metadata: metadataFor?.(r) ?? metadata } : {}),
            propertyQuota: {
              tokensPerDay: { consumed: 3, remaining },
              tokensPerHour: { consumed: 3, remaining: 39_000 },
              tokensPerProjectPerHour: { consumed: 3, remaining: 13_000 },
            },
          })),
        });
      }
      const dims = (body.dimensions ?? []) as { name: string }[];
      // Each metric asked, in order: sessions, or the users metric.
      const values = (u: number, v: number) =>
        body.metrics.map((m) => ({ value: String(m.name === "sessions" ? v : u) }));
      const rows = dims.length
        ? stepRows.map(([k, n, v]) => ({
            dimensionValues: [{ value: k }],
            metricValues: values(n, v ?? n * 2),
          }))
        : totalRow
          ? [{ metricValues: values(users, sessions) }]
          : [];
      send(200, {
        ...(dims.length ? { dimensionHeaders: dims.map((d) => ({ name: d.name })) } : {}),
        metricHeaders: body.metrics.map((m) => ({ name: m.name, type: "TYPE_INTEGER" })),
        rows,
        rowCount: rows.length + moreRows,
        ...((metadataFor?.(body) ?? metadata) ? { metadata: metadataFor?.(body) ?? metadata } : {}),
        propertyQuota: {
          tokensPerDay: { consumed: 3, remaining },
          tokensPerHour: { consumed: 3, remaining: 39_000 },
          tokensPerProjectPerHour: { consumed: 3, remaining: 13_000 },
        },
      });
    };
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe.skipIf(!url)("GA4's own visitors for a range", () => {
  let conn: ReturnType<typeof createDb>;
  let db: Database;
  let projectId: string;
  let connector: AnalyticsConnectorRow;
  let clock: number;

  beforeAll(async () => {
    conn = createDb(url as string, { max: 4 });
    db = conn.db;
    await resetDatabase(db);
  });
  afterAll(async () => {
    await conn?.close();
  });

  beforeEach(async () => {
    calls = [];
    users = 1234;
    sessions = 2345;
    totalRow = true;
    stepRows = [];
    remaining = 150_000;
    metadata = null;
    moreRows = 0;
    metadataFor = null;
    reply = null;
    delay = 0;
    clock = Date.parse("2026-11-24T15:00:00Z");
    await db.execute(sql`truncate projects, connectors cascade`);
    const [project] = await db.insert(schema.projects).values({ name: "Site" }).returning();
    projectId = project?.id as string;
    await addTestConnector(
      db,
      projectId,
      {
        type: "ga4",
        name: "Site GA4",
        sourceKey: PROPERTY,
        config: { propertyId: PROPERTY, timeZone: "America/New_York" },
        hostnames: ["site.com"],
      },
      encryptSecret(JSON.stringify(KEY), secretKey),
    );
    connector = await analyticsConnector(db, projectId);
  });

  /** `clientMs`: how long the client waits for one request (default: the read's time). */
  const asker = (timeoutMs = 4000, clientMs = timeoutMs) =>
    ga4RangeVisitors({
      db,
      secretKey,
      timeoutMs,
      backgroundMs: clientMs,
      now: () => new Date(clock),
      createClient: (key, config) =>
        new Ga4Client({
          key,
          serviceLevel: config.serviceLevel,
          dataUrl: base,
          tokenUrl: `${base}/token`,
          spacingMs: 0,
          retryMs: 0,
          timeoutMs: clientMs,
          now: () => new Date(clock),
        }),
    });
  const ask = (filters: RangeFilter[] = [], start = "2026-10-26", end = "2026-11-25") => ({
    projectId,
    connector,
    start,
    end,
    filters,
  });
  const setDaily = (at: number) =>
    db
      .insert(schema.syncState)
      .values({ connectorId: connector.id, stream: "ga4_daily", cursor: new Date(at) })
      .onConflictDoUpdate({
        target: [schema.syncState.connectorId, schema.syncState.stream],
        set: { cursor: new Date(at) },
      });

  it("asks a project's exact hours with a dateHour filter, kept apart from whole days", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    // India's 21 November in New York's days: 20 Nov 13:30 to 21 Nov 13:30.
    const window = { from: "2026-11-20T18:30:00.000Z", to: "2026-11-21T18:30:00.000Z" };
    const hours = { ...ask([], "2026-11-20", "2026-11-22"), window };
    expect(await get(hours)).toEqual({ visitors: 1234, visits: 2345, saved: false });
    expect(calls[0]?.dateRanges).toEqual([{ startDate: "2026-11-20", endDate: "2026-11-21" }]);
    const text = JSON.stringify(calls[0]?.dimensionFilter);
    expect(text).toMatch(/"notExpression"/);
    expect(text).toMatch(/"fieldName":"dateHour","inListFilter":\{"values":\["2026112000"/);
    expect(text).toMatch(/"fieldName":"dateHourMinute".*"2026112013(00|29)"/);
    expect(text).not.toMatch(/betweenFilter/);
    // Kept under its own question; the whole days are another question.
    expect(await asker()(hours)).toEqual({ visitors: 1234, visits: 2345, saved: true });
    expect(calls).toHaveLength(1);
    await asker()(ask([], "2026-11-20", "2026-11-22"));
    expect(calls).toHaveLength(2);
    const rows = await db.select().from(schema.totalsRangeVisitors);
    expect(rows.map((r) => r.question).sort()).toEqual([
      expect.stringMatching(/^[0-9a-f]{40}$/),
      "site",
    ]);
    // Filters and hours together: one andGroup.
    await asker()({
      ...ask([{ field: "country", values: ["IN"] }], "2026-11-20", "2026-11-22"),
      window,
    });
    expect(JSON.stringify(calls[2]?.dimensionFilter)).toMatch(
      /"andGroup".*"countryId".*"notExpression"/,
    );
  });

  it("does not ask again, for a while, exact hours GA4 answered with data left out", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    const window = { from: "2026-11-20T18:30:00.000Z", to: "2026-11-21T18:30:00.000Z" };
    const hours = { ...ask([], "2026-11-20", "2026-11-22"), window };
    metadata = { dataLossFromOtherRow: true };
    expect(await get(hours)).toEqual({ reason: 'GA4 grouped some rows into "(other)"' });
    expect(calls).toHaveLength(1);
    // The same read again: the known answer, nothing sent.
    metadata = null;
    expect(await get(hours)).toEqual({ reason: 'GA4 grouped some rows into "(other)"' });
    expect(calls).toHaveLength(1);
    // The whole days are another question, asked as usual.
    expect(await get(ask([], "2026-11-20", "2026-11-22"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: false,
    });
    expect(calls).toHaveLength(2);
    // After LEFT_OUT_MS the exact hours are asked again.
    clock += LEFT_OUT_MS + 1000;
    await setDaily(clock - 60_000);
    expect(await get(hours)).toEqual({ visitors: 1234, visits: 2345, saved: false });
    expect(calls).toHaveLength(3);
  });

  it("asks chart steps of exact hours 5 to a request, at most 20 a read", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    // 24 hours of India's 21 November.
    const windows = Object.fromEntries(
      Array.from({ length: 24 }, (_, h) => {
        const from = Date.parse("2026-11-20T18:30:00Z") + h * 3_600_000;
        return [
          `2026-11-21T${String(h).padStart(2, "0")}:00|330`,
          { from: new Date(from).toISOString(), to: new Date(from + 3_600_000).toISOString() },
        ];
      }),
    );
    const steps = Object.keys(windows);
    const a = await get.steps?.({
      ...ask([], "2026-11-20", "2026-11-22"),
      step: "hour",
      steps,
      windows,
    });
    expect(calls).toHaveLength(4);
    expect(
      calls.every((c) => (c as unknown as { requests: unknown[] }).requests.length === 5),
    ).toBe(true);
    if (!a || !("visitors" in a)) throw new Error("no answer");
    expect(Object.keys(a.visitors)).toEqual(steps.slice(0, 20));
    expect(a.visitors[steps[0] as string]).toBe(100);
    expect(a.visits[steps[6] as string]).toBe(201);
    expect(a.missing).toMatch(/at most 20 chart steps/);
    // The next read: the 20 kept, the other 4 asked.
    calls = [];
    const b = await get.steps?.({
      ...ask([], "2026-11-20", "2026-11-22"),
      step: "hour",
      steps,
      windows,
    });
    expect(calls).toHaveLength(1);
    if (!b || !("visitors" in b)) throw new Error("no answer");
    expect(Object.keys(b.visitors)).toHaveLength(24);
    expect(b.missing).toBeUndefined();
  });

  it("asks GA4 once for the range and keeps the answer", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    expect(await get(ask())).toEqual({ visitors: 1234, visits: 2345, saved: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      dateRanges: [{ startDate: "2026-10-26", endDate: "2026-11-24" }],
      metrics: [{ name: "activeUsers" }, { name: "sessions" }],
    });
    expect(calls[0]?.dimensions).toBeUndefined();
    expect(calls[0]?.dimensionFilter).toBeUndefined();
    // A second read: the kept answer, no call (also from another process).
    users = 9;
    expect(await asker()(ask())).toEqual({ visitors: 1234, visits: 2345, saved: true });
    expect(calls).toHaveLength(1);
    const [row] = await db.select().from(schema.totalsRangeVisitors);
    expect(row).toMatchObject({ question: "site", visitors: 1234, settled: false });
  });

  it("asks again after the next daily job when the range has days GA4 may still change", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    await get(ask());
    // A settled range (every day older than GA4's 48 hours of changes).
    await get(ask([], "2026-10-01", "2026-10-15"));
    expect(calls).toHaveLength(2);
    // The next daily job reads recent days again.
    clock += 86_400_000;
    await setDaily(clock - 1000);
    users = 1300;
    expect(await get(ask())).toEqual({ visitors: 1300, visits: 2345, saved: false });
    expect(await get(ask([], "2026-10-01", "2026-10-15"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: true,
    });
    expect(calls).toHaveLength(3);
  });

  /** Days written at `at` (totals_days.read_at), as a job that reads them does. */
  const wrote = async (days: string[], at: number) => {
    for (const date of days)
      await db
        .insert(schema.totalsDays)
        .values({ connectorId: connector.id, date, visitors: 1, readAt: new Date(at) })
        .onConflictDoUpdate({
          target: [schema.totalsDays.connectorId, schema.totalsDays.date],
          set: { readAt: new Date(at) },
        });
  };
  /** A today job that finished at `at`, having written the property's yesterday and today then. */
  const setToday = async (at: number) => {
    const day = today("America/New_York", new Date(at));
    await wrote([addDays(day, -1), day], at);
    await db
      .insert(schema.syncState)
      .values({ connectorId: connector.id, stream: "ga4_today", cursor: new Date(at) })
      .onConflictDoUpdate({
        target: [schema.syncState.connectorId, schema.syncState.stream],
        set: { cursor: new Date(at) },
      });
  };

  it("asks last week ahead after a daily job when a today job of the same run wrote Sunday again", async () => {
    // Monday 23 November, 10:00 in New York (the property's time zone).
    clock = Date.parse("2026-11-23T15:00:00Z");
    const daily = clock - 120_000;
    await setDaily(daily);
    await wrote(
      ["16", "17", "18", "19", "20", "21", "22"].map((d) => `2026-11-${d}`),
      daily,
    );
    await db.insert(schema.totalsDayState).values({
      connectorId: connector.id,
      period: "week",
      start: "2026-11-16",
      kind: "site",
      through: "2026-11-22",
      complete: true,
      readAt: new Date(daily + 1000),
    });
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const ahead = () =>
      askRangeVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
      });
    const lastWeek = () =>
      calls.filter(
        (c) =>
          c.dateRanges[0]?.startDate === "2026-11-16" && c.dateRanges[0]?.endDate === "2026-11-22",
      );
    // The stored week was read after its days: left to it.
    await ahead();
    expect(lastWeek()).toHaveLength(0);
    // The today job of the same run writes Sunday again after the daily job
    // read the week: the stats layer no longer uses the stored week, so it is asked.
    await wrote(["2026-11-22", "2026-11-23"], clock - 60_000);
    calls = [];
    await ahead();
    expect(lastWeek()).toHaveLength(1);
  });

  it("never uses an answer read before a later write of one of its days, also across midnight", async () => {
    // 23:58 on 24 November in New York (the property's time zone).
    clock = Date.parse("2026-11-25T04:58:00Z");
    await setDaily(clock - 60_000);
    // A today job planned on 24 November (it reads 23 and 24 November)
    // runs past midnight. An answer for 20 to 23 November is read at 00:01
    // on 25 November, before the job writes 23 November at 00:03.
    clock = Date.parse("2026-11-25T05:01:00Z");
    const get = asker();
    expect(await get(ask([], "2026-11-20", "2026-11-24"))).toMatchObject({ saved: false });
    clock = Date.parse("2026-11-25T05:03:00Z");
    await wrote(["2026-11-23"], clock);
    clock = Date.parse("2026-11-25T05:05:00Z");
    await setToday(clock - 1000);
    users = 1300;
    // The answer is older than 23 November's write: asked again.
    expect(await get(ask([], "2026-11-20", "2026-11-24"))).toEqual({
      visitors: 1300,
      visits: 2345,
      saved: false,
    });
    expect(calls).toHaveLength(2);
    // Days final when the answer was read never make it old.
    expect(await get(ask([], "2026-11-01", "2026-11-11"))).toMatchObject({ saved: false });
    clock += 60_000;
    await wrote(["2026-11-05"], clock);
    expect(await get(ask([], "2026-11-01", "2026-11-11"))).toMatchObject({ saved: true });
    expect(calls).toHaveLength(3);
  });

  it("never uses an answer read before the latest today job for a range with yesterday or today", async () => {
    // 10:00 on 24 November in New York (the property's time zone): the today
    // job reads 23 and 24 November again.
    await setDaily(clock - 60_000);
    const get = asker();
    await get(ask());
    await get(ask([], "2026-11-01", "2026-11-24"));
    stepRows = [
      ["202610", 10],
      ["202611", 20],
    ];
    const months = ["2026-10-01", "2026-11-01"];
    await get.steps(stepAsk("month", months));
    expect(calls).toHaveLength(3);
    // A today job finishes: the answers that hold 23 or 24 November are old.
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    users = 1300;
    expect(await get(ask())).toEqual({ visitors: 1300, visits: 2345, saved: false });
    expect(await get(ask([], "2026-11-01", "2026-11-24"))).toEqual({
      visitors: 1300,
      visits: 2345,
      saved: false,
    });
    expect(calls).toHaveLength(5);
    // Chart steps: November (with 23 and 24 November) is asked again, October is not.
    stepRows = [["202611", 30]];
    expect(await get.steps(stepAsk("month", months))).toMatchObject({
      visitors: { "2026-10-01": 10, "2026-11-01": 30 },
      saved: false,
    });
    expect(calls).toHaveLength(6);
    expect(calls[5]?.dateRanges).toEqual([{ startDate: "2026-11-01", endDate: "2026-11-24" }]);
    // Read after it: fresh again.
    expect(await get(ask())).toEqual({ visitors: 1300, visits: 2345, saved: true });
    expect(calls).toHaveLength(6);
  });

  it("still uses an answer read before the latest today job for a range that ends before its days", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    // 1 to 22 November: not settled (GA4 may still change 22 November), but
    // the today job reads only 23 and 24 November.
    expect(await get(ask([], "2026-11-01", "2026-11-23"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: false,
    });
    const [row] = await db.select().from(schema.totalsRangeVisitors);
    expect(row?.settled).toBe(false);
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    users = 1300;
    expect(await get(ask([], "2026-11-01", "2026-11-23"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: true,
    });
    expect(calls).toHaveLength(1);
    // The next day, a today job reads 24 and 25 November: still untouched.
    clock += 86_400_000;
    await setToday(clock - 1000);
    expect(await get(ask([], "2026-11-01", "2026-11-23"))).toMatchObject({ saved: true });
    expect(calls).toHaveLength(1);
    // A today job's days count from the day before the answer was read: an
    // answer read on 25 November for a range to 24 November is old after it.
    await get(ask([], "2026-11-10", "2026-11-25"));
    expect(calls).toHaveLength(2);
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    expect(await get(ask([], "2026-11-10", "2026-11-25"))).toMatchObject({ saved: false });
    expect(calls).toHaveLength(3);
  });

  it("takes GA4's count of a page group's long range within 2½ hours after a today job, saying when", async () => {
    await setDaily(clock - 60_000);
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Docs" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/docs" });
    const group = [{ field: "group", values: [g?.id as string] }];
    const get = asker();
    const counted = new Date(clock).toISOString();
    // Last 90 days and last 30 days of the group, to today (24 November).
    const long = () => get(ask(group, "2026-08-27", "2026-11-25"));
    const short = () => get(ask(group, "2026-10-26", "2026-11-25"));
    expect(await long()).toEqual({ visitors: 1234, visits: 2345, saved: false });
    await short();
    stepRows = [["202611", 20]];
    await get.steps(stepAsk("month", ["2026-11-01"], group));
    stepRows = [["20261124", 5]];
    await get.steps(stepAsk("day", ["2026-11-24"], group, "2026-11-24", "2026-11-25"));
    expect(calls).toHaveLength(4);
    // 90 minutes later a today job has read 23 and 24 November again.
    clock += 90 * 60_000;
    await setToday(clock - 1000);
    users = 1300;
    stepRows = [];
    // The long range and the month: GA4's count of 90 minutes ago, said so.
    expect(await long()).toEqual({ visitors: 1234, visits: 2345, saved: true, countedAt: counted });
    expect(await get.steps(stepAsk("month", ["2026-11-01"], group))).toEqual({
      visitors: { "2026-11-01": 20 },
      visits: { "2026-11-01": 40 },
      saved: true,
      countedAt: counted,
    });
    expect(calls).toHaveLength(4);
    // Last 30 days and the day steps are asked again, as before.
    expect(await short()).toEqual({ visitors: 1300, visits: 2345, saved: false });
    stepRows = [["20261124", 6]];
    expect(
      await get.steps(stepAsk("day", ["2026-11-24"], group, "2026-11-24", "2026-11-25")),
    ).toMatchObject({ visitors: { "2026-11-24": 6 }, saved: false });
    expect(calls).toHaveLength(6);
    // Another question (the group and a country), or another connector's
    // filter: only the group's own question is counted again by the sync.
    await get(ask([...group, { field: "country", values: ["US"] }], "2026-08-27", "2026-11-25"));
    expect(calls).toHaveLength(7);
    // Three hours after GA4 counted it: asked again (the range until GA4 answers).
    clock += 90 * 60_000;
    await setToday(clock - 1000);
    expect(await long()).toEqual({ visitors: 1300, visits: 2345, saved: false });
    expect(calls).toHaveLength(8);
  });

  it("asks a short chart's week steps again after a today job (only long charts take an earlier count)", async () => {
    await setDaily(clock - 60_000);
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Docs" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/docs" });
    const group = [{ field: "group", values: [g?.id as string] }];
    const get = asker();
    // Last 30 days by week: the running week (23 November) counted at 20.
    const week = () =>
      get.steps(stepAsk("week", ["2026-11-23"], group, "2026-10-26", "2026-11-25"));
    stepRows = [["202648", 20]];
    expect(await week()).toMatchObject({ visitors: { "2026-11-23": 20 } });
    // 30 minutes later a today job has read 23 and 24 November again: asked anew (25).
    clock += 30 * 60_000;
    await setToday(clock - 1000);
    stepRows = [["202648", 25]];
    const again = await week();
    expect(again).toMatchObject({ visitors: { "2026-11-23": 25 }, saved: false });
    expect(again).not.toHaveProperty("countedAt");
  });

  it("never takes a page group's long range counted on the day before as today's", async () => {
    // 23:00 on 24 November in New York: GA4 counts the group's last 90 days.
    clock = Date.parse("2026-11-25T04:00:00Z");
    await setDaily(clock - 60_000);
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Docs" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/docs" });
    const group = [{ field: "group", values: [g?.id as string] }];
    const get = asker();
    expect(await get(ask(group, "2026-08-27", "2026-11-25"))).toMatchObject({ saved: false });
    // An hour later it is 25 November: the last 90 days are a new range,
    // asked anew, never the answer that ends on 24 November.
    clock += 60 * 60_000;
    await setToday(clock - 1000);
    users = 1300;
    expect(await get(ask(group, "2026-08-28", "2026-11-26"))).toEqual({
      visitors: 1300,
      visits: 2345,
      saved: false,
    });
    expect(calls).toHaveLength(2);
  });

  it("sends the filters as GA4's dimension filter, and totalUsers for events", async () => {
    await setDaily(clock);
    const get = asker();
    await get(
      ask([
        { field: "country", values: ["US", "IN"] },
        { field: "device", op: "is", values: ["mobile"], not: true },
        { field: "page", op: "starts_with", values: ["/blog"] },
      ]),
    );
    const filter = calls[0]?.dimensionFilter as { andGroup: { expressions: unknown[] } };
    expect(filter.andGroup.expressions.slice(0, 2)).toEqual([
      {
        filter: {
          fieldName: "countryId",
          inListFilter: { values: ["US", "IN"], caseSensitive: true },
        },
      },
      {
        notExpression: {
          filter: {
            fieldName: "deviceCategory",
            inListFilter: { values: ["mobile"], caseSensitive: true },
          },
        },
      },
    ]);
    // The page: its path, ending in /index.html or not (page keys drop both);
    // keys are lowercased (the connector's rule), so any case matches.
    const page = JSON.stringify(filter.andGroup.expressions[2]);
    expect(page).toContain('"fieldName":"pagePath"');
    expect(page).toContain('"caseSensitive":false');
    expect(page).toContain("index");
    expect(page).toContain(`/+${spellings("blog", true)}`);
    calls = [];
    await get(ask([{ field: "event", values: ["signup"] }]));
    expect(calls[0]?.metrics).toEqual([{ name: "totalUsers" }, { name: "sessions" }]);
    // Automatic events are never events.
    expect(JSON.stringify(calls[0]?.dimensionFilter)).toContain("page_view");
  });

  it("asks channels as GA4's channel groups, and page groups as their pages and rules", async () => {
    const q = async (filters: RangeFilter[]) => {
      const out = await rangeQuestion(db, { projectId, connector, filters });
      if (typeof out === "string") throw new Error(out);
      return out;
    };
    const paid = await q([{ field: "channel", values: ["Paid"] }]);
    expect(JSON.stringify(paid.filter)).toContain('"Paid Search"');
    expect(JSON.stringify(paid.filter)).toContain('"Display"');
    // Referral keeps the range (GA4's empty value is stored apart from it).
    expect(
      await rangeQuestion(db, {
        projectId,
        connector,
        filters: [{ field: "channel", values: ["Referral"] }],
      }),
    ).toEqual(expect.stringContaining("Referral"));
    // A page group with listed pages and a path rule.
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Setup" }).returning();
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: g?.id as string, pageKey: "/docs/setup", source: "manual" });
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/setup" });
    const setup = await q([{ field: "group", values: ["Setup"] }]);
    // A group without exclude rules is asked the same way whatever rules other
    // groups have, so kept answers stay good. (The key changed once, when path
    // keys became pages on the site's main hostnames: the question asks hostName;
    // again when patterns took every spelling of a path, such as /caf%c3%a9;
    // again when ASCII letters and digits stopped being asked encoded too; and
    // again when page filters asked for page_view events only.)
    expect(setup.key).toBe("9b9e00e06364b315b8b6b0e780e4f23131c44adb");
    const text = JSON.stringify(setup.filter);
    expect(text).toContain('"fieldName":"hostName"');
    expect(text).toContain(`${spellings("docs", true)}/+${spellings("setup", true)}`);
    expect(text).toContain(pageKeyPattern("starts_with", "/setup", true));
    // The key changes when the group's pages change, so a kept answer never outlives them.
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: g?.id as string, pageKey: "/docs/install", source: "manual" });
    expect((await q([{ field: "group", values: ["Setup"] }])).key).not.toBe(setup.key);
    // By ID or by name: the same question.
    const byName = await q([{ field: "group", values: ["Setup"] }]);
    expect((await q([{ field: "group", values: [g?.id as string] }])).key).toBe(byName.key);
    // A group named like Setup's ID (made before names were checked) never
    // takes the ID's place: the ID is Setup's, whichever group is read first.
    const [twin] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: g?.id as string })
      .returning();
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: twin?.id as string, pageKey: "/twin", source: "manual" });
    expect((await q([{ field: "group", values: [g?.id as string] }])).key).toBe(byName.key);
    expect(
      JSON.stringify((await q([{ field: "group", values: [twin?.id as string] }])).filter),
    ).toContain(spellings("twin", true));
    await db.delete(schema.pageGroups).where(eq(schema.pageGroups.id, twin?.id as string));
    // Exclude rules: the group's pages and include rules, and not the excluded pages.
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "exclude_contains", value: "install" });
    const out = await q([{ field: "group", values: ["Setup"] }]);
    expect(out.key).not.toBe(byName.key);
    const and = (out.filter as { andGroup?: { expressions: Record<string, unknown>[] } }).andGroup;
    // The group's pages, less the excluded ones, and page views only.
    expect(and?.expressions).toHaveLength(3);
    expect(and?.expressions[2]).toEqual(PAGE_VIEWS);
    expect(JSON.stringify(and?.expressions[0])).toContain(
      pageKeyPattern("starts_with", "/setup", true) as string,
    );
    expect(and?.expressions[1]).toHaveProperty("notExpression");
    expect(JSON.stringify(and?.expressions[1])).toContain(spellings("install", true));
    // An exclude_exact page is stored in each of its forms (addRule, in
    // @pragnatics/stats): GA4 is asked to leave out each.
    await db.insert(schema.pageGroupRules).values(
      ["/café", "/caf%c3%a9"].map((value) => ({
        groupId: g?.id as string,
        kind: "exclude_exact" as const,
        value,
      })),
    );
    const cafe = JSON.stringify((await q([{ field: "group", values: ["Setup"] }])).filter);
    // Each spelling GA4 may give: é itself, or encoded (any case of hex,
    // and the capital's, as the rules lowercase paths).
    expect(cafe).toContain("(?:é|%C3%A9|%C3%89)");
    // Another exclude_exact rule (its own `page`) storing the same
    // spellings: GA4 is asked to leave each out once, as before.
    await db.insert(schema.pageGroupRules).values(
      ["/café", "/caf%c3%a9"].map((value) => ({
        groupId: g?.id as string,
        kind: "exclude_exact" as const,
        value,
        page: "/caf%c3%a9",
      })),
    );
    const shared = await q([{ field: "group", values: ["Setup"] }]);
    expect(JSON.stringify(shared.filter)).toBe(cafe);
    await db
      .delete(schema.pageGroupRules)
      .where(sql`group_id = ${g?.id as string} and kind = 'exclude_exact'`);
    // With another group without excludes: either group.
    const [h] = await db.insert(schema.pageGroups).values({ projectId, name: "Docs" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: h?.id as string, kind: "starts_with", value: "/docs" });
    const either = await q([{ field: "group", values: ["Setup", h?.id as string] }]);
    const or = (either.filter as Expr).andGroup?.expressions[0]?.orGroup;
    expect(or?.expressions).toHaveLength(2);
    expect(JSON.stringify(or?.expressions[1])).toContain("notExpression");
    // Too many excluded pages for one question (GA4_REGEX_MAX_TOTAL_CHARS): the range stays.
    await db.insert(schema.pageGroupRules).values(
      Array.from({ length: 5000 }, (_, i) => ({
        groupId: g?.id as string,
        kind: "exclude_exact" as const,
        value: `/docs/a-long-page-name-to-leave-out-${i}`,
      })),
    );
    expect(
      await rangeQuestion(db, {
        projectId,
        connector,
        filters: [{ field: "group", values: ["Setup"] }],
      }),
    ).toEqual(expect.stringContaining("the page filter is too long to send to GA4"));
    await db.delete(schema.pageGroups).where(eq(schema.pageGroups.id, h?.id as string));
    await db
      .delete(schema.pageGroupRules)
      .where(sql`group_id = ${g?.id as string} and kind like 'exclude_%'`);
    // A group with no pages matches no one: 0, without asking GA4.
    expect(await asker()(ask([{ field: "group", values: ["Nothing"] }]))).toEqual({
      visitors: 0,
      visits: 0,
      saved: false,
    });
    expect(calls).toHaveLength(0);
    // A field GA4 is not asked with keeps the range.
    expect(await asker()(ask([{ field: "screen", values: ["1920x1080"] }]))).toMatchObject({
      reason: expect.stringContaining("screen"),
    });
  });

  it("keeps the range for page filters when page keys keep query parameters", async () => {
    await setDaily(clock);
    // With a query allowlist, raw days store /product?id=1 apart from
    // /product; GA4's page path has no query string, so it cannot tell them
    // apart: never 0, never the whole path's visitors.
    const kept = { ...connector, queryAllowlist: ["id"] };
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Shop" }).returning();
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: g?.id as string, pageKey: "/product?id=1", source: "manual" });
    await db.insert(schema.pageGroups).values({ projectId, name: "Empty" });
    const get = asker();
    for (const filter of [
      { field: "page", values: ["/product?id=1"] },
      { field: "page", values: ["/product"] },
      { field: "page", op: "contains", values: ["id=1"] },
      { field: "entry_page", values: ["/product?id=1"] },
      { field: "group", values: ["Shop"] },
    ] as RangeFilter[])
      expect(await get({ ...ask([filter]), connector: kept }), JSON.stringify(filter)).toEqual({
        reason: expect.stringContaining("query allowlist"),
      });
    // A group without pages takes no page either way: 0.
    expect(await get({ ...ask([{ field: "group", values: ["Empty"] }]), connector: kept })).toEqual(
      { visitors: 0, visits: 0, saved: false },
    );
    expect(calls).toHaveLength(0);
    // Without an allowlist no page key has a query string: 0, not asked.
    expect(await get(ask([{ field: "page", values: ["/product?id=1"] }]))).toEqual({
      visitors: 0,
      visits: 0,
      saved: false,
    });
    expect(calls).toHaveLength(0);
  });

  it("counts the time limit from the read: database waits included, kept writes not awaited", async () => {
    await setDaily(clock);
    const other = createDb(url as string, { max: 1 });
    const locks: (() => void)[] = [];
    // Holds a table lock until released.
    const hold = (mode: string) => {
      let release = () => {};
      const released = new Promise<void>((r) => {
        release = r;
      });
      locks.push(() => release());
      let locked = () => {};
      const ready = new Promise<void>((r) => {
        locked = r;
      });
      const done = other.db.transaction(async (tx) => {
        await tx.execute(sql.raw(`lock table totals_range_visitors in ${mode} mode`));
        locked();
        await released;
      });
      return ready.then(() => ({ release, done }));
    };
    try {
      // Reading kept answers waits on the lock: the answer is late, on time.
      let lock = await hold("access exclusive");
      let started = Date.now();
      expect(await asker(300)(ask())).toEqual({
        reason: "GA4 did not answer within 0.3 seconds",
      });
      expect(Date.now() - started).toBeLessThan(1500);
      expect(calls).toHaveLength(0);
      lock.release();
      await lock.done;
      // GA4 answers, but keeping the answer waits on the lock: the answer
      // comes on time, and the write finishes once the lock goes.
      lock = await hold("exclusive");
      started = Date.now();
      expect(await asker(1000)(ask())).toEqual({ visitors: 1234, visits: 2345, saved: false });
      expect(Date.now() - started).toBeLessThan(2500);
      expect(calls).toHaveLength(1);
      // Answered while the write still waits.
      expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(0);
      lock.release();
      await lock.done;
      await vi.waitFor(async () =>
        expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(1),
      );
    } finally {
      for (const release of locks) release();
      await other.close();
    }
  });

  it("keeps GA4's answer that comes after the read gave up: the next read is exact", async () => {
    await setDaily(clock - 60_000);
    delay = 600;
    const get = asker(300, 3000);
    expect(await get(ask())).toEqual({ reason: "GA4 did not answer within 0.3 seconds" });
    await get.settle();
    expect(await get(ask())).toEqual({ visitors: 1234, visits: 2345, saved: true });
    expect(calls).toHaveLength(1);
  });

  it("never gives an answer kept before the latest daily job as exact when a new ask is late or paused", async () => {
    await setDaily(clock - 60_000);
    expect(await asker()(ask())).toEqual({ visitors: 1234, visits: 2345, saved: false });
    // The next daily job: the kept answer is no longer fresh (GA4 now says
    // 1,300), and GA4 is late: the range, not the old 1,234.
    clock += 3_600_000;
    await setDaily(clock - 1000);
    users = 1300;
    delay = 600;
    const get = asker(300, 3000);
    expect(await get(ask())).toEqual({ reason: "GA4 did not answer within 0.3 seconds" });
    // The ask went on and kept GA4's new number: the next read has it.
    await get.settle();
    expect(await get(ask())).toEqual({ visitors: 1300, visits: 2345, saved: true });
    expect(calls).toHaveLength(2);
    // Paused asks (a quota answer): the range too.
    clock += 3_600_000;
    await setDaily(clock - 1000);
    reply = () => ({
      status: 429,
      body: { error: { code: 429, message: "Exhausted", status: "RESOURCE_EXHAUSTED" } },
    });
    const paused = asker();
    expect(await paused(ask())).toMatchObject({ reason: expect.stringContaining("wait") });
    expect(await paused(ask())).toMatchObject({ reason: expect.stringContaining("wait") });
    expect(calls).toHaveLength(3);
    // Chart steps: kept steps that are no longer fresh are not used either.
    reply = null;
    stepRows = [
      ["202610", 10],
      ["202611", 20],
    ];
    const months = ["2026-10-01", "2026-11-01"];
    expect(await asker().steps(stepAsk("month", months))).toMatchObject({
      visitors: { "2026-10-01": 10, "2026-11-01": 20 },
      saved: false,
    });
    clock += 3_600_000;
    await setDaily(clock - 1000);
    reply = () => "hang";
    const late = asker(300);
    // October is settled (kept for good): it stays exact; November keeps its range.
    expect(await late.steps(stepAsk("month", months))).toEqual({
      visitors: { "2026-10-01": 10 },
      visits: { "2026-10-01": expect.any(Number) },
      saved: false,
      missing: "GA4 did not answer within 0.3 seconds",
    });
    await late.settle();
  });

  it("keeps the range when GA4 does not answer in time", async () => {
    reply = () => "hang";
    const started = Date.now();
    const get = asker(300);
    const answer = await get(ask());
    expect(answer).toEqual({ reason: "GA4 did not answer within 0.3 seconds" });
    expect(Date.now() - started).toBeLessThan(3000);
    await get.settle();
    expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(0);
  });

  it("pauses live asks after a quota answer or a refused key, and when half the tokens are used", async () => {
    const get = asker();
    reply = () => ({
      status: 429,
      body: {
        error: { code: 429, message: "Exhausted property tokens", status: "RESOURCE_EXHAUSTED" },
      },
    });
    expect(await get(ask())).toMatchObject({ reason: expect.stringContaining("wait") });
    reply = null;
    // Paused: no call until the next hour.
    expect(await get(ask())).toMatchObject({ reason: expect.stringContaining("wait") });
    expect(calls).toHaveLength(1);

    const other = asker();
    reply = () => ({ status: 403, body: { error: { code: 403, message: "PERMISSION_DENIED" } } });
    expect(await other(ask())).toEqual({ reason: "GA4 refused the connector's key" });
    reply = null;
    expect(await other(ask())).toEqual({ reason: "GA4 refused the connector's key" });
    expect(calls).toHaveLength(2);

    // Half or less of the day's tokens left: this answer is used, then no more live asks.
    const third = asker();
    remaining = 90_000;
    expect(await third(ask([], "2026-11-02", "2026-11-12"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: false,
    });
    expect(await third(ask([], "2026-11-03", "2026-11-12"))).toMatchObject({
      reason: expect.stringContaining("half or less"),
    });
    expect(calls).toHaveLength(3);
  });

  it("shares one ask for identical questions and sends asks one at a time per property", async () => {
    await setDaily(clock);
    const get = asker();
    const same = await Promise.all([get(ask()), get(ask()), get(ask()), get(ask())]);
    expect(same).toEqual(Array(4).fill({ visitors: 1234, visits: 2345, saved: false }));
    expect(calls).toHaveLength(1);
    // Four different ranges at once; the first answer says 45% of the day's
    // tokens are left: the others are never sent.
    calls = [];
    remaining = 90_000;
    const other = asker();
    const answers = await Promise.all(
      ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"].map((start) =>
        other(ask([], start, "2026-11-12")),
      ),
    );
    expect(calls).toHaveLength(1);
    // Whichever ask reached GA4 first (the order the database answers in).
    const sent = answers.filter((a) => "visitors" in a);
    expect(sent).toEqual([{ visitors: 1234, visits: 2345, saved: false }]);
    for (const a of answers.filter((x) => !("visitors" in x)))
      expect(a).toMatchObject({ reason: expect.stringContaining("half or less") });
  });

  it("keeps the property's asks in line when a waiting ask gives up", async () => {
    await setDaily(clock);
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Setup" }).returning();
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: g?.id as string, pageKey: "/docs/setup", source: "manual" });
    const other = createDb(url as string, { max: 1 });
    let release = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    let locked = () => {};
    const ready = new Promise<void>((r) => {
      locked = r;
    });
    const held = other.db.transaction(async (tx) => {
      await tx.execute(sql.raw("lock table page_groups in access exclusive mode"));
      locked();
      await released;
    });
    try {
      await ready;
      const get = asker(1500);
      // A: asked first, but reading its page group waits on the lock.
      const a = get(ask([{ field: "group", values: ["Setup"] }]));
      await new Promise((r) => setTimeout(r, 300));
      // B: asked later, reaches GA4 first and gets no answer.
      reply = () => "hang";
      const b = get(ask([], "2026-11-02", "2026-11-12"));
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      // A goes in line behind B, and gives up first (its time started first).
      release();
      await held;
      expect(await a).toEqual({ reason: "GA4 did not answer within 1.5 seconds" });
      // C, asked now, must still wait for B: only B has reached GA4.
      const c = get(ask([], "2026-11-03", "2026-11-12"));
      await new Promise((r) => setTimeout(r, 100));
      expect(calls).toHaveLength(1);
      await Promise.all([b, c]);
      // The asks go on after the reads gave up: each in turn, once B's ends.
      reply = null;
      await get.settle();
      expect(calls.length).toBeGreaterThan(1);
    } finally {
      release();
      await other.close();
    }
  });

  it("asks again with a new client once a low budget's pause is over", async () => {
    await setDaily(clock);
    const get = asker();
    // 7.5% of the day's tokens left: the client itself stops too (10% floor).
    remaining = 15_000;
    expect(await get(ask([], "2026-11-02", "2026-11-12"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: false,
    });
    expect(await get(ask([], "2026-11-03", "2026-11-12"))).toMatchObject({
      reason: expect.stringContaining("half or less"),
    });
    // After the reset (Pacific midnight), GA4 is asked again.
    clock = Date.parse("2026-11-25T08:01:00Z");
    remaining = 150_000;
    expect(await get(ask([], "2026-11-04", "2026-11-12"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: false,
    });
    expect(calls).toHaveLength(2);
  });

  it("asks again for an answer kept before visits were asked, only when its visits are needed", async () => {
    await setDaily(clock - 60_000);
    const two: RangeFilter[] = [{ field: "page", values: ["/a", "/b"] }];
    const q = await rangeQuestion(db, { projectId, connector, filters: two });
    if (typeof q === "string") throw new Error(q);
    const old = (question: string, start: string, lastDay: string) =>
      db.insert(schema.totalsRangeVisitors).values({
        connectorId: connector.id,
        start,
        lastDay,
        question,
        visitors: 77,
        settled: true,
      });
    // The whole site: its visits are exact from the stored days, so the kept
    // visitors answer, without visits, and nothing is asked.
    await old("site", "2026-10-01", "2026-10-14");
    const get = asker();
    expect(await get(ask([], "2026-10-01", "2026-10-15"))).toEqual({ visitors: 77, saved: true });
    expect(await get({ ...ask([], "2026-10-01", "2026-10-15"), visits: true })).toEqual({
      visitors: 77,
      saved: true,
    });
    expect(calls).toHaveLength(0);
    // Two pages: the kept visitors answer when visits are not needed...
    await old(q.key, "2026-10-01", "2026-10-14");
    expect(await get({ ...ask(two, "2026-10-01", "2026-10-15"), visits: false })).toEqual({
      visitors: 77,
      saved: true,
    });
    expect(calls).toHaveLength(0);
    // ...and are asked again when they are (left out: needed).
    expect(await get(ask(two, "2026-10-01", "2026-10-15"))).toEqual({
      visitors: 1234,
      visits: 2345,
      saved: false,
    });
    expect(calls).toHaveLength(1);
    const [row] = await db
      .select()
      .from(schema.totalsRangeVisitors)
      .where(eq(schema.totalsRangeVisitors.question, q.key));
    expect(row).toMatchObject({ visitors: 1234, visits: 2345, settled: true });
    expect(await get(ask(two, "2026-10-01", "2026-10-15"))).toMatchObject({ saved: true });
    expect(calls).toHaveLength(1);
    // Chart steps the same way: a site step kept without visits is not asked again.
    await old("site", "2026-10-01", "2026-10-31");
    expect(
      await get.steps({
        ...ask([], "2026-10-01", "2026-11-01"),
        step: "month",
        steps: ["2026-10-01"],
        visits: true,
      }),
    ).toEqual({ visitors: { "2026-10-01": 77 }, visits: {}, saved: true });
    await old(q.key, "2026-10-01", "2026-10-31");
    const month = {
      ...ask(two, "2026-10-01", "2026-11-01"),
      step: "month" as const,
      steps: ["2026-10-01"],
    };
    expect(await get.steps({ ...month, visits: false })).toEqual({
      visitors: { "2026-10-01": 77 },
      visits: {},
      saved: true,
    });
    expect(calls).toHaveLength(1);
    stepRows = [["202610", 5, 9]];
    expect(await get.steps(month)).toEqual({
      visitors: { "2026-10-01": 5 },
      visits: { "2026-10-01": 9 },
      saved: false,
    });
    expect(calls).toHaveLength(2);
  });

  it("fails only the one question GA4 does not accept (HTTP 400): no pause, the key is fine", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    reply = () => ({
      status: 400,
      body: {
        error: {
          code: 400,
          message: "Request contains an invalid argument.",
          status: "INVALID_ARGUMENT",
        },
      },
    });
    const answer = await get(ask([{ field: "page", values: ["/a"] }]));
    expect(answer).toEqual({
      reason:
        "GA4 did not accept this question (HTTP 400); the key works, and other questions are still asked",
    });
    expect(JSON.stringify(answer)).not.toMatch(/refused|key was not accepted/);
    expect(calls).toHaveLength(1);
    // Nothing paused: the next question is asked at once, with the same key.
    reply = null;
    expect(await get(ask())).toEqual({ visitors: 1234, visits: 2345, saved: false });
    expect(calls).toHaveLength(2);
    // Chart steps the same way.
    reply = () => ({ status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT" } } });
    expect(await get.steps(stepAsk("month", ["2026-10-01"]))).toEqual({
      reason: expect.stringContaining("GA4 did not accept this question (HTTP 400"),
    });
    reply = null;
    stepRows = [["202610", 5]];
    expect(await get.steps(stepAsk("month", ["2026-10-01"]))).toMatchObject({
      visitors: { "2026-10-01": 5 },
    });
    expect(calls).toHaveLength(4);
  });

  it("asks page and page group filters for page views only, as raw days count", async () => {
    await setDaily(clock - 60_000);
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Blog" }).returning();
    await db
      .insert(schema.pageGroupPages)
      .values({ groupId: g?.id as string, pageKey: "/blog/a", source: "manual" });
    const question = async (filters: RangeFilter[]) => {
      const q = await rangeQuestion(db, { projectId, connector, filters });
      if (typeof q === "string") throw new Error(q);
      return q;
    };
    const pageViews = (filter: unknown) =>
      ((filter as Expr | null)?.andGroup?.expressions ?? []).filter(
        (e) => JSON.stringify(e) === JSON.stringify(PAGE_VIEWS),
      ).length;
    expect(PAGE_VIEWS).toEqual({
      filter: {
        fieldName: "eventName",
        stringFilter: { matchType: "EXACT", value: "page_view", caseSensitive: true },
      },
    });
    const host = { hostName: "site.com" };
    for (const filters of [
      [{ field: "page", values: ["/blog/a"] }],
      [{ field: "page", op: "starts_with", values: ["/blog"] }],
      [{ field: "page", values: ["/blog/a"], not: true }],
      [{ field: "group", values: ["Blog"] }],
      [
        { field: "group", values: ["Blog"] },
        { field: "country", values: ["US"] },
      ],
    ] as RangeFilter[][]) {
      const q = await question(filters);
      const what = JSON.stringify(filters);
      // In the same question: one andGroup with the other filters.
      expect(pageViews(q.filter), what).toBe(1);
      expect(q.metric).toBe("activeUsers");
      const row = { ...host, countryId: "US" };
      const page = filters[0]?.not ? "/other" : "/blog/a";
      // A page view of a matching page counts; a scroll or a custom event on it does not.
      expect(meets(q.filter, { ...row, pagePath: page, eventName: "page_view" }), what).toBe(true);
      for (const eventName of ["scroll", "user_engagement", "signup"])
        expect(meets(q.filter, { ...row, pagePath: page, eventName }), what).toBe(false);
    }
    // A group with no pages: still 0 without asking.
    expect((await question([{ field: "group", values: ["Nothing"] }])).never).toBe(true);
    // Entry pages (a session dimension), other filters and the whole site: as before.
    for (const filters of [
      [{ field: "entry_page", values: ["/blog/a"] }],
      [{ field: "country", values: ["US"] }],
      [{ field: "event", values: ["signup"] }],
    ] as RangeFilter[][]) {
      const q = await question(filters);
      expect(JSON.stringify(q.filter), JSON.stringify(filters)).not.toContain(
        JSON.stringify(PAGE_VIEWS),
      );
    }
    expect(await question([])).toEqual({
      metric: "activeUsers",
      filter: null,
      key: "site",
      never: false,
    });
    // Sent that way: the live ask's dimensionFilter has the condition.
    await asker()(ask([{ field: "group", values: ["Blog"] }]));
    expect(pageViews(calls[0]?.dimensionFilter)).toBe(1);
    calls = [];
    await asker()(ask([{ field: "entry_page", values: ["/blog/a"] }]));
    expect(JSON.stringify(calls[0]?.dimensionFilter)).not.toContain("page_view");
    calls = [];
    await asker()(ask());
    expect(calls[0]?.dimensionFilter).toBeUndefined();
    // Chart steps send the same filter.
    calls = [];
    await asker().steps(stepAsk("month", ["2026-10-01"], [{ field: "page", values: ["/blog/a"] }]));
    expect(pageViews(calls[0]?.dimensionFilter)).toBe(1);
    // A page with an event filter can't be one GA4 question: the range stays.
    expect(
      await rangeQuestion(db, {
        projectId,
        connector,
        filters: [
          { field: "page", values: ["/blog/a"] },
          { field: "event", values: ["signup"] },
        ],
      }),
    ).toEqual(expect.stringContaining("page and event filters together"));
  });

  it("asks nothing while the sync waits for GA4, and nothing for other connectors", async () => {
    await db.insert(schema.syncState).values({
      connectorId: connector.id,
      stream: "properties",
      cursor: new Date(clock + 3_600_000),
    });
    expect(await asker()(ask())).toMatchObject({ reason: expect.stringContaining("wait") });
    expect(await asker()({ ...ask(), connector: { ...connector, type: "umami" } })).toMatchObject({
      quiet: true,
    });
    expect(calls).toHaveLength(0);
    // A stored answer is still used.
    await db.insert(schema.totalsRangeVisitors).values({
      connectorId: connector.id,
      start: "2026-10-01",
      lastDay: "2026-10-14",
      question: "site",
      visitors: 77,
      visits: 88,
      settled: true,
    });
    expect(await asker()(ask([], "2026-10-01", "2026-10-15"))).toEqual({
      visitors: 77,
      visits: 88,
      saved: true,
    });
    expect(
      await db
        .select()
        .from(schema.totalsRangeVisitors)
        .where(eq(schema.totalsRangeVisitors.visitors, 77)),
    ).toHaveLength(1);
  });
  const stepAsk = (
    step: StepVisitorsAsk["step"],
    steps: string[],
    filters: RangeFilter[] = [],
    start = "2026-10-01",
    end = "2026-11-25",
  ): StepVisitorsAsk => ({ ...ask(filters, start, end), step, steps });
  const WEEKS = Array.from({ length: 9 }, (_, i) =>
    new Date(Date.parse("2026-09-28T00:00:00Z") + i * 7 * 86_400_000).toISOString().slice(0, 10),
  );

  it("asks GA4 once for every chart step, with the time dimension, and keeps each step", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    const two = [{ field: "country", values: ["US", "IN"] }];
    // GA4 leaves out weeks with no users (202643: 2026-10-19).
    stepRows = [
      ["202640", 10],
      ["202641", 20],
      ["202642", 30],
      ["202644", 40],
      ["202645", 50],
      ["202646", 60],
      ["202647", 70],
      ["202648", 80],
    ];
    const answer = await get.steps(stepAsk("week", WEEKS, two));
    expect(answer).toEqual({
      visitors: {
        "2026-09-28": 10,
        "2026-10-05": 20,
        "2026-10-12": 30,
        "2026-10-19": 0,
        "2026-10-26": 40,
        "2026-11-02": 50,
        "2026-11-09": 60,
        "2026-11-16": 70,
        "2026-11-23": 80,
      },
      // GA4's sessions of each week, asked in the same report.
      visits: {
        "2026-09-28": 20,
        "2026-10-05": 40,
        "2026-10-12": 60,
        "2026-10-19": 0,
        "2026-10-26": 80,
        "2026-11-02": 100,
        "2026-11-09": 120,
        "2026-11-16": 140,
        "2026-11-23": 160,
      },
      saved: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      dateRanges: [{ startDate: "2026-10-01", endDate: "2026-11-24" }],
      dimensions: [{ name: "isoYearIsoWeek" }],
      metrics: [{ name: "activeUsers" }, { name: "sessions" }],
      dimensionFilter: {
        filter: {
          fieldName: "countryId",
          inListFilter: { values: ["US", "IN"], caseSensitive: true },
        },
      },
    });
    // Each step is kept as the answer for its days: the edge weeks cut to the range.
    const rows = await db
      .select()
      .from(schema.totalsRangeVisitors)
      .orderBy(schema.totalsRangeVisitors.start);
    expect(rows).toHaveLength(9);
    expect(rows[0]).toMatchObject({
      start: "2026-10-01",
      lastDay: "2026-10-04",
      visitors: 10,
      visits: 20,
      settled: true,
    });
    expect(rows[3]).toMatchObject({ start: "2026-10-19", lastDay: "2026-10-25", visitors: 0 });
    expect(rows[8]).toMatchObject({ start: "2026-11-23", lastDay: "2026-11-24", settled: false });
    // A range ask for one step's days reads the same kept row.
    expect(await asker()(ask(two, "2026-10-01", "2026-10-05"))).toEqual({
      visitors: 10,
      visits: 20,
      saved: true,
    });
    // Read again (also from another process): kept, no call.
    expect(await asker().steps(stepAsk("week", WEEKS, two))).toMatchObject({ saved: true });
    expect(calls).toHaveLength(1);
  });

  it("asks only from the first to the last step without a fresh kept answer", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    stepRows = [
      ["202610", 5],
      ["202611", 6],
    ];
    // Months: October is settled and kept; November may still change.
    await db.insert(schema.totalsRangeVisitors).values({
      connectorId: connector.id,
      start: "2026-10-01",
      lastDay: "2026-10-31",
      question: "site",
      visitors: 999,
      visits: 1999,
      settled: true,
    });
    const answer = await get.steps(stepAsk("month", ["2026-10-01", "2026-11-01"]));
    expect(answer).toEqual({
      visitors: { "2026-10-01": 999, "2026-11-01": 6 },
      visits: { "2026-10-01": 1999, "2026-11-01": 12 },
      saved: false,
    });
    expect(calls[0]).toMatchObject({
      dateRanges: [{ startDate: "2026-11-01", endDate: "2026-11-24" }],
      dimensions: [{ name: "yearMonth" }],
    });
    expect(calls[0]?.dimensionFilter).toBeUndefined();
    // Days: GA4's date comes back as a day.
    stepRows = [["20261102", 3]];
    expect(
      await get.steps(stepAsk("day", ["2026-11-02", "2026-11-03"], [], "2026-11-02", "2026-11-04")),
    ).toEqual({
      visitors: { "2026-11-02": 3, "2026-11-03": 0 },
      visits: { "2026-11-02": 6, "2026-11-03": 0 },
      saved: false,
    });
    expect(calls[1]).toMatchObject({ dimensions: [{ name: "date" }] });
  });

  it("never asks GA4's ISO weeks for weeks that start on Sunday or Saturday", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    const sundays = WEEKS.map((w) => new Date(Date.parse(`${w}T00:00:00Z`) - 86_400_000)).map((d) =>
      d.toISOString().slice(0, 10),
    );
    expect(await get.steps(stepAsk("week", sundays))).toEqual({ reason: NOT_ISO_WEEKS });
    expect(calls).toHaveLength(0);
    expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(0);
  });

  it("never zero-fills, keeps or gives a report GA4 says left data out", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    const kept = async () => (await db.select().from(schema.totalsRangeVisitors)).length;
    stepRows = [["202640", 10]];
    const cases: [Record<string, unknown> | null, number, string][] = [
      [{ samplingMetadatas: [{ samplesReadCount: "10", samplingSpaceSize: "99" }] }, 0, "sampled"],
      [{ dataLossFromOtherRow: true }, 0, '"(other)"'],
      [
        {
          dataTruncationReasons: [
            {
              dataTruncationType: "DATA_TRUNCATION_TYPE_PROPERTY",
              dataTruncationMessage: "Data before the retention date is not served.",
            },
          ],
        },
        0,
        "GA4 truncated the data (Data before the retention date is not served.)",
      ],
      // Google documents no emptyReason values: any one is data GA4 did not give.
      [{ emptyReason: "quota of rows reached" }, 0, "GA4 gave no rows (quota of rows reached)"],
      [null, 5, "GA4 gave 1 of 6 rows"],
    ];
    for (const [meta, more, reason] of cases) {
      metadata = meta;
      moreRows = more;
      // Steps: no zeros for the weeks without a row, nothing kept.
      const steps = await get.steps(stepAsk("week", WEEKS));
      expect(steps).toEqual({ reason: expect.stringContaining(reason) });
      expect(await kept()).toBe(0);
    }
    // The headline range ask: the same, also when GA4 gives a row.
    for (const [meta, , reason] of cases.slice(0, 4)) {
      metadata = meta;
      moreRows = 0;
      expect(await get(ask())).toEqual({ reason: expect.stringContaining(reason) });
      expect(await kept()).toBe(0);
    }
    // Asked again on the next read (nothing kept); a whole report is kept.
    const asked = calls.length;
    metadata = {
      subjectToThresholding: false,
      samplingMetadatas: [],
      dataTruncationReasons: [],
      emptyReason: "",
    };
    expect(await get(ask())).toEqual({ visitors: 1234, visits: 2345, saved: false });
    expect(calls.length).toBe(asked + 1);
    expect(await kept()).toBe(1);
  });

  it("reads an ordinary empty report (nothing matched) as 0 and keeps it", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    totalRow = false;
    metadata = { emptyReason: "" };
    expect(await get(ask([{ field: "country", values: ["IN"] }]))).toEqual({
      visitors: 0,
      visits: 0,
      saved: false,
    });
    stepRows = [];
    const steps = await get.steps(stepAsk("week", WEEKS, [{ field: "country", values: ["IN"] }]));
    expect(steps).toEqual({
      visitors: Object.fromEntries(WEEKS.map((w) => [w, 0])),
      visits: Object.fromEntries(WEEKS.map((w) => [w, 0])),
      saved: false,
    });
    expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(1 + WEEKS.length);
  });

  it("keeps GA4's numbers under thresholding, but never zero-fills a step it may have withheld", async () => {
    await setDaily(clock - 60_000);
    const get = asker();
    metadata = { subjectToThresholding: true };
    // The headline total with a row: exact, kept.
    expect(await get(ask())).toEqual({ visitors: 1234, visits: 2345, saved: false });
    expect(await get(ask())).toEqual({ visitors: 1234, visits: 2345, saved: true });
    // No row at all: the one row may have been withheld, so not 0.
    totalRow = false;
    expect(await get(ask([], "2026-11-02", "2026-11-12"))).toEqual({
      reason: "GA4 may have withheld small numbers (thresholding)",
    });
    // Chart steps: the weeks with a row are exact and kept; the others keep
    // their range, with the reason, and are not kept.
    stepRows = [
      ["202640", 10],
      ["202642", 7],
    ];
    const steps = await get.steps(stepAsk("week", WEEKS));
    expect(steps).toEqual({
      visitors: { "2026-09-28": 10, "2026-10-12": 7 },
      visits: { "2026-09-28": 20, "2026-10-12": 14 },
      saved: false,
      missing: "GA4 may have withheld small numbers (thresholding)",
    });
    const rows = await db
      .select()
      .from(schema.totalsRangeVisitors)
      .orderBy(schema.totalsRangeVisitors.start);
    expect(rows.map((r) => [r.start, r.lastDay, r.visitors])).toEqual([
      ["2026-10-01", "2026-10-04", 10],
      ["2026-10-12", "2026-10-18", 7],
      ["2026-10-26", "2026-11-24", 1234],
    ]);
    // Read again: the kept weeks come from the table; only the others are asked.
    const before = calls.length;
    stepRows = [];
    metadata = null;
    const again = await get.steps(stepAsk("week", WEEKS));
    expect(calls.length).toBe(before + 1);
    expect(calls.at(-1)?.dateRanges).toEqual([{ startDate: "2026-10-05", endDate: "2026-11-24" }]);
    expect(again).toMatchObject({
      visitors: { "2026-09-28": 10, "2026-10-05": 0, "2026-10-12": 0, "2026-11-23": 0 },
    });
    expect(again).not.toHaveProperty("missing");
  });

  it("asks ahead without keeping an incomplete answer", async () => {
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const ahead = () =>
      askRangeVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
      });
    metadata = { dataLossFromOtherRow: true };
    const first = await ahead();
    expect(first.asked).toBeGreaterThan(0);
    expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(0);
    metadata = {
      dataTruncationReasons: [{ dataTruncationType: "DATA_TRUNCATION_TYPE_DATE_RANGE" }],
    };
    expect((await ahead()).asked).toBe(first.asked);
    expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(0);
    // Thresholding alone: the totals are GA4's exact numbers, kept.
    metadata = { subjectToThresholding: true };
    const second = await ahead();
    expect(second.asked).toBe(first.asked);
    expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(second.asked);
  });

  it("asks ahead after a today job only the presets that hold its days, and keeps them fresh", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const ahead = (from?: string) =>
      askRangeVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
        from,
      });
    // After the daily job: every preset.
    const all = await ahead();
    expect(all.asked).toBe(calls.length);
    // A today job reads 23 and 24 November again.
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    calls = [];
    users = 1300;
    const after = await ahead("2026-11-23");
    expect(after.asked).toBe(calls.length);
    expect(after.asked).toBeGreaterThan(0);
    expect(after.asked).toBeLessThan(all.asked);
    // Only ranges that hold those days: last 7, 30 and 90 days, this week,
    // this month, this year and all time.
    expect(calls.every((c) => (c.dateRanges[0]?.endDate ?? "") >= "2026-11-23")).toBe(true);
    expect(calls.map((c) => `${c.dateRanges[0]?.startDate}..${c.dateRanges[0]?.endDate}`)).toEqual([
      "2026-11-18..2026-11-24",
      "2026-10-26..2026-11-24",
      "2026-08-27..2026-11-24",
      "2026-11-23..2026-11-24",
      "2026-11-01..2026-11-24",
      "2026-01-01..2026-11-24",
    ]);
    // Every one is kept, read after the today job: a view finds it fresh.
    const get = asker();
    expect(await get(ask([], "2026-10-26", "2026-11-25"))).toEqual({
      visitors: 1300,
      visits: 2345,
      saved: true,
    });
    // Ranges that end before those days (the previous 7 days) keep their answer.
    expect(await get(ask([], "2026-11-11", "2026-11-18"))).toMatchObject({
      visitors: 1234,
      saved: true,
    });
    expect(calls).toHaveLength(after.asked);
    // Asked again at once: nothing (all fresh).
    expect((await ahead("2026-11-23")).asked).toBe(0);
  });

  it("asks page group presets and day steps without a fresh answer after a today job, in tiers", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Docs" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/docs" });
    const ahead = (from?: string) =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
        from,
      });
    await ahead();
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    calls = [];
    const tokens = client.tokensUsed;
    const after = await ahead("2026-11-23");
    const span = (c: Body) => `${c.dateRanges[0]?.startDate}..${c.dateRanges[0]?.endDate}`;
    const presets = () => reports().filter((c) => !c.dimensions?.length);
    const steps = reports().filter((c) => c.dimensions?.length);
    // Every report's tokens counted (3 each), not only the last one's.
    expect(client.tokensUsed - tokens).toBe(3 * after.asked);
    expect(after.asked).toBe(reports().length);
    // Last 30 days first (the default range), then last 7 days and this
    // month, then last 90 days and all time: the ones that hold the today
    // job's days, 5 at most to a request; the previous periods are still fresh.
    expect(presets().every((c) => c.batch)).toBe(true);
    expect(presets().map(span)).toEqual([
      "2026-10-26..2026-11-24",
      "2026-11-18..2026-11-24",
      "2026-11-01..2026-11-24",
      "2026-08-27..2026-11-24",
      "2026-01-01..2026-11-24",
    ]);
    // The days the today job read as day steps (a chart's last steps), and
    // the week holding them; one report each, after last 30 days.
    expect(steps.map((c) => `${JSON.stringify(c.dimensions)} ${span(c)}`)).toEqual(
      expect.arrayContaining([
        '[{"name":"date"}] 2026-11-23..2026-11-24',
        '[{"name":"isoYearIsoWeek"}] 2026-11-23..2026-11-24',
      ]),
    );
    expect(reports().findIndex((c) => c.dimensions?.length)).toBe(1);
    expect((await ahead("2026-11-23")).asked).toBe(0);
    // The project's day changes (25 November in UTC, still 24 November in
    // New York, the property's) with no daily job yet: the new previous
    // periods are asked after the next today job, the current ones again.
    clock = Date.parse("2026-11-25T00:30:00Z");
    await setToday(clock - 1000);
    calls = [];
    const next = await ahead("2026-11-24");
    const asked = presets().map(span);
    expect(next.asked).toBe(reports().length);
    // Last 30 days and the 30 days before them first, then the other tiers;
    // last month and the month before it are still fresh.
    expect(asked).toEqual([
      "2026-10-27..2026-11-25",
      "2026-09-27..2026-10-26",
      "2026-11-19..2026-11-25",
      "2026-11-12..2026-11-18",
      "2026-11-01..2026-11-25",
      "2026-10-01..2026-10-25",
      "2026-08-28..2026-11-25",
      "2026-05-30..2026-08-27",
      "2026-01-01..2026-11-25",
    ]);
  });

  it("stops asking page groups ahead once half of a token budget is used", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    for (const name of ["docs", "blog", "help"]) {
      const [g] = await db.insert(schema.pageGroups).values({ projectId, name }).returning();
      await db
        .insert(schema.pageGroupRules)
        .values({ groupId: g?.id as string, kind: "starts_with", value: `/${name}` });
    }
    // GA4's answer to the first request: 45% of the day's tokens left.
    remaining = 90_000;
    const logs: string[] = [];
    const ahead = () =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: (m) => logs.push(m),
        from: "2026-11-23",
      });
    // Every preset of 3 groups is wanted: one request of 5, then it stops.
    expect((await ahead()).asked).toBe(5);
    expect(calls).toHaveLength(1);
    expect(logs).toContain(
      "GA4 group visitors: half of a token budget is used; the rest are asked later",
    );
    // Nothing more while the budget is low.
    calls = [];
    expect((await ahead()).asked).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("keeps a request of several large page groups within one question's pattern size", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    // Three groups of 1,800 listed pages each: about 80,000 pattern characters apiece.
    for (const name of ["guides", "recipes", "reviews"]) {
      const [g] = await db.insert(schema.pageGroups).values({ projectId, name }).returning();
      await db.insert(schema.pageGroupPages).values(
        Array.from({ length: 1800 }, (_, i) => ({
          groupId: g?.id as string,
          pageKey: `/${name}/topic-${i}/how-to-pick-one-${i % 7}`,
          source: "manual" as const,
        })),
      );
    }
    const out = await askGroupVisitorsAhead({
      db,
      connectorId: connector.id,
      config: ga4Config(connector.config),
      client,
      firstDay: "2026-01-01",
      copied: [],
      now: () => new Date(clock),
      timeLeft: () => true,
      log: () => {},
      from: "2026-11-23",
    });
    expect(out).toMatchObject({ groups: 3, tooLarge: 0 });
    expect(out.asked).toBe(reports().length);
    const sizes = calls.map((c) => regexSize(c).chars);
    expect(Math.min(...sizes)).toBeGreaterThan(60_000);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(GA4_REGEX_MAX_TOTAL_CHARS);
    // So at most 2 of these groups' ranges a request, not 5.
    expect(
      Math.max(
        ...calls.map((c) => (c as unknown as { requests?: unknown[] }).requests?.length ?? 1),
      ),
    ).toBe(2);
  });

  it("asks a group ahead for a project in another time zone as the dashboard reads it", async () => {
    // A project in Kolkata on a property in New York: 25 November there at 01:00.
    clock = Date.parse("2026-11-24T19:30:00Z");
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    await db.insert(schema.totalsDayState).values({
      connectorId: connector.id,
      period: "day",
      start: "2026-11-20",
      kind: "hours:site",
      through: "2026-11-20",
      complete: true,
    });
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Kolkata", timeZone: "Asia/Kolkata" })
      .returning();
    const kolkata = project?.id as string;
    await db
      .insert(schema.projectConnectors)
      .values({ projectId: kolkata, connectorId: connector.id });
    const [g] = await db
      .insert(schema.pageGroups)
      .values({ projectId: kolkata, name: "Docs" })
      .returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/docs" });
    const out = await askGroupVisitorsAhead({
      db,
      connectorId: connector.id,
      config: ga4Config(connector.config),
      client,
      firstDay: "2026-01-01",
      copied: [],
      now: () => new Date(clock),
      timeLeft: () => true,
      log: () => {},
      from: "2026-11-23",
    });
    expect(out.asked).toBeGreaterThan(0);
    // The project's last 30 days (26 October to 24 November in Kolkata) and
    // the 30 days before, as GA4's whole days: what the stats layer asks for
    // a page group (askRange), the same question, kept.
    const k = await analyticsConnector(db, kolkata, connector.id);
    const read = {
      projectId: kolkata,
      connector: k,
      filters: [{ field: "group", values: [g?.id as string] }],
    };
    calls = [];
    const get = asker();
    expect(await get({ ...read, start: "2026-10-27", end: "2026-11-26" })).toMatchObject({
      saved: true,
    });
    expect(await get({ ...read, start: "2026-09-27", end: "2026-10-27" })).toMatchObject({
      saved: true,
    });
    // By name too (the stats layer may pass either).
    expect(
      await get({
        ...read,
        filters: [{ field: "group", values: ["Docs"] }],
        start: "2026-10-27",
        end: "2026-11-26",
      }),
    ).toMatchObject({ saved: true });
    expect(calls).toHaveLength(0);
  });

  it("asks ahead the whole days of a preset whose exact hours GA4 answers incompletely", async () => {
    await db
      .update(schema.connectors)
      .set({ config: { ...connector.config, timeZone: "America/New_York" } })
      .where(eq(schema.connectors.id, connector.id));
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    await db.insert(schema.totalsDayState).values({
      connectorId: connector.id,
      period: "day",
      start: "2026-11-20",
      kind: "hours:site",
      through: "2026-11-20",
      complete: true,
    });
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Kolkata", timeZone: "Asia/Kolkata" })
      .returning();
    await db
      .insert(schema.projectConnectors)
      .values({ projectId: project?.id as string, connectorId: connector.id });
    // Every ask with an hour filter leaves data out; whole days don't.
    metadataFor = (body) =>
      JSON.stringify(body.dimensionFilter ?? null).includes("dateHour")
        ? { dataLossFromOtherRow: true }
        : null;
    const out = await askRangeVisitorsAhead({
      db,
      connectorId: connector.id,
      config: { ...ga4Config(connector.config), timeZone: "America/New_York" },
      client,
      firstDay: "2026-01-01",
      copied: [],
      now: () => new Date(clock),
      timeLeft: () => true,
      log: () => {},
    });
    expect(out.asked).toBeGreaterThan(0);
    const rows = await db.select().from(schema.totalsRangeVisitors);
    // Only whole-day answers were kept: the plain dates of the presets.
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.question === "site")).toBe(true);
  });

  it("keeps a chart's exact steps when GA4 is paused for the missing ones", async () => {
    await setDaily(clock - 60_000);
    stepRows = [
      ["202610", 10],
      ["202611", 20],
    ];
    const months = ["2026-10-01", "2026-11-01"];
    const get = asker();
    expect(await get.steps(stepAsk("month", months))).toMatchObject({
      visitors: { "2026-10-01": 10, "2026-11-01": 20 },
    });
    // A today job writes 23 and 24 November again: November is asked again;
    // October is settled (kept for good).
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    // A quota answer pauses live asks.
    reply = () => ({
      status: 429,
      body: { error: { code: 429, message: "Exhausted", status: "RESOURCE_EXHAUSTED" } },
    });
    expect(await get(ask())).toMatchObject({ reason: expect.stringContaining("wait") });
    reply = null;
    const sent = calls.length;
    expect(await get.steps(stepAsk("month", months))).toEqual({
      visitors: { "2026-10-01": 10 },
      visits: { "2026-10-01": expect.any(Number) },
      saved: false,
      missing: expect.stringContaining("wait"),
    });
    expect(calls).toHaveLength(sent);
  });

  it("asks the most viewed page groups first after a today job, the others in turns", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
    for (const name of names) {
      const [g] = await db.insert(schema.pageGroups).values({ projectId, name }).returning();
      await db
        .insert(schema.pageGroupRules)
        .values({ groupId: g?.id as string, kind: "starts_with", value: `/${name}` });
    }
    const ahead = (from?: string, max?: number) =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
        from,
        max,
      });
    await ahead();
    // Echo and delta have the most visitors in the last 30 days.
    const rank = async () => {
      for (const [name, n] of [
        ["echo", 9000],
        ["delta", 5000],
      ] as const)
        await db.execute(
          sql`update totals_range_visitors set visitors = ${n} where asked::text like ${`%/+${name}%`}`,
        );
    };
    await rank();
    const groupOf = (c: { dimensionFilter?: unknown }) =>
      names.find((n) => JSON.stringify(c.dimensionFilter).includes(`/+${n}`));
    const span = (c: Body) => `${c.dateRanges[0]?.startDate}..${c.dateRanges[0]?.endDate}`;
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    // Within the run's tokens and the cap: every group's 5 presets that hold
    // the today job's days, and its day steps of them (and its week and
    // month steps, when not fresh).
    calls = [];
    const all = await ahead("2026-11-23");
    expect(all.asked).toBe(reports().length);
    expect(reports().filter((c) => !c.dimensions?.length)).toHaveLength(30);
    expect(
      reports().filter((c) => JSON.stringify(c.dimensions) === '[{"name":"date"}]'),
    ).toHaveLength(6);
    // Every group's last 30 days first (the most viewed first), then the others.
    const order = reports().map(groupOf);
    expect(order.slice(0, 2)).toEqual(["echo", "delta"]);
    expect(new Set(order.slice(0, 6)).size).toBe(6);
    expect(
      reports()
        .slice(0, 6)
        .every((c) => span(c) === "2026-10-26..2026-11-24"),
    ).toBe(true);
    // A smaller cap: every group's last 30 days, then the day steps, the
    // most viewed groups' first.
    await rank();
    clock += 15 * 60_000;
    await setToday(clock - 1000);
    calls = [];
    expect((await ahead("2026-11-23", 10)).asked).toBe(10);
    const first = reports().map(groupOf);
    expect(first.slice(0, 2)).toEqual(["echo", "delta"]);
    expect(new Set(first.slice(0, 6)).size).toBe(6);
    expect(
      reports()
        .slice(6)
        .every((c) => c.dimensions?.length),
    ).toBe(true);
    expect(first.slice(6, 8)).toEqual(["echo", "delta"]);
    // The next run: the others' turn (what was asked is still fresh).
    clock += 15 * 60_000;
    calls = [];
    expect((await ahead("2026-11-23", 10)).asked).toBe(10);
    const second = reports().map(groupOf);
    expect(
      reports()
        .slice(0, 2)
        .every((c) => c.dimensions?.length),
    ).toBe(true);
    expect(second.slice(0, 2).every((g) => g !== "echo" && g !== "delta")).toBe(true);
    expect(reports().some((c) => span(c) === "2026-10-26..2026-11-24")).toBe(false);
  });

  it("fails only the page group GA4 does not accept: the others in its request and their steps go on", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const names = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
    for (const name of names) {
      const [g] = await db.insert(schema.pageGroups).values({ projectId, name }).returning();
      await db
        .insert(schema.pageGroupRules)
        .values({ groupId: g?.id as string, kind: "starts_with", value: `/${name}` });
    }
    const has = (body: unknown, name: string) => JSON.stringify(body).includes(`/+${name}`);
    // GA4 refuses every request with bravo's pages, as for a filter it can't take.
    let status = 400;
    reply = (body) =>
      has(body, "bravo")
        ? { status, body: { error: { code: status, message: "Invalid filter" } } }
        : null;
    const logs: string[] = [];
    const ahead = () =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: (m) => logs.push(m),
      });
    const kept = async (name: string) => {
      const [row] = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from totals_range_visitors where asked::text like ${`%/+${name}%`}`,
      );
      return row?.n ?? 0;
    };
    // Three daily jobs, a day apart: every other group's presets and steps
    // are asked each time (61, 56 and 56 reports; before: 0, 0 and 10),
    // bravo's never kept.
    const asked: number[] = [];
    for (let day = 0; day < 3; day++) {
      calls = [];
      asked.push((await ahead()).asked);
      const steps = reports().filter((c) => c.dimensions?.length);
      for (const name of names.filter((n) => n !== "bravo")) {
        // Days, weeks and months the first time; then the ones not final yet.
        expect(steps.filter((c) => has(c, name))).toHaveLength(day === 0 ? 3 : 2);
        expect(await kept(name)).toBeGreaterThan(0);
      }
      // Bravo: its one refused request of several, then alone once; no step report.
      expect(steps.filter((c) => has(c, "bravo"))).toHaveLength(0);
      expect(calls.filter((c) => has(c, "bravo"))).toHaveLength(2);
      clock += 86_400_000;
      await setDaily(clock - 60_000);
    }
    expect(await kept("bravo")).toBe(0);
    expect(asked).toEqual([61, 56, 56]);
    expect(logs.some((m) => m.startsWith("GA4 group visitors: GA4 did not accept"))).toBe(true);
    // A quota answer (429) still stops the whole run at once.
    status = 429;
    clock += 86_400_000;
    await setDaily(clock - 60_000);
    calls = [];
    logs.length = 0;
    await ahead();
    // Nothing after the request with bravo in it.
    expect(calls.findIndex((c) => has(c, "bravo"))).toBe(calls.length - 1);
    expect(logs.some((m) => m.startsWith("GA4 group visitors: stopped asking ahead"))).toBe(true);
  });

  it("asks every group's last 30 days and day steps each run, the second tier in turns, when the cap is reached every run (40 groups)", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const names = Array.from({ length: 40 }, (_, i) => `g${String(i).padStart(2, "0")}x`);
    for (const name of names) {
      const [g] = await db.insert(schema.pageGroups).values({ projectId, name }).returning();
      await db
        .insert(schema.pageGroupRules)
        .values({ groupId: g?.id as string, kind: "starts_with", value: `/${name}` });
    }
    const ahead = (from?: string, max?: number) =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-01-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
        from,
        max,
      });
    // A daily job's run with room for everything.
    await ahead(undefined, 2000);
    const groupOf = (c: { dimensionFilter?: unknown }) =>
      names.find((n) => JSON.stringify(c.dimensionFilter).includes(`/+${n}`));
    const span = (c: Body) => `${c.dateRanges[0]?.startDate}..${c.dateRanges[0]?.endDate}`;
    const seen = new Map<string, number>();
    for (let run = 0; run < 16; run++) {
      clock += 15 * 60_000;
      await setToday(clock - 1000);
      calls = [];
      expect((await ahead("2026-11-23")).asked).toBe(GROUP_TODAY_MAX);
      for (const c of reports()) {
        const id = `${span(c)} ${groupOf(c)}`;
        seen.set(id, (seen.get(id) ?? 0) + 1);
      }
    }
    const of = (s: string) =>
      [...seen.entries()].filter(([id]) => id.startsWith(`${s} `)).map(([, n]) => n);
    const total = (s: string) => of(s).reduce((a, b) => a + b, 0);
    // Last 30 days (and the day steps): every group every run, 100 reports
    // a run being the cap (GROUP_TODAY_MAX) with cheap reports.
    expect(total("2026-10-26..2026-11-24")).toBe(16 * 40);
    expect(of("2026-10-26..2026-11-24")).toHaveLength(40);
    // Last 7 days and this month: the 20 reports left a run, in turns, so
    // every group's at least 3 times in 16 runs (4 hours).
    for (const s of ["2026-11-18..2026-11-24", "2026-11-01..2026-11-24"]) {
      expect(of(s)).toHaveLength(40);
      expect(Math.min(...of(s))).toBeGreaterThanOrEqual(3);
    }
    expect(total("2026-11-18..2026-11-24") + total("2026-11-01..2026-11-24")).toBe(16 * 20);
  }, 30_000);

  it("orders groups: the most viewed first, the others in a ring that moves every run and every day", () => {
    const ids = ["a", "b", "c", "d", "e"];
    const seen = new Map([
      ["d", 50],
      ["b", 70],
      ["e", 10],
    ]);
    const at = Date.parse("2026-11-24T15:00:00Z");
    const order = groupOrder(ids, seen, new Date(at), 2);
    expect(order.slice(0, GROUP_TOP)).toEqual(["b", "d"]);
    expect([...order].sort()).toEqual(ids);
    const next = groupOrder(ids, seen, new Date(at + GROUP_TURN_MS), 2);
    expect(next.slice(0, GROUP_TOP)).toEqual(["b", "d"]);
    expect(next[GROUP_TOP]).not.toBe(order[GROUP_TOP]);
    // Runs at the same time each day also take turns.
    const days = new Set(
      [0, 1, 2].map((d) => groupOrder(ids, seen, new Date(at + d * 86_400_000), 2)[GROUP_TOP]),
    );
    expect(days.size).toBe(3);
  });

  it("asks ahead the question the dashboard asks when a cross-zone range has an edge day without hours", () => {
    // A property in Kolkata, a project in Los Angeles; 7 December at noon there.
    const now = new Date("2026-12-07T20:00:00Z");
    const LA = "America/Los_Angeles";
    const KOL = "Asia/Kolkata";
    const exact = (hasHours: (day: string) => boolean) =>
      aheadRanges([KOL, { tz: LA, weekStart: 1 }], now, "2026-01-01", [], {
        propertyTz: KOL,
        zoneOn: () => KOL,
        hasHours,
      });
    const last30 = (list: ReturnType<typeof aheadRanges>) =>
      list.filter((r) => r.start === "2026-11-08" && r.end >= "2026-12-08");
    // Every day has hours: the exact hours, in the property's days that hold them.
    expect(last30(exact(() => true))).toEqual([
      expect.objectContaining({
        start: "2026-11-08",
        end: "2026-12-09",
        window: { from: "2026-11-08T08:00:00.000Z", to: "2026-12-08T08:00:00.000Z" },
      }),
    ]);
    // 8 November (the first edge) has no hours yet: the dashboard asks 8
    // November to 7 December as the property's whole days, so that is asked.
    const whole = last30(exact((day) => day !== "2026-11-08"));
    expect(whole).toContainEqual({ start: "2026-11-08", end: "2026-12-08" });
    expect(whole.some((r) => r.window)).toBe(false);
    // The same question the stats layer builds (@pragnatics/core).
    expect(
      projectDaysAsk(
        { start: "2026-11-08", end: "2026-12-08" },
        LA,
        () => KOL,
        (day) => day !== "2026-11-08",
        now.getTime(),
      ),
    ).toEqual({ start: "2026-11-08", end: "2026-12-08" });
  });

  it("checks the latest quota before every ask ahead, the whole-day ask too", async () => {
    // 25 November in Kolkata, still 24 November in New York (the property's):
    // the project's dates are not the property's, so none is asked before.
    clock = Date.parse("2026-11-24T20:00:00Z");
    await db
      .update(schema.connectors)
      .set({ config: { ...connector.config, timeZone: "America/New_York" } })
      .where(eq(schema.connectors.id, connector.id));
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    await db.insert(schema.totalsDayState).values({
      connectorId: connector.id,
      period: "day",
      start: "2026-11-20",
      kind: "hours:site",
      through: "2026-11-20",
      complete: true,
    });
    const [project] = await db
      .insert(schema.projects)
      .values({ name: "Kolkata", timeZone: "Asia/Kolkata" })
      .returning();
    await db
      .insert(schema.projectConnectors)
      .values({ projectId: project?.id as string, connectorId: connector.id });
    // The first exact hours of a range longer than a day (one with whole
    // days to ask instead) leave data out, and that answer says 45% of the
    // day's tokens are left (the asks before it were fine).
    const hourly = (body: (typeof calls)[number]) => {
      const r = body.dateRanges[0];
      return (
        JSON.stringify(body.dimensionFilter ?? null).includes("dateHour") &&
        Date.parse(r?.endDate ?? "") - Date.parse(r?.startDate ?? "") > 3 * 86_400_000
      );
    };
    metadataFor = (body) => {
      if (!hourly(body)) return null;
      remaining = 90_000;
      return { dataLossFromOtherRow: true };
    };
    const logs: string[] = [];
    const out = await askRangeVisitorsAhead({
      db,
      connectorId: connector.id,
      config: { ...ga4Config(connector.config), timeZone: "America/New_York" },
      client,
      firstDay: "2026-01-01",
      copied: [],
      now: () => new Date(clock),
      timeLeft: () => true,
      log: (m) => logs.push(m),
    });
    // Its whole-day ask is never sent: the exact hours were the last ask.
    expect(calls.filter(hourly)).toHaveLength(1);
    expect(hourly(calls.at(-1) as (typeof calls)[number])).toBe(true);
    expect(out.asked).toBe(calls.length);
    expect(logs.join(" ")).toMatch(/half of a token budget/);
  });

  it("asks every page group's days, weeks, months and presets ahead, and keeps them", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Docs" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/docs" });
    const ahead = (max?: number) =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-10-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
        max,
      });
    const dims = () =>
      reports().map((c) => ((c.dimensions ?? []) as { name: string }[]).map((d) => d.name).join());
    const first = await ahead();
    expect(first).toMatchObject({ groups: 1, tooLarge: 0 });
    // The presets' whole days first (no time dimension, 5 to a request),
    // then one report per kind of step.
    const presets = dims().filter((d) => d === "").length;
    expect(presets).toBeGreaterThan(0);
    expect(
      reports()
        .slice(0, presets)
        .every((c) => c.batch && !c.dimensions?.length),
    ).toBe(true);
    expect(dims().slice(presets).sort()).toEqual(["date", "isoYearIsoWeek", "yearMonth"]);
    expect(first.asked).toBe(reports().length);
    expect(calls.length).toBe(Math.ceil(presets / 5) + 3);
    // The same question as a live group ask: the group's pages, page views only.
    for (const c of reports()) {
      expect(JSON.stringify(c.dimensionFilter)).toContain("pagePath");
      expect(JSON.stringify(c.dimensionFilter)).toContain("page_view");
    }
    // November so far is this month's preset, kept first: the same row as its month step.
    expect(reports().find((_, i) => dims()[i] === "yearMonth")?.dateRanges).toEqual([
      { startDate: "2026-10-01", endDate: "2026-10-31" },
    ]);
    // Every day (55), week and month is kept, with the presets.
    const rows = await db.select().from(schema.totalsRangeVisitors);
    expect(rows.length).toBeGreaterThan(55 + 8 + 2);
    // Asked again before the next daily job: nothing to ask.
    calls = [];
    expect((await ahead()).asked).toBe(0);
    expect(calls).toHaveLength(0);
    // After the next daily job: only what GA4 may still change (recent days,
    // this week and month, the presets that end today).
    await setDaily(clock + 60_000);
    clock += 120_000;
    const again = await ahead();
    expect(again.asked).toBeGreaterThan(0);
    expect(again.asked).toBeLessThan(first.asked);
    // November so far: this month's preset (the same row as its month step), so no month report.
    expect(reports().some((_, i) => dims()[i] === "yearMonth")).toBe(false);
    expect(
      reports().some(
        (c, i) =>
          dims()[i] === "" &&
          c.dateRanges[0]?.startDate === "2026-11-01" &&
          c.dateRanges[0]?.endDate === "2026-11-24",
      ),
    ).toBe(true);
    const days = reports().find((_, i) => dims()[i] === "date");
    expect((days?.dateRanges[0]?.startDate ?? "") >= "2026-11-20").toBe(true);
    // At most `max` reports a run; the rest are asked next run.
    await db.delete(schema.totalsRangeVisitors);
    calls = [];
    expect((await ahead(2)).asked).toBe(2);
    expect(reports()).toHaveLength(2);
  });

  it("keeps a share of the cap for the presets, takes turns between groups, and stops at its time", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    for (const name of ["Docs", "Blog", "Help"]) {
      const [g] = await db.insert(schema.pageGroups).values({ projectId, name }).returning();
      await db
        .insert(schema.pageGroupRules)
        .values({ groupId: g?.id as string, kind: "starts_with", value: `/${name.toLowerCase()}` });
    }
    const ahead = (max: number, now = () => new Date(clock)) =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-10-01",
        copied: [],
        now,
        timeLeft: () => true,
        log: () => {},
        max,
      });
    const kinds = () =>
      reports().map((c) => ((c.dimensions ?? []) as { name: string }[]).map((d) => d.name).join());
    const groupOf = (c: Body) =>
      ["docs", "blog", "help"].find((n) => JSON.stringify(c.dimensionFilter).includes(`/+${n}`));
    // A cap of 8: 4 presets (half), then 4 step reports, never all presets.
    calls = [];
    expect((await ahead(8)).asked).toBe(8);
    expect(kinds().filter((d) => d === "")).toHaveLength(4);
    expect(
      kinds()
        .slice(4)
        .every((d) => d !== ""),
    ).toBe(true);
    // Groups take turns going first: another day, another group first.
    const firstOf = async (at: number) => {
      await db.delete(schema.totalsRangeVisitors);
      calls = [];
      await ahead(1, () => new Date(at));
      return groupOf(reports()[0] as Body);
    };
    const firsts = new Set([
      await firstOf(clock),
      await firstOf(clock + 86_400_000),
      await firstOf(clock + 2 * 86_400_000),
    ]);
    expect(firsts.size).toBe(3);
    // At most GROUP_ASK_MS of a run: a clock that moves a minute each time it is read stops it after a few asks.
    await db.delete(schema.totalsRangeVisitors);
    calls = [];
    let t = clock;
    const out = await ahead(200, () => {
      t += 60_000;
      return new Date(t);
    });
    expect(out.asked).toBeLessThanOrEqual(5);
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(out.asked).toBeGreaterThan(0);
  });

  it("never asks GA4 ahead for a group too large for its filter, and never keeps an incomplete step", async () => {
    await setDaily(clock - 60_000);
    const client = new Ga4Client({
      key: KEY,
      dataUrl: base,
      tokenUrl: `${base}/token`,
      spacingMs: 0,
      retryMs: 0,
      now: () => new Date(clock),
    });
    const [big] = await db
      .insert(schema.pageGroups)
      .values({ projectId, name: "All guides" })
      .returning();
    await db.insert(schema.pageGroupPages).values(
      Array.from({ length: 5000 }, (_, i) => ({
        groupId: big?.id as string,
        pageKey: `/guides/topic-${i}/how-to-pick-a-good-one-${i % 7}`,
        source: "manual" as const,
      })),
    );
    const ahead = () =>
      askGroupVisitorsAhead({
        db,
        connectorId: connector.id,
        config: ga4Config(connector.config),
        client,
        firstDay: "2026-10-01",
        copied: [],
        now: () => new Date(clock),
        timeLeft: () => true,
        log: () => {},
      });
    expect(await ahead()).toEqual({ asked: 0, kept: 0, groups: 0, tooLarge: 1 });
    expect(calls).toHaveLength(0);
    const [g] = await db.insert(schema.pageGroups).values({ projectId, name: "Docs" }).returning();
    await db
      .insert(schema.pageGroupRules)
      .values({ groupId: g?.id as string, kind: "starts_with", value: "/docs" });
    metadata = { dataLossFromOtherRow: true };
    const out = await ahead();
    expect(out).toMatchObject({ groups: 1, tooLarge: 1 });
    expect(out.asked).toBeGreaterThan(0);
    expect(await db.select().from(schema.totalsRangeVisitors)).toHaveLength(0);
  });

  it("shares the property's pauses, lane and time limit with range asks", async () => {
    await setDaily(clock);
    const get = asker();
    reply = () => ({
      status: 429,
      body: { error: { code: 429, message: "Exhausted", status: "RESOURCE_EXHAUSTED" } },
    });
    expect(await get.steps(stepAsk("week", WEEKS))).toMatchObject({
      reason: expect.stringContaining("wait"),
    });
    reply = null;
    // The quota answer to a step ask pauses range asks too.
    expect(await get(ask())).toMatchObject({ reason: expect.stringContaining("wait") });
    expect(calls).toHaveLength(1);
    // Half the tokens used on a range ask: step asks stop.
    const other = asker();
    remaining = 90_000;
    expect(await other(ask([], "2026-11-02", "2026-11-12"))).toMatchObject({ saved: false });
    expect(await other.steps(stepAsk("week", WEEKS))).toMatchObject({
      reason: expect.stringContaining("half or less"),
    });
    expect(calls).toHaveLength(2);
    // No answer in time: the reason, nothing kept.
    remaining = 150_000;
    reply = () => "hang";
    expect(await asker(300).steps(stepAsk("week", WEEKS))).toEqual({
      reason: "GA4 did not answer within 0.3 seconds",
    });
    // A filter GA4 cannot express, and other connectors.
    expect(
      await asker().steps(stepAsk("week", WEEKS, [{ field: "referrer", values: ["x"] }])),
    ).toMatchObject({
      reason: expect.stringContaining("referrer"),
    });
    expect(
      await asker().steps({
        ...stepAsk("week", WEEKS),
        connector: { ...connector, type: "umami" },
      }),
    ).toMatchObject({ quiet: true });
  });
});
