import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalyticsEngine } from "@pragnatics/analytics";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type FilterOp, matchValue } from "./filters.ts";
import {
  compareText,
  localeKey,
  lowerText,
  matcher,
  matchSql,
  orderRows,
  orderSql,
  textKey,
  topOrder,
  topSorts,
} from "./top-order.ts";

describe("top list order", () => {
  const rows = () => [
    { value: "b", visitors: null as number | null, bounceRate: 20 },
    { value: "a", visitors: 5, bounceRate: null as number | null },
    { value: "c", visitors: 5, bounceRate: 10 },
    { value: "d", visitors: 9 },
  ];
  // The default order: visitors, then value.
  const fallback = (x: { value: string | null; visitors: number | null }, y: typeof x) =>
    (y.visitors ?? 0) - (x.visitors ?? 0) || compareText(String(x.value), String(y.value));
  const sorted = (sort: string, dir?: "asc" | "desc") =>
    orderRows(rows(), topOrder({ by: "country", sort, dir }), fallback).map((r) => r.value);

  it("puts nulls and missing numbers last both ways, ties in the default order", () => {
    expect(sorted("bounceRate")).toEqual(["b", "c", "d", "a"]);
    expect(sorted("bounceRate", "asc")).toEqual(["c", "b", "d", "a"]);
    expect(sorted("visitors")).toEqual(["d", "a", "c", "b"]);
    expect(sorted("visitors", "asc")).toEqual(["a", "c", "d", "b"]);
    expect(sorted("value")).toEqual(["a", "b", "c", "d"]);
    expect(orderRows(rows(), topOrder({ by: "page" }), fallback).map((r) => r.value)).toEqual([
      "d",
      "a",
      "c",
      "b",
    ]);
  });

  it("checks the sort, dir and search", () => {
    expect(topOrder({ by: "page", sort: "value" })).toEqual({ sort: "value", dir: "asc" });
    expect(topOrder({ by: "page", sort: "visits", search: "  x " })).toEqual({
      sort: "visits",
      dir: "desc",
      search: "x",
    });
    expect(topSorts("page")).toContain("entries");
    expect(topSorts("event")).not.toContain("bounceRate");
    expect(() => topOrder({ by: "event", sort: "bounceRate" })).toThrow(/Sort by one of/);
    expect(() => topOrder({ by: "page", dir: "up" })).toThrow('dir must be "asc" or "desc"');
    expect(() => topOrder({ by: "page", search: "x".repeat(201) })).toThrow("at most 200");
  });

  it("matches values any case, and countries by English name", () => {
    expect(matcher("page", "BlO")("/blog")).toBe(true);
    expect(matcher("page", "x")(null)).toBe(false);
    expect(matcher("country", "germ")("DE")).toBe(true);
    expect(matcher("referrer", "germ")("DE")).toBe(false);
    expect(matcher("page", undefined)(null)).toBe(true);
  });
});

describe("search and sort in SQL, as in JavaScript", () => {
  let dir = "";
  let analytics: AnalyticsEngine;
  // Letters whose case or order differ between DuckDB and JavaScript, and
  // characters past U+FFFF, which sort differently by UTF-16 than by code point.
  const ALPHABET = [
    ..."aAbBzZ09/-_.~%?= éÉèüÜßñçøåÅæœ中文日本語한국어русскийΣσςİıﬁ\u0301\u200bـ",
    "😀",
    "ǅ",
    "Ⅻ",
    "①",
    "𝔸",
    "Ｆ",
    "\ue000",
    "\uffee",
  ];
  let seed = 11;
  const rnd = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 4294967296;
  };
  const words = new Set<string>([
    "/ΟΔΟΣ",
    "/Οδός",
    "/İstanbul",
    "/istanbul",
    "/x😀",
    "/xＦ",
    "/x\ue000",
  ]);
  while (words.size < 5000) {
    let w = "/";
    for (let n = 1 + Math.floor(rnd() * 8); n > 0; n--)
      w += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
    words.add(w);
  }
  const values = [...words];
  const ask = <T>(query: ReturnType<typeof sql>) =>
    analytics.queryTables<T>(query, {
      t: { columns: { v: "VARCHAR" }, rows: values.map((v) => ({ v })) },
    });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pragnatics-order-"));
    analytics = new AnalyticsEngine(dir);
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("lowercases as toLowerCase, sorts as < and as compareText", async () => {
    const v = sql.raw("v");
    const lower = await ask<{ v: string; l: string }>(sql`select v, ${lowerText(v)} as l from t`);
    expect(lower.filter((r) => r.l !== r.v.toLowerCase())).toEqual([]);
    const byKey = await ask<{ v: string }>(sql`select v from t order by ${textKey(v)}`);
    expect(byKey.map((r) => r.v)).toEqual([...values].sort());
    const byLocale = (
      await ask<{ v: string }>(sql`select v from t order by ${localeKey(v)}, v`)
    ).map((r) => r.v);
    // Each next value is never before the one before it, by localeCompare.
    expect(
      byLocale.filter((x, i) => i > 0 && compareText(byLocale[i - 1] as string, x) > 0),
    ).toEqual([]);
  });

  it("keeps the rows matcher keeps, countries by name too", async () => {
    for (const search of ["a", "ο", "οδος", "ΟΔΟΣ", "i̇", "İ", "ﬁ", "😀", "ae", "%", "a b", "é"]) {
      const keep = matcher("page", search);
      const got = await ask<{ v: string }>(
        sql`select v from t where ${matchSql("page", search, undefined, sql.raw("v"))}`,
      );
      expect(got.map((r) => r.v).sort()).toEqual(values.filter((x) => keep(x)).sort());
    }
    const countries = ["US", "in", "GB", "de", "XX", "ZZ", "United", null];
    const rows = await analytics.queryTables<{ v: string | null }>(
      sql`select v from c where ${matchSql("country", "united", ["US", "GB", "United", null], sql.raw("v"))}`,
      { c: { columns: { v: "VARCHAR" }, rows: countries.map((v) => ({ v })) } },
    );
    const keep = matcher("country", "united", ["US", "GB", "United", null]);
    expect(rows.map((r) => r.v)).toEqual(countries.filter((x) => keep(x)));
  });

  it("finds a page key by the words people read: spaces, and escapes as typed", async () => {
    const keys = ["/99%20nights-guide", "/99 nights (stored before)", "/café", "/other", null];
    const found = async (search: string) =>
      (
        await analytics.queryTables<{ v: string }>(
          sql`select v from k where ${matchSql("page", search, undefined, sql.raw("v"))} order by v`,
          { k: { columns: { v: "VARCHAR" }, rows: keys.map((v) => ({ v })) } },
        )
      ).map((r) => r.v);
    expect(await found("99 Nights")).toEqual(["/99 nights (stored before)", "/99%20nights-guide"]);
    expect(await found("caf%C3%A9")).toEqual(["/café"]);
    expect(await found("99%20")).toEqual(["/99%20nights-guide"]);
    for (const search of ["99 Nights", "caf%C3%A9", "99%20"])
      expect(await found(search)).toEqual(
        keys.filter((v): v is string => matcher("page", search)(v)).sort(),
      );
  });

  it("filters a page key by its readable spelling with every test (is, starts with, ends with, contains)", async () => {
    const keys = ["/99%20nights", "/99%20nights/guide", "/caf%C3%A9-old", "/café", "/other"];
    const kept = async (op: FilterOp, value: string) =>
      (
        await analytics.queryTables<{ v: string }>(
          sql`select v from k where ${matchValue(sql.raw("v"), op, value, true)} order by v`,
          { k: { columns: { v: "VARCHAR" }, rows: keys.map((v) => ({ v })) } },
        )
      ).map((r) => r.v);
    expect(await kept("is", "/99 nights")).toEqual(["/99%20nights"]);
    expect(await kept("is", "/99%20nights")).toEqual(["/99%20nights"]);
    expect(await kept("is", "/caf%C3%A9")).toEqual(["/café"]);
    expect(await kept("starts_with", "/99 nights")).toEqual(["/99%20nights", "/99%20nights/guide"]);
    expect(await kept("ends_with", "nights/guide")).toEqual(["/99%20nights/guide"]);
    expect(await kept("ends_with", "99 nights")).toEqual(["/99%20nights"]);
    expect(await kept("contains", "99 nights/")).toEqual(["/99%20nights/guide"]);
    // A stored spelling is still found as stored.
    expect(await kept("is", "/caf%C3%A9-old")).toEqual(["/caf%C3%A9-old"]);
  });

  it("orders as orderRows: nulls last both ways, ties in the list's own order", async () => {
    const rows = values.slice(0, 2000).map((v, i) => ({
      value: i % 50 === 0 ? null : v,
      visitors: i % 7 === 0 ? null : i % 5,
      rank: i % 3,
    }));
    const fallback = (a: (typeof rows)[number], b: (typeof rows)[number]) =>
      b.rank - a.rank || compareText(String(a.value), String(b.value));
    const table = {
      r: {
        columns: { value: "VARCHAR", visitors: "BIGINT", rank: "BIGINT" } as const,
        rows,
      },
    };
    for (const sort of [undefined, "value", "visitors"])
      for (const dir of [undefined, "asc", "desc"] as const) {
        const order = topOrder({ by: "page", sort, dir });
        if (!sort && dir) continue;
        const got = await analytics.queryTables<{
          value: string | null;
          visitors: number | null;
          rank: number;
        }>(
          sql`select value, visitors, rank from r order by ${orderSql(
            order,
            (f) => (f === "value" || f === "visitors" ? sql.raw(f) : null),
            [sql`rank desc`, localeKey(sql.raw("value")), sql`value`],
          )}`,
          table,
        );
        const key = (r: { value: string | null; visitors: number | null; rank: number }) =>
          JSON.stringify([r.value, r.visitors, r.rank]);
        // The same rows…
        expect(got.map(key).sort()).toEqual(rows.map(key).sort());
        // …each never after the next by orderRows (values compareText finds
        // equal, like "/_" and "/_" with a zero-width space, may come either way).
        const late = got.filter(
          (r, i) =>
            i > 0 && orderRows([got[i - 1], r] as typeof rows, order, fallback)[0] !== got[i - 1],
        );
        expect(late).toEqual([]);
      }
  });
});

describe("text order, whatever the server's language", () => {
  // Swedish sorts ä after z; English (TEXT_LOCALE) puts it with a.
  const values = ["/z", "/ä", "/a", "/Ö", "/o", "/é", "/e"];

  it("sorts the same in JavaScript and SQL under LC_ALL=sv_SE and another time zone", () => {
    const script = `
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { AnalyticsEngine } = await import("@pragnatics/analytics");
      const { sql } = await import("drizzle-orm");
      const m = await import("./src/top-order.ts");
      const values = ${JSON.stringify(values)};
      const dir = mkdtempSync(tmpdir() + "/pragnatics-locale-");
      const a = new AnalyticsEngine(dir);
      const rows = await a.queryTables(sql\`select v from t order by \${m.localeKey(sql.raw("v"))}, v\`,
        { t: { columns: { v: "VARCHAR" }, rows: values.map((v) => ({ v })) } });
      rmSync(dir, { recursive: true, force: true });
      const asc = m.topOrder({ by: "page", sort: "value", dir: "asc" });
      console.log(JSON.stringify({
        locale: Intl.Collator().resolvedOptions().locale,
        js: m.orderRows(values.map((value) => ({ value })), asc, () => 0).map((r) => r.value),
        sql: rows.map((r) => r.v),
      }));`;
    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: join(import.meta.dirname, ".."),
        env: {
          ...process.env,
          LC_ALL: "sv_SE.UTF-8",
          LANG: "sv_SE.UTF-8",
          TZ: "Pacific/Kiritimati",
        },
        encoding: "utf8",
      },
    );
    const got = JSON.parse(out.trim().split("\n").at(-1) as string);
    // The child really runs in Swedish: its own default order puts ä last.
    expect(got.locale).toBe("sv-SE");
    expect([...values].sort((a, b) => a.localeCompare(b, "sv"))).toEqual([
      "/a",
      "/e",
      "/é",
      "/o",
      "/z",
      "/ä",
      "/Ö",
    ]);
    const english = [...values].sort(compareText);
    expect(english).toEqual(["/a", "/ä", "/e", "/é", "/o", "/Ö", "/z"]);
    expect(got.js).toEqual(english);
    expect(got.sql).toEqual(english);
  }, 60_000);
});
