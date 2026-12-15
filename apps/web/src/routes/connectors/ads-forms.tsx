// The ad network add forms: Mediavine, Ezoic,
// Raptive, MGID, Sovrn and Freestar take a key (a token, an API key, a
// client ID and secret, a Publisher ID and key); Google Ad Manager a Google
// service account key, the same kind as Search Console's; Google AdSense
// "Sign in with Google". Each then lists the sites (Ad Manager: networks) the
// key can read, and the person picks one, names the connector and connects.
// MGID and Freestar don't document their report currency: the person picks
// it (USD first), sent as `currency` with the check and the add.
//
//   POST …/connectors/check      { type, key fields, currency? } → { sites, email? }
//   POST …/connectors            { type, key fields, currency?, site, name }
//   POST …/ads/adsense/oauth/start { returnTo } → { url }: the browser goes to Google
//   GET  …/ads/adsense/oauth/FLOW → { status, error, sites }
//
// AdSense leaves the app for Google's consent page and comes back to the same
// address with `?adsenseFlow=ID` (`&adsenseError=1` when it failed); the form
// reads the sign-in from there and asks it again while Google is still
// finishing. Keys stay in this screen's state only; AdSense's token never
// reaches the browser (the API keeps it on the sign-in).

import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import {
  type AdCurrencyType,
  type AdKeyBody,
  type AdsCheck,
  type AdsenseFlow,
  type AdsenseStart,
  type AdType,
  ApiError,
  api,
} from "../../lib/api.ts";
import {
  adsenseFlowPath,
  adsenseReturnTo,
  adsenseStartError,
  adsenseStartPath,
  json,
  SERVICES,
} from "../../lib/connectors.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../ui/supabase/src/components/shadcn/ui/select.tsx";
import { Field, FormError, PasswordField } from "../auth/parts.tsx";
import { LinkRulesChoice, useLinkRules } from "../page-rules-fields.tsx";
import { add, check, Footer, type FormProps, message, NameInput, useNameField } from "./forms.tsx";
import {
  type Choice,
  ChoiceList,
  CopyEmail,
  FlowCard,
  FormHeader,
  footerButton,
  Guide,
  OutLink,
  onlyChoice,
  ResultLine,
  ResultList,
  type ServiceAccountKey,
  ServiceAccountKeyField,
  Step,
  Steps,
} from "./parts.tsx";

const LINE = "Ad revenue per day and per page, with RPM.";

// ---------------------------------------------------------------------------
// Mediavine, Ezoic, Raptive, Google Ad Manager, MGID, Sovrn, Freestar: a key
// ---------------------------------------------------------------------------

type KeyType = Exclude<AdType, "adsense">;

interface KeyField {
  name: "token" | "apiKey" | "clientId" | "clientSecret" | "publisherId" | "key";
  label: string;
  /** A secret (hidden as typed) or an ID (shown). */
  secret: boolean;
  /** Only digits (MGID's client ID, Sovrn's Publisher ID). */
  digits?: boolean;
}

/** Each network's key fields, as the API takes them. */
export const AD_KEY_FIELDS: Record<KeyType, KeyField[]> = {
  mediavine: [{ name: "token", label: "Personal access token", secret: true }],
  ezoic: [{ name: "apiKey", label: "API key", secret: true }],
  raptive: [
    { name: "clientId", label: "Client ID", secret: false },
    { name: "clientSecret", label: "Client secret", secret: true },
  ],
  // The service account key file's JSON (ServiceAccountKeyField).
  gam: [{ name: "key", label: "Service account key", secret: true }],
  mgid: [
    { name: "clientId", label: "Client ID", secret: false, digits: true },
    { name: "token", label: "API token", secret: true },
  ],
  sovrn: [
    { name: "publisherId", label: "Publisher ID", secret: false, digits: true },
    { name: "apiKey", label: "API key", secret: true },
  ],
  freestar: [{ name: "token", label: "API token", secret: true }],
};

/** Step 1's title on the add form. */
const KEY_STEP: Record<KeyType, string> = {
  mediavine: "Personal access token",
  ezoic: "API key",
  raptive: "Client ID and secret",
  gam: "Service account key",
  mgid: "Client ID and API token",
  sovrn: "Publisher ID and API key",
  freestar: "API token",
};

/** The key fields as the API's body. */
export function adKeyBody(type: KeyType, values: Record<string, string>): AdKeyBody {
  const v = (k: string) => (values[k] ?? "").trim();
  switch (type) {
    case "mediavine":
      return { type, token: v("token") };
    case "ezoic":
      return { type, apiKey: v("apiKey") };
    case "raptive":
      return { type, clientId: v("clientId"), clientSecret: v("clientSecret") };
    case "gam":
      return { type, key: v("key") };
    case "mgid":
      return { type, clientId: v("clientId"), token: v("token") };
    case "sovrn":
      return { type, publisherId: v("publisherId"), apiKey: v("apiKey") };
    case "freestar":
      return { type, token: v("token") };
  }
}

/** "Client ID is required" for each empty field; "… is a number" for a digits field. */
export function adKeyErrors(type: KeyType, values: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const f of AD_KEY_FIELDS[type]) {
    const value = (values[f.name] ?? "").trim();
    if (!value)
      out[f.name] =
        type === "gam" ? "Add the service account key first." : `${f.label} is required`;
    else if (f.digits && !/^\d{1,20}$/.test(value)) out[f.name] = `${f.label} is a number`;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Currency (MGID, Freestar: their docs don't say which currency reports use)
// ---------------------------------------------------------------------------

/** The networks whose report currency the person picks. */
export const pickCurrency = (type: AdType): type is AdCurrencyType =>
  type === "mgid" || type === "freestar";

/** The currencies offered: US dollars first, then the ones ad networks pay in most. */
export const AD_CURRENCIES = [
  "USD",
  "EUR",
  "GBP",
  "CAD",
  "AUD",
  "NZD",
  "INR",
  "JPY",
  "CNY",
  "KRW",
  "SGD",
  "HKD",
  "IDR",
  "PHP",
  "THB",
  "BRL",
  "MXN",
  "ZAR",
  "CHF",
  "SEK",
  "NOK",
  "DKK",
  "PLN",
  "CZK",
  "TRY",
  "UAH",
  "ILS",
  "AED",
] as const;

const currencyNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "currency" });
  } catch {
    return null;
  }
})();

/** "USD · US Dollar". */
export const currencyLabel = (code: string) => {
  const name = currencyNames?.of(code);
  return name && name !== code ? `${code} · ${name}` : code;
};

function CurrencyField({
  type,
  value,
  onChange,
  disabled,
}: {
  type: AdCurrencyType;
  value: string;
  onChange: (code: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2 text-sm">
      <label id={id} htmlFor={`${id}-trigger`} className="leading-normal text-foreground">
        Report currency
      </label>
      <Select value={value} onValueChange={onChange} disabled={disabled}>
        <SelectTrigger
          id={`${id}-trigger`}
          aria-labelledby={id}
          aria-describedby={`${id}-hint`}
          className="w-full text-base md:text-sm"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {AD_CURRENCIES.map((c) => (
            <SelectItem key={c} value={c}>
              {currencyLabel(c)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p id={`${id}-hint`} className="leading-normal text-foreground-lighter">
        Pick the currency your {SERVICES[type].name} dashboard shows revenue in. It can't be changed
        later.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Where each network's key is made
// ---------------------------------------------------------------------------

const CLOUD = "https://console.cloud.google.com";

/** Where each network's key is made, as steps. */
export function AdKeyGuide({ type }: { type: KeyType }) {
  switch (type) {
    case "mediavine":
      return (
        <Guide title="Where to find the token">
          <Steps>
            <li>
              Open the <OutLink href="https://reporting.mediavine.com">Mediavine dashboard</OutLink>{" "}
              and sign in.
            </li>
            <li>Click your profile picture → Personal Access Tokens → Create Token.</li>
            <li>Copy the token and paste it here. It reads the sites your user can see.</li>
          </Steps>
        </Guide>
      );
    case "ezoic":
      return (
        <Guide title="Where to find the API key">
          <Steps>
            <li>
              Open{" "}
              <OutLink href="https://pubdash.ezoic.com/settings/api">
                Ezoic → Settings → API
              </OutLink>{" "}
              and sign in.
            </li>
            <li>Turn on Big Data Analytics, then copy the API key and paste it here.</li>
          </Steps>
        </Guide>
      );
    case "raptive":
      return (
        <Guide title="Where to find the client ID and secret">
          <Steps>
            <li>
              In the Raptive dashboard, open Account Settings → Raptive Creator API and create a
              credential.
            </li>
            <li>
              Copy the Client ID and the Client secret and paste them here. Raptive shows the secret
              only once, and a credential ends after 365 days.
            </li>
            <li>Raptive gives the API to Insider, Platinum, Platinum Elite and Luminary sites.</li>
          </Steps>
        </Guide>
      );
    case "gam":
      return (
        <Guide title="How to get a key">
          <Steps>
            <li>
              In <OutLink href={`${CLOUD}/projectselector2/home/dashboard`}>Google Cloud</OutLink>,
              pick or create a project and turn on the{" "}
              <OutLink href={`${CLOUD}/apis/library/admanager.googleapis.com`}>
                Google Ad Manager API
              </OutLink>
              .
            </li>
            <li>
              Make a <OutLink href={`${CLOUD}/iam-admin/serviceaccounts`}>service account</OutLink>.
              It needs no roles.
            </li>
            <li>Open it, then Keys → Add key → Create new key → JSON. A file downloads.</li>
            <li>
              In Ad Manager: Admin → Global settings → Network settings → API access → Add a service
              account user, with the service account's email, in a role that can run reports.
            </li>
          </Steps>
          <p className="mt-3 text-foreground-lighter">
            One key can serve Search Console, Google Analytics 4 and Ad Manager.
          </p>
        </Guide>
      );
    case "mgid":
      return (
        <Guide title="Where to find the client ID and token">
          <Steps>
            <li>
              Look for API settings in your{" "}
              <OutLink href="https://dashboard.mgid.com">MGID dashboard</OutLink>. If you can't find
              them, ask MGID support for API access.
            </li>
            <li>Paste the client ID (a number) and the API token here.</li>
          </Steps>
        </Guide>
      );
    case "sovrn":
      return (
        <Guide title="Where to find the Publisher ID and API key">
          <Steps>
            <li>
              Open{" "}
              <OutLink href="https://platform.sovrn.com/account/api-keys">
                Sovrn → Account → API Keys
              </OutLink>{" "}
              and sign in. Only the account owner can make a key.
            </li>
            <li>Click + API Key, name it and copy the key. Sovrn shows it only once.</li>
            <li>Sovrn shows the Publisher ID next to the key. Paste both here.</li>
          </Steps>
        </Guide>
      );
    case "freestar":
      return (
        <Guide title="Where to find the API token">
          <Steps>
            <li>
              Open the <OutLink href="https://publisher.freestar.io">Freestar dashboard</OutLink>{" "}
              and sign in.
            </li>
            <li>Go to Site Configuration → API Tokens, make a token and paste it here.</li>
          </Steps>
        </Guide>
      );
  }
}

/** A key's fields, read back from `values` (Ad Manager keeps its key file there too). */
const gamKeyOf = (values: Record<string, string>): ServiceAccountKey | null =>
  values.key
    ? { text: values.key, email: values.keyEmail ?? "", fileName: values.keyFile || null }
    : null;

/** The fields of one network's key. */
export function AdKeyFields({
  type,
  values,
  errors,
  disabled,
  onChange,
  onKeyError,
}: {
  type: KeyType;
  values: Record<string, string>;
  errors: Record<string, string>;
  disabled: boolean;
  onChange: (name: string, value: string) => void;
  /** Ad Manager: what's wrong with a key file read in the browser. */
  onKeyError: (message: string | undefined) => void;
}) {
  if (type === "gam")
    return (
      <ServiceAccountKeyField
        value={gamKeyOf(values)}
        onChange={(k) => {
          onChange("keyEmail", k?.email ?? "");
          onChange("keyFile", k?.fileName ?? "");
          onChange("key", k?.text ?? "");
        }}
        error={errors.key}
        onError={onKeyError}
        disabled={disabled}
      />
    );
  return (
    <>
      {AD_KEY_FIELDS[type].map((f, i) => {
        const common = {
          label: f.label,
          autoComplete: "off",
          autoCapitalize: "off",
          spellCheck: false,
          className: "font-mono",
          value: values[f.name] ?? "",
          disabled,
          autoFocus: i === 0,
          error: errors[f.name],
          ...(f.digits ? { inputMode: "numeric" as const } : {}),
          onChange: (e: { target: { value: string } }) => onChange(f.name, e.target.value),
        };
        return f.secret ? (
          <PasswordField key={f.name} secretName={f.label.toLowerCase()} {...common} />
        ) : (
          <Field key={f.name} {...common} />
        );
      })}
    </>
  );
}

/** The sites a key can read, as choices: the domain, its network ID (Ad Manager: the network). */
export const adChoices = (sites: AdsCheck["sites"], type?: AdType): Choice[] =>
  sites.map((s) => ({
    value: s.id,
    title: type === "gam" ? (s.name ?? s.id) : (s.domain ?? s.name ?? s.id),
    line:
      type === "gam"
        ? `Network code ${s.id} · every site`
        : // A network whose ID is the domain (MGID, Sovrn, Freestar): no second line of it.
          [s.name && s.name !== s.domain ? s.name : null, s.id !== s.domain ? `ID ${s.id}` : null]
            .filter(Boolean)
            .join(" · ") || undefined,
    disabledReason: s.alreadyInProject ? "Already in this project" : undefined,
  }));

/** "In Ad Manager: … with this email", for a service account to add. */
function GamEmailStep({ email }: { email: string }) {
  return (
    <>
      <p className="leading-normal">
        In Ad Manager: Admin → Global settings → Network settings → API access → Add a service
        account user, with this email.
      </p>
      <CopyEmail email={email} />
    </>
  );
}

export function AdKeyForm({ type, project, secondary, onAdded }: FormProps & { type: KeyType }) {
  const service = SERVICES[type].name;
  const gam = type === "gam";
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [currency, setCurrency] = useState("USD");
  const [result, setResult] = useState<AdsCheck | null>(null);
  const [choice, setChoice] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const name = useNameField(project, type);

  const choices = adChoices(result?.sites ?? [], type);
  const none = result !== null && choices.every((c) => c.disabledReason !== undefined);
  // Ad Manager: the service account to add, from the check (or the key itself).
  const email = result?.email || values.keyEmail || "";
  const withCurrency = pickCurrency(type) ? { currency } : {};
  // A site already in Pragnatics with other page rules: which set both keep.
  const link = useLinkRules(result && choice ? choice : null);

  const runCheck = async () => {
    const found = adKeyErrors(type, values);
    // A key file the browser couldn't read keeps its own message.
    setErrors((e) => (gam && e.key ? { key: e.key } : found));
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const answer = await check<AdsCheck>(project, {
        ...adKeyBody(type, values),
        ...withCurrency,
      });
      setResult(answer);
      // Keep the choice when it's still there; one to pick from: pick it.
      const next = adChoices(answer.sites, type);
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
    if (!choice || !given || link.pending) return;
    setBusy(true);
    setFailed(null);
    try {
      onAdded([
        await add(project, {
          ...adKeyBody(type, values),
          ...withCurrency,
          site: choice,
          name: given,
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

  const thing = gam ? "network" : "site";
  const recheck = (
    <button
      type="button"
      disabled={busy}
      onClick={() => void runCheck()}
      className="rounded-sm text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted disabled:opacity-50"
    >
      check again
    </button>
  );

  return (
    <FlowCard
      onSubmit={submit}
      header={<FormHeader type={type} title={`Connect ${service}`} line={SERVICES[type].line} />}
      footer={
        <Footer secondary={secondary}>
          <Button
            type="submit"
            variant="primary"
            size="large"
            loading={busy}
            disabled={result !== null && !none && (!choice || link.pending)}
            className={footerButton}
          >
            {!result ? "Check key" : none ? "Check again" : "Connect"}
          </Button>
        </Footer>
      }
    >
      <FormError
        title={result ? `Could not connect ${service}` : "Could not check the key"}
        message={failed}
      />
      <Step n={1} title={KEY_STEP[type]}>
        <AdKeyFields
          type={type}
          values={values}
          errors={errors}
          disabled={busy}
          onChange={(field, value) => {
            setValues((v) => ({ ...v, [field]: value }));
            setErrors(({ [field]: _, ...rest }) => rest);
            setResult(null);
            setChoice("");
            setFailed(null);
          }}
          onKeyError={(m) => setErrors(m ? { key: m } : {})}
        />
        {pickCurrency(type) && (
          <CurrencyField type={type} value={currency} onChange={setCurrency} disabled={busy} />
        )}
        <AdKeyGuide type={type} />
      </Step>

      {result && (
        <Step
          n={2}
          title={gam ? "Choose a network" : "Choose a site"}
          className="border-t border-default pt-6 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none"
        >
          {result.sites.length === 0 ? (
            <Alert variant="warning">
              {gam ? (
                <>
                  <AlertTitle>This key can't read any Ad Manager network yet</AlertTitle>
                  <AlertDescription className="flex flex-col gap-3">
                    {email && <GamEmailStep email={email} />}
                    <p className="leading-normal">
                      Then check again. It can take a minute to work.
                    </p>
                  </AlertDescription>
                </>
              ) : (
                <>
                  <AlertTitle>This key can't read any site</AlertTitle>
                  <AlertDescription>
                    Check that the key's user can see the site in {service}, then check again.
                  </AlertDescription>
                </>
              )}
            </Alert>
          ) : (
            <>
              <ChoiceList
                label={gam ? "Network" : "Site"}
                choices={choices}
                value={choice}
                onChange={setChoice}
                disabled={busy}
              />
              {gam && email && (
                <div className="flex flex-col gap-2 text-sm text-foreground-lighter">
                  <p className="leading-normal">
                    Missing a {thing}? In Ad Manager: Admin → Global settings → Network settings →
                    API access → Add a service account user, with this email. Then {recheck}.
                  </p>
                  <CopyEmail email={email} />
                </div>
              )}
              {none ? (
                <p className="text-sm leading-normal text-foreground-lighter">
                  Every {thing} this key can read is already in this project.
                </p>
              ) : (
                <>
                  <NameInput field={name} disabled={busy} />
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
// Google AdSense: Sign in with Google
// ---------------------------------------------------------------------------

/** Starts "Sign in with Google": the browser leaves for Google's page. */
export async function startAdsenseSignIn(projectId: string, returnTo: string): Promise<void> {
  let answer: AdsenseStart;
  try {
    answer = await api<AdsenseStart>(adsenseStartPath(projectId), json("POST", { returnTo }));
  } catch (error) {
    // Not set up on this server: said plainly, not as the server's settings.
    throw new Error(adsenseStartError(error));
  }
  window.location.assign(answer.url);
}

/**
 * The sign-in's state, asked again every 2 seconds while Google is still
 * finishing (at most a minute). An unknown or expired sign-in is an error.
 */
export function useAdsenseFlow(projectId: string, flow: string | undefined) {
  return useQuery({
    queryKey: ["adsense-flow", projectId, flow],
    queryFn: () => api<AdsenseFlow>(adsenseFlowPath(projectId, flow as string)),
    enabled: !!flow,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: (q) =>
      q.state.data?.status === "waiting" && q.state.dataUpdateCount < 30 ? 2000 : false,
  });
}

/** The sites of a sign-in as choices: the whole account first, then each site. */
export const adsenseChoices = (sites: AdsenseFlow["sites"]): Choice[] =>
  sites.map((s) => ({
    value: s.id,
    title: s.wholeAccount ? (s.name ?? s.id) : (s.domain ?? s.name ?? s.id),
    line: s.wholeAccount ? `Whole account, every site · ${s.id}` : `One site · ${s.id}`,
  }));

/**
 * The address keys of a sign-in Google came back from, read and cleared:
 * the sign-in, whether it failed, and for a key change which connector.
 */
export function useSignInReturn() {
  const search = useSearch({ strict: false }) as {
    adsenseFlow?: string;
    adsenseError?: number;
    adsenseKey?: string;
  };
  const navigate = useNavigate();
  const here = !!(search.adsenseFlow || search.adsenseKey);
  return {
    flow: search.adsenseFlow,
    failed: search.adsenseError === 1,
    key: search.adsenseKey,
    /** Leaves the sign-in's keys out of the address (Back no longer comes to it). */
    clear: () => {
      if (!here) return;
      void navigate({
        to: ".",
        search: ((prev: Record<string, unknown>) => {
          const { adsenseFlow: _f, adsenseError: _e, adsenseKey: _k, ...rest } = prev;
          return rest;
        }) as never,
        replace: true,
        resetScroll: false,
      });
    },
  };
}

/** A sign-in's problem in plain words, or null. */
export function flowProblem(
  flow: ReturnType<typeof useAdsenseFlow>,
  failedInAddress: boolean,
): string | null {
  const state = flow.data;
  if (state?.status === "failed") return state.error ?? "Google sign-in failed.";
  if (flow.isError) return message(flow.error);
  if (failedInAddress && !state) return "Google sign-in failed.";
  return null;
}

export function AdsenseForm({ project, secondary, onAdded }: FormProps) {
  const back = useSignInReturn();
  const flow = useAdsenseFlow(project.id, back.flow);
  const [choice, setChoice] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const name = useNameField(project, "adsense");

  const state = flow.data;
  const signedIn = state?.status === "signed_in";
  const choices = signedIn ? adsenseChoices(state.sites) : [];
  // One site (or the account alone) to pick from: picked.
  const picked = choice || onlyChoice(choices);
  const waiting = !!back.flow && (flow.isPending || state?.status === "waiting");
  // A site already in Pragnatics with other page rules: which set both keep.
  const link = useLinkRules(signedIn ? picked : null);
  const flowError = flowProblem(flow, back.failed);

  const signIn = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await startAdsenseSignIn(project.id, adsenseReturnTo(window.location));
    } catch (error) {
      setFailed(message(error));
      setBusy(false);
    }
  };

  const connect = async () => {
    const given = name.valid();
    if (!back.flow || !picked || !given || link.pending) return;
    setBusy(true);
    setFailed(null);
    try {
      const added = await add(project, {
        type: "adsense",
        flow: back.flow,
        site: picked,
        name: given,
        ...link.extra(),
      });
      back.clear();
      onAdded([added]);
    } catch (error) {
      if (!name.refused(error) && !link.caught(error))
        setFailed(
          error instanceof ApiError && error.code === "already_in_project"
            ? "This AdSense site is already in this project."
            : message(error),
        );
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || waiting) return;
    void (signedIn ? connect() : signIn());
  };

  return (
    <FlowCard
      onSubmit={submit}
      header={<FormHeader type="adsense" title="Connect Google AdSense" line={LINE} />}
      footer={
        <Footer secondary={secondary}>
          <Button
            type="submit"
            variant="primary"
            size="large"
            loading={busy || waiting}
            disabled={signedIn && (!picked || choices.length === 0 || link.pending)}
            className={footerButton}
          >
            {signedIn ? "Connect" : flowError ? "Sign in again" : "Sign in with Google"}
          </Button>
        </Footer>
      }
    >
      <FormError
        title={signedIn ? "Could not connect Google AdSense" : "Could not sign in with Google"}
        message={failed ?? flowError}
      />
      <Step n={1} title="Sign in with Google">
        {signedIn ? (
          <ResultList>
            <ResultLine tone="ok">Signed in. Pragnatics can read your AdSense reports.</ResultLine>
          </ResultList>
        ) : waiting ? (
          <p className="text-sm leading-normal text-foreground-light" aria-live="polite">
            Checking your Google sign-in…
          </p>
        ) : (
          <p className="text-sm leading-normal text-foreground-light">
            Google asks you to let Pragnatics read your AdSense reports. Pragnatics can't change
            anything in AdSense.
          </p>
        )}
        {signedIn && (
          <p className="text-sm text-foreground-lighter">
            Wrong Google account?{" "}
            <button
              type="button"
              disabled={busy}
              onClick={() => void signIn()}
              className="rounded-sm text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted disabled:opacity-50"
            >
              Sign in again
            </button>
            .
          </p>
        )}
        {!signedIn && (
          <Guide title="If Sign in with Google isn't set up yet">
            <Steps>
              <li>
                Your Pragnatics server needs its own Google sign-in, made once in{" "}
                <OutLink href="https://console.cloud.google.com/apis/credentials">
                  Google Cloud → Credentials
                </OutLink>{" "}
                with the AdSense Management API turned on.
              </li>
              <li>
                Whoever runs the server adds it to the server's settings. The steps are in the
                self-hosting guide (docs/self-host.md, "AdSense: Sign in with Google").
              </li>
            </Steps>
          </Guide>
        )}
      </Step>

      {signedIn && (
        <Step
          n={2}
          title="Choose what to read"
          className="border-t border-default pt-6 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none"
        >
          {choices.length === 0 ? (
            <Alert variant="warning">
              <AlertTitle>This Google account has no AdSense account</AlertTitle>
              <AlertDescription>
                Sign in again with the Google account you use for AdSense.
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <ChoiceList
                label="AdSense account or site"
                choices={choices}
                value={picked}
                onChange={setChoice}
                disabled={busy}
              />
              <p className="text-sm leading-normal text-foreground-lighter">
                The whole account adds up every site in it. One site reads only that site, so an
                account with several sites can feed several projects.
              </p>
              <NameInput field={name} disabled={busy} />
              <LinkRulesChoice state={link} disabled={busy} />
            </>
          )}
        </Step>
      )}
    </FlowCard>
  );
}
