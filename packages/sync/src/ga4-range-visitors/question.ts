// Builds the question sent to GA4 for a set of filters: its metric, its dimension filter and its key.

import { createHash } from "node:crypto";
import { domainToUnicode } from "node:url";
import { normalizeHost } from "@pragnatics/core";
import { type Database, resolveGroupRefs, ruleTest } from "@pragnatics/db";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  GA4_REGEX_MAX_EXPRESSIONS,
  GA4_REGEX_MAX_TOTAL_CHARS,
  GROUP_TOO_LARGE,
  pageGroupPages,
  pageGroupRules,
  pageGroups,
  type RangeVisitorsAsk,
} from "./ask.ts";
import {
  and_,
  type Expr,
  filterNode,
  GA4_FILTER_DIMENSIONS,
  type Groups,
  type GroupTests,
  type Node,
  type PageRules,
  regexSize,
  withPageViews,
} from "./filter.ts";

/** The question sent to GA4 for these filters: its metric and dimension filter. */
export interface RangeQuestion {
  metric: "activeUsers" | "totalUsers";
  /** null: the whole site. */
  filter: Expr | null;
  /** The key the answer is kept under: `site`, or a hash of metric and filter. */
  key: string;
  /** No user can match (a page group without pages): 0 without asking. */
  never: boolean;
}

export async function rangeQuestion(
  db: Pick<Database, "select">,
  ask: Pick<RangeVisitorsAsk, "projectId" | "connector" | "filters">,
): Promise<RangeQuestion | string> {
  const names = ask.filters.filter((f) => f.field === "group").flatMap((f) => f.values);
  const groups: Groups = new Map();
  if (names.length) {
    const rows = await db
      .select({ id: pageGroups.id, name: pageGroups.name })
      .from(pageGroups)
      .where(
        and(
          eq(pageGroups.projectId, ask.projectId),
          or(inArray(pageGroups.name, names), inArray(sql`${pageGroups.id}::text`, names)),
        ),
      );
    const ids = rows.map((r) => r.id);
    const [pages, rules] = ids.length
      ? await Promise.all([
          db
            .select({ id: pageGroupPages.groupId, key: pageGroupPages.pageKey })
            .from(pageGroupPages)
            .where(inArray(pageGroupPages.groupId, ids)),
          db
            .select({
              id: pageGroupRules.groupId,
              kind: pageGroupRules.kind,
              value: pageGroupRules.value,
            })
            .from(pageGroupRules)
            .where(inArray(pageGroupRules.groupId, ids)),
        ])
      : [[], []];
    const tests = new Map<string, GroupTests>();
    for (const r of rows) {
      const seen = new Set<string>();
      tests.set(r.id, {
        pages: pages
          .filter((p) => p.id === r.id)
          .map((p) => p.key)
          .sort(),
        rules: rules
          .filter((p) => p.id === r.id)
          // Two exclude_exact rules may store the same spelling: asked once.
          .filter((p) => {
            const key = `${p.kind}\0${p.value}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .flatMap((p) => {
            const t = ruleTest(p.kind);
            return t ? [{ test: t.test, value: p.value, exclude: t.exclude }] : [];
          })
          .sort((a, b) =>
            `${a.exclude}${a.test}${a.value}`.localeCompare(`${b.exclude}${b.test}${b.value}`),
          ),
      });
    }
    // Each value read once, the same way as the stats layer (@pragnatics/db page-groups.ts).
    for (const ref of new Set(names)) {
      const [g] = resolveGroupRefs(rows, [ref]);
      if (g) groups.set(ref, tests.get(g.id) as GroupTests);
    }
  }
  // Page keys are lowercased when the connector's rule is on: GA4 then
  // matches paths without regard to case.
  const c = ask.connector;
  const siteHosts = [...new Set((c.hostnames ?? []).map(normalizeHost).filter(Boolean))];
  const mainHosts =
    siteHosts.length === 0 ? null : c.mergeHostnames !== false ? siteHosts : siteHosts.slice(0, 1);
  const rules: PageRules = {
    caseSensitive: !c.lowercasePaths,
    queryAllowlist: c.queryAllowlist ?? [],
    mergeSlashes: c.mergeSlashes !== false,
    // Each hostname with and without www., and an international one in both
    // its forms (xn--bcher-kva.example and bücher.example).
    hosts:
      mainHosts?.flatMap((h) => {
        const forms = [...new Set([h, domainToUnicode(h) || h])];
        return forms.flatMap((f) => [f, `www.${f}`]);
      }) ?? null,
  };
  const nodes: Node[] = [];
  for (const f of ask.filters) {
    const n = filterNode(f, rules, groups);
    if (typeof n === "string") return n;
    nodes.push(n);
  }
  let filter = and_(nodes);
  // Raw days count a page's (or group's) visitors and visits from pageviews:
  // a visit counts when it viewed a matching page (groupReach in
  // packages/stats groups.ts). GA4's pagePath filter keeps every event on the
  // path (scroll, user_engagement, custom events), so its users and sessions
  // would also count visits with only such events there. Asking for
  // page_view events alone, in the same request, counts what raw days count.
  if (ask.filters.some((f) => GA4_FILTER_DIMENSIONS[f.field] === "pagePath")) {
    // One GA4 row is one event: a page_view can't also be a custom event, and
    // raw days read an event filter as "the visit had that event".
    if (ask.filters.some((f) => f.field === "event"))
      return "GA4 can't be asked for page and event filters together: it tests one event at a time, while a visit counts when it viewed a matching page and had a matching event";
    filter = withPageViews(filter);
  }
  // Too long for one question (GA4_REGEX_MAX_*): the range stays, and why.
  const size = regexSize(filter);
  if (size.expressions > GA4_REGEX_MAX_EXPRESSIONS || size.chars > GA4_REGEX_MAX_TOTAL_CHARS)
    return `${ask.filters.some((f) => f.field === "group") ? `${GROUP_TOO_LARGE}: ` : ""}the page filter is too long to send to GA4 in one question: it needs ${size.chars.toLocaleString("en-US")} characters of page patterns in ${size.expressions} parts, and Pragnatics sends at most ${GA4_REGEX_MAX_TOTAL_CHARS.toLocaleString("en-US")} characters in ${GA4_REGEX_MAX_EXPRESSIONS} parts (so GA4 answers within the time limit; GA4 documents no limit)`;
  const metric: RangeQuestion["metric"] = ask.filters.some((f) => f.field === "event")
    ? "totalUsers"
    : "activeUsers";
  if (filter === true && metric === "activeUsers")
    return { metric, filter: null, key: "site", never: false };
  const body = { metric, filter: typeof filter === "boolean" ? null : filter };
  return {
    ...body,
    key: createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 40),
    never: filter === false,
  };
}
