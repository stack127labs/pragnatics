// The add forms, one per service (the ad networks': ads-forms.tsx). Each checks first (POST .../connectors/check,
// which saves nothing), then connects (POST .../connectors). The API checks
// again live before it saves. Keys stay in this screen's state only.

import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { ChoiceGroup, OptionCard } from "../../components/choice.tsx";
import type {
  BingCheck,
  ConnectorAddBody,
  ConnectorAdded,
  ConnectorCheckBody,
  ConnectorType,
  Ga4Check,
  GitHubCheck,
  GscCheck,
  Project,
  UmamiAddressCheck,
  UmamiCheck,
} from "../../lib/api.ts";
import { ApiError, api } from "../../lib/api.ts";
import { connectorNameError, isNameRefusal, suggestedName } from "../../lib/connector-name.ts";
import { connectorsPath, connectorsQuery, formatDate, json } from "../../lib/connectors.ts";
import { isUmamiCloud, umamiAddress } from "../../lib/umami-address.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import { Field, FormError, PasswordField } from "../auth/parts.tsx";
import {
  LinkRulesChoice,
  PageRulesSection,
  useLinkRules,
  usePageRules,
} from "../page-rules-fields.tsx";
import {
  type Choice,
  ChoiceList,
  CopyEmail,
  emptyUmamiAuth,
  FlowCard,
  FooterButtons,
  FormHeader,
  footerButton,
  GITHUB_TOKEN_DOCS,
  Guide,
  keyMissing,
  OutLink,
  onlyChoice,
  parseRepo,
  ResultLine,
  ResultList,
  type ServiceAccountKey,
  ServiceAccountKeyField,
  Step,
  Steps,
  type UmamiAuth,
  UmamiAuthFields,
  umamiAuthBody,
  umamiAuthErrors,
} from "./parts.tsx";

export interface FormProps {
  project: Project;
  /** The footer's left side: Back, Skip for now or Cancel. */
  secondary: ReactNode;
  onAdded: (results: ConnectorAdded[]) => void;
}

export const check = <T,>(project: Project, body: ConnectorCheckBody) =>
  api<T>(`${connectorsPath(project.id)}/check`, json("POST", body));

export const add = (project: Project, body: ConnectorAddBody) =>
  api<ConnectorAdded>(connectorsPath(project.id), json("POST", body));

export const message = (error: unknown) => (error as Error).message;

export function Footer({ secondary, children }: { secondary: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="flex flex-col gap-3 md:flex-row">{secondary}</div>
      <FooterButtons>{children}</FooterButtons>
    </>
  );
}

// ---------------------------------------------------------------------------
// Name: the connector's own name, last before Connect
// ---------------------------------------------------------------------------

/**
 * The Name field's state. It starts as the suggested name ("Example Umami",
 * numbered when the project already has one) until the person types.
 */
export function useNameField(project: Project, type: ConnectorType) {
  const taken = useQuery(connectorsQuery(project.id)).data?.connectors.map((c) => c.name);
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const value = typed ?? suggestedName(project.name, type, taken);
  return {
    value,
    error,
    onChange: (next: string) => {
      setTyped(next);
      setError(undefined);
    },
    /** The name to send, or undefined after putting the problem under the field. */
    valid: (): string | undefined => {
      const problem = connectorNameError(value);
      setError(problem ?? undefined);
      return problem ? undefined : value.trim();
    },
    /** A refusal about the name goes under the field; true when it did. */
    refused: (error: unknown): boolean => {
      if (!isNameRefusal(error)) return false;
      setError((error as Error).message);
      return true;
    },
  };
}

type NameState = ReturnType<typeof useNameField>;

export function NameInput({ field, disabled }: { field: NameState; disabled: boolean }) {
  return (
    <Field
      label="Name"
      autoComplete="off"
      value={field.value}
      disabled={disabled}
      error={field.error}
      onChange={(e) => field.onChange(e.target.value)}
      description="To tell connectors apart. You can change it later."
    />
  );
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

interface RepoRow {
  id: number;
  repo: string;
  error?: string;
  check?: GitHubCheck;
  /** The API's message once it's added; the row is then done. */
  added?: string;
}

export function GitHubForm({ project, secondary, onAdded }: FormProps) {
  const [rows, setRows] = useState<RepoRow[]>([{ id: 0, repo: "" }]);
  const nextId = useRef(1);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ConnectorAdded[]>([]);

  const open = rows.filter((r) => !r.added);
  const filled = open.filter((r) => r.repo.trim());
  const needsCheck = filled.length === 0 || filled.some((r) => !r.check);
  const toAdd = filled.filter((r) => r.check && !r.check.alreadyInProject);

  const patch = (id: number, change: Partial<RepoRow>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...change } : r)));

  const runCheck = async () => {
    // Quick checks here first: the form and repeats.
    const seen = new Set<string>();
    let bad = false;
    const next = rows.map((r) => {
      if (r.added || !r.repo.trim()) return r;
      const name = parseRepo(r.repo);
      const key = name?.toLowerCase();
      const error = !name
        ? "Write it as owner/name, or paste the repo's link."
        : key && seen.has(key)
          ? "This repo is already in the list."
          : undefined;
      if (key) seen.add(key);
      if (error) bad = true;
      return error ? { ...r, error, check: undefined } : r;
    });
    if (filled.length === 0) {
      const first = next.find((r) => !r.added);
      if (first) first.error = "Enter a repo";
      bad = true;
    }
    setRows(next);
    if (bad) return;

    setBusy(true);
    for (const row of next) {
      if (row.added || !row.repo.trim() || row.check) continue;
      try {
        const result = await check<GitHubCheck>(project, {
          type: "github",
          repo: parseRepo(row.repo) ?? row.repo.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
        });
        patch(row.id, { check: result, error: undefined });
      } catch (error) {
        patch(row.id, { error: message(error), check: undefined });
      }
    }
    setBusy(false);
  };

  const connect = async () => {
    setBusy(true);
    const done = [...results];
    let failedAny = false;
    for (const row of toAdd) {
      try {
        const result = await add(project, {
          type: "github",
          repo: row.check?.repo.fullName ?? row.repo.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
        });
        done.push(result);
        patch(row.id, { added: result.message, error: undefined });
      } catch (error) {
        if (error instanceof ApiError && error.code === "already_in_project" && row.check) {
          // Added meanwhile (another tab, the CLI): skip it like the check would.
          patch(row.id, { check: { ...row.check, alreadyInProject: true } });
          continue;
        }
        failedAny = true;
        patch(row.id, { error: message(error) });
      }
    }
    setResults(done);
    setBusy(false);
    if (!failedAny && done.length > 0) onAdded(done);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    void (needsCheck ? runCheck() : connect());
  };

  const addRow = () => {
    setRows((rs) => [...rs, { id: nextId.current++, repo: "" }]);
  };

  const checkLabel = filled.length > 1 ? "Check repos" : "Check repo";
  const connectLabel = toAdd.length > 1 ? `Connect ${toAdd.length} repos` : "Connect";

  return (
    <FlowCard
      onSubmit={submit}
      header={
        <FormHeader
          type="github"
          title="Connect GitHub"
          line="Stars, forks, issues, releases and, with a token, traffic."
        />
      }
      footer={
        <Footer secondary={results.length > 0 ? null : secondary}>
          {results.length > 0 && (
            <Button
              type="button"
              variant="default"
              size="large"
              disabled={busy}
              className={footerButton}
              onClick={() => onAdded(results)}
            >
              Finish without the rest
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            size="large"
            loading={busy}
            disabled={!needsCheck && toAdd.length === 0}
            className={footerButton}
          >
            {needsCheck ? checkLabel : connectLabel}
          </Button>
        </Footer>
      }
    >
      <div className="flex flex-col gap-5">
        {rows.map((row, i) =>
          row.added ? (
            <ResultList key={row.id}>
              <ResultLine tone="ok">{row.added}</ResultLine>
            </ResultList>
          ) : (
            <div key={row.id} className="flex flex-col gap-2">
              <Field
                label={i === 0 ? "Repository" : `Repository ${i + 1}`}
                placeholder="owner/name or https://github.com/owner/name"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                className="font-mono"
                value={row.repo}
                disabled={busy}
                autoFocus={i === 0}
                error={row.error}
                onChange={(e) =>
                  patch(row.id, { repo: e.target.value, check: undefined, error: undefined })
                }
                labelAside={
                  open.length > 1 ? (
                    <Button
                      type="button"
                      variant="text"
                      size="tiny"
                      disabled={busy}
                      aria-label={`Remove repository ${i + 1}`}
                      onClick={() => setRows((rs) => rs.filter((r) => r.id !== row.id))}
                    >
                      Remove
                    </Button>
                  ) : undefined
                }
              />
              {row.check && <GitHubResult check={row.check} hasToken={!!token.trim()} />}
            </div>
          ),
        )}
        <div>
          <Button type="button" variant="dashed" icon={<Plus />} disabled={busy} onClick={addRow}>
            Add another repo
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-3 border-t border-default pt-6">
        <PasswordField
          label="Access token (optional)"
          secretName="token"
          placeholder="github_pat_…"
          autoComplete="off"
          spellCheck={false}
          className="font-mono"
          value={token}
          disabled={busy}
          onChange={(e) => {
            setToken(e.target.value);
            // What the token reads changes every check.
            setRows((rs) => rs.map((r) => (r.added ? r : { ...r, check: undefined })));
          }}
          labelAside={<OutLink href={GITHUB_TOKEN_DOCS}>How to make a token</OutLink>}
          description={
            rows.length > 1
              ? "Used for every repo above. Without a token: public repos only, no traffic, and 60 calls an hour."
              : "Without a token: public repos only, no traffic, and 60 calls an hour."
          }
        />
        <Guide title="What the token needs">
          <Steps>
            <li>
              Make a fine-grained token at{" "}
              <OutLink href="https://github.com/settings/personal-access-tokens/new">
                GitHub → Settings → Developer settings
              </OutLink>
              . Pick the repos' owner and the repos.
            </li>
            <li>
              Under Repository permissions, set these to Read-only: Metadata, Contents, Issues, Pull
              requests, Actions, Discussions and Administration. GitHub shows traffic only to people
              with write access to the repo.
            </li>
            <li>
              An organization may have to approve the token before it can read anything. Tokens
              expire, so Pragnatics warns you a week before.
            </li>
          </Steps>
        </Guide>
      </div>
    </FlowCard>
  );
}

function GitHubResult({ check, hasToken }: { check: GitHubCheck; hasToken: boolean }) {
  const trafficNote = check.notes.find((n) => /traffic/i.test(n));
  const otherNotes = check.notes.filter((n) => n !== trafficNote);
  return (
    <ResultList>
      <ResultLine tone="ok">
        <span className="font-mono text-[13px] text-foreground">{check.repo.fullName}</span>
        {" · "}
        {check.repo.private ? "Private repo" : "Public repo"}
      </ResultLine>
      <ResultLine tone="ok">
        Reads stars, forks, issues, pull requests
        {check.reads.discussions ? ", releases and discussions" : " and releases"}
      </ResultLine>
      {check.reads.traffic ? (
        <ResultLine tone="ok">Reads traffic: views, clones and referrers</ResultLine>
      ) : (
        <ResultLine tone="bad">
          {trafficNote ??
            (hasToken ? "Traffic needs write access to this repo" : "Traffic needs a token")}
        </ResultLine>
      )}
      {otherNotes.map((note) => (
        <ResultLine key={note} tone="warn">
          {note}
        </ResultLine>
      ))}
      {check.token.expiresAt && (
        <ResultLine tone="warn">The token expires {formatDate(check.token.expiresAt)}</ResultLine>
      )}
      {check.alreadyInProject && (
        <ResultLine tone="warn">Already in this project, so it's skipped</ResultLine>
      )}
    </ResultList>
  );
}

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

// ---------------------------------------------------------------------------
// Umami
// ---------------------------------------------------------------------------

/** Days of event properties a new Umami connector copies: the API's default, or all history. */
const PROPERTIES_CHOICES: { value: string; label: string; line: string }[] = [
  {
    value: "90",
    label: "Last 90 days",
    line: "Recommended. Umami gives properties one event at a time.",
  },
  { value: "all", label: "All history", line: "Can take days on a busy site." },
];

/** The API's answer for a Umami before 3.5.0 (setup.ts, assertUmamiVersion): the longest the address check gives. */
const OLD_UMAMI_MESSAGE =
  "This Umami is older than 3.5.0, which Pragnatics needs (older versions leave visit IDs out of their raw events). Upgrade Umami to 3.5.0 or newer, then add it again.";

export function UmamiForm({ project, secondary, onAdded }: FormProps) {
  const [url, setUrl] = useState("");
  const [websiteId, setWebsiteId] = useState("");
  const [auth, setAuth] = useState<UmamiAuth>(emptyUmamiAuth);
  const [propertiesDays, setPropertiesDays] = useState("90");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<UmamiCheck | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** The address checked alone (before any key), so an old Umami is refused first. */
  const addressChecked = useRef("");
  const cloud = isUmamiCloud(url);
  // Umami Cloud signs in with an API key only.
  const signIn: UmamiAuth = cloud ? { ...auth, method: "apiKey" } : auth;
  const name = useNameField(project, "umami");
  const rules = usePageRules(
    project,
    result && !result.alreadyInProject
      ? {
          type: "umami",
          url: umamiAddress(url),
          websiteId: websiteId.trim(),
          ...umamiAuthBody(signIn),
        }
      : null,
  );

  /** When the address is typed: is it Umami Cloud, or a self-hosted Umami new enough? */
  const checkAddress = async () => {
    const address = umamiAddress(url);
    if (!/^https?:\/\/[^\s/]+/i.test(address) || addressChecked.current === address) return;
    addressChecked.current = address;
    try {
      await check<UmamiAddressCheck>(project, { type: "umami", url: address, addressOnly: true });
    } catch (error) {
      // Still the same address: say why under it.
      if (addressChecked.current === address) setErrors((e) => ({ ...e, url: message(error) }));
    }
  };

  const link = useLinkRules(result ? `${umamiAddress(url)} ${websiteId.trim()}` : null);
  /** Connect waits for the page rules: the suggestion, or which set to keep. */
  const rulesWait = rules.pending || link.pending;

  const body = () =>
    ({
      type: "umami",
      url: umamiAddress(url),
      websiteId: websiteId.trim(),
      ...umamiAuthBody(signIn),
    }) as const;

  const runCheck = async () => {
    const found: Record<string, string> = { ...umamiAuthErrors(signIn) };
    if (!url.trim()) found.url = "Umami address is required";
    else if (!/^https?:\/\/[^\s/]+/i.test(umamiAddress(url)))
      found.url = "Enter your Umami address, for example umami.example.com";
    if (!websiteId.trim()) found.websiteId = "Website ID is required";
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      setResult(await check<UmamiCheck>(project, body()));
    } catch (error) {
      setFailed(message(error));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    const given = name.valid();
    if (!given || rulesWait) return;
    setBusy(true);
    setFailed(null);
    try {
      onAdded([
        await add(project, {
          ...body(),
          name: given,
          propertiesDays: propertiesDays === "all" ? null : Number(propertiesDays),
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
    void (result ? connect() : runCheck());
  };

  // Any change means checking again.
  const edit =
    <T,>(set: (value: T) => void, field?: string) =>
    (value: T) => {
      set(value);
      setResult(null);
      if (field) setErrors(({ [field]: _, ...rest }) => rest);
    };

  return (
    <FlowCard
      onSubmit={submit}
      header={
        <FormHeader
          type="umami"
          title="Connect Umami"
          line="Visitors, pages, sources and events from your Umami."
        />
      }
      footer={
        <Footer secondary={secondary}>
          <Button
            type="submit"
            variant="primary"
            size="large"
            loading={busy}
            disabled={result?.alreadyInProject === true || (result !== null && rulesWait)}
            className={footerButton}
          >
            {result ? "Connect" : "Check"}
          </Button>
        </Footer>
      }
    >
      <FormError
        title={result ? "Could not connect Umami" : "Could not reach this Umami"}
        message={failed}
      />
      <Field
        label="Umami address"
        type="url"
        inputMode="url"
        placeholder="https://umami.example.com"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={url}
        disabled={busy}
        autoFocus
        error={errors.url}
        onChange={(e) => {
          addressChecked.current = "";
          edit(setUrl, "url")(e.target.value);
        }}
        onBlur={() => void checkAddress()}
        // The address check answers after the field is left: its longest
        // answer (an old Umami) has its space already, so Website ID, the
        // sign-in fields and Check don't move under the person's pointer.
        reserve={OLD_UMAMI_MESSAGE}
        description={
          cloud
            ? "Umami Cloud. Pragnatics uses its API (api.umami.is) with an API key."
            : "The address you open Umami at, or cloud.umami.is for Umami Cloud."
        }
      />
      <Field
        label="Website ID"
        placeholder="0f6e1d7c-3a4b-4c5d-9e8f-1a2b3c4d5e6f"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        className="font-mono"
        value={websiteId}
        disabled={busy}
        error={errors.websiteId}
        onChange={(e) => edit(setWebsiteId, "websiteId")(e.target.value)}
        description="In Umami: Settings → Websites → Edit. The Website ID is shown there."
      />
      <UmamiAuthFields
        cloud={cloud}
        value={signIn}
        onChange={(next) => {
          setAuth(next);
          setResult(null);
          setErrors((e) => {
            const { apiKey: _a, username: _u, password: _p, ...rest } = e;
            return rest;
          });
        }}
        errors={errors}
        disabled={busy}
      />
      {result && (
        <ResultList>
          <ResultLine tone="ok">
            Found{" "}
            <span className="text-foreground">
              {result.website.name ?? result.website.domain ?? "the website"}
            </span>
            {result.website.name && result.website.domain && ` (${result.website.domain})`}
          </ResultLine>
          <ResultLine tone="ok">The sign-in works</ResultLine>
          {result.alreadyInProject && (
            <ResultLine tone="warn">This website is already in this project</ResultLine>
          )}
        </ResultList>
      )}
      {result && !result.alreadyInProject && <NameInput field={name} disabled={busy} />}
      {result && !result.alreadyInProject && (
        <fieldset className="flex flex-col gap-2 text-sm" disabled={busy}>
          <legend className="mb-2 text-foreground">Event properties to copy</legend>
          <ChoiceGroup
            value={propertiesDays}
            onValueChange={setPropertiesDays}
            className="grid gap-2 sm:grid-cols-2"
            aria-label="Event properties to copy"
          >
            {PROPERTIES_CHOICES.map((c) => (
              <OptionCard key={c.value} {...c} />
            ))}
          </ChoiceGroup>
        </fieldset>
      )}
      {result && !result.alreadyInProject && <PageRulesSection state={rules} disabled={busy} />}
      {result && !result.alreadyInProject && <LinkRulesChoice state={link} disabled={busy} />}
    </FlowCard>
  );
}
