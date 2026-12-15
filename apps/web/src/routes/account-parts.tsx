// Parts the Account page's sections share (account.tsx and account-mcp.tsx):
// the key and approval types and queries, section headings, list states, the
// project and expiry pickers, the MCP address and the confirm dialog.

import { queryOptions, useQuery } from "@tanstack/react-query";
import { Check, CircleAlert, Copy, type KeyRound, RefreshCw } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { ChoiceGroup, OptionCard } from "../components/choice.tsx";
import { api, type Project } from "../lib/api.ts";
import { mcpAddress } from "../lib/mcp-setup.ts";
import { projectTypeLabel } from "../lib/nav.ts";
import { projectsQuery } from "../lib/projects.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../ui/supabase/src/components/shadcn/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "../ui/supabase/src/components/shadcn/ui/alert-dialog.tsx";
import { Checkbox } from "../ui/supabase/src/components/shadcn/ui/checkbox.tsx";
import { Input } from "../ui/supabase/src/components/shadcn/ui/input.tsx";
import { Skeleton } from "../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "../ui/supabase/src/components/shadcn/ui/toggle-group.tsx";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";
import { FormError } from "./auth/parts.tsx";

/** GET /api/keys: one of your keys. Never the key itself. */
export interface ApiKey {
  id: string;
  name: string | null;
  /** The key's first characters, e.g. "prg_ab". */
  start: string | null;
  projects: "all" | string[];
  access: "read" | "write";
  /** "mcp": works only on /mcp (an MCP connection). Missing on old keys: "api". */
  purpose?: "api" | "mcp";
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
}

/** 200 from POST /api/keys. `key` is shown once; Pragnatics keeps only a hash. */
export interface MadeKey {
  id: string;
  key: string;
  name: string;
  projects: "all" | string[];
  access: "read" | "write";
  purpose?: "api" | "mcp";
  expiresAt: string | null;
}

/** GET /api/approvals: an AI app you approved by signing in (OAuth). */
export interface Approval {
  clientId: string;
  name: string | null;
  uri: string | null;
  allProjects: boolean;
  projectIds: string[];
  approvedAt: string;
  /** When the app last used (or got) a token. Missing when the API can't tell. */
  lastUsedAt?: string | null;
}

export const isMcpKey = (key: Pick<ApiKey, "purpose">) => key.purpose === "mcp";

export const keysQuery = queryOptions({
  queryKey: ["keys"],
  queryFn: () => api<{ keys: ApiKey[] }>("/keys"),
});

export const approvalsQuery = queryOptions({
  queryKey: ["approvals"],
  // aiSignIn false: Pragnatics' address is plain http, so apps can't sign in.
  queryFn: () =>
    api<{ approvals: Approval[]; aiSignIn?: boolean; aiSignInNote?: string; mcpUrl?: string }>(
      "/approvals",
    ),
});

/** Bottom sheet on phones (the shell's pattern), centred from sm up. */
// overflow-x-hidden: the close button's larger tap area reaches 10px past the
// sheet's edge, which otherwise lets a phone slide the sheet sideways.
export const sheet = {
  className: "rounded-t-lg pb-(--safe-bottom) sm:pb-0",
  dialogOverlayProps: {
    className: "place-items-end overflow-x-hidden py-0 sm:place-items-center sm:py-8",
  },
};

/** 16px text on phones, so iOS does not zoom into the field. */
export const fieldText = "text-base md:text-sm";

/** The MCP address, from the server once /api/approvals has answered. */
export function useMcpAddress(): string {
  return mcpAddress(useQuery(approvalsQuery).data?.mcpUrl);
}

/** A section heading with an optional line under it and a button on the right. */
export function Heading({
  id,
  title,
  count,
  line,
  action,
}: {
  id: string;
  title: string;
  count?: number;
  line?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="mb-3 flex items-start justify-between gap-3 md:mb-4">
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={id} className="text-base text-foreground">
          {title}
          {count !== undefined && (
            <span className="ml-2 text-sm text-foreground-lighter tabular">{count}</span>
          )}
        </h2>
        {line && <p className="text-sm text-foreground-lighter leading-normal">{line}</p>}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** Loading, failed (with Try again) and empty states for a list card. */
export function ListState({
  query,
  what,
  empty,
  children,
}: {
  query: { isPending: boolean; isError: boolean; error: Error | null; refetch: () => unknown };
  what: string;
  empty: ReactNode | null;
  children: ReactNode;
}) {
  if (query.isPending)
    return (
      <div className="flex flex-col gap-3 p-4" aria-busy>
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    );
  if (query.isError)
    return (
      <div className="flex flex-col items-start gap-3 p-4">
        <FormError title={`Could not load ${what}`} message={query.error?.message ?? null} />
        <Button
          type="button"
          variant="default"
          icon={<RefreshCw />}
          onClick={() => void query.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  return empty ?? children;
}

/** A small icon in a bordered square, at the start of a list row. */
export function RowIcon({ icon: Icon }: { icon: typeof KeyRound }) {
  return (
    <span
      aria-hidden
      className="flex size-8 shrink-0 items-center justify-center rounded-md border border-default bg-surface-200 text-foreground-lighter"
    >
      <Icon size={16} strokeWidth={1.5} />
    </span>
  );
}

/** A dot between facts in a row, with a line break allowed after it on narrow screens. */
export const Dot = () => (
  <>
    <span aria-hidden className="mx-1.5 text-foreground-muted">
      ·
    </span>
    <wbr />
  </>
);

/** "All your projects", or the names; a project you can no longer see says so. */
export function useProjectNames() {
  const projects = useQuery(projectsQuery).data?.projects ?? [];
  const names = new Map(projects.map((p) => [p.id, p.name]));
  return (all: boolean, ids: string[]) => {
    if (all) return "All your projects";
    if (!ids.length) return "No projects";
    return ids.map((id) => names.get(id) ?? "a project you no longer see").join(", ");
  };
}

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

export type Scope = "all" | "some";

/** Which projects a key or app sees: all of mine (and later ones), or a picked list. */
export function ProjectsField({
  scope,
  onScope,
  picked,
  onPicked,
  error,
  disabled,
  projects: given,
}: {
  scope: Scope;
  onScope: (scope: Scope) => void;
  picked: string[];
  onPicked: (picked: string[]) => void;
  error?: string;
  disabled?: boolean;
  /** The projects to pick from, when not the signed-in list (the approve screen's own). */
  projects?: { id: string; name: string; type?: Project["type"] }[];
}) {
  const listed = useQuery({ ...projectsQuery, enabled: !given }).data?.projects;
  // The signed-in list keeps the person's own order; a given list goes by name.
  const projects = given ? [...given].sort((a, b) => a.name.localeCompare(b.name)) : (listed ?? []);
  const prefix = useId();
  return (
    <fieldset className="flex flex-col gap-2 text-sm" disabled={disabled}>
      <legend className="mb-2 text-foreground">Projects</legend>
      <ChoiceGroup
        value={scope}
        onValueChange={(v) => onScope(v as Scope)}
        className="grid gap-2 sm:grid-cols-2"
        aria-label="Projects"
      >
        <OptionCard value="all" label="All my projects" line="Including ones you get later." />
        <OptionCard
          value="some"
          label="Pick projects"
          line="Only the ones you tick."
          disabled={!projects.length}
        />
      </ChoiceGroup>
      {scope === "some" && (
        <div className="flex flex-col gap-2 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none">
          <ul className="max-h-48 divide-y divide-default overflow-y-auto overscroll-contain rounded-md border border-default">
            {projects.map((p) => {
              const id = `${prefix}-${p.id}`;
              const checked = picked.includes(p.id);
              return (
                <li key={p.id}>
                  <label
                    htmlFor={id}
                    className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 hover:bg-surface-200"
                  >
                    <Checkbox
                      id={id}
                      checked={checked}
                      onCheckedChange={(v) =>
                        onPicked(v === true ? [...picked, p.id] : picked.filter((x) => x !== p.id))
                      }
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground">{p.name}</span>
                    {p.type && (
                      <span className="shrink-0 text-xs text-foreground-lighter">
                        {projectTypeLabel(p.type)}
                      </span>
                    )}
                  </label>
                </li>
              );
            })}
          </ul>
          {error && <p className="text-destructive">{error}</p>}
        </div>
      )}
    </fieldset>
  );
}

export type Expiry = "never" | "30" | "90" | "365" | "other";

const EXPIRY: { value: Expiry; label: string }[] = [
  { value: "never", label: "Never" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
  { value: "365", label: "1 year" },
  { value: "other", label: "Other" },
];

/** The days to send as `expiresInDays` (undefined: never), or an error for Other. */
export function expiryDays(expiry: Expiry, days: string): { days?: number; error?: string } {
  if (expiry === "never") return {};
  if (expiry !== "other") return { days: Number(expiry) };
  const count = Number(days);
  if (!days.trim() || !Number.isInteger(count) || count < 1 || count > 3650)
    return { error: "A whole number of days, from 1 to 3650" };
  return { days: count };
}

/** When a key stops working: Never, 30 days, 90 days, 1 year or Other (1 to 3650 days). */
export function ExpiryField({
  expiry,
  onExpiry,
  days,
  onDays,
  error,
  disabled,
}: {
  expiry: Expiry;
  onExpiry: (expiry: Expiry) => void;
  days: string;
  onDays: (days: string) => void;
  error?: string;
  disabled?: boolean;
}) {
  const daysId = useId();
  return (
    <fieldset className="flex flex-col gap-2 text-sm" disabled={disabled}>
      <legend className="mb-2 text-foreground">Expires</legend>
      <ToggleGroup
        type="single"
        variant="segmented"
        tone="outline"
        size="sm"
        allowDeselect={false}
        value={expiry}
        onValueChange={(v: string) => {
          if (v) onExpiry(v as Expiry);
        }}
        className="w-full"
        aria-label="Expires"
      >
        {EXPIRY.map((o) => (
          <ToggleGroupItem
            key={o.value}
            value={o.value}
            className="min-w-0 flex-1 px-1 text-xs sm:text-sm"
          >
            {o.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {expiry === "other" && (
        <div className="flex flex-col gap-2 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none">
          <label htmlFor={daysId} className="text-foreground-light">
            After how many days?
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={daysId}
              type="number"
              inputMode="numeric"
              min={1}
              max={3650}
              step={1}
              value={days}
              onChange={(e) => onDays(e.target.value)}
              aria-invalid={Boolean(error)}
              className={cn(fieldText, "w-32")}
              autoFocus
            />
            <span className="text-foreground-lighter">days</span>
          </div>
          {error ? (
            <p className="text-destructive">{error}</p>
          ) : (
            <p className="text-foreground-lighter">From 1 to 3650.</p>
          )}
        </div>
      )}
    </fieldset>
  );
}

/**
 * A copy button that says Copied for two seconds. `label` names what it copies.
 * "icon": a square icon button; "small": a small "Copy"; "block": full width, `label` as text.
 */
export function CopyButton({
  text,
  label,
  look = "small",
}: {
  text: string;
  label: string;
  look?: "icon" | "small" | "block";
}) {
  const { copied, copy } = useCopy();
  const icon = copied ? <Check className="text-brand-600" /> : <Copy />;
  const onClick = () => void copy(text);
  if (look === "icon")
    return (
      <Button
        type="button"
        variant="default"
        size="small"
        className="h-[30px] w-[30px] shrink-0 px-0"
        aria-label={copied ? "Copied" : label}
        title={copied ? "Copied" : label}
        icon={icon}
        onClick={onClick}
      />
    );
  if (look === "block")
    return (
      <Button type="button" variant="default" size="medium" block icon={icon} onClick={onClick}>
        {copied ? "Copied" : label}
      </Button>
    );
  return (
    <Button
      type="button"
      variant="default"
      size="tiny"
      className="shrink-0"
      aria-label={copied ? "Copied" : label}
      icon={icon}
      onClick={onClick}
    >
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}

/** The "shown only once" warning above a new key. */
export function CopyItNow() {
  return (
    <Alert variant="warning">
      <CircleAlert />
      <AlertTitle>Copy it now</AlertTitle>
      <AlertDescription>
        Pragnatics shows this key only once and keeps only a hash of it. If you lose it, delete it
        and make a new one.
      </AlertDescription>
    </Alert>
  );
}

/** A new key in mono, with a full-width Copy key button. */
export function ShownKey({ value }: { value: string }) {
  return (
    <div className="flex flex-col gap-2">
      <code className="block select-all break-all rounded-md border border-default bg-surface-200 px-3 py-2.5 font-mono text-sm text-foreground">
        {value}
      </code>
      <CopyButton text={value} label="Copy key" look="block" />
    </div>
  );
}

/** Pragnatics' MCP address with a copy button. */
export function McpAddress() {
  const address = useMcpAddress();
  return (
    <div className="flex w-full max-w-md items-center gap-2 text-left">
      <span className="shrink-0 text-xs text-foreground-lighter">MCP address</span>
      <code className="min-w-0 flex-1 truncate rounded-md border border-default bg-surface-200 px-2.5 py-1.5 font-mono text-xs text-foreground">
        {address}
      </code>
      <CopyButton text={address} label="Copy MCP address" look="icon" />
    </div>
  );
}

/** Are you sure? with the action in red, and the error in place if it fails. */
export function ConfirmDialog({
  open,
  onClose,
  title,
  body,
  action,
  failedTitle,
  run,
  cancel = "Cancel",
  onCancel,
  onCloseAutoFocus,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  body: string;
  action: string;
  failedTitle: string;
  run: () => Promise<void>;
  /** The other button's words ("Cancel"). */
  cancel?: string;
  /** What the other button does besides closing this dialog. */
  onCancel?: () => void;
  /** Where focus goes when it closes, if not where it was (e.g. a menu's button). */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // Keep the text while the dialog closes, so it does not change mid-animation.
  const [shown, setShown] = useState({ title, body, action });
  useEffect(() => {
    if (open) {
      setShown({ title, body, action });
      setFailed(null);
    }
  }, [open, title, body, action]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      await run();
      onClose();
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && !next && onClose()}>
      <AlertDialogContent size="small" {...sheet} onCloseAutoFocus={onCloseAutoFocus}>
        <form noValidate onSubmit={submit}>
          <AlertDialogTitle>{shown.title}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-4">
              <p>{shown.body}</p>
              <FormError title={failedTitle} message={failed} />
            </div>
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} className="h-10 sm:h-auto" onClick={onCancel}>
              {cancel}
            </AlertDialogCancel>
            <Button type="submit" variant="danger" loading={busy} className="h-10 sm:h-auto">
              {shown.action}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
