// The Umami add form.
import { type FormEvent, useRef, useState } from "react";
import { ChoiceGroup, OptionCard } from "../../../components/choice.tsx";
import type { UmamiAddressCheck, UmamiCheck } from "../../../lib/api.ts";
import { isUmamiCloud, umamiAddress } from "../../../lib/umami-address.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Field, FormError } from "../../auth/parts.tsx";
import {
  LinkRulesChoice,
  PageRulesSection,
  useLinkRules,
  usePageRules,
} from "../../page-rules-fields.tsx";
import {
  emptyUmamiAuth,
  FlowCard,
  FormHeader,
  footerButton,
  ResultLine,
  ResultList,
  type UmamiAuth,
  UmamiAuthFields,
  umamiAuthBody,
  umamiAuthErrors,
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
