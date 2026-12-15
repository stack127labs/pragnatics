// Parts the connector screens share: the add card's frame, check result
// lines, the setup guides, a list to pick a site from, and the key fields
// (also used by "Change key" in the connector list).
//
// Keys and tokens live only in React state while the screen is open: never
// in the address, the browser's storage or a log.

import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  FileJson,
  KeyRound,
  X,
} from "lucide-react";
import {
  type DragEvent,
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { ConnectorIcon } from "../../components/brand-icons.tsx";
import { ChoiceGroup, ChoiceIndicator, ChoiceItem, OptionCard } from "../../components/choice.tsx";
import type { ConnectorType } from "../../lib/api.ts";
import { SERVICES } from "../../lib/connectors.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Textarea } from "../../ui/supabase/src/components/shadcn/ui/textarea.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Field, PasswordField } from "../auth/parts.tsx";

// ---------------------------------------------------------------------------
// Frame
// ---------------------------------------------------------------------------

/** The add screen's card: a header, the fields, and a footer with the buttons. */
export function FlowCard({
  header,
  children,
  footer,
  onSubmit,
  stickyFooter = false,
}: {
  header: ReactNode;
  children?: ReactNode;
  footer: ReactNode;
  onSubmit?: (event: FormEvent) => void;
  /** Pin the footer inside the viewport on tall cards (such as the connector chooser). */
  stickyFooter?: boolean;
}) {
  const body = (
    <>
      <div className={cn("border-b px-4 py-4 md:px-6", stickyFooter && "rounded-t-lg")}>
        {header}
      </div>
      {children && <div className="flex flex-col gap-6 px-4 py-6 md:px-6">{children}</div>}
      <div
        className={cn(
          "border-t px-4 md:flex-row md:items-center md:justify-between md:px-6 md:py-4",
          stickyFooter
            ? "sticky bottom-[var(--shell-bottom,0px)] z-20 flex flex-row items-center justify-between gap-3 rounded-b-lg bg-surface-100/95 pt-3 pb-[calc(0.75rem+var(--shell-safe-bottom,var(--safe-bottom)))] backdrop-blur-sm"
            : "flex flex-col-reverse gap-3 py-4",
        )}
      >
        {footer}
      </div>
    </>
  );
  const frame = cn(
    "rounded-lg border bg-surface-100 shadow-xs",
    !stickyFooter && "overflow-hidden",
  );
  return onSubmit ? (
    <form noValidate onSubmit={onSubmit} className={frame}>
      {body}
    </form>
  ) : (
    <div className={frame}>{body}</div>
  );
}

/** The service's logo in a small square. */
export function LogoBox({ type, className }: { type: ConnectorType; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-9 shrink-0 items-center justify-center rounded-md border bg-surface-100 text-foreground-light",
        className,
      )}
    >
      <ConnectorIcon type={type} size={18} />
    </span>
  );
}

/** Quiet pill for a connector in beta; span so it stays valid inside buttons and headings. */
export function BetaBadge() {
  return (
    <span className="inline-flex shrink-0 items-center justify-center rounded-full border border-strong bg-surface-75 px-[5.5px] py-[3px] text-[9px] font-medium uppercase leading-none tracking-[0.07em] text-foreground-light whitespace-nowrap">
      Beta
    </span>
  );
}

/** A form's heading: the service's logo, "Connect SERVICE" and one line. */
export function FormHeader({
  type,
  title,
  line,
}: {
  type: ConnectorType;
  title: string;
  line: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      <LogoBox type={type} className="text-foreground" />
      <div className="min-w-0">
        <h1 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-base text-foreground">
          <span>{title}</span>
          {SERVICES[type].beta && <BetaBadge />}
        </h1>
        <p className="mt-0.5 text-sm text-foreground-lighter leading-normal">{line}</p>
      </div>
    </div>
  );
}

/** A numbered part of a form ("1. Service account key"). */
export function Step({
  n,
  title,
  children,
  className,
}: {
  n?: number;
  title: string;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("flex flex-col gap-4", className)}>
      <h2 id={id} className="flex items-center gap-2 text-sm text-foreground">
        {n !== undefined && (
          <span
            aria-hidden
            className="flex size-5 items-center justify-center rounded-full border border-strong text-[11px] text-foreground-light tabular"
          >
            {n}
          </span>
        )}
        {title}
      </h2>
      {children}
    </section>
  );
}

/** The footer's right side: the main button, with an optional second one. */
export function FooterButtons({ children }: { children: ReactNode }) {
  return <div className="flex flex-col-reverse gap-3 md:flex-row md:items-center">{children}</div>;
}

/** Footer buttons are full width on phones. */
export const footerButton = "w-full md:w-auto";

// ---------------------------------------------------------------------------
// Check results
// ---------------------------------------------------------------------------

export type LineTone = "ok" | "bad" | "warn";

/** One line of a check's result: ✓ what works, ✗ what doesn't, ⚠ what to know. */
export function ResultLine({ tone, children }: { tone: LineTone; children: ReactNode }) {
  const Icon = tone === "ok" ? Check : tone === "bad" ? X : AlertTriangle;
  return (
    <li className="flex items-start gap-2 text-sm leading-snug">
      <Icon
        size={14}
        strokeWidth={2.5}
        aria-hidden
        className={cn(
          "mt-0.5 shrink-0",
          tone === "ok" && "text-brand-600",
          tone === "bad" && "text-destructive-600",
          tone === "warn" && "text-warning-600",
        )}
      />
      <span className="sr-only">
        {tone === "ok" ? "Yes: " : tone === "bad" ? "No: " : "Note: "}
      </span>
      <span className={tone === "ok" ? "text-foreground-light" : "text-foreground"}>
        {children}
      </span>
    </li>
  );
}

export function ResultList({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <ul
      className={cn(
        "flex flex-col gap-1.5 rounded-md border border-default bg-surface-75 px-3 py-2.5 animate-in fade-in-0 duration-200 motion-reduce:animate-none",
        className,
      )}
    >
      {children}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Guides and links
// ---------------------------------------------------------------------------

/** A link to another site, opened in a new tab. */
export function OutLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 rounded-sm text-foreground underline decoration-foreground-muted underline-offset-4 hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
    >
      {children}
      <ExternalLink size={12} aria-hidden className="shrink-0 text-foreground-lighter" />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/** A short setup guide that opens in place. */
export function Guide({
  title,
  children,
  defaultOpen,
}: {
  title: string;
  children: ReactNode;
  defaultOpen?: boolean;
}) {
  return (
    <details
      open={defaultOpen}
      className="group rounded-md border border-default bg-surface-75 text-sm"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2.5 text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          aria-hidden
          className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
        />
        {title}
      </summary>
      <div className="border-t border-default px-3 py-3 text-foreground-light leading-relaxed">
        {children}
      </div>
    </details>
  );
}

/** Numbered steps inside a guide. */
export function Steps({ children }: { children: ReactNode }) {
  return (
    <ol className="flex list-decimal flex-col gap-2 pl-5 marker:text-foreground-lighter">
      {children}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

export function useCopy() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (text: string) =>
    navigator.clipboard?.writeText(text).then(
      () => setCopied(true),
      () => {},
    );
  return { copied, copy };
}

/** A service account email with a Copy button. */
export function CopyEmail({ email }: { email: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-md border border-control bg-surface-200 py-1 pr-1 pl-3">
      <span className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{email}</span>
      <Button
        type="button"
        variant="default"
        size="tiny"
        icon={copied ? <Check className="text-brand-600" /> : <Copy />}
        aria-label={copied ? "Copied" : "Copy the email"}
        onClick={() => void copy(email)}
      >
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pick one (a site, a property)
// ---------------------------------------------------------------------------

export interface Choice {
  value: string;
  title: string;
  line?: string;
  /** Shown instead of the line, and the choice can't be picked. */
  disabledReason?: string;
  mono?: boolean;
}

export function ChoiceList({
  label,
  choices,
  value,
  onChange,
  disabled,
}: {
  label: string;
  choices: Choice[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <ChoiceGroup
      value={value}
      onValueChange={onChange}
      aria-label={label}
      disabled={disabled}
      className="flex flex-col overflow-hidden rounded-md border border-strong divide-y divide-default animate-in fade-in-0 duration-200 motion-reduce:animate-none"
    >
      {choices.map((c) => (
        <ChoiceItem
          key={c.value}
          value={c.value}
          disabled={c.disabledReason !== undefined}
          className={cn(
            "group flex w-full items-center gap-3 bg-surface-200 px-3 py-2.5 text-left transition-colors",
            "hover:bg-surface-300 focus-visible:relative focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-control",
            "data-[state=checked]:bg-selection",
            "disabled:cursor-not-allowed disabled:hover:bg-surface-200",
          )}
        >
          <span
            aria-hidden
            className="flex size-4 shrink-0 items-center justify-center rounded-full border border-control group-data-[state=checked]:border-brand-500 group-data-[state=checked]:bg-brand group-disabled:opacity-40"
          >
            <ChoiceIndicator>
              <Check size={11} strokeWidth={3} className="text-background" />
            </ChoiceIndicator>
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className={cn(
                "break-all text-sm text-foreground group-disabled:text-foreground-lighter",
                c.mono && "font-mono text-[13px]",
              )}
            >
              {c.title}
            </span>
            {(c.disabledReason ?? c.line) && (
              <span className="text-xs text-foreground-lighter">{c.disabledReason ?? c.line}</span>
            )}
          </span>
        </ChoiceItem>
      ))}
    </ChoiceGroup>
  );
}

/** The first choice that can be picked, when it's the only one. */
export const onlyChoice = (choices: Choice[]) => {
  const open = choices.filter((c) => c.disabledReason === undefined);
  return open.length === 1 ? (open[0]?.value ?? "") : "";
};

// ---------------------------------------------------------------------------
// Google service account key
// ---------------------------------------------------------------------------

export interface ServiceAccountKey {
  /** The whole JSON key file's text, as Google gave it. */
  text: string;
  email: string;
  /** The file's name, or null when pasted. */
  fileName: string | null;
}

/** Reads a key in the browser. Returns the key, or what's wrong with the text. */
export function readServiceAccountKey(
  text: string,
  fileName: string | null,
): ServiceAccountKey | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "This isn't a JSON key file. Paste the whole file, from { to }.";
  }
  const key = parsed as { type?: unknown; client_email?: unknown; private_key?: unknown };
  if (
    !key ||
    typeof key !== "object" ||
    key.type !== "service_account" ||
    typeof key.client_email !== "string" ||
    typeof key.private_key !== "string"
  ) {
    return "This isn't a service account key. In Google Cloud, make a key of type JSON for a service account.";
  }
  return { text, email: key.client_email, fileName };
}

/** Drop a JSON key file or paste its text. Read here, sent only to Pragnatics' API. */
export function ServiceAccountKeyField({
  value,
  onChange,
  error,
  onError,
  disabled,
}: {
  value: ServiceAccountKey | null;
  onChange: (key: ServiceAccountKey | null) => void;
  error?: string;
  onError: (message: string | undefined) => void;
  disabled?: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const pasteId = useId();
  const [pasted, setPasted] = useState("");
  const [over, setOver] = useState(false);

  const take = (text: string, fileName: string | null) => {
    const read = readServiceAccountKey(text.trim(), fileName);
    if (typeof read === "string") {
      onError(read);
      return false;
    }
    onError(undefined);
    setPasted("");
    onChange(read);
    return true;
  };

  const readFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 64_000) {
      onError("This file is too big for a key file. Pick the JSON file Google gave you.");
      return;
    }
    take(await file.text(), file.name);
  };

  if (value) {
    return (
      <div className="flex flex-col gap-2 text-sm">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-strong bg-surface-200 px-3 py-2.5 animate-in fade-in-0 duration-200 motion-reduce:animate-none">
          <KeyRound size={16} aria-hidden className="shrink-0 text-brand-600" />
          <div className="flex min-w-48 flex-1 flex-col">
            <span className="break-all text-foreground">{value.email}</span>
            <span className="truncate text-xs text-foreground-lighter">
              {value.fileName ?? "Pasted key"}
            </span>
          </div>
          <Button
            type="button"
            variant="default"
            size="tiny"
            disabled={disabled}
            onClick={() => onChange(null)}
          >
            Use another key
          </Button>
        </div>
        <p className="text-foreground-lighter leading-normal">
          Read in this browser and sent only to this Pragnatics server, which stores it encrypted.
        </p>
      </div>
    );
  }

  const drop = (event: DragEvent) => {
    event.preventDefault();
    setOver(false);
    if (!disabled) void readFile(event.dataTransfer.files[0]);
  };

  return (
    <div className="flex flex-col gap-3 text-sm">
      {/* Dropping is extra: the button and the paste box do the same by keyboard. */}
      <fieldset
        aria-label="Key file"
        disabled={disabled}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        className={cn(
          "flex flex-col items-center gap-3 rounded-md border border-dashed border-strong bg-surface-75 px-4 py-6 text-center transition-colors",
          over && "border-brand-500 bg-selection",
          error && "border-destructive-400",
        )}
      >
        <FileJson size={22} strokeWidth={1.5} aria-hidden className="text-foreground-lighter" />
        <p className="text-foreground-light">
          Drop the JSON key file here
          <span className="hidden md:inline">, or</span>
        </p>
        <Button
          type="button"
          variant="default"
          disabled={disabled}
          onClick={() => fileRef.current?.click()}
        >
          Choose file
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={(e) => {
            void readFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </fieldset>
      <div className="flex flex-col gap-2">
        <label htmlFor={pasteId} className="text-foreground-light">
          Or paste the key
        </label>
        <Textarea
          id={pasteId}
          rows={3}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          placeholder={'{ "type": "service_account", … }'}
          value={pasted}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${pasteId}-message` : undefined}
          onChange={(e) => {
            const text = e.target.value;
            setPasted(text);
            onError(undefined);
            // A whole key pasted at once is taken as soon as it reads.
            if (text.trim().endsWith("}")) take(text, null);
          }}
          className="resize-none font-mono text-base md:text-xs"
        />
      </div>
      {error && (
        <p id={`${pasteId}-message`} className="text-destructive">
          {error}
        </p>
      )}
      <p className="text-foreground-lighter leading-normal">
        The key is read in this browser and sent only to this Pragnatics server, which stores it
        encrypted.
      </p>
    </div>
  );
}

/** Checks a paste box that still holds text that isn't a key (for the Check button). */
export const keyMissing = "Add the service account key first.";

// ---------------------------------------------------------------------------
// Umami sign-in
// ---------------------------------------------------------------------------

export type UmamiMethod = "apiKey" | "login";

export interface UmamiAuth {
  method: UmamiMethod;
  apiKey: string;
  username: string;
  password: string;
}

export const emptyUmamiAuth: UmamiAuth = {
  method: "apiKey",
  apiKey: "",
  username: "",
  password: "",
};

const UMAMI_METHODS: { value: UmamiMethod; label: string; line: string }[] = [
  { value: "apiKey", label: "API key", line: "Starts with umami_. Self-hosted and Umami Cloud." },
  { value: "login", label: "Username and password", line: "Self-hosted Umami only." },
];

/** What's missing, per field. */
export function umamiAuthErrors(auth: UmamiAuth): Record<string, string> {
  const errors: Record<string, string> = {};
  if (auth.method === "apiKey" && !auth.apiKey.trim()) errors.apiKey = "API key is required";
  if (auth.method === "login") {
    if (!auth.username.trim()) errors.username = "Username is required";
    if (!auth.password) errors.password = "Password is required";
  }
  return errors;
}

export const umamiAuthBody = (auth: UmamiAuth) =>
  auth.method === "apiKey"
    ? { apiKey: auth.apiKey.trim() }
    : { username: auth.username.trim(), password: auth.password };

export function UmamiAuthFields({
  value,
  onChange,
  errors,
  disabled,
  cloud = false,
}: {
  value: UmamiAuth;
  onChange: (auth: UmamiAuth) => void;
  errors: Record<string, string>;
  disabled?: boolean;
  /** Umami Cloud: an API key only. */
  cloud?: boolean;
}) {
  return (
    <div className="flex flex-col gap-4">
      {!cloud && (
        <fieldset className="flex flex-col gap-2 text-sm" disabled={disabled}>
          <legend className="mb-2 text-foreground">Sign in with</legend>
          <ChoiceGroup
            value={value.method}
            onValueChange={(m) => onChange({ ...value, method: m as UmamiMethod })}
            className="grid gap-2 sm:grid-cols-2"
            aria-label="Sign in with"
          >
            {UMAMI_METHODS.map((m) => (
              <OptionCard key={m.value} {...m} />
            ))}
          </ChoiceGroup>
        </fieldset>
      )}
      {cloud || value.method === "apiKey" ? (
        <PasswordField
          label="API key"
          secretName="API key"
          autoComplete="off"
          spellCheck={false}
          placeholder="umami_…"
          className="font-mono"
          value={value.apiKey}
          onChange={(e) => onChange({ ...value, apiKey: e.target.value })}
          error={errors.apiKey}
          disabled={disabled}
          description={
            cloud
              ? "In Umami Cloud: Settings → API keys → Create key."
              : "In Umami: Settings → API keys → Create key."
          }
        />
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Username"
            autoComplete="off"
            value={value.username}
            onChange={(e) => onChange({ ...value, username: e.target.value })}
            error={errors.username}
            disabled={disabled}
          />
          <PasswordField
            label="Password"
            autoComplete="off"
            value={value.password}
            onChange={(e) => onChange({ ...value, password: e.target.value })}
            error={errors.password}
            disabled={disabled}
          />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// GitHub repos
// ---------------------------------------------------------------------------

/** "owner/name" from "owner/name" or a github.com link; null when it isn't one. */
export function parseRepo(input: string): string | null {
  let text = input.trim();
  const link = /^(?:https?:\/\/)?(?:www\.)?github\.com\/(.+)$/i.exec(text);
  if (link?.[1]) text = link[1];
  const match =
    /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?(?:[/?#].*)?$/.exec(
      text,
    );
  if (!match?.[1] || !match[2]) return null;
  return `${match[1]}/${match[2]}`;
}

export const GITHUB_TOKEN_DOCS =
  "https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#creating-a-fine-grained-personal-access-token";
