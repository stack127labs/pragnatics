// /account: the signed-in person's account, in the project settings look.
// Profile (name, email, Admin, sign out, change password), the projects they
// can see, their API keys (for scripts and the CLI) and their MCP connections
// (account-mcp.tsx). Outside any project: it keeps the sidebar of the project
// last open (the first one after a reload), or a plain top bar when the
// person has no project.
//
//   GET    /api/me                → { id, email, isAdmin, … }
//   GET    /api/projects          → { projects } (with the role; "admin" for admins)
//   GET    /api/keys              → { keys } (this section shows purpose "api" or none)
//   POST   /api/keys  { name, projects: "all" | [ids], access, purpose: "api", expiresInDays? }
//            → { id, key, name, projects, access, expiresAt } (`key` only here, once)
//   DELETE /api/keys/KEY_ID
//   POST   /api/auth/sign-out     (lib/auth.ts signOut)
//
// The new key lives only in this screen's state while its dialog is open:
// never in the address, the browser's storage or a log.

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronRight, FolderOpen, KeyRound, LogOut, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { ChoiceGroup, OptionCard } from "../components/choice.tsx";
import { Shell, SimpleShell } from "../components/shell/AppShell.tsx";
import { displayName, PersonAvatar, ProjectAvatar } from "../components/shell/common.tsx";
import { api, type Me, type Project } from "../lib/api.ts";
import { screenTitle, signOut } from "../lib/auth.ts";
import { formatDate, json, timeAgo } from "../lib/connectors.ts";
import { meQuery, useCanCreateProject } from "../lib/me.ts";
import { homeSection, projectTypeLabel } from "../lib/nav.ts";
import { projectsQuery, useLastProject } from "../lib/projects.ts";
import { queryClient } from "../lib/query.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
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
import { Skeleton } from "../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { McpConnections } from "./account-mcp.tsx";
import {
  type ApiKey,
  ConfirmDialog,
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
  ProjectsField,
  RowIcon,
  type Scope,
  ShownKey,
  sheet,
  useProjectNames,
} from "./account-parts.tsx";
import { Field, FormError } from "./auth/parts.tsx";
import { SectionTitle } from "./settings-nav.tsx";

const CHANGE_PASSWORD = "/change-password?next=/account";

/** The route component: the account page inside the shell of the last project. */
export function AccountRoute() {
  const project = useLastProject();
  useEffect(() => {
    document.title = screenTitle("Account");
  }, []);
  return project ? (
    <Shell project={project} section="account">
      <AccountPage />
    </Shell>
  ) : (
    <SimpleShell>
      <AccountPage />
    </SimpleShell>
  );
}

function AccountPage() {
  const me = useQuery(meQuery).data;
  return (
    <PageContainer
      size="small"
      className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <header className="mb-6 md:mb-8">
        <h1 className="text-2xl tracking-tight text-foreground">Account</h1>
      </header>
      <div className="flex flex-col gap-8 md:gap-10">
        {me ? <Profile me={me} /> : <Skeleton className="h-40 w-full rounded-lg" />}
        <Projects isAdmin={me?.isAdmin === true} />
        <Keys />
        <McpConnections />
      </div>
    </PageContainer>
  );
}

// ---------------------------------------------------------------------------
// Profile and password
// ---------------------------------------------------------------------------

function Profile({ me }: { me: Me }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const hasName = Boolean(me.name?.trim());

  const out = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await signOut();
    } catch (error) {
      setFailed((error as Error).message);
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="profile-title">
      <SectionTitle>
        <span id="profile-title">Profile</span>
      </SectionTitle>
      <Card>
        {failed && (
          <CardContent>
            <FormError title="Could not sign out" message={failed} />
          </CardContent>
        )}
        <CardContent className="flex flex-col gap-4 md:flex-row md:items-center">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <PersonAvatar name={me.name} email={me.email} className="size-11 text-sm" />
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-2 text-base text-foreground">
                <span className="truncate">{displayName(me)}</span>
                {me.isAdmin && (
                  <Badge variant="warning" className="shrink-0" title="Admins see every project">
                    Admin
                  </Badge>
                )}
              </span>
              {hasName && (
                <span className="truncate text-sm text-foreground-lighter">{me.email}</span>
              )}
            </div>
          </div>
          <Button
            type="button"
            variant="default"
            size="medium"
            icon={<LogOut />}
            loading={busy}
            disabled={busy}
            onClick={() => void out()}
            className="w-full md:w-auto"
          >
            Sign out
          </Button>
        </CardContent>
        <CardContent className="grid gap-3 text-sm md:grid-cols-12 md:items-center md:gap-6">
          <div className="flex flex-col gap-1 md:col-span-8">
            <span className="text-foreground">Password</span>
            <span className="text-foreground-lighter leading-normal">
              Changing it signs you out everywhere else. This browser stays signed in.
            </span>
          </div>
          <div className="md:col-span-4 md:flex md:justify-end">
            <Button
              asChild
              type="button"
              variant="default"
              size="medium"
              icon={<KeyRound />}
              className="w-full md:w-auto"
            >
              <a href={CHANGE_PASSWORD}>Change password</a>
            </Button>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

function Projects({ isAdmin }: { isAdmin: boolean }) {
  const projects = useQuery(projectsQuery);
  const canCreate = useCanCreateProject();
  // In the person's own order (the API's; changed on the Projects page).
  const list = projects.data?.projects ?? [];
  return (
    <section aria-labelledby="projects-title">
      <Heading
        id="projects-title"
        title="Projects"
        count={projects.data ? list.length : undefined}
        line={isAdmin ? "Admin: all projects" : "The projects you're in, with your role."}
      />
      <Card className="overflow-hidden">
        <ListState
          query={projects}
          what="your projects"
          empty={
            list.length ? null : (
              <CardContent>
                <EmptyStatePresentational
                  icon={FolderOpen}
                  title={isAdmin ? "No projects yet" : "You aren't in any project yet"}
                  description={
                    canCreate
                      ? "Make one to start adding connectors."
                      : "Ask a manager or an admin to add you to one."
                  }
                >
                  {canCreate && (
                    <Button asChild type="button" variant="default" icon={<Plus />}>
                      <Link to="/new">New project</Link>
                    </Button>
                  )}
                </EmptyStatePresentational>
              </CardContent>
            )
          }
        >
          <ul className="divide-y divide-default">
            {list.map((p) => (
              <li key={p.id}>
                <ProjectRow project={p} />
              </li>
            ))}
          </ul>
        </ListState>
      </Card>
    </section>
  );
}

function ProjectRow({ project }: { project: Project }) {
  return (
    <Link
      to="/p/$slug/$section"
      params={{ slug: project.slug, section: homeSection(project.type) }}
      className={cn(
        "flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-200",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-border-control",
      )}
    >
      <ProjectAvatar name={project.name} className="size-8 rounded-md text-xs" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm text-foreground">{project.name}</span>
        <span className="truncate text-xs text-foreground-lighter">
          {projectTypeLabel(project.type)}
        </span>
      </span>
      {project.role && (
        <Badge
          variant={
            project.role === "admin"
              ? "warning"
              : project.role === "manager"
                ? "success"
                : "default"
          }
          className="shrink-0"
        >
          {project.role === "admin" ? "Admin" : project.role === "manager" ? "Manager" : "Viewer"}
        </Badge>
      )}
      <ChevronRight size={16} className="shrink-0 text-foreground-muted" />
    </Link>
  );
}

// ---------------------------------------------------------------------------
// API keys (MCP keys are in MCP connections)
// ---------------------------------------------------------------------------

function Keys() {
  const keys = useQuery(keysQuery);
  const [making, setMaking] = useState(false);
  const [deleting, setDeleting] = useState<ApiKey | null>(null);
  const projectNames = useProjectNames();
  const list = (keys.data?.keys ?? []).filter((k) => !isMcpKey(k));
  const now = Date.now();

  return (
    <section aria-labelledby="keys-title">
      <Heading
        id="keys-title"
        title="API keys"
        count={keys.data ? list.length : undefined}
        line="For scripts and the command line. A key never does more than you can. For AI apps, make an MCP connection below."
        action={
          <Button
            type="button"
            variant="primary"
            size="small"
            icon={<Plus />}
            onClick={() => setMaking(true)}
          >
            New key
          </Button>
        }
      />
      <Card className="overflow-hidden">
        <ListState
          query={keys}
          what="your keys"
          empty={
            list.length ? null : (
              <CardContent>
                <EmptyStatePresentational
                  icon={KeyRound}
                  title="No API keys yet"
                  description="Make one for a script or the command line."
                />
              </CardContent>
            )
          }
        >
          <ul className="divide-y divide-default">
            {list.map((k) => {
              const expired = k.expiresAt !== null && new Date(k.expiresAt).getTime() <= now;
              const name = k.name || "Key without a name";
              return (
                <li key={k.id} className="flex items-start gap-3 px-4 py-3">
                  <RowIcon icon={KeyRound} />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-foreground">
                      <span className="min-w-0 truncate">{name}</span>
                      <Badge variant={k.access === "write" ? "success" : "default"}>
                        {k.access === "write" ? "Read and write" : "Read only"}
                      </Badge>
                      {expired && <Badge variant="destructive">Expired</Badge>}
                    </span>
                    <code className="truncate font-mono text-xs text-foreground-light">
                      {k.start ?? "prg_"}…
                    </code>
                    <span className="text-xs leading-relaxed text-foreground-lighter">
                      {projectNames(k.projects === "all", k.projects === "all" ? [] : k.projects)}
                      <Dot />
                      <span className="whitespace-nowrap">
                        {k.expiresAt
                          ? `${expired ? "Expired" : "Expires"} ${formatDate(k.expiresAt)}`
                          : "Never expires"}
                      </span>
                      <Dot />
                      <span className="whitespace-nowrap">
                        {k.lastUsedAt ? `Last used ${timeAgo(k.lastUsedAt, now)}` : "Never used"}
                      </span>
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="text"
                    className="size-8 shrink-0 px-0 text-foreground-lighter hover:text-destructive"
                    icon={<Trash2 />}
                    aria-label={`Delete key ${name}`}
                    title="Delete key"
                    onClick={() => setDeleting(k)}
                  />
                </li>
              );
            })}
          </ul>
        </ListState>
      </Card>
      <NewKeyDialog open={making} onOpenChange={setMaking} />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`Delete ${deleting?.name || "this key"}`}
        body="Scripts and apps that use it stop working at once. This can't be undone."
        action="Delete key"
        failedTitle="Could not delete the key"
        run={async () => {
          if (!deleting) return;
          await api(`/keys/${encodeURIComponent(deleting.id)}`, json("DELETE"));
          await queryClient.invalidateQueries({ queryKey: keysQuery.queryKey });
        }}
      />
    </section>
  );
}

function NewKeyDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState<Scope>("all");
  const [picked, setPicked] = useState<string[]>([]);
  const [access, setAccess] = useState<"read" | "write">("read");
  const [expiry, setExpiry] = useState<Expiry>("never");
  const [days, setDays] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<MadeKey | null>(null);

  // Start empty each time, and forget a made key once the dialog closes.
  useEffect(() => {
    if (open) {
      setName("");
      setScope("all");
      setPicked([]);
      setAccess("read");
      setExpiry("never");
      setDays("");
      setErrors({});
      setFailed(null);
      setMade(null);
      return;
    }
    const timer = setTimeout(() => setMade(null), 300);
    return () => clearTimeout(timer);
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const found: Record<string, string> = {};
    if (!name.trim()) found.name = "Give the key a name, so you know which script uses it";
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
          access,
          purpose: "api",
          ...(expires.days === undefined ? {} : { expiresInDays: expires.days }),
        }),
      );
      setMade(result);
      void queryClient.invalidateQueries({ queryKey: keysQuery.queryKey });
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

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
          <KeyMade made={made} onDone={() => onOpenChange(false)} />
        ) : (
          <form noValidate onSubmit={submit}>
            <DialogHeader padding="small" className="border-b">
              <DialogTitle>New API key</DialogTitle>
              <DialogDescription>
                It acts for you, never with more access than you have.
              </DialogDescription>
            </DialogHeader>
            <DialogSection className="flex flex-col gap-5">
              <FormError title="Could not make the key" message={failed} />
              <Field
                label="Name"
                autoComplete="off"
                maxLength={100}
                placeholder="For example: Nightly report script"
                value={name}
                onChange={(e) => setName(e.target.value)}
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

              <fieldset className="flex flex-col gap-2 text-sm" disabled={busy}>
                <legend className="mb-2 text-foreground">Access</legend>
                <ChoiceGroup
                  value={access}
                  onValueChange={(v) => setAccess(v as "read" | "write")}
                  className="grid gap-2 sm:grid-cols-2"
                  aria-label="Access"
                >
                  <OptionCard value="read" label="Read only" line="Reads stats. Changes nothing." />
                  <OptionCard
                    value="write"
                    label="Read and write"
                    line="Also changes what your role allows."
                  />
                </ChoiceGroup>
              </fieldset>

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
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={busy} className="h-10 sm:h-auto">
                Make key
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** The done step: the key, once, with Copy and how to send it. */
function KeyMade({ made, onDone }: { made: MadeKey; onDone: () => void }) {
  const projectNames = useProjectNames();
  const scope = made.projects === "all" ? "all your projects" : projectNames(false, made.projects);
  return (
    <>
      <DialogHeader padding="small" className="border-b">
        <DialogTitle className="flex items-center gap-2">
          <Check size={16} className="text-brand-600" /> Key made
        </DialogTitle>
        <DialogDescription>
          {made.name}: {made.access === "write" ? "read and write" : "read only"}, {scope}.{" "}
          {made.expiresAt ? `Expires ${formatDate(made.expiresAt)}.` : "Never expires."}
        </DialogDescription>
      </DialogHeader>
      <DialogSection className="flex flex-col gap-4">
        <CopyItNow />
        <ShownKey value={made.key} />
        <p className="text-sm text-foreground-light leading-normal">
          Send it as{" "}
          <code className="rounded-sm bg-surface-200 px-1 py-0.5 font-mono text-xs text-foreground">
            Authorization: Bearer KEY
          </code>
          .
        </p>
      </DialogSection>
      <DialogFooter padding="small">
        <Button type="button" variant="primary" className="h-10 sm:h-auto" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}
