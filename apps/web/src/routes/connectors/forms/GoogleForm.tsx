// The add form for Google Search Console and Google Analytics 4.

import { type FormEvent, useState } from "react";
import type { ConnectorAddBody, Ga4Check, GscCheck } from "../../../lib/api.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import { FormError } from "../../auth/parts.tsx";
import {
  LinkRulesChoice,
  PageRulesSection,
  useLinkRules,
  usePageRules,
} from "../../page-rules-fields.tsx";
import {
  type Choice,
  ChoiceList,
  CopyEmail,
  FlowCard,
  FormHeader,
  footerButton,
  Guide,
  keyMissing,
  OutLink,
  onlyChoice,
  type ServiceAccountKey,
  ServiceAccountKeyField,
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
// Google Search Console and Google Analytics 4
// ---------------------------------------------------------------------------

const GSC_PERMISSIONS: Record<string, string> = {
  siteOwner: "Owner",
  siteFullUser: "Full user",
  siteRestrictedUser: "Restricted user",
  siteUnverifiedUser: "Not verified",
};

const CLOUD = "https://console.cloud.google.com";

const googleChoices = (result: GscCheck | Ga4Check): Choice[] =>
  "sites" in result
    ? result.sites.map((s) => ({
        value: s.siteUrl,
        title: s.siteUrl,
        mono: true,
        line: GSC_PERMISSIONS[s.permission] ?? s.permission,
        disabledReason: s.alreadyInProject ? "Already in this project" : undefined,
      }))
    : result.properties.map((p) => ({
        value: p.id,
        title: p.name,
        line: `Property ${p.id}${p.account ? ` · ${p.account}` : ""}`,
        disabledReason: p.alreadyInProject ? "Already in this project" : undefined,
      }));

export function GoogleForm({
  type,
  project,
  secondary,
  onAdded,
}: FormProps & { type: "gsc" | "ga4" }) {
  const gsc = type === "gsc";
  const [key, setKey] = useState<ServiceAccountKey | null>(null);
  const [keyError, setKeyError] = useState<string>();
  const [result, setResult] = useState<GscCheck | Ga4Check | null>(null);
  const [choice, setChoice] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const name = useNameField(project, type);

  const choices = result ? googleChoices(result) : [];
  const none = result !== null && choices.length === 0;
  const picked = key && result && !none && choice ? choice : null;
  const rules = usePageRules(
    project,
    picked && key
      ? gsc
        ? { type: "gsc", key: key.text, siteUrl: picked }
        : { type: "ga4", key: key.text, propertyId: picked }
      : null,
    result !== null && !none,
  );
  const link = useLinkRules(picked);
  /** Connect waits for the page rules: the suggestion, or which set to keep. */
  const rulesWait = rules.pending || link.pending;

  const runCheck = async () => {
    if (!key) {
      setKeyError(keyError ?? keyMissing);
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      const answer = await check<GscCheck | Ga4Check>(project, { type, key: key.text });
      setResult(answer);
      // Keep the choice when it's still there; one to pick from: pick it.
      const next = googleChoices(answer);
      setChoice((c) =>
        next.some((x) => x.value === c && !x.disabledReason) ? c : onlyChoice(next),
      );
    } catch (error) {
      setFailed(message(error));
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    const given = name.valid();
    if (!key || !choice || !given || rulesWait) return;
    setBusy(true);
    setFailed(null);
    try {
      const extra = { ...rules.extra(), ...link.extra() };
      const body: ConnectorAddBody = gsc
        ? { type: "gsc", key: key.text, siteUrl: choice, name: given, ...extra }
        : { type: "ga4", key: key.text, propertyId: choice, name: given, ...extra };
      onAdded([await add(project, body)]);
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

  const where = gsc ? "Search Console" : "Google Analytics";
  const role = gsc ? "Restricted" : "Viewer";
  const thing = gsc ? "site" : "property";

  return (
    <FlowCard
      onSubmit={submit}
      header={
        <FormHeader
          type={type}
          title={gsc ? "Connect Google Search Console" : "Connect Google Analytics 4"}
          line={
            gsc
              ? "Searches, clicks, impressions and positions on Google."
              : "Visitors, pages, sources and key events from a GA4 property."
          }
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
        title={
          result
            ? `Could not connect ${gsc ? "Google Search Console" : "Google Analytics 4"}`
            : "Could not check the key"
        }
        message={failed}
      />
      <Step n={1} title="Service account key">
        <ServiceAccountKeyField
          value={key}
          onChange={(k) => {
            setKey(k);
            setResult(null);
            setChoice("");
            setFailed(null);
          }}
          error={keyError}
          onError={setKeyError}
          disabled={busy}
        />
        <Guide title="How to get a key">
          <Steps>
            <li>
              In <OutLink href={`${CLOUD}/projectselector2/home/dashboard`}>Google Cloud</OutLink>,
              pick or create a project and turn on the{" "}
              {gsc ? (
                <OutLink href={`${CLOUD}/apis/library/searchconsole.googleapis.com`}>
                  Google Search Console API
                </OutLink>
              ) : (
                <>
                  <OutLink href={`${CLOUD}/apis/library/analyticsdata.googleapis.com`}>
                    Google Analytics Data API
                  </OutLink>{" "}
                  and the{" "}
                  <OutLink href={`${CLOUD}/apis/library/analyticsadmin.googleapis.com`}>
                    Admin API
                  </OutLink>
                </>
              )}
              .
            </li>
            <li>
              Make a <OutLink href={`${CLOUD}/iam-admin/serviceaccounts`}>service account</OutLink>.
              It needs no roles.
            </li>
            <li>Open it, then Keys → Add key → Create new key → JSON. A file downloads.</li>
            <li>
              {gsc
                ? "In Search Console, open Settings → Users and permissions → Add user. Paste the service account's email and pick Restricted."
                : "In Google Analytics, open Admin → Property access management → Add users. Paste the service account's email and pick Viewer."}
            </li>
          </Steps>
          <p className="mt-3 text-foreground-lighter">
            One key can serve both Search Console and Google Analytics 4.
          </p>
        </Guide>
      </Step>

      {result && (
        <Step
          n={2}
          title={gsc ? "Choose a site" : "Choose a property"}
          className="border-t border-default pt-6 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none"
        >
          {none ? (
            <Alert variant="warning">
              <AlertTitle>
                This key can't read any {gsc ? "Search Console sites" : "GA4 properties"} yet
              </AlertTitle>
              <AlertDescription className="flex flex-col gap-3">
                <p className="leading-normal">
                  Add this email in {where} as a <strong className="font-medium">{role}</strong>
                  {gsc ? " user" : ""}, then check again. It can take a minute to work.
                </p>
                <CopyEmail email={result.email} />
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <ChoiceList
                label={gsc ? "Site" : "Property"}
                choices={choices}
                value={choice}
                onChange={setChoice}
                disabled={busy}
              />
              <div className="flex flex-col gap-2 text-sm text-foreground-lighter">
                <p className="leading-normal">
                  Missing a {thing}? Add this email to it in {where} as a {role}
                  {gsc ? " user" : ""}, then{" "}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runCheck()}
                    className="rounded-sm text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted disabled:opacity-50"
                  >
                    check again
                  </button>
                  .
                </p>
                <CopyEmail email={result.email} />
              </div>
              <NameInput field={name} disabled={busy} />
              <PageRulesSection state={rules} disabled={busy} />
              <LinkRulesChoice state={link} disabled={busy} />
            </>
          )}
        </Step>
      )}
    </FlowCard>
  );
}
