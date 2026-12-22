// The page rules themselves: their keys, checking a change as sent, comparing and describing them, and reading hostnames as typed. Also the tables and types the other parts share.

import { normalizeHost, TAG_CLICK_IDS } from "@pragnatics/core";
import { type createDb, type Database, type PageRules, pageRulesOf, schema } from "@pragnatics/db";
import { SetupProblem } from "../setup.ts";

export const { connectors, projectConnectors, syncWindowWork } = schema;
export type Connector = typeof connectors.$inferSelect;
export type Conn = Pick<ReturnType<typeof createDb>, "db" | "sql">;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0] | Database;

/** At most this many hostnames and kept query parameters. */
export const PAGE_RULE_LIST_MAX = 50;

export const PAGE_RULE_KEYS = [
  "hostnames",
  "queryAllowlist",
  "lowercasePaths",
  "mergeSlashes",
  "mergeHostnames",
] as const;
export type PageRuleKey = (typeof PAGE_RULE_KEYS)[number];

/**
 * A hostname as typed: `https://www.example.com/blog` and `WWW.Example.com`
 * are `www.example.com`. Throws a SetupProblem when it isn't one.
 */
export function hostnameOf(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new SetupProblem("Each hostname must be text, for example example.com");
  const text = value.trim();
  let host: string;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname;
  } catch {
    throw new SetupProblem(`"${text}" is not a hostname. Write it like example.com`);
  }
  host = host.toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host))
    throw new SetupProblem(`"${text}" is not a hostname. Write it like example.com`);
  return host;
}

/** The hostname of a Search Console or Bing site (`sc-domain:example.com`, `https://www.example.com/`). */
export function siteHost(siteUrl: string): string | null {
  const text = siteUrl.trim();
  if (/^sc-domain:/i.test(text)) return text.slice(10).trim().toLowerCase() || null;
  try {
    return new URL(text).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Adds hostnames to a list, once each (www. and the bare hostname count as one). */
export function addHosts(list: string[], more: Iterable<string | null | undefined>): string[] {
  const out = [...list];
  for (const host of more) {
    if (!host) continue;
    if (!out.some((h) => normalizeHost(h) === normalizeHost(host))) out.push(host.toLowerCase());
  }
  return out;
}

/**
 * Checks page rule changes as sent (API, CLI, add-site form). Unknown keys
 * and wrong values are refused with a SetupProblem that says what to send.
 */
export function checkPageRules(changes: Record<string, unknown>): Partial<PageRules> {
  const out: Partial<PageRules> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (!(PAGE_RULE_KEYS as readonly string[]).includes(key))
      throw new SetupProblem(`Unknown page rule "${key}". Send ${PAGE_RULE_KEYS.join(", ")}`);
    const k = key as PageRuleKey;
    if (k === "hostnames" || k === "queryAllowlist") {
      if (!Array.isArray(value)) throw new SetupProblem(`Send "${k}" as a list`);
      if (value.length > PAGE_RULE_LIST_MAX)
        throw new SetupProblem(`"${k}" takes at most ${PAGE_RULE_LIST_MAX} values`);
      if (k === "hostnames") out.hostnames = addHosts([], value.map(hostnameOf));
      else {
        const names: string[] = [];
        for (const v of value) {
          const name = typeof v === "string" ? v.trim() : "";
          if (!name || name.length > 100 || /[\s&=?#]/.test(name))
            throw new SetupProblem(
              `Query parameters are names like id or page (no spaces, &, =, ? or #), not ${JSON.stringify(v)}`,
            );
          // U+FFFD is also what any broken UTF-8 reads as, so no pattern
          // (GA4's, the re-count's) can say which spellings are this name.
          if (/[\uFFFD]|\p{Cs}/u.test(name))
            throw new SetupProblem(
              `Query parameter names must be whole characters (not U+FFFD or half of a pair): ${JSON.stringify(v)}`,
            );
          if (TAG_CLICK_IDS.includes(name.toLowerCase()))
            throw new SetupProblem(
              `"${name}" is an ad click ID and can't be kept as a query parameter (Pragnatics keeps only the kind of ad click, never its ID).`,
            );
          if (!names.includes(name)) names.push(name);
        }
        out.queryAllowlist = names;
      }
    } else {
      if (typeof value !== "boolean") throw new SetupProblem(`Send "${k}" as true or false`);
      out[k] = value;
    }
  }
  return out;
}

export const sameRules = (a: PageRules, b: PageRules) =>
  JSON.stringify(pageRulesOf(a)) === JSON.stringify(pageRulesOf(b));

/** The page rules that differ between two sets, in PAGE_RULE_KEYS order. */
export const pageRuleDifferences = (a: PageRules, b: PageRules): PageRuleKey[] => {
  const x = pageRulesOf(a);
  const y = pageRulesOf(b);
  return PAGE_RULE_KEYS.filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
};

/** A page rule in words, for messages: "Treat /About and /about as the same page: yes". */
export function describePageRule(key: PageRuleKey, rules: PageRules): string {
  const r = pageRulesOf(rules);
  const yes = (v: boolean) => (v ? "yes" : "no");
  switch (key) {
    case "hostnames":
      return `hostnames: ${r.hostnames.join(", ") || "none"}`;
    case "queryAllowlist":
      return `query parameters kept: ${r.queryAllowlist.join(", ") || "none"}`;
    case "lowercasePaths":
      return `/About and /about are one page: ${yes(r.lowercasePaths)}`;
    case "mergeSlashes":
      return `/page and /page/ are one page: ${yes(r.mergeSlashes)}`;
    case "mergeHostnames":
      return `all hostnames are one site: ${yes(r.mergeHostnames)}`;
  }
}
