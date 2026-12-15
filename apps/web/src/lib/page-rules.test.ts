import { describe, expect, it } from "vitest";
import {
  answerFor,
  changedRules,
  DEFAULT_PAGE_RULES,
  fromDraft,
  pageRulesSummary,
  parseList,
  rulesPending,
  toDraft,
} from "./page-rules.ts";

describe("page rules in the forms", () => {
  it("reads typed lists with commas, spaces or lines, each once", () => {
    expect(parseList("example.com, docs.example.com\nexample.com")).toEqual([
      "example.com",
      "docs.example.com",
    ]);
    expect(parseList("  ")).toEqual([]);
  });

  it("sends only what changed", () => {
    const before = { ...DEFAULT_PAGE_RULES, hostnames: ["example.com"] };
    const draft = toDraft(before);
    expect(changedRules(before, fromDraft(draft))).toEqual({});
    expect(
      changedRules(before, fromDraft({ ...draft, queryAllowlist: "id", lowercasePaths: false })),
    ).toEqual({ queryAllowlist: ["id"], lowercasePaths: false });
  });

  it("says in one line what was filled in", () => {
    expect(pageRulesSummary({ ...DEFAULT_PAGE_RULES, hostnames: ["example.com"] })).toBe(
      "example.com · case ignored · end slash ignored",
    );
    expect(
      pageRulesSummary({ ...DEFAULT_PAGE_RULES, lowercasePaths: false, queryAllowlist: ["id"] }),
    ).toBe("Any hostname · case kept · end slash ignored · keeps ?id=");
  });

  it("keeps Connect waiting until the suggested rules are there, so an add never goes without them", () => {
    const suggestion = { fromProject: false, rules: DEFAULT_PAGE_RULES, sameCase: null };
    // Reading the site: Connect waits.
    expect(rulesPending(true, false, null)).toBe(true);
    expect(rulesPending(true, false, suggestion)).toBe(false);
    // Nothing to read yet, or the project's connectors decide: nothing to wait for.
    expect(rulesPending(false, false, null)).toBe(false);
    expect(rulesPending(true, true, null)).toBe(false);
  });

  it("never lets one site's suggestion stand for another chosen meanwhile", () => {
    const siteA = JSON.stringify({ type: "gsc", key: "k", siteUrl: "sc-domain:example.com" });
    const siteB = JSON.stringify({ type: "gsc", key: "k", siteUrl: "sc-domain:example.org" });
    const forA = {
      signature: siteA,
      value: {
        fromProject: false,
        rules: { ...DEFAULT_PAGE_RULES, hostnames: ["example.com"] },
        sameCase: null,
      },
    };
    expect(answerFor(forA, siteA)).toBe(forA.value);
    // Site B chosen while its suggestion is read: none yet, so Connect waits.
    const now = answerFor(forA, siteB);
    expect(now).toBeNull();
    expect(rulesPending(true, false, now)).toBe(true);
    // Nothing to read: nothing stands.
    expect(answerFor(forA, null)).toBeNull();
    expect(answerFor(null, siteA)).toBeNull();
  });
});
