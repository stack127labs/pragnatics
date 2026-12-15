// The Pragnatics script (connector type `pragnatics`, docs/script-tracker.md):
// its add form, the install block (snippet, where to paste it, live status)
// shown after Create and on the connector's page, and its settings. The words
// and checks are in lib/tag.ts (tested).
//
// The controls pressed again and again stay put. The Copy button sits in the
// code block's top bar, above the code; the copy message under the code keeps
// the space of its longest text from the start (the status box below starts at
// one place). While waiting, the reload button sits in the status box's
// top-right corner, with the hint or the check's result beside it; the box
// grows downwards with what it shows. What sits below the box (the proxy
// notice, the location line, Advanced, the settings, the install screen's
// footer) may move once when a result or data comes. Save sits at the right
// of its footer (top on phones), with its message beside it (under it on
// phones).
//
// The domains are the project's (see lib/tag.ts): read-only here unless the
// project has none yet, and then only on the add form.

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronRight, Copy, Info, RefreshCw, TriangleAlert } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { ChoiceGroup, OptionCard } from "../../components/choice.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { ApiError, api, type Connector, type Project } from "../../lib/api.ts";
import { type ConnectorSettings, settingsPath, settingsQuery } from "../../lib/connector-detail.ts";
import { formatDate, json } from "../../lib/connectors.ts";
import { LOCALE } from "../../lib/locale.ts";
import { queryClient } from "../../lib/query.ts";
import {
  CHECK_LABEL,
  type CheckState,
  COPIED,
  COPY_FAILED,
  checkDomain,
  checkHint,
  checkingLine,
  checkView,
  copyText,
  DOMAIN_WARNING,
  domainList,
  domainWarning,
  droppedLine,
  exampleSnippet,
  geoLine,
  isSaltPeriod,
  PROJECT_DOMAINS,
  pragnaticsAddBody,
  proxyNotice,
  runTagCheck,
  SALT_PERIODS,
  SCRIPT_ATTRIBUTES,
  SCRIPT_EXTRAS,
  STATE_QUIET,
  STATE_RECEIVING,
  STATE_WAITING,
  selectAndCopy,
  type TagSettings,
  type TagStatus,
  tagChanges,
  tagDomainsOf,
  tagEdited,
  tagSettingsOf,
  tagStatusLine,
  tagStatusQuery,
  VISITOR_ESTIMATE_NOTE,
} from "../../lib/tag.ts";
import { isProjectQuery } from "../../lib/updates.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Card, CardContent, CardFooter } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { Switch } from "../../ui/supabase/src/components/shadcn/ui/switch.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { Field, FormError } from "../auth/parts.tsx";
import { SectionTitle } from "../settings-nav.tsx";
import { add, Footer, type FormProps, message, NameInput, useNameField } from "./forms.tsx";
import { FlowCard, FormHeader, footerButton } from "./parts.tsx";
import { DOT } from "./progress.tsx";

/** 16px text on phones, so iOS does not zoom into the field. */
const fieldText = "text-base md:text-sm";

const DOMAINS_HELP =
  "Main domain first, separated by commas. No need for www. Only visits from these domains are counted.";

const linkClass =
  "text-foreground underline decoration-foreground-muted underline-offset-4 hover:decoration-foreground";

/** "Project settings", linked: where the project's domains are changed. */
export function ProjectSettingsLink({ slug }: { slug: string }) {
  return (
    <Link to="/p/$slug/settings" params={{ slug }} className={linkClass}>
      Project settings
    </Link>
  );
}

/** Under read-only domains: they are the project's, changed in Project settings. */
export function ProjectDomainsNote({ slug }: { slug: string }) {
  return (
    <>
      {PROJECT_DOMAINS} <ProjectSettingsLink slug={slug} />.
    </>
  );
}

// ---------------------------------------------------------------------------
// Add: the project's domains (or, for a project without any, typed), then Create
// ---------------------------------------------------------------------------

export function PragnaticsForm({ project, secondary, onAdded }: FormProps) {
  // A project with domains gives them: the server copies the project's page
  // rules to a new connector, so the field only shows them.
  const fixed = Boolean(project.hostnames?.length);
  const [domains, setDomains] = useState("");
  const [error, setError] = useState<string>();
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const name = useNameField(project, "pragnatics");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const given = name.valid();
    const made = pragnaticsAddBody(project.hostnames, domains, given ?? "");
    setError("error" in made ? made.error : undefined);
    if ("error" in made || !given) return;
    setBusy(true);
    setFailed(null);
    try {
      onAdded([await add(project, made.body)]);
    } catch (e) {
      if (!name.refused(e)) setFailed(message(e));
      setBusy(false);
    }
  };

  return (
    <FlowCard
      onSubmit={submit}
      header={
        <FormHeader
          type="pragnatics"
          title="Add the Pragnatics script"
          line="Count visits with Pragnatics' own script. No key needed: you paste one line into your site."
        />
      }
      footer={
        <Footer secondary={secondary}>
          <Button
            type="submit"
            variant="primary"
            size="large"
            loading={busy}
            className={footerButton}
          >
            Create
          </Button>
        </Footer>
      }
    >
      <FormError title="Could not add the script" message={failed} />
      {fixed ? (
        <Field
          label="Your site's domains"
          value={domainList(project.hostnames)}
          readOnly
          className="bg-surface-200 text-foreground-light focus-visible:ring-0"
          disabled={busy}
          description={<ProjectDomainsNote slug={project.slug} />}
        />
      ) : (
        <Field
          label="Your site's domains"
          placeholder="example.com, docs.example.com"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          value={domains}
          disabled={busy}
          required
          autoFocus
          error={error}
          reserve={`${DOMAINS_HELP} ⓘ`}
          description={
            <>
              {DOMAINS_HELP}
              <InfoTip label="About project domains" className="ml-1 align-middle">
                These become the project's domains: in other connectors, pages from any other domain
                show with that domain in front (other.example/page).
              </InfoTip>
            </>
          }
          onChange={(e) => {
            setDomains(e.target.value);
            setError(undefined);
          }}
        />
      )}
      <NameInput field={name} disabled={busy} />
    </FlowCard>
  );
}

// ---------------------------------------------------------------------------
// Install: the snippet, where to paste it, and the live status
// ---------------------------------------------------------------------------

/** After Create, and at the top of the connector's page. Asks every 5 seconds while shown. */
export function TagInstall({ project, connectorId }: { project: Project; connectorId: string }) {
  const status = useQuery(tagStatusQuery(project.id, connectorId));
  const [check, onCheck] = useTagCheck(project, connectorId);
  return (
    <div className="flex flex-col gap-3">
      <PasteLine />
      <SnippetBlock snippet={status.data?.snippet} />
      <TagStatusView
        slug={project.slug}
        status={status.data}
        failed={status.isError && !status.data ? status.error.message : null}
        hostnames={project.hostnames}
        timeZone={project.timeZone}
        check={check}
        onCheck={onCheck}
      />
      <ProxyNotice status={status.data} />
      <VisitorEstimateNote />
    </div>
  );
}

/**
 * The reload button's check: each press asks tag-status again and the
 * server to look at the site; a press while one runs does nothing.
 */
function useTagCheck(project: Project, connectorId: string): [CheckState, () => void] {
  const [check, setCheck] = useState<CheckState>({ state: "idle" });
  const running = useRef(false);
  const run = async () => {
    if (running.current) return;
    running.current = true;
    const domain = checkDomain(check, project.hostnames);
    setCheck({ state: "checking", domain });
    try {
      setCheck(await runTagCheck(queryClient, project.id, connectorId, domain));
    } finally {
      running.current = false;
    }
  };
  return [check, () => void run()];
}

export function PasteLine() {
  return (
    <p className="text-sm leading-normal text-foreground-light">
      Paste it inside{" "}
      <code className="rounded-sm bg-surface-300 px-1 font-mono text-xs text-foreground">
        {"<head>"}
      </code>{" "}
      on every page of your site.
    </p>
  );
}

/**
 * The snippet in a code block, with Copy in its top bar (a fixed place, above
 * the code, so the code's length never moves it). The block keeps three
 * lines' height while the snippet loads. Under the code, a line keeps the
 * space of the copy failure from the start, so it appearing moves nothing.
 *
 * Copy uses the clipboard; without it (a plain http address) it selects the
 * code and asks the browser to copy that; when that fails too, the code stays
 * selected and the line says to press Ctrl+C or Cmd+C.
 */
export function SnippetBlock({
  snippet,
  initial = "idle",
}: {
  snippet: string | undefined;
  /** For tests and screenshots: start as if Copy had been pressed. */
  initial?: "idle" | "copied" | "failed";
}) {
  const [state, setState] = useState(initial);
  const code = useRef<HTMLElement>(null);
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = async () => {
    if (!snippet) return;
    const ok = (await copyText(snippet)) || selectAndCopy(code.current);
    setState(ok ? "copied" : "failed");
  };
  const copied = state === "copied";
  return (
    <div className="overflow-hidden rounded-md border border-default bg-surface-200" data-snippet>
      <div className="flex h-9 items-center justify-between gap-3 border-b border-default pr-1.5 pl-3">
        <span className="text-xs text-foreground-lighter">HTML</span>
        <Button
          type="button"
          variant="default"
          size="tiny"
          disabled={!snippet}
          // A fixed width: "Copy" and "Copied" never move it.
          className="w-[84px] shrink-0 justify-center"
          icon={copied ? <Check className="text-brand-600" /> : <Copy />}
          aria-label={copied ? COPIED : "Copy the snippet"}
          onClick={() => void copy()}
        >
          {copied ? COPIED : "Copy"}
        </Button>
      </div>
      <pre className="min-h-[44px] overflow-x-auto px-3 pt-3 font-mono text-xs leading-5 text-foreground">
        {snippet ? (
          <code ref={code} className="whitespace-pre-wrap break-all">
            {snippet}
          </code>
        ) : (
          <span className="flex flex-col gap-2 pt-1" aria-busy>
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-2/3" />
          </span>
        )}
      </pre>
      <Stack className="px-3 pt-1 pb-2.5 text-xs leading-4">
        <p aria-hidden className="invisible">
          {COPY_FAILED}
        </p>
        {/* Says "Copied" to screen readers, and shows the failure (wrapped, never cut). */}
        <p role="status" className={state === "failed" ? "text-destructive" : undefined}>
          {state === "failed" ? (
            COPY_FAILED
          ) : copied ? (
            <span className="sr-only">{COPIED}</span>
          ) : null}
        </p>
      </Stack>
    </div>
  );
}

/** Children on one grid cell: the box is as tall as the tallest, shown or not. */
function Stack({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("grid [&>*]:[grid-area:1/1]", className)}>{children}</div>;
}

/**
 * "Waiting for the first visit…", then "Receiving data: last hit 14:03, 12
 * pageviews and events in 24 hours" (or, after a quiet day, "No data in the
 * last 24 hours", with the check back). While waiting, the box's top row holds
 * the check: what reload does (or the check's result) on the left and the
 * reload button in the top-right corner. The box's top never moves, so the
 * button never does; the result only grows the box downwards (never an inner
 * scroll). Both go once data comes. Under the line, quietly, what was ignored
 * in 24 hours and the domain warning, each only when there is something to
 * say. The box is as tall as what it shows: nothing below it is a control
 * pressed again and again here, and the Copy button sits above it.
 *
 * Screen readers hear only the change of state ("Waiting for the first
 * visit", "Receiving data") and, once per press of reload, the check's
 * result: the counts that change every 5 seconds are outside any live region.
 */
export function TagStatusView({
  slug,
  status,
  failed,
  hostnames,
  timeZone,
  check = { state: "idle" },
  onCheck,
  now = Date.now(),
}: {
  /** The project's, for the warning's link to Project settings. */
  slug: string;
  /** Undefined until the first answer. */
  status: TagStatus | undefined;
  /** The first answer failed. */
  failed?: string | null;
  /** The project's domains: the first is named before a check answers. */
  hostnames?: string[];
  /** The project's time zone, for the last hit's time. */
  timeZone?: string;
  /** The reload button's check. */
  check?: CheckState;
  /** Runs the check; without it, no reload button. */
  onCheck?: () => void;
  now?: number;
}) {
  const line = status ? tagStatusLine(status, now, LOCALE, timeZone) : null;
  const warning = status ? domainWarning(status.dropped24h) : null;
  const dropped = status ? droppedLine(status.dropped24h) : null;
  const state = failed
    ? "Could not check the status"
    : line
      ? line.receiving
        ? STATE_RECEIVING
        : line.quiet
          ? STATE_QUIET
          : STATE_WAITING
      : "";
  const waiting = Boolean(line && !line.receiving && !failed);
  const checking = check.state === "checking";
  return (
    <div
      className="flex flex-col gap-1.5 rounded-md border border-default bg-surface-75 px-3 py-2.5"
      data-tag-status
    >
      {/* Always there, and changes only with the state, so it is heard once per change. */}
      <p role="status" className="sr-only">
        {state}
      </p>
      {/* Changes once per press of reload: empty while it runs, then the result. */}
      <p role="status" className="sr-only" data-check-announce>
        {waiting ? (checkView(check)?.announce ?? "") : ""}
      </p>
      {waiting && onCheck && (
        // The top row: the result beside the button, never under it.
        <div className="flex items-start gap-3" data-check-row>
          <div className="min-w-0 flex-1 pt-1.5 text-sm leading-snug">
            <CheckResult check={check} hostnames={hostnames} />
          </div>
          <Button
            type="button"
            variant="default"
            // Its own square in the box's top-right corner: no text moves it.
            className="size-8 shrink-0 px-0"
            icon={
              <RefreshCw className={cn(checking && "animate-spin motion-reduce:animate-none")} />
            }
            aria-label={CHECK_LABEL}
            title={CHECK_LABEL}
            // Stays focusable while it runs, so a keyboard press keeps its place.
            disabled={checking}
            focusableWhenDisabled
            aria-busy={checking || undefined}
            data-tag-check
            onClick={onCheck}
          />
        </div>
      )}
      <StatusLine
        dot={failed ? DOT.bad : line?.receiving ? DOT.ok : DOT.busy}
        bad={Boolean(failed)}
      >
        {failed ? `Could not check the status: ${failed}` : line ? line.text : "Checking…"}
      </StatusLine>
      {dropped && <p className="text-xs leading-4 text-foreground-lighter tabular">{dropped}</p>}
      {warning && (
        <p className="text-xs leading-4 text-warning-600">
          {DOMAIN_WARNING.before}
          <ProjectSettingsLink slug={slug} />
          {DOMAIN_WARNING.after}
        </p>
      )}
    </div>
  );
}

/** The status dot and its line. */
function StatusLine({
  dot,
  bad = false,
  children,
}: {
  dot: string;
  bad?: boolean;
  children: ReactNode;
}) {
  return (
    <p className="flex items-start gap-2 text-sm leading-snug">
      <span aria-hidden className={cn("mt-1.5 size-2 shrink-0 rounded-full", dot)} />
      <span className={bad ? "text-destructive" : "text-foreground"}>{children}</span>
    </p>
  );
}

const CHECK_ICON = {
  ok: "text-foreground-lighter",
  muted: "text-foreground-lighter",
  warn: "text-warning-600",
} as const;

/**
 * In the top row, left of the reload button: what reload does, "Checking
 * example.com…" while it runs, then a short headline with the domain in bold
 * and the time, and the server's words under it, wrapped whatever their length.
 */
function CheckResult({ check, hostnames }: { check: CheckState; hostnames?: string[] }) {
  const view = checkView(check);
  if (!view)
    return (
      <p
        className="flex items-start gap-2 text-xs leading-4 text-foreground-lighter"
        data-check={check.state}
      >
        {check.state === "checking"
          ? checkingLine(check.domain)
          : checkHint(checkDomain(check, hostnames))}
      </p>
    );
  const Icon = view.tone === "ok" ? Check : TriangleAlert;
  return (
    <div
      className="flex items-start gap-2"
      data-check={check.state === "done" ? check.check.result : "error"}
    >
      <Icon aria-hidden size={14} className={cn("mt-0.5 shrink-0", CHECK_ICON[view.tone])} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <p
          className={cn(
            "break-words",
            view.tone === "muted" ? "text-foreground-light" : "text-foreground",
          )}
        >
          {view.headline.before}
          {view.headline.domain && <strong className="font-medium">{view.headline.domain}</strong>}
          {view.headline.after}
          {view.time && (
            <span className="text-xs text-foreground-lighter tabular"> · {view.time}</span>
          )}
        </p>
        {view.message && (
          <p className="break-words text-xs leading-4 text-foreground-light">{view.message}</p>
        )}
      </div>
    </div>
  );
}

/**
 * The server's word on the proxy setting, under the status: a warning box
 * when hits come through a proxy it doesn't trust (every visitor looks like
 * the same person), else a quiet note, else nothing. Shown as the server
 * words it, as tall as its text (only things that aren't pressed again and
 * again sit below it).
 */
export function ProxyNotice({
  status,
}: {
  status: Partial<Pick<TagStatus, "proxyWarning" | "proxyNote">> | undefined;
}) {
  const notice = proxyNotice(status);
  if (!notice) return null;
  return (
    <div
      role={notice.tone === "warning" ? "alert" : "note"}
      data-proxy={notice.tone}
      className={cn(
        "flex items-start gap-2 rounded-md border px-3 py-2.5 text-xs leading-4",
        notice.tone === "warning"
          ? "border-warning-400 bg-warning-200 text-foreground"
          : "border-transparent text-foreground-lighter",
      )}
    >
      {notice.tone === "warning" ? (
        <TriangleAlert aria-hidden size={14} className="shrink-0 text-warning-600" />
      ) : (
        <Info aria-hidden size={14} className="shrink-0" />
      )}
      <p className="min-w-0 break-words">{notice.text}</p>
    </div>
  );
}

/** Explains cookieless visitor-matching limits and proxy configuration during setup. */
export function VisitorEstimateNote() {
  return (
    <p className="text-xs leading-4 text-foreground-lighter" data-visitor-estimate>
      {VISITOR_ESTIMATE_NOTE}
    </p>
  );
}

/** Where countries come from, with the credit (a link) the database's licence asks for. */
export function GeoLine({ geo }: { geo: TagStatus["geo"] | undefined }) {
  const line = geo ? geoLine(geo, formatDate) : null;
  if (!line) return null;
  return (
    <div
      className="flex flex-col gap-1 text-sm leading-snug text-foreground-light"
      data-geo={geo?.source}
    >
      <p>{line.text}</p>
      {line.credit && (
        <p className="text-xs text-foreground-lighter">
          <a
            href={line.credit.url}
            target="_blank"
            rel="noreferrer"
            className="underline decoration-foreground-muted underline-offset-4 hover:decoration-foreground"
          >
            {line.credit.text}
          </a>
        </p>
      )}
    </div>
  );
}

/**
 * The script's options, explained inline and closed until asked for: the tag's
 * attributes, an example tag built from the real snippet, then what else the
 * script can do.
 */
export function TagAdvanced({ snippet }: { snippet?: string }) {
  return (
    <details className="group rounded-md border border-default bg-surface-100">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          aria-hidden
          className="shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
        />
        Advanced: script options
      </summary>
      <div className="flex flex-col gap-3 border-t border-default px-4 py-3 text-sm">
        <p className="text-foreground-lighter">
          Add any of these to the script tag. None are needed.
        </p>
        <OptionList items={SCRIPT_ATTRIBUTES.map((a) => ({ code: a.name, line: a.line }))} />
        <div className="flex flex-col gap-1.5">
          <p className="text-foreground-lighter">For example:</p>
          <pre className="overflow-x-auto rounded-md border border-default bg-surface-200 px-3 py-2 font-mono text-xs leading-5 text-foreground">
            <code className="whitespace-pre-wrap break-all" data-example>
              {exampleSnippet(snippet)}
            </code>
          </pre>
        </div>
        <p className="text-foreground-lighter">The script can also:</p>
        <OptionList items={SCRIPT_EXTRAS} stacked />
      </div>
    </details>
  );
}

/** Code left, its line right (stacked on phones, and everywhere when `stacked`: long code). */
function OptionList({
  items,
  stacked = false,
}: {
  items: { code: string; line: string }[];
  stacked?: boolean;
}) {
  return (
    <dl className="flex flex-col gap-2.5">
      {items.map((a) => {
        return (
          <div key={a.code} className={cn("grid gap-0.5", !stacked && "md:grid-cols-12 md:gap-4")}>
            <dt
              className={cn(
                "font-mono text-xs break-all text-foreground",
                !stacked && "md:col-span-4 md:pt-0.5",
              )}
            >
              {a.code}
            </dt>
            <dd className={cn("leading-snug text-foreground-light", !stacked && "md:col-span-8")}>
              {a.line}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// The connector's page: Script, then Settings
// ---------------------------------------------------------------------------

export function TagScriptSection({
  project,
  connector,
}: {
  project: Project;
  connector: Connector;
}) {
  // The same query as the install block inside: one request every 5 seconds.
  const data = useQuery(tagStatusQuery(project.id, connector.id)).data;
  return (
    <section aria-labelledby="tag-script-title" className="flex flex-col gap-3">
      <SectionTitle>
        <span id="tag-script-title">Script</span>
      </SectionTitle>
      <Card>
        <CardContent className="flex flex-col gap-4">
          <TagInstall project={project} connectorId={connector.id} />
          <GeoLine geo={data?.geo} />
        </CardContent>
      </Card>
      <TagAdvanced snippet={data?.snippet} />
    </section>
  );
}

export function TagSettingsSection({
  project,
  connector,
  canEdit,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
}) {
  const settings = useQuery(settingsQuery(project.id, connector.id));
  return (
    <section aria-labelledby="tag-settings-title">
      <SectionTitle>
        <span id="tag-settings-title">Settings</span>
      </SectionTitle>
      {settings.isPending ? (
        <Skeleton className="h-[520px] w-full rounded-lg" aria-busy />
      ) : settings.isError ? (
        <Card>
          <div className="flex flex-col items-start gap-3 p-4">
            <FormError title="Could not load the settings" message={settings.error.message} />
            <Button type="button" variant="default" onClick={() => void settings.refetch()}>
              Try again
            </Button>
          </div>
        </Card>
      ) : (
        <TagSettingsForm
          project={project}
          connectorId={connector.id}
          answer={settings.data}
          canEdit={canEdit}
        />
      )}
    </section>
  );
}

/** A label left and its control right (stacked on phones), like the other settings. */
function SettingRow({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <CardContent className="grid gap-2 border-b border-default text-sm last:border-b-0 md:grid-cols-12 md:gap-6">
      <div className="md:col-span-4 md:pt-1.5">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-foreground-light">
            {label}
          </label>
        ) : (
          <span className="text-foreground-light">{label}</span>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-2 md:col-span-8">{children}</div>
    </CardContent>
  );
}

export function TagSettingsForm({
  project,
  connectorId,
  answer,
  canEdit,
}: {
  project: Project;
  connectorId: string;
  answer: ConnectorSettings;
  canEdit: boolean;
}) {
  const id = useId();
  const start = tagSettingsOf(answer.settings);
  const domains = tagDomainsOf(answer.settings);
  const [draft, setDraft] = useState<TagSettings>(start);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // New values from the API (after Save, or changed elsewhere): the form starts
  // from them. A refetch with the same values keeps what is being edited.
  const values = JSON.stringify(start);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the values change.
  useEffect(() => {
    setDraft(start);
  }, [values]);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 6000);
    return () => clearTimeout(timer);
  }, [saved]);

  const canChange = canEdit && answer.canChange;
  const dirty = tagEdited(start, draft);
  const edit = (next: Partial<TagSettings>) => {
    setDraft((d) => ({ ...d, ...next }));
    setSaved(false);
    setFailed(null);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!canChange || busy) return;
    const changes = tagChanges(start, draft);
    setSaved(false);
    if (!Object.keys(changes).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const next = await api<ConnectorSettings>(
        settingsPath(project.id, connectorId),
        json("PATCH", changes),
      );
      queryClient.setQueryData(settingsQuery(project.id, connectorId).queryKey, next);
      if ("filterBots" in changes) {
        void queryClient.invalidateQueries({
          predicate: (q) =>
            isProjectQuery(q.queryKey, project.id) && q.queryKey[0] !== "connector-settings",
        });
        void queryClient.invalidateQueries({
          queryKey: tagStatusQuery(project.id, connectorId).queryKey,
        });
      }
      setSaved(true);
    } catch (e) {
      setFailed(message(e));
      if (e instanceof ApiError && e.code === "shared_connector")
        void queryClient.invalidateQueries({
          queryKey: settingsQuery(project.id, connectorId).queryKey,
        });
    } finally {
      setBusy(false);
    }
  };

  const disabled = !canChange || busy;
  return (
    <form noValidate onSubmit={save}>
      <Card>
        {canEdit && !answer.canChange && answer.reason && (
          <CardContent className="border-b border-default">
            <p className="text-sm leading-snug text-warning-600">{answer.reason}</p>
          </CardContent>
        )}
        {/* The project's domains: shown, changed only in Project settings. */}
        <SettingRow label="Allowed domains" htmlFor={`${id}-domains`}>
          <Input
            id={`${id}-domains`}
            value={domains}
            placeholder="None yet"
            readOnly
            aria-describedby={`${id}-domains-message`}
            // Greyed like project settings' read-only boxes: it is changed there.
            className={cn(fieldText, "bg-surface-200 text-foreground-light focus-visible:ring-0")}
          />
          <p
            id={`${id}-domains-message`}
            className="text-sm leading-normal text-foreground-lighter"
          >
            <ProjectDomainsNote slug={project.slug} />
          </p>
        </SettingRow>

        <SettingRow label="Visitor counting period">
          <ChoiceGroup
            value={draft.saltPeriod}
            onValueChange={(v) => {
              if (isSaltPeriod(v)) edit({ saltPeriod: v });
            }}
            disabled={disabled}
            aria-label="Visitor counting period"
            className="grid gap-2 sm:grid-cols-2"
          >
            {SALT_PERIODS.map((p) => (
              <OptionCard key={p.value} value={p.value} label={p.label} line={p.line} />
            ))}
          </ChoiceGroup>
          <p className="text-sm leading-normal text-foreground-lighter">
            How long one visitor keeps the same anonymous ID. A change starts new IDs at once, so
            returning visitors count as new one more time.
          </p>
        </SettingRow>

        <SettingRow label="Bot and spam filter">
          <SwitchRow
            id={`${id}-bots`}
            label="Filter bots and spam"
            line="Hide known bots, crawlers and automated tools from reports. All hits are still collected, so turning this off shows bot traffic combined with human visits."
            checked={draft.filterBots}
            disabled={disabled}
            onChange={(v) => edit({ filterBots: v })}
          />
        </SettingRow>

        <SettingRow label="Opt-outs">
          <SwitchRow
            id={`${id}-dnt`}
            label="Skip visitors who send Do Not Track"
            line="A browser setting that asks sites not to track."
            checked={draft.respectDnt}
            disabled={disabled}
            onChange={(v) => edit({ respectDnt: v })}
          />
          <SwitchRow
            id={`${id}-gpc`}
            label="Skip visitors who send Global Privacy Control"
            line="A browser setting that asks sites not to sell or share data."
            checked={draft.respectGpc}
            disabled={disabled}
            onChange={(v) => edit({ respectGpc: v })}
          />
        </SettingRow>

        {canChange ? (
          <CardFooter className="flex-col items-stretch gap-3 border-t md:flex-row-reverse md:items-center md:justify-start">
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={!dirty}
              className="h-10 md:h-auto"
            >
              Save
            </Button>
            {/* After Save (under it on phones, left of it on wider screens): nothing moves it. */}
            <p role="status" className="min-w-0 text-sm md:mr-auto">
              {failed ? (
                <span className="text-destructive">Could not save: {failed}</span>
              ) : saved ? (
                <span className="flex items-center gap-1.5 text-foreground-light">
                  <Check size={14} className="shrink-0 text-brand-600" /> Saved
                </span>
              ) : null}
            </p>
          </CardFooter>
        ) : !canEdit ? (
          <CardFooter className="border-t text-sm text-foreground-lighter">
            Only admins and managers can change settings.
          </CardFooter>
        ) : null}
      </Card>
    </form>
  );
}

/** One switch on the right of its label, at a fixed place whatever the label's length. */
function SwitchRow({
  id,
  label,
  line,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  line: string;
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-start justify-between gap-4 rounded-md border border-default bg-surface-100 px-4 py-3">
      <label htmlFor={id} className="flex min-w-0 cursor-pointer flex-col gap-0.5">
        <span className="text-sm text-foreground">{label}</span>
        <span id={`${id}-line`} className="text-sm leading-snug text-foreground-lighter">
          {line}
        </span>
      </label>
      <Switch
        id={id}
        checked={checked}
        disabled={disabled}
        aria-describedby={`${id}-line`}
        onCheckedChange={(v) => onChange(v === true)}
        className="mt-0.5"
      />
    </div>
  );
}
