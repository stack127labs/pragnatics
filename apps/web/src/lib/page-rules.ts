// Page rules: how a site's addresses become pages. Asked once when a project's first website
// connector is added (pre-filled from the site, so most people just go on),
// and changed later in the project's settings.
//
//   POST  /api/projects/ID/connectors/page-rules  (the add body)  → PageRulesSuggestion
//   GET   /api/projects/ID/page-rules                             → PageRulesAnswer
//   PATCH /api/projects/ID/page-rules  { changed rules }          → PageRulesAnswer

export interface PageRules {
  /** The site's own hostnames, main one first. */
  hostnames: string[];
  /** Query parameters kept in page addresses (`id` keeps /product?id=1 apart from ?id=2). */
  queryAllowlist: string[];
  lowercasePaths: boolean;
  mergeSlashes: boolean;
  mergeHostnames: boolean;
}

export interface PageRulesSuggestion {
  /** The project already has website connectors: a new one copies their rules. */
  fromProject: boolean;
  rules: PageRules;
  /** The same path in two spellings found in the site's data (so case is kept). */
  sameCase: [string, string] | null;
}

export interface PageRulesAnswer {
  rules: PageRules;
  connectors: {
    id: string;
    name: string;
    type: string;
    recount: { since: string; error: string | null } | null;
  }[];
  notes: string[];
  canChange: boolean;
  reason: string | null;
}

/** The rules as the form edits them: lists as typed text. */
export interface PageRulesDraft {
  hostnames: string;
  queryAllowlist: string;
  lowercasePaths: boolean;
  mergeSlashes: boolean;
  mergeHostnames: boolean;
}

export const DEFAULT_PAGE_RULES: PageRules = {
  hostnames: [],
  queryAllowlist: [],
  lowercasePaths: true,
  mergeSlashes: true,
  mergeHostnames: false,
};

/** A typed list: values split by commas, spaces or lines, each once. */
export function parseList(text: string): string[] {
  const out: string[] = [];
  for (const part of text.split(/[\s,]+/)) {
    const value = part.trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

export const toDraft = (rules: PageRules): PageRulesDraft => ({
  hostnames: rules.hostnames.join(", "),
  queryAllowlist: rules.queryAllowlist.join(", "),
  lowercasePaths: rules.lowercasePaths,
  mergeSlashes: rules.mergeSlashes,
  mergeHostnames: rules.mergeHostnames,
});

export const fromDraft = (draft: PageRulesDraft): PageRules => ({
  hostnames: parseList(draft.hostnames),
  queryAllowlist: parseList(draft.queryAllowlist),
  lowercasePaths: draft.lowercasePaths,
  mergeSlashes: draft.mergeSlashes,
  mergeHostnames: draft.mergeHostnames,
});

/** Only the rules that differ, for a PATCH. */
export function changedRules(before: PageRules, after: PageRules): Partial<PageRules> {
  const out: Partial<PageRules> = {};
  for (const key of Object.keys(after) as (keyof PageRules)[])
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      (out as Record<string, unknown>)[key] = after[key];
  return out;
}

/** The yes/no rules, in the order the forms show them. */
export const PAGE_RULE_TOGGLES = [
  {
    key: "lowercasePaths",
    label: "Treat /About and /about as the same page",
    help: "Turn off when your site has different pages at /Guide and /guide.",
  },
  {
    key: "mergeSlashes",
    label: "Treat /page and /page/ as the same page",
    help: "Also /docs/index.html and /docs. Turn off when your site shows different pages at each.",
  },
  {
    key: "mergeHostnames",
    label: "Treat all hostnames as one site",
    help: "Off: pages on a hostname after the first keep it in their name, like docs.example.com/help. www.example.com and example.com are always one site.",
  },
] as const satisfies readonly { key: keyof PageRules; label: string; help: string }[];

/** One short line about the rules, for the closed section. */
export function pageRulesSummary(rules: PageRules): string {
  const parts = [
    rules.hostnames.length ? rules.hostnames.join(", ") : "Any hostname",
    rules.lowercasePaths ? "case ignored" : "case kept",
    rules.mergeSlashes ? "end slash ignored" : "end slash kept",
  ];
  if (rules.queryAllowlist.length)
    parts.push(`keeps ${rules.queryAllowlist.map((q) => `?${q}=`).join(" ")}`);
  return parts.join(" · ");
}

/**
 * Whether an add form's Connect waits for its page rules (disabled in its
 * place): the form knows what it reads (`asking`), the project's other
 * connectors don't decide them (`decided`), and the suggestion isn't there
 * yet. Then an add would go without the rules the form shows.
 */
export const rulesPending = (
  asking: boolean,
  decided: boolean,
  suggestion: PageRulesSuggestion | null,
) => asking && !decided && suggestion === null;

/** Something asked for one request: what the form read (its body as JSON) when it asked. */
export interface Answered<T> {
  signature: string;
  value: T;
}

/**
 * What was answered for the request the form makes now (`signature`, null
 * when it has nothing to read), or null: an answer for another request (the
 * site chosen before) never stands for this one, so Connect waits for its
 * own suggestion and never sends one site with another's rules.
 */
export const answerFor = <T>(answer: Answered<T> | null, signature: string | null): T | null =>
  answer !== null && signature !== null && answer.signature === signature ? answer.value : null;
