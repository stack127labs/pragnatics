// The Bing Webmaster Tools add form.

import { type FormEvent, useState } from "react";
import type { BingCheck } from "../../../lib/api.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import { FormError, PasswordField } from "../../auth/parts.tsx";
import {
  LinkRulesChoice,
  PageRulesSection,
  useLinkRules,
  usePageRules,
} from "../../page-rules-fields.tsx";
import {
  type Choice,
  ChoiceList,
  FlowCard,
  FormHeader,
  footerButton,
  Guide,
  OutLink,
  onlyChoice,
  Step,
  Steps,
} from "../parts.tsx";
import {
  add,
  check,
  Footer,
  type FormProps,
  message,
  NameInput,
  useNameField,
} from "./form-parts.tsx";

// ---------------------------------------------------------------------------
// Bing Webmaster Tools
// ---------------------------------------------------------------------------

const bingChoices = (sites: BingCheck["sites"]): Choice[] =>
  sites.map((s) => ({
    value: s.url,
    title: s.url,
    mono: true,
    disabledReason: s.alreadyInProject
      ? "Already in this project"
      : !s.verified
        ? "Not verified in Bing Webmaster Tools"
        : undefined,
  }));

export function BingForm({ project, secondary, onAdded }: FormProps) {
  const [apiKey, setApiKey] = useState("");
  const [keyError, setKeyError] = useState<string>();
  const [result, setResult] = useState<BingCheck | null>(null);
  const [choice, setChoice] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const name = useNameField(project, "bing");

  const choices = bingChoices(result?.sites ?? []);
  const none = result !== null && choices.every((c) => c.disabledReason !== undefined);
  const rules = usePageRules(
    project,
    result && !none && choice ? { type: "bing", apiKey: apiKey.trim(), siteUrl: choice } : null,
    result !== null && !none,
  );
  const link = useLinkRules(choice);
  /** Connect waits for the page rules: the suggestion, or which set to keep. */
  const rulesWait = rules.pending || link.pending;

  const runCheck = async () => {
    if (!apiKey.trim()) {
      setKeyError("API key is required");
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      const answer = await check<BingCheck>(project, { type: "bing", apiKey: apiKey.trim() });
      setResult(answer);
      setChoice(onlyChoice(bingChoices(answer.sites)));
    } catch (error) {
      setFailed(message(error));
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    const given = name.valid();
    if (!choice || !given || rulesWait) return;
    setBusy(true);
    setFailed(null);
    try {
      onAdded([
        await add(project, {
          type: "bing",
          apiKey: apiKey.trim(),
          siteUrl: choice,
          name: given,
          ...rules.extra(),
          ...link.extra(),
        }),
      ]);
    } catch (error) {
      if (!name.refused(error) && !link.caught(error)) setFailed(message(error));
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    void (!result || none ? runCheck() : connect());
  };

  return (
    <FlowCard
      onSubmit={submit}
      header={
        <FormHeader
          type="bing"
          title="Connect Bing Webmaster Tools"
          line="Searches, clicks, positions and crawl problems on Bing."
        />
      }
      footer={
        <Footer secondary={secondary}>
          <Button
            type="submit"
            variant="primary"
            size="large"
            loading={busy}
            disabled={result !== null && !none && (!choice || rulesWait)}
            className={footerButton}
          >
            {!result ? "Check key" : none ? "Check again" : "Connect"}
          </Button>
        </Footer>
      }
    >
      <FormError
        title={result ? "Could not connect Bing Webmaster Tools" : "Could not check the key"}
        message={failed}
      />
      <Step n={1} title="API key">
        <PasswordField
          label="API key"
          secretName="API key"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={apiKey}
          disabled={busy}
          autoFocus
          error={keyError}
          onChange={(e) => {
            setApiKey(e.target.value);
            setKeyError(undefined);
            setResult(null);
            setChoice("");
          }}
          description="One key reads every site in that Bing Webmaster Tools account."
        />
        <Guide title="Where to find the API key">
          <Steps>
            <li>
              Open <OutLink href="https://www.bing.com/webmasters">Bing Webmaster Tools</OutLink>{" "}
              and sign in.
            </li>
            <li>Open Settings (the gear, top right) → API access → API key.</li>
            <li>Generate a key, copy it and paste it here.</li>
          </Steps>
        </Guide>
      </Step>

      {result && (
        <Step
          n={2}
          title="Choose a site"
          className="border-t border-default pt-6 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none"
        >
          {result.sites.length === 0 ? (
            <Alert variant="warning">
              <AlertTitle>This Bing account has no sites</AlertTitle>
              <AlertDescription>
                Add and verify the site in Bing Webmaster Tools, then check again.
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <ChoiceList
                label="Site"
                choices={choices}
                value={choice}
                onChange={setChoice}
                disabled={busy}
              />
              {none ? (
                <p className="text-sm text-foreground-lighter leading-normal">
                  None of these can be added. Verify the site in Bing Webmaster Tools, then check
                  again.
                </p>
              ) : (
                <>
                  <NameInput field={name} disabled={busy} />
                  <PageRulesSection state={rules} disabled={busy} />
                  <LinkRulesChoice state={link} disabled={busy} />
                </>
              )}
            </>
          )}
        </Step>
      )}
    </FlowCard>
  );
}
