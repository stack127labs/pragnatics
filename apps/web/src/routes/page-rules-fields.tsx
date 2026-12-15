// The page rule fields (lib/page-rules.ts), shared by the add forms (a
// project's first website connector) and the project's settings. The toggles
// are a fixed list with their help always shown, so nothing moves as they
// change.

import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { InfoTip } from "../components/report/InfoTip.tsx";
import type { ConnectorAddBody, PageRulesBody, Project } from "../lib/api.ts";
import { ApiError, api } from "../lib/api.ts";
import { connectorsPath, connectorsQuery, json } from "../lib/connectors.ts";
import {
  type Answered,
  answerFor,
  DEFAULT_PAGE_RULES,
  fromDraft,
  PAGE_RULE_TOGGLES,
  type PageRules,
  type PageRulesDraft,
  type PageRulesSuggestion,
  pageRulesSummary,
  rulesPending,
  toDraft,
} from "../lib/page-rules.ts";
import { Checkbox } from "../ui/supabase/src/components/shadcn/ui/checkbox.tsx";
import { Field } from "./auth/parts.tsx";
import { Guide } from "./connectors/parts.tsx";

export function PageRulesFields({
  draft,
  onChange,
  disabled,
  sameCase,
}: {
  draft: PageRulesDraft;
  onChange: (next: PageRulesDraft) => void;
  disabled: boolean;
  /** Two spellings of one path found in the site's data, shown under the case rule. */
  sameCase?: [string, string] | null;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-4">
      <Field
        label="Hostnames"
        placeholder="example.com, docs.example.com"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={draft.hostnames}
        disabled={disabled}
        onChange={(e) => onChange({ ...draft, hostnames: e.target.value })}
        description={
          <>
            Main domain first, separated by commas. No need for www.
            <InfoTip label="About hostnames" className="ml-1 align-middle">
              Visits to other domains are kept apart and ignored by the Pragnatics script.
            </InfoTip>
          </>
        }
      />
      <Field
        label="Query parameters to keep"
        placeholder="id, page"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={draft.queryAllowlist}
        disabled={disabled}
        onChange={(e) => onChange({ ...draft, queryAllowlist: e.target.value })}
        description="Separate names with commas. The Pragnatics script keeps only the kind of ad click, never its ID."
      />
      <div className="flex flex-col gap-2">
        {PAGE_RULE_TOGGLES.map((t) => (
          <label
            key={t.key}
            htmlFor={`${id}-${t.key}`}
            className="flex cursor-pointer items-start gap-3 rounded-md border border-default bg-surface-100 px-4 py-3"
          >
            <Checkbox
              id={`${id}-${t.key}`}
              checked={draft[t.key]}
              onCheckedChange={(v) => onChange({ ...draft, [t.key]: v === true })}
              disabled={disabled}
              className="mt-0.5"
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm text-foreground">{t.label}</span>
              <span className="text-sm text-foreground-lighter">
                {t.key === "lowercasePaths" && sameCase
                  ? `Your site has both ${sameCase[0]} and ${sameCase[1]}, so this starts off.`
                  : t.help}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

/** The add body without its name: what the page rule suggestion reads. */
type SuggestBody = Exclude<ConnectorAddBody, { type: "github" }>;

/**
 * The page rules for a site being added: suggested from the site once the
 * form has what to read it with (`body`, null before), then as edited.
 * `extra()` is what to add to the add body (nothing when the project's other
 * connectors decide the rules).
 */
export function usePageRules(
  project: Project,
  body: SuggestBody | null,
  /** Show the (closed) section already, before `body` is known, so nothing moves when it is. */
  reserve = false,
) {
  // A project with website connectors already: they decide, nothing to ask
  // (known from the list the form already has, so the section never shows late).
  const connectors = useQuery(connectorsQuery(project.id)).data?.connectors;
  const decided = connectors?.some((c) => c.type !== "github") ?? true;
  // Asked again only when what is read changes (not on every render).
  const signature = body ? JSON.stringify(body) : null;
  // The suggestion, and the rules as edited, each kept with the request it
  // answers: when the site changes they are not this one's (answerFor), so
  // the fields show the defaults and Connect waits for the new site's.
  const [answer, setAnswer] = useState<Answered<PageRulesSuggestion> | null>(null);
  const [edited, setEdited] = useState<Answered<PageRulesDraft> | null>(null);
  const suggestion = decided ? null : answerFor(answer, signature);
  const draft = answerFor(edited, signature) ?? toDraft(suggestion?.rules ?? DEFAULT_PAGE_RULES);
  const setDraft = (next: PageRulesDraft) => {
    if (signature !== null) setEdited({ signature, value: next });
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `signature` stands for `body`.
  useEffect(() => {
    setAnswer(null);
    setEdited(null);
    if (!body || decided || signature === null) return;
    let live = true;
    // An answer is kept only for the request that asked it (`live`, and its signature).
    api<PageRulesSuggestion>(`${connectorsPath(project.id)}/page-rules`, json("POST", body))
      .then((value) => {
        if (live) setAnswer({ signature, value });
      })
      // Without a suggestion the defaults stay: the add still works.
      .catch(() => {
        if (live)
          setAnswer({
            signature,
            value: { fromProject: false, rules: DEFAULT_PAGE_RULES, sameCase: null },
          });
      });
    return () => {
      live = false;
    };
  }, [project.id, signature, decided]);
  return {
    /** The section is shown: the form has what to read the site with, and this is the project's first. */
    shown: (body !== null || reserve) && !decided,
    suggestion,
    /** Reading the suggestion from the site. */
    waiting: body !== null && !decided,
    /**
     * The suggestion isn't there yet: Connect waits (disabled, in its
     * place), so an add never goes without the rules the form shows.
     */
    pending: rulesPending(body !== null, decided, suggestion),
    draft,
    setDraft,
    extra: (): Partial<PageRules> =>
      suggestion && !suggestion.fromProject ? fromDraft(draft) : {},
  };
}

/**
 * A connector already in Pragnatics whose page rules differ from the
 * project's (the add answered 409 page_rules_differ): which set both keep.
 * Connect waits until one is chosen; the choice goes with the next add.
 */
export function useLinkRules(
  /** What is being connected: when it changes, the question goes. */
  about: unknown,
) {
  const [differ, setDiffer] = useState<string | null>(null);
  const [choice, setChoice] = useState<"project" | "connector" | null>(null);
  const signature = JSON.stringify(about ?? null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `signature` stands for `about`.
  useEffect(() => {
    setDiffer(null);
    setChoice(null);
  }, [signature]);
  return {
    /** The add's error: true when it asked which page rules to keep (shown by LinkRulesChoice). */
    caught(error: unknown) {
      if (!(error instanceof ApiError && error.code === "page_rules_differ")) return false;
      setDiffer(error.message);
      setChoice(null);
      return true;
    },
    /** Asked and not chosen yet: Connect waits. */
    pending: differ !== null && choice === null,
    differ,
    choice,
    setChoice,
    extra: (): Pick<PageRulesBody, "pageRules"> => (choice ? { pageRules: choice } : {}),
  };
}

/** The choice useLinkRules asks for: nothing until an add asked it. */
export function LinkRulesChoice({
  state,
  disabled,
}: {
  state: ReturnType<typeof useLinkRules>;
  disabled: boolean;
}) {
  const id = useId();
  if (!state.differ) return null;
  const options = [
    {
      value: "project" as const,
      label: "Keep this project's page rules",
      help: "The connector changes to this project's rules, in every project that uses it.",
    },
    {
      value: "connector" as const,
      label: "Use the connector's page rules",
      help: "This project's connectors change to the connector's rules.",
    },
  ];
  return (
    <div className="flex flex-col gap-2" role="radiogroup" aria-label="Page rules to keep">
      <p className="text-sm text-foreground-light">{state.differ}</p>
      {options.map((o) => (
        <label
          key={o.value}
          htmlFor={`${id}-${o.value}`}
          className="flex cursor-pointer items-start gap-3 rounded-md border border-default bg-surface-100 px-4 py-3"
        >
          <input
            id={`${id}-${o.value}`}
            type="radio"
            name={`${id}-rules`}
            value={o.value}
            checked={state.choice === o.value}
            disabled={disabled}
            onChange={() => state.setChoice(o.value)}
            className="mt-1"
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-sm text-foreground">{o.label}</span>
            <span className="text-sm text-foreground-lighter">{o.help}</span>
          </span>
        </label>
      ))}
    </div>
  );
}

/**
 * The add forms' quiet section: closed, one line saying what was filled in;
 * open to change. Nothing when the project's other connectors decide.
 */
export function PageRulesSection({
  state,
  disabled,
}: {
  state: ReturnType<typeof usePageRules>;
  disabled: boolean;
}) {
  const { shown, suggestion, draft, setDraft } = state;
  if (!shown || suggestion?.fromProject) return null;
  return (
    <Guide title="Page addresses">
      <p className="mb-1">
        How visits are filed under pages. Filled in from your site; you can change it later in the
        project's settings.
      </p>
      {/* The fields are there while the site is read too (not to be changed
          yet), so the form keeps its height and Connect never moves when
          the suggestion arrives. */}
      <p className="mb-4 truncate text-foreground-lighter">
        {suggestion
          ? pageRulesSummary(fromDraft(draft))
          : state.waiting
            ? "Reading your site's addresses…"
            : "Choose what to connect first."}
      </p>
      <PageRulesFields
        draft={draft}
        onChange={setDraft}
        disabled={disabled || !suggestion}
        sameCase={suggestion?.sameCase}
      />
    </Guide>
  );
}
