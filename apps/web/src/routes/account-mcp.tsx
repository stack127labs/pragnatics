// The Account page's MCP connections: every AI app that reads your stats over
// MCP, in one list. Two kinds:
// - sign-in connections (claude.ai, ChatGPT): the app signs in to Pragnatics and you
//   approve it on the server's approve page; Pragnatics can't make these first.
// - key connections (Claude Code, Cursor): an API key made for MCP only.
// Each sees only the projects you choose, and only reads (MCP tools only read
// today). Change projects (and a key's name) or remove from the row's menu.
//
//   GET    /api/approvals                → { approvals } (sign-in connections)
//   PATCH  /api/approvals/CLIENT_ID      { projects: "all" | [ids] } → the approval
//   DELETE /api/approvals/CLIENT_ID
//   GET    /api/keys                     → { keys } (this section shows purpose "mcp")
//   POST   /api/keys  { name, projects, access: "read", purpose: "mcp", expiresInDays? }
//            → { id, key, … } (`key` only here, once)
//   PATCH  /api/keys/KEY_ID              { projects: "all" | [ids], name? } → the key
//   DELETE /api/keys/KEY_ID
//
// A new key lives only in this section's dialog state while it is open (with
// the setup text made from it): never in the address, the browser's storage
// or a log.

import { useQuery } from "@tanstack/react-query";
import {
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  Ellipsis,
  FolderCog,
  KeyRound,
  Plus,
  Trash2,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { api } from "../lib/api.ts";
import { formatDate, json, timeAgo } from "../lib/connectors.ts";
import { keySnippets } from "../lib/mcp-setup.ts";
import { projectsQuery } from "../lib/projects.ts";
import { queryClient } from "../lib/query.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../ui/supabase/src/components/shadcn/ui/alert.tsx";
import { Badge } from "../ui/supabase/src/components/shadcn/ui/badge.tsx";
import { Card, CardContent } from "../ui/supabase/src/components/shadcn/ui/card.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
} from "../ui/supabase/src/components/shadcn/ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import {
  type ApiKey,
  type Approval,
  approvalsQuery,
  ConfirmDialog,
  CopyButton,
  CopyItNow,
  Dot,
  type Expiry,
  ExpiryField,
  expiryDays,
  Heading,
  isMcpKey,
  keysQuery,
  ListState,
  type MadeKey,
  McpAddress,
  ProjectsField,
  RowIcon,
  type Scope,
  ShownKey,
  sheet,
  useMcpAddress,
  useProjectNames,
} from "./account-parts.tsx";
import { Field, FormError } from "./auth/parts.tsx";

/** One MCP connection: an app that signed in, or a key made for MCP. */
type Connection =
  | { kind: "signin"; id: string; name: string; approval: Approval }
  | { kind: "key"; id: string; name: string; key: ApiKey };

const projectsOf = (c: Connection): "all" | string[] =>
  c.kind === "key" ? c.key.projects : c.approval.allProjects ? "all" : c.approval.projectIds;

const hostOf = (uri: string) => {
  try {
    return new URL(uri).host || uri;
  } catch {
    return uri;
  }
};

export function McpConnections() {
  const approvals = useQuery(approvalsQuery);
  const keys = useQuery(keysQuery);
  const [making, setMaking] = useState(false);
  const [changing, setChanging] = useState<Connection | null>(null);
  const [removing, setRemoving] = useState<Connection | null>(null);
  const projectNames = useProjectNames();
  const now = Date.now();
  // The ⋯ button a dialog was opened from: focus goes back there when it closes
  // (the menu item that opened it is gone by then).
  const menuButton = useRef<HTMLElement | null>(null);
  const focusBack = (event: Event) => {
    if (!menuButton.current?.isConnected) return;
    event.preventDefault();
    menuButton.current.focus();
  };
  const fromMenu = (then: () => void) => (button: HTMLElement | null) => {
    menuButton.current = button;
    then();
  };

  const loaded = approvals.data && keys.data;
  const list: Connection[] = [
    ...(approvals.data?.approvals ?? []).map(
      (a): Connection => ({
        kind: "signin",
        id: `signin:${a.clientId}`,
        name: a.name || a.clientId,
        approval: a,
      }),
    ),
    ...(keys.data?.keys ?? []).filter(isMcpKey).map(
      (k): Connection => ({
        kind: "key",
        id: `key:${k.id}`,
        name: k.name || "Key without a name",
        key: k,
      }),
    ),
  ].sort((a, b) => a.name.localeCompare(b.name));

  // Both lists make this one: loading or failed if either is.
  const state = {
    isPending: approvals.isPending || keys.isPending,
    isError: approvals.isError || keys.isError,
    error: approvals.error ?? keys.error,
    refetch: () => Promise.all([approvals.refetch(), keys.refetch()]),
  };

  // Empty: the button is in the empty state instead.
  const empty = Boolean(loaded) && list.length === 0;

  const newButton = (
    <Button
      type="button"
      variant="primary"
      size="small"
      icon={<Plus />}
      onClick={() => setMaking(true)}
    >
      New MCP connection
    </Button>
  );

  return (
    <section aria-labelledby="mcp-title">
      <Heading
        id="mcp-title"
        title="MCP connections"
        count={loaded ? list.length : undefined}
        line="AI apps that read your Pragnatics stats over MCP, such as Claude, ChatGPT, Claude Code or Cursor. Each one sees only the projects you choose. Read only for now."
        action={empty ? undefined : <div className="hidden sm:block">{newButton}</div>}
      />
      {/* On phones the button sits under the line, so the line keeps its width. */}
      {!empty && <div className="-mt-1 mb-3 sm:hidden">{newButton}</div>}
      <Card className="overflow-hidden">
        <ListState
          query={state}
          what="your MCP connections"
          empty={
            list.length ? null : (
              <CardContent>
                <EmptyStatePresentational
                  icon={Bot}
                  title="No MCP connections yet."
                  description="Connect Claude, ChatGPT, Claude Code, Cursor or another AI app to read your stats."
                >
                  <Button
                    type="button"
                    variant="default"
                    icon={<Plus />}
                    onClick={() => setMaking(true)}
                  >
                    New MCP connection
                  </Button>
                </EmptyStatePresentational>
              </CardContent>
            )
          }
        >
          <ul className="divide-y divide-default">
            {list.map((c) => (
              <li key={c.id}>
                <ConnectionRow
                  connection={c}
                  projects={projectNames}
                  now={now}
                  onChange={fromMenu(() => setChanging(c))}
                  onRemove={fromMenu(() => setRemoving(c))}
                />
              </li>
            ))}
          </ul>
        </ListState>
        {!state.isPending && !state.isError && (
          <div className="border-t border-default px-4 py-3 text-sm">
            <McpAddress />
          </div>
        )}
      </Card>
      <NewConnectionDialog open={making} onOpenChange={setMaking} />
      <ChangeDialog
        connection={changing}
        onClose={() => setChanging(null)}
        onCloseAutoFocus={focusBack}
      />
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title={`Remove ${removing?.name ?? "this connection"}`}
        body={
          removing?.kind === "key"
            ? "Its key stops working at once, so the app can no longer read your stats. This can't be undone."
            : "It can no longer read your stats: its sign-in stops working at once. You can connect it again later."
        }
        action="Remove"
        failedTitle="Could not remove the connection"
        onCloseAutoFocus={focusBack}
        run={async () => {
          if (!removing) return;
          if (removing.kind === "key") {
            await api(`/keys/${encodeURIComponent(removing.key.id)}`, json("DELETE"));
            await queryClient.invalidateQueries({ queryKey: keysQuery.queryKey });
          } else {
            await api(
              `/approvals/${encodeURIComponent(removing.approval.clientId)}`,
              json("DELETE"),
            );
            await queryClient.invalidateQueries({ queryKey: approvalsQuery.queryKey });
          }
        }}
      />
    </section>
  );
}

function ConnectionRow({
  connection: c,
  projects,
  now,
  onChange,
  onRemove,
}: {
  connection: Connection;
  projects: (all: boolean, ids: string[]) => string;
  now: number;
  onChange: (menuButton: HTMLElement | null) => void;
  onRemove: (menuButton: HTMLElement | null) => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const scope = projectsOf(c);
  const key = c.kind === "key" ? c.key : null;
  const approval = c.kind === "signin" ? c.approval : null;
  const expired = key?.expiresAt != null && new Date(key.expiresAt).getTime() <= now;
  const lastUsed = key ? key.lastUsedAt : approval?.lastUsedAt;

  return (
    <div className="flex items-start gap-3 px-4 py-3">
      <RowIcon icon={key ? KeyRound : Bot} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-foreground">
          <span className="min-w-0 truncate">{c.name}</span>
          <Badge>Read only</Badge>
          {expired && <Badge variant="destructive">Expired</Badge>}
        </span>
        <span className="truncate text-xs text-foreground-light">
          {key ? (
            <>
              Uses a key
              <Dot />
              <code className="font-mono">{key.start ?? "prg_"}…</code>
            </>
          ) : (
            <>
              Signed in from the app
              {approval?.uri && (
                <>
                  <Dot />
                  <span className="font-mono">{hostOf(approval.uri)}</span>
                </>
              )}
            </>
          )}
        </span>
        <span className="text-xs leading-relaxed text-foreground-lighter">
          {projects(scope === "all", scope === "all" ? [] : scope)}
          {key && (
            <>
              <Dot />
              <span className="whitespace-nowrap">
                {key.expiresAt
                  ? `${expired ? "Expired" : "Expires"} ${formatDate(key.expiresAt)}`
                  : "Never expires"}
              </span>
            </>
          )}
          {approval && (
            <>
              <Dot />
              <span className="whitespace-nowrap">Approved {formatDate(approval.approvedAt)}</span>
            </>
          )}
          {/* An approval's lastUsedAt is when its token was last issued or
              renewed (Pragnatics doesn't store each MCP call), so it reads "signed in". */}
          {(lastUsed || (key && lastUsed === null)) && (
            <>
              <Dot />
              <span className="whitespace-nowrap">
                {lastUsed
                  ? `${key ? "Last used" : "Last signed in"} ${timeAgo(lastUsed, now)}`
                  : "Never used"}
              </span>
            </>
          )}
        </span>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild ref={trigger}>
          <Button
            type="button"
            variant="text"
            className="size-8 shrink-0 px-0"
            icon={<Ellipsis />}
            aria-label={`Manage ${c.name}`}
            title="Manage"
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem
            className="gap-2 py-2 md:py-1.5"
            onSelect={() => onChange(trigger.current)}
          >
            <FolderCog size={14} className="text-foreground-lighter" />
            {key ? "Rename or change projects" : "Change projects"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="gap-2 py-2 text-destructive focus:text-destructive md:py-1.5"
            onSelect={() => onRemove(trigger.current)}
          >
            <Trash2 size={14} />
            Remove
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Change projects (and a key's name)
// ---------------------------------------------------------------------------

function ChangeDialog({
  connection,
  onClose,
  onCloseAutoFocus,
}: {
  connection: Connection | null;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const visible = useQuery(projectsQuery).data?.projects ?? [];
  // Keep the connection while the dialog closes, so it does not empty mid-animation.
  const [shown, setShown] = useState<Connection | null>(connection);
  const [name, setName] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [picked, setPicked] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const open = connection !== null;

  // Start from what the connection sees now. A project you no longer see
  // can't be picked, so it is left out.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when another connection opens
  useEffect(() => {
    if (!connection) return;
    const now = projectsOf(connection);
    const ids = new Set(visible.map((p) => p.id));
    setShown(connection);
    setName(connection.kind === "key" ? (connection.key.name ?? "") : "");
    setScope(now === "all" ? "all" : "some");
    setPicked(now === "all" ? [] : now.filter((id) => ids.has(id)));
    setErrors({});
    setFailed(null);
  }, [connection]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !shown) return;
    const found: Record<string, string> = {};
    if (shown.kind === "key" && !name.trim())
      found.name = "Give it a name, so you know which app uses it";
    if (scope === "some" && !picked.length) found.projects = "Pick at least one project";
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    const projects = scope === "all" ? "all" : picked;
    try {
      if (shown.kind === "key") {
        await api<ApiKey>(
          `/keys/${encodeURIComponent(shown.key.id)}`,
          json("PATCH", { projects, name: name.trim() }),
        );
        await queryClient.invalidateQueries({ queryKey: keysQuery.queryKey });
      } else {
        await api<Approval>(
          `/approvals/${encodeURIComponent(shown.approval.clientId)}`,
          json("PATCH", { projects }),
        );
        await queryClient.invalidateQueries({ queryKey: approvalsQuery.queryKey });
      }
      onClose();
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && !next && onClose()}>
      <DialogContent size="medium" {...sheet} onCloseAutoFocus={onCloseAutoFocus}>
        <form noValidate onSubmit={submit}>
          <DialogHeader padding="small" className="border-b">
            <DialogTitle>
              {shown?.kind === "key" ? "Rename or change projects" : "Change projects"}
            </DialogTitle>
            <DialogDescription>
              {shown?.name} sees only these projects, from its next request. It can only read.
            </DialogDescription>
          </DialogHeader>
          <DialogSection className="flex flex-col gap-5">
            <FormError title="Could not save the change" message={failed} />
            {shown?.kind === "key" && (
              <Field
                label="Name"
                autoComplete="off"
                maxLength={100}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setErrors((er) => ({ ...er, name: "" }));
                }}
                error={errors.name}
                disabled={busy}
              />
            )}
            <ProjectsField
              scope={scope}
              onScope={(v) => {
                setScope(v);
                setErrors((e) => ({ ...e, projects: "" }));
              }}
              picked={picked}
              onPicked={(v) => {
                setPicked(v);
                setErrors((e) => ({ ...e, projects: "" }));
              }}
              error={errors.projects}
              disabled={busy}
            />
          </DialogSection>
          <DialogFooter padding="small">
            <Button
              type="button"
              variant="default"
              disabled={busy}
              className="h-10 sm:h-auto"
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={busy} className="h-10 sm:h-auto">
              Save
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// New MCP connection
// ---------------------------------------------------------------------------

type Step = "choose" | "key" | "signin";

function NewConnectionDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [step, setStep] = useState<Step>("choose");
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<MadeKey | null>(null);
  // Plain http address: apps can't sign in (the server says so in /api/approvals).
  const signInOff = useQuery(approvalsQuery).data?.aiSignIn === false;

  // Start at the choice each time, and forget a made key once the dialog closes.
  useEffect(() => {
    if (open) {
      setStep("choose");
      setMade(null);
      return;
    }
    const timer = setTimeout(() => setMade(null), 300);
    return () => clearTimeout(timer);
  }, [open]);

  const close = () => onOpenChange(false);

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent
        size="medium"
        {...sheet}
        // The key shows only once: a stray tap outside must not close it.
        onInteractOutside={(e) => {
          if (made) e.preventDefault();
        }}
      >
        {made ? (
          <KeyConnectionMade made={made} onDone={close} />
        ) : step === "key" ? (
          <KeyForm
            busy={busy}
            setBusy={setBusy}
            onBack={() => setStep("choose")}
            onMade={setMade}
          />
        ) : step === "signin" ? (
          <SignInSteps
            off={signInOff}
            onBack={() => setStep("choose")}
            onUseKey={() => setStep("key")}
            onDone={close}
          />
        ) : (
          <>
            <DialogHeader padding="small" className="border-b">
              <DialogTitle>New MCP connection</DialogTitle>
              <DialogDescription>How does your AI app connect?</DialogDescription>
            </DialogHeader>
            <DialogSection className="flex flex-col gap-2">
              <ChoiceCard
                icon={KeyRound}
                title="Claude Code, Cursor and other apps that take a key"
                line="Pragnatics makes a key for the app, and gives you the setup to paste."
                onClick={() => setStep("key")}
              />
              <ChoiceCard
                icon={Bot}
                title="claude.ai, ChatGPT and other apps that sign in"
                line={
                  signInOff
                    ? "Needs HTTPS: Pragnatics' address here is plain http."
                    : "No key: you paste Pragnatics' address into the app and sign in."
                }
                onClick={() => setStep("signin")}
              />
            </DialogSection>
            <DialogFooter padding="small">
              <Button type="button" variant="default" className="h-10 sm:h-auto" onClick={close}>
                Cancel
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A big button that leads to the next step. */
function ChoiceCard({
  icon,
  title,
  line,
  onClick,
}: {
  icon: typeof KeyRound;
  title: string;
  line: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex w-full items-center gap-3 rounded-md border border-strong bg-surface-200 p-3 text-left shadow-xs",
        "transition-colors hover:border-control-hover hover:bg-surface-300",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-control",
      )}
    >
      <RowIcon icon={icon} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm text-foreground">{title}</span>
        <span className="text-xs leading-snug text-foreground-lighter">{line}</span>
      </span>
      <ChevronRight size={16} aria-hidden className="shrink-0 text-foreground-muted" />
    </button>
  );
}

/** Claude Code, Cursor and other apps that take a key: name, projects, expiry. */
function KeyForm({
  busy,
  setBusy,
  onBack,
  onMade,
}: {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onBack: () => void;
  onMade: (made: MadeKey) => void;
}) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [picked, setPicked] = useState<string[]>([]);
  const [expiry, setExpiry] = useState<Expiry>("never");
  const [days, setDays] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const found: Record<string, string> = {};
    if (!name.trim()) found.name = "Give it a name, so you know which app uses it";
    if (scope === "some" && !picked.length) found.projects = "Pick at least one project";
    const expires = expiryDays(expiry, days);
    if (expires.error) found.days = expires.error;
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const result = await api<MadeKey>(
        "/keys",
        json("POST", {
          name: name.trim(),
          projects: scope === "all" ? "all" : picked,
          access: "read",
          purpose: "mcp",
          ...(expires.days === undefined ? {} : { expiresInDays: expires.days }),
        }),
      );
      onMade(result);
      void queryClient.invalidateQueries({ queryKey: keysQuery.queryKey });
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form noValidate onSubmit={submit}>
      <DialogHeader padding="small" className="border-b">
        <DialogTitle>Connect an app with a key</DialogTitle>
        <DialogDescription>
          For Claude Code, Cursor and other apps that take a key. Read only for now: it reads stats
          and changes nothing.
        </DialogDescription>
      </DialogHeader>
      <DialogSection className="flex flex-col gap-5">
        <FormError title="Could not make the connection" message={failed} />
        <Field
          label="Name"
          autoComplete="off"
          maxLength={100}
          placeholder="For example: Claude Code on my Mac"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setErrors((er) => ({ ...er, name: "" }));
          }}
          error={errors.name}
          disabled={busy}
          autoFocus
        />
        <ProjectsField
          scope={scope}
          onScope={(v) => {
            setScope(v);
            setErrors((e) => ({ ...e, projects: "" }));
          }}
          picked={picked}
          onPicked={(v) => {
            setPicked(v);
            setErrors((e) => ({ ...e, projects: "" }));
          }}
          error={errors.projects}
          disabled={busy}
        />
        <ExpiryField
          expiry={expiry}
          onExpiry={(v) => {
            setExpiry(v);
            setErrors((e) => ({ ...e, days: "" }));
          }}
          days={days}
          onDays={(v) => {
            setDays(v);
            setErrors((e) => ({ ...e, days: "" }));
          }}
          error={errors.days}
          disabled={busy}
        />
      </DialogSection>
      <DialogFooter padding="small">
        <Button
          type="button"
          variant="default"
          disabled={busy}
          className="h-10 sm:h-auto"
          onClick={onBack}
        >
          Back
        </Button>
        <Button type="submit" variant="primary" loading={busy} className="h-10 sm:h-auto">
          Make connection
        </Button>
      </DialogFooter>
    </form>
  );
}

/** The done step for a key connection: the key once, and setup to paste. */
function KeyConnectionMade({ made, onDone }: { made: MadeKey; onDone: () => void }) {
  const projectNames = useProjectNames();
  const scope = made.projects === "all" ? "all your projects" : projectNames(false, made.projects);
  const { command, config } = keySnippets(useMcpAddress(), made.key);
  return (
    <>
      <DialogHeader padding="small" className="border-b">
        <DialogTitle className="flex items-center gap-2">
          <Check size={16} className="text-brand-600" /> Connection made
        </DialogTitle>
        <DialogDescription>
          {made.name}: read only, {scope}.{" "}
          {made.expiresAt ? `Expires ${formatDate(made.expiresAt)}.` : "Never expires."}
        </DialogDescription>
      </DialogHeader>
      <DialogSection className="flex flex-col gap-4">
        <CopyItNow />
        <ShownKey value={made.key} />
        <div className="flex flex-col gap-3 border-t border-default pt-4">
          <h3 className="text-sm text-foreground">Set it up</h3>
          <Snippet
            title="Claude Code"
            line="Run this in a terminal."
            text={command}
            copyLabel="Copy Claude Code command"
            wrap
          />
          <Snippet
            title="Cursor and other apps"
            line="Add this to the app's MCP settings (often a file called mcp.json)."
            text={config}
            copyLabel="Copy MCP settings"
          />
        </div>
      </DialogSection>
      <DialogFooter padding="small">
        <Button type="button" variant="primary" className="h-10 sm:h-auto" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

/** Setup text in mono with a title and a Copy button. */
function Snippet({
  title,
  line,
  text,
  copyLabel,
  wrap,
}: {
  title: string;
  line: ReactNode;
  text: string;
  copyLabel: string;
  wrap?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <span className="text-sm text-foreground-light">{title}</span>
          <span className="text-xs text-foreground-lighter leading-snug">{line}</span>
        </div>
        <CopyButton text={text} label={copyLabel} />
      </div>
      <pre
        className={cn(
          "max-h-56 overflow-auto rounded-md border border-default bg-surface-200 px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground",
          wrap && "whitespace-pre-wrap break-all",
        )}
      >
        {text}
      </pre>
    </div>
  );
}

/**
 * claude.ai, ChatGPT and other apps that sign in: the address and three steps.
 * `off`: Pragnatics' address is plain http, where apps can't sign in; why, and a key instead.
 */
function SignInSteps({
  off,
  onBack,
  onUseKey,
  onDone,
}: {
  off: boolean;
  onBack: () => void;
  onUseKey: () => void;
  onDone: () => void;
}) {
  const address = useMcpAddress();
  if (off)
    return (
      <>
        <DialogHeader padding="small" className="border-b">
          <DialogTitle>Connect an app that signs in</DialogTitle>
          <DialogDescription>For claude.ai, ChatGPT and other apps that sign in.</DialogDescription>
        </DialogHeader>
        <DialogSection>
          <Alert variant="warning">
            <CircleAlert />
            <AlertTitle>AI app sign-in needs HTTPS</AlertTitle>
            <AlertDescription>
              Pragnatics is set up at a plain http address, so AI apps can't sign in to it. Put
              Pragnatics behind HTTPS (the self-host guide shows how) and set PRAGNATICS_PUBLIC_URL
              to the https address, or connect the app with an MCP key instead.
            </AlertDescription>
          </Alert>
        </DialogSection>
        <DialogFooter padding="small">
          <Button type="button" variant="default" className="h-10 sm:h-auto" onClick={onBack}>
            Back
          </Button>
          <Button type="button" variant="primary" className="h-10 sm:h-auto" onClick={onUseKey}>
            Use a key instead
          </Button>
        </DialogFooter>
      </>
    );
  const steps = [
    "In the app, add a custom connector (or MCP server) and paste this address.",
    "Sign in to Pragnatics when the app asks.",
    "Choose the projects it can see, then approve. It shows up in this list.",
  ];
  return (
    <>
      <DialogHeader padding="small" className="border-b">
        <DialogTitle>Connect an app that signs in</DialogTitle>
        <DialogDescription>
          For claude.ai, ChatGPT and other apps that sign in. No key needed. Read only for now.
        </DialogDescription>
      </DialogHeader>
      <DialogSection className="flex flex-col gap-5">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm text-foreground-light">MCP address</span>
          <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md border border-default bg-surface-200 px-3 py-2 font-mono text-sm text-foreground">
              {address}
            </code>
            <CopyButton text={address} label="Copy MCP address" />
          </div>
        </div>
        <ol className="flex flex-col gap-3">
          {steps.map((text, i) => (
            <li key={text} className="flex items-start gap-3 text-sm">
              <span
                aria-hidden
                className="flex size-6 shrink-0 items-center justify-center rounded-full border border-default bg-surface-200 text-xs text-foreground-light tabular"
              >
                {i + 1}
              </span>
              <span className="pt-0.5 text-foreground-light leading-normal">{text}</span>
            </li>
          ))}
        </ol>
      </DialogSection>
      <DialogFooter padding="small">
        <Button type="button" variant="default" className="h-10 sm:h-auto" onClick={onBack}>
          Back
        </Button>
        <Button type="button" variant="primary" className="h-10 sm:h-auto" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}
