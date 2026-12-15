// The shared page group matching (@pragnatics/db page-groups.ts) gives the same
// answer in TypeScript, in DuckDB (the counting copy) and in Postgres (the
// site reader), so the places that match groups can't drift apart.

import {
  createDb,
  EXCLUDE_RULE_KINDS,
  groupRefSql,
  groupTakes,
  INCLUDE_RULE_KINDS,
  inGroupSql,
  resolveGroupRefs,
  ruleMatches,
  ruleMatchSql,
} from "@pragnatics/db";
import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { connect, literal } from "./duck.ts";

const dialect = new PgDialect();
const text = (q: SQL) => {
  const out = dialect.sqlToQuery(q);
  expect(out.params).toEqual([]);
  return out.sql;
};

const KEYS = ["/", "/blog", "/blog/a", "/blog-old", "/docs/setup", "/a/blog", "(not set)"];
const VALUES = ["/", "/blog", "/blog/", "setup", "up", "/blog-old", "/docs/setup", "blog"];
const KINDS = [...INCLUDE_RULE_KINDS, ...EXCLUDE_RULE_KINDS, "sitemap"];
const CASES = KINDS.flatMap((kind) =>
  VALUES.flatMap((value) => KEYS.map((key) => ({ kind, value, key }))),
);

/** Every case as one query: its index and whether the rule matched. */
const matrix = () =>
  sql.join(
    CASES.map(
      (c, i) =>
        sql`select ${sql.raw(String(i))} as i, coalesce(${ruleMatchSql(sql.raw(literal(c.key)), "r")}, false) as hit
          from (select ${sql.raw(literal(c.kind))} as kind, ${sql.raw(literal(c.value))} as value) r`,
    ),
    sql` union all `,
  );

const expected = CASES.map((c) => ruleMatches(c, c.key));

describe("page group matching", () => {
  it("matches rules the same in TypeScript and DuckDB", async () => {
    const duck = await connect();
    try {
      const rows = (await duck.runAndReadAll(`${text(matrix())} order by i`)).getRowObjects();
      expect(rows.map((r) => r.hit)).toEqual(expected);
    } finally {
      duck.closeSync();
    }
  });

  it("takes listed and included pages unless an exclude rule matches, in TypeScript and DuckDB", async () => {
    const listed = new Set(["/docs/setup", "/about"]);
    const rules = [
      { kind: "starts_with", value: "/blog" },
      { kind: "exclude_ends_with", value: "-old" },
      { kind: "exclude_exact", value: "/about" },
      { kind: "sitemap", value: "blog.xml" },
    ];
    const keys = [...KEYS, "/about", "/blog/x-old"];
    const duck = await connect();
    try {
      await duck.run(
        `create temp table page_group_pages as select 'g' as group_id, unnest([${[...listed]
          .map(literal)
          .join(", ")}]) as page_key`,
      );
      await duck.run(
        `create temp table page_group_rules as select * from (values ${rules
          .map((r) => `('g', ${literal(r.kind)}, ${literal(r.value)})`)
          .join(", ")}) t(group_id, kind, value)`,
      );
      const q = sql.join(
        keys.map(
          (k, i) =>
            sql`select ${sql.raw(String(i))} as i, ${inGroupSql(sql.raw(literal(k)), sql.raw("'g'"))} as hit`,
        ),
        sql` union all `,
      );
      const rows = (await duck.runAndReadAll(`${text(q)} order by i`)).getRowObjects();
      const want = keys.map((k) => groupTakes({ listed: (x) => listed.has(x), rules }, k));
      expect(rows.map((r) => r.hit)).toEqual(want);
      expect(want).toEqual([false, true, true, false, true, false, false, false, false]);
    } finally {
      duck.closeSync();
    }
  });

  it("reads filter values as group IDs before names, in TypeScript and DuckDB", async () => {
    const a = "11111111-1111-4111-8111-111111111111";
    const b = "22222222-2222-4222-8222-222222222222";
    // "Twin" is named like group a's ID; group b also has a name.
    const groups = [
      { id: a, name: "Setup", project_id: "p" },
      { id: b, name: a, project_id: "p" },
      { id: "33333333-3333-4333-8333-333333333333", name: "Docs", project_id: "other" },
    ];
    const asks = [[a], [b], ["Setup"], [a, b], ["Docs"], ["nothing"], [], ["Setup", a]];
    const duck = await connect();
    try {
      await duck.run(
        `create temp table page_groups as select * from (values ${groups
          .map((g) => `(${literal(g.id)}, ${literal(g.name)}, ${literal(g.project_id)})`)
          .join(", ")}) t(id, name, project_id)`,
      );
      for (const refs of asks) {
        const q = dialect.sqlToQuery(
          sql`select g.id from page_groups g where g.project_id = 'p' and ${groupRefSql("g", refs)} order by g.id`,
        );
        const prepared = await duck.prepare(q.sql);
        prepared.bind(q.params as string[]);
        const rows = (await prepared.runAndReadAll()).getRowObjects().map((r) => r.id);
        const want = resolveGroupRefs(
          groups.filter((g) => g.project_id === "p"),
          refs,
        ).map((g) => g.id);
        expect(rows).toEqual([...want].sort());
      }
      expect(resolveGroupRefs(groups.slice(0, 2), [a]).map((g) => g.id)).toEqual([a]);
      expect(resolveGroupRefs(groups.slice(0, 2), ["Setup", a, b]).map((g) => g.id)).toEqual([
        a,
        b,
      ]);
    } finally {
      duck.closeSync();
    }
  });

  const url = process.env.TEST_DATABASE_URL;
  it.skipIf(!url)("matches rules the same in TypeScript and Postgres", async () => {
    const conn = createDb(url as string, { max: 1 });
    try {
      const rows = await conn.db.execute<{ i: number; hit: boolean }>(
        sql`select * from (${matrix()}) m order by i`,
      );
      expect(rows.map((r) => r.hit)).toEqual(expected);
    } finally {
      await conn.close();
    }
  });
});
