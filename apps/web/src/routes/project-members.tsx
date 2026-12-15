// /p/SLUG/settings/members: the people in a project, after Supabase
// Studio's team settings. Admins and the project's managers see the list and
// can add people; viewers get a short line (the API lists members only for
// managers and admins). The server
// enforces them; this screen only offers what the person may do.
//
//   GET    /api/projects/ID/members                    → { members, admins }
//   POST   /api/projects/ID/members  { email, role, name?, password? }
//            → { created, member }, or 409 code "account_needed" (no account yet)
//   PATCH  /api/projects/ID/members/USER  { role }
//   DELETE /api/projects/ID/members/USER
//   POST   /api/users/USER/password  { password }      (admins, not on themselves)

import { queryOptions, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import {
  Check,
  CircleAlert,
  Copy,
  Ellipsis,
  KeyRound,
  Lock,
  RefreshCw,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ChoiceGroup, OptionCard } from "../components/choice.tsx";
import { APP_NAME } from "../components/shell/brand.tsx";
import { ApiError, api, type Me, type Member, type Project } from "../lib/api.ts";
import { PASSWORD } from "../lib/auth.ts";
import { meQuery } from "../lib/me.ts";
import { projectsQuery, useProjects } from "../lib/projects.ts";
import { queryClient } from "../lib/query.ts";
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
import { Skeleton } from "../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { emailError, Field, FormError, PasswordField } from "./auth/parts.tsx";
import { passwordError } from "./auth/password.tsx";
import { SectionTitle, SettingsPage } from "./settings-nav.tsx";

type Role = Member["role"];

/** One of Pragnatics' admins: sees every project without being a member. */
type Admin = Pick<Member, "userId" | "email" | "name">;

const ROLES: { value: Role; label: string; line: string }[] = [
  { value: "viewer", label: "Viewer", line: "Reads the stats. Can't change anything." },
  {
    value: "manager",
    label: "Manager",
    line: "Reads the stats, changes the project and adds people.",
  },
];

const membersQuery = (projectId: string) =>
  queryOptions({
    queryKey: ["members", projectId],
    queryFn: () =>
      api<{ members: Member[]; admins: Admin[] }>(
        `/projects/${encodeURIComponent(projectId)}/members`,
      ),
  });

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? undefined : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

/** Bottom sheet on phones (the shell's pattern), centred from sm up. */
const sheet = {
  className: "rounded-t-lg pb-(--safe-bottom) sm:pb-0",
  dialogOverlayProps: { className: "place-items-end py-0 sm:place-items-center sm:py-8" },
};

/** What the signed-in person may do to one member. */
function allowed(me: Me, myRole: Project["role"], member: Member) {
  const self = member.userId === me.id;
  const change = me.isAdmin || (myRole === "manager" && (self || member.role === "viewer"));
  return { change, setPassword: me.isAdmin && !self };
}

export function ProjectMembers() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  const me = useQuery(meQuery).data;

  useEffect(() => {
    if (project) document.title = `Members · ${project.name} · ${APP_NAME}`;
  }, [project]);

  if (!project) return null;
  return (
    <SettingsPage slug={project.slug} tab="members">
      {!me ? (
        <Skeleton className="h-48 w-full rounded-lg" />
      ) : me.isAdmin || project.role === "manager" ? (
        <Members project={project} me={me} />
      ) : (
        <section>
          <SectionTitle>Members</SectionTitle>
          <Card>
            <CardContent>
              <EmptyStatePresentational
                icon={Lock}
                title="Only admins and managers can add or change people."
                description="Ask a manager of this project if someone needs access."
              />
            </CardContent>
          </Card>
        </section>
      )}
    </SettingsPage>
  );
}

function Members({ project, me }: { project: Project; me: Me }) {
  const members = useQuery(membersQuery(project.id));
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [resetting, setResetting] = useState<Admin | null>(null);
  const [busyUser, setBusyUser] = useState<string | null>(null);
  const navigate = useNavigate();
  // Admins first, once each: an admin who is also a member shows as Admin.
  const admins = members.data?.admins ?? [];
  const adminIds = new Set(admins.map((a) => a.userId));
  const list = (members.data?.members ?? []).filter((m) => !adminIds.has(m.userId));
  const count = admins.length + list.length;

  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => setAdded(null), 6000);
    return () => clearTimeout(timer);
  }, [added]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ["members", project.id] });

  const changeRole = async (member: Member, role: Role) => {
    setBusyUser(member.userId);
    setFailed(null);
    try {
      await api(
        `/projects/${encodeURIComponent(project.id)}/members/${encodeURIComponent(member.userId)}`,
        json("PATCH", { role }),
      );
      // A manager who made themselves a viewer can no longer manage people.
      if (member.userId === me.id)
        await queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      await refresh();
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusyUser(null);
    }
  };

  return (
    <section aria-labelledby="members-title">
      <div className="mb-3 flex items-center justify-between gap-3 md:mb-4">
        <h2 id="members-title" className="text-base text-foreground">
          Members
          {members.data && (
            <span className="ml-2 text-sm text-foreground-lighter tabular">{count}</span>
          )}
        </h2>
        <Button
          type="button"
          variant="primary"
          size="small"
          icon={<UserPlus />}
          onClick={() => setAdding(true)}
        >
          Add person
        </Button>
      </div>

      <div className="flex flex-col gap-3">
        {added && (
          <p
            role="status"
            className="flex items-center gap-1.5 text-sm text-foreground-light animate-in fade-in-0"
          >
            <Check size={14} className="text-brand-600" /> {added}
          </p>
        )}
        <FormError title="Could not change that person" message={failed} />

        <Card className="overflow-hidden">
          {members.isPending ? (
            <div className="flex flex-col gap-3 p-4" aria-busy>
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : members.isError ? (
            <div className="flex flex-col items-start gap-3 p-4">
              <FormError title="Could not load the members" message={members.error.message} />
              <Button
                type="button"
                variant="default"
                icon={<RefreshCw />}
                onClick={() => void members.refetch()}
              >
                Try again
              </Button>
            </div>
          ) : count === 0 ? (
            <CardContent>
              <EmptyStatePresentational
                icon={Users}
                title="No one in this project yet"
                description="Admins can always see it. Add someone to give them access."
              />
            </CardContent>
          ) : (
            <ul className="divide-y divide-default">
              {admins.map((admin) => (
                <MemberRow
                  key={admin.userId}
                  member={admin}
                  isMe={admin.userId === me.id}
                  busy={busyUser === admin.userId}
                  can={{ change: false, setPassword: me.isAdmin && admin.userId !== me.id }}
                  onRole={() => {}}
                  onRemove={() => {}}
                  onSetPassword={() => setResetting(admin)}
                />
              ))}
              {list.map((member) => (
                <MemberRow
                  key={member.userId}
                  member={member}
                  isMe={member.userId === me.id}
                  busy={busyUser === member.userId}
                  can={allowed(me, project.role, member)}
                  onRole={(role) => void changeRole(member, role)}
                  onRemove={() => setRemoving(member)}
                  onSetPassword={() => setResetting(member)}
                />
              ))}
            </ul>
          )}
        </Card>
      </div>

      <AddDialog
        project={project}
        open={adding}
        onOpenChange={setAdding}
        onAdded={(member, created) => {
          void refresh();
          if (!created) {
            setAdding(false);
            setAdded(`Added ${member.name || member.email}`);
          }
        }}
      />
      <RemoveDialog
        project={project}
        member={removing}
        isMe={removing?.userId === me.id}
        onClose={() => setRemoving(null)}
        onRemoved={async (self) => {
          setRemoving(null);
          if (self && !me.isAdmin) {
            // Out of the project: drop it, then start from the first project.
            queryClient.setQueryData(projectsQuery.queryKey, (old) =>
              old ? { projects: old.projects.filter((p) => p.id !== project.id) } : old,
            );
            void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
            await navigate({ to: "/", replace: true });
            return;
          }
          await refresh();
        }}
      />
      <SetPasswordDialog member={resetting} onClose={() => setResetting(null)} />
    </section>
  );
}

function initials(member: Admin) {
  const source = member.name.trim() || member.email;
  return source
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase())
    .join("");
}

function MemberRow({
  member,
  isMe,
  busy,
  can,
  onRole,
  onRemove,
  onSetPassword,
}: {
  /** A member, or an admin (no role): admins see every project and can't be changed here. */
  member: Member | Admin;
  isMe: boolean;
  busy: boolean;
  can: { change: boolean; setPassword: boolean };
  onRole: (role: Role) => void;
  onRemove: () => void;
  onSetPassword: () => void;
}) {
  const role = "role" in member ? member.role : "admin";
  const other: Role = role === "manager" ? "viewer" : "manager";
  const hasMenu = can.change || can.setPassword;
  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <span
        aria-hidden
        className="flex size-8 shrink-0 items-center justify-center rounded-full border border-default bg-surface-200 text-xs text-foreground-light"
      >
        {initials(member)}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 md:flex-row md:items-center md:gap-4">
        <div className="flex min-w-0 flex-col md:w-1/2">
          <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
            <span className="truncate">{member.name || member.email}</span>
            {isMe && <Badge className="shrink-0">You</Badge>}
          </span>
          <span className="truncate text-xs text-foreground-lighter md:hidden">{member.email}</span>
        </div>
        <span className="hidden min-w-0 flex-1 truncate text-sm text-foreground-light md:block">
          {member.email}
        </span>
      </div>
      <span className="flex w-16 shrink-0 justify-end">
        <Badge
          variant={role === "admin" ? "warning" : role === "manager" ? "success" : "default"}
          title={role === "admin" ? "Admins see every project" : undefined}
        >
          {role === "admin" ? "Admin" : role === "manager" ? "Manager" : "Viewer"}
        </Badge>
      </span>
      <div className="flex w-8 shrink-0 justify-end">
        {hasMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="text"
                className="size-8 px-0"
                loading={busy}
                disabled={busy}
                icon={busy ? undefined : <Ellipsis />}
                aria-label={`Change ${member.name || member.email}`}
                title="Change"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {can.change && (
                <DropdownMenuItem className="gap-2 py-2 md:py-1.5" onSelect={() => onRole(other)}>
                  <Users size={14} className="text-foreground-lighter" />
                  Make {other === "manager" ? "manager" : "viewer"}
                </DropdownMenuItem>
              )}
              {can.setPassword && (
                <DropdownMenuItem className="gap-2 py-2 md:py-1.5" onSelect={onSetPassword}>
                  <KeyRound size={14} className="text-foreground-lighter" />
                  Set new password
                </DropdownMenuItem>
              )}
              {can.change && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="gap-2 py-2 text-destructive focus:text-destructive md:py-1.5"
                    onSelect={onRemove}
                  >
                    <Trash2 size={14} />
                    {isMe ? "Leave project" : "Remove from project"}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** A strong random starting password: 18 characters, no look-alikes (0/O, 1/l/I). */
export function generatePassword(length = 18) {
  const out: string[] = [];
  // Rejection sampling, so every character is equally likely.
  const limit = 256 - (256 % ALPHABET.length);
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (byte < limit && out.length < length) out.push(ALPHABET[byte % ALPHABET.length] ?? "");
    }
  }
  return out.join("");
}

/** The message copied for the person: why they have it, where to sign in, and what happens then. */
const signInDetails = (intro: string, email: string, password: string) =>
  [
    intro,
    "",
    `Sign in at: ${window.location.origin}/sign-in`,
    `Email: ${email}`,
    `Password: ${password}`,
    "",
    "When you first sign in, you'll be asked to set your own password. You can also keep this one.",
  ].join("\n");

/** Said above the sign-in details: Pragnatics sends no email, so the person adding them shares these. */
const SHARE_NOTE =
  "Pragnatics doesn't send emails, so share these sign-in details with them yourself, by email or chat. When they first sign in, they'll be asked to set their own password, or they can keep this one.";

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(null), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = (key: string, text: string) =>
    navigator.clipboard?.writeText(text).then(
      () => setCopied(key),
      () => {},
    );
  return { copied, copy };
}

/** A starting password field with Generate and Copy beside it. */
function StartingPassword({
  value,
  onChange,
  error,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  error?: string;
  disabled?: boolean;
}) {
  const { copied, copy } = useCopy();
  return (
    <PasswordField
      label="Starting password"
      autoComplete="off"
      spellCheck={false}
      className="font-mono"
      value={value}
      maxLength={PASSWORD.max}
      onChange={(e) => onChange(e.target.value)}
      error={error}
      disabled={disabled}
      description={`At least ${PASSWORD.min} characters.`}
      labelAside={
        <span className="flex items-center gap-1">
          <Button
            type="button"
            variant="text"
            size="tiny"
            icon={<RefreshCw />}
            disabled={disabled}
            onClick={() => onChange(generatePassword())}
          >
            Generate
          </Button>
          <Button
            type="button"
            variant="text"
            size="tiny"
            icon={copied ? <Check className="text-brand-600" /> : <Copy />}
            disabled={disabled || !value}
            onClick={() => void copy("password", value)}
          >
            {copied ? "Copied" : "Copy"}
          </Button>
        </span>
      }
    />
  );
}

/** The email and password to pass on, with a button that copies both. */
function SignInDetails({
  intro,
  email,
  password,
}: {
  intro: string;
  email: string;
  password: string;
}) {
  const { copied, copy } = useCopy();
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-md border border-default bg-surface-100 px-4 py-3 text-sm">
        <dt className="text-foreground-lighter">Email</dt>
        <dd className="min-w-0 break-all text-foreground">{email}</dd>
        <dt className="text-foreground-lighter">Password</dt>
        <dd className="min-w-0 break-all font-mono text-foreground">{password}</dd>
      </dl>
      <Button
        type="button"
        variant="default"
        size="medium"
        block
        icon={copied ? <Check className="text-brand-600" /> : <Copy />}
        onClick={() => void copy("details", signInDetails(intro, email, password))}
      >
        {copied ? "Copied" : "Copy sign-in details"}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Add a person
// ---------------------------------------------------------------------------

type Step = "email" | "account" | "done";

function AddDialog({
  project,
  open,
  onOpenChange,
  onAdded,
}: {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: (member: Member, created: boolean) => void;
}) {
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setStep("email");
      setEmail("");
      setRole("viewer");
      setName("");
      setPassword("");
      setErrors({});
      setFailed(null);
    }
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const account = step === "account";
    const found: Record<string, string> = {};
    const bad = emailError(email);
    if (bad) found.email = bad;
    if (account && !name.trim()) found.name = "Name is required";
    const badPassword = account && passwordError(password);
    if (badPassword) found.password = badPassword;
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const result = await api<{ created: boolean; member: Member }>(
        `/projects/${encodeURIComponent(project.id)}/members`,
        json(
          "POST",
          account
            ? { email: email.trim(), role, name: name.trim(), password }
            : { email: email.trim(), role },
        ),
      );
      onAdded(result.member, result.created);
      if (result.created) setStep("done");
    } catch (error) {
      if (error instanceof ApiError && error.code === "account_needed" && !account) {
        setStep("account");
        setPassword(generatePassword());
      } else {
        setFailed((error as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  const roleLabel = ROLES.find((r) => r.value === role)?.label.toLowerCase();

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent size="medium" {...sheet}>
        {step === "done" ? (
          <>
            <DialogHeader padding="small" className="border-b">
              <DialogTitle className="flex items-center gap-2">
                <Check size={16} className="text-brand-600" /> Account created
              </DialogTitle>
              <DialogDescription>
                {name.trim()} is now a {roleLabel} of {project.name}.
              </DialogDescription>
            </DialogHeader>
            <DialogSection className="flex flex-col gap-4">
              <p className="text-sm text-foreground-light leading-normal">{SHARE_NOTE}</p>
              <SignInDetails
                intro={`You've been added to ${project.name} on Pragnatics as a ${roleLabel}.`}
                email={email.trim()}
                password={password}
              />
            </DialogSection>
            <DialogFooter padding="small">
              <Button
                type="button"
                variant="primary"
                className="h-10 sm:h-auto"
                onClick={() => onOpenChange(false)}
              >
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form noValidate onSubmit={submit}>
            <DialogHeader padding="small" className="border-b">
              <DialogTitle>Add a person to {project.name}</DialogTitle>
              <DialogDescription>
                {step === "email"
                  ? "If they have an account, they're added as they are."
                  : `No account uses ${email.trim()} yet. Make one for them.`}
              </DialogDescription>
            </DialogHeader>
            <DialogSection className="flex flex-col gap-4">
              <FormError title="Could not add this person" message={failed} />
              <Field
                label="Email"
                type="email"
                autoComplete="off"
                placeholder="name@example.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  // A different email may have an account: check again.
                  if (step === "account") setStep("email");
                }}
                error={errors.email}
                disabled={busy}
                autoFocus
              />
              <fieldset className="flex flex-col gap-2 text-sm" disabled={busy}>
                <legend className="mb-2 text-foreground">Role</legend>
                <ChoiceGroup
                  value={role}
                  onValueChange={(v) => setRole(v as Role)}
                  className="grid gap-2 sm:grid-cols-2"
                  aria-label="Role"
                >
                  {ROLES.map((r) => (
                    <OptionCard key={r.value} {...r} />
                  ))}
                </ChoiceGroup>
              </fieldset>
              {step === "account" && (
                <div className="flex flex-col gap-4 border-t border-default pt-4 animate-in fade-in-0 slide-in-from-top-1 duration-200 motion-reduce:animate-none">
                  <Field
                    label="Name"
                    autoComplete="off"
                    maxLength={100}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    error={errors.name}
                    disabled={busy}
                    autoFocus
                  />
                  <StartingPassword
                    value={password}
                    onChange={setPassword}
                    error={errors.password}
                    disabled={busy}
                  />
                  <p className="text-sm text-foreground-light leading-normal">
                    After you add them, you'll get these sign-in details to share. Pragnatics
                    doesn't send emails.
                  </p>
                </div>
              )}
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
                {step === "account" ? "Create account and add" : "Add person"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Remove, set a new password
// ---------------------------------------------------------------------------

function RemoveDialog({
  project,
  member,
  isMe,
  onClose,
  onRemoved,
}: {
  project: Project;
  member: Member | null;
  isMe: boolean;
  onClose: () => void;
  onRemoved: (self: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // Keep the last member while the dialog closes, so its text does not vanish.
  const [shown, setShown] = useState(member);
  useEffect(() => {
    if (member) {
      setShown(member);
      setFailed(null);
    }
  }, [member]);

  const remove = async (event: FormEvent) => {
    event.preventDefault();
    if (!shown || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      await api(
        `/projects/${encodeURIComponent(project.id)}/members/${encodeURIComponent(shown.userId)}`,
        json("DELETE"),
      );
      await onRemoved(isMe);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const who = shown ? shown.name || shown.email : "";
  return (
    <AlertDialog open={member !== null} onOpenChange={(next) => !busy && !next && onClose()}>
      <AlertDialogContent size="small" {...sheet}>
        <form noValidate onSubmit={remove}>
          <AlertDialogTitle>{isMe ? `Leave ${project.name}` : `Remove ${who}`}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-4">
              <p>
                {isMe
                  ? "You'll no longer see this project. A manager or admin can add you again."
                  : `${who} will no longer see ${project.name}. Their account stays, and they can be added again.`}
              </p>
              <FormError title="Could not remove" message={failed} />
            </div>
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} className="h-10 sm:h-auto">
              Cancel
            </AlertDialogCancel>
            <Button type="submit" variant="danger" loading={busy} className="h-10 sm:h-auto">
              {isMe ? "Leave project" : "Remove"}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function SetPasswordDialog({ member, onClose }: { member: Admin | null; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [shown, setShown] = useState(member);
  useEffect(() => {
    if (member) {
      setShown(member);
      setPassword(generatePassword());
      setError(undefined);
      setFailed(null);
      setDone(false);
    }
  }, [member]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!shown || busy) return;
    const bad = passwordError(password);
    setError(bad || undefined);
    if (bad) return;
    setBusy(true);
    setFailed(null);
    try {
      await api(`/users/${encodeURIComponent(shown.userId)}/password`, json("POST", { password }));
      setDone(true);
    } catch (e) {
      setFailed((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const who = shown ? shown.name || shown.email : "";
  let body: ReactNode;
  if (done && shown) {
    body = (
      <>
        <DialogHeader padding="small" className="border-b">
          <DialogTitle className="flex items-center gap-2">
            <Check size={16} className="text-brand-600" /> New password set
          </DialogTitle>
          <DialogDescription>
            {who} is signed out everywhere. At the next sign-in they'll be asked to set their own
            password, or they can keep this one.
          </DialogDescription>
        </DialogHeader>
        <DialogSection className="flex flex-col gap-4">
          <p className="text-sm text-foreground-light leading-normal">
            Pragnatics doesn't send emails, so share these sign-in details with them yourself, by
            email or chat.
          </p>
          <SignInDetails
            intro="A new password has been set for your Pragnatics account."
            email={shown.email}
            password={password}
          />
        </DialogSection>
        <DialogFooter padding="small">
          <Button type="button" variant="primary" className="h-10 sm:h-auto" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </>
    );
  } else {
    body = (
      <form noValidate onSubmit={submit}>
        <DialogHeader padding="small" className="border-b">
          <DialogTitle>Set a new password for {who}</DialogTitle>
          <DialogDescription>For when they've forgotten theirs.</DialogDescription>
        </DialogHeader>
        <DialogSection className="flex flex-col gap-4">
          <Alert variant="warning">
            <CircleAlert />
            <AlertTitle>This signs them out everywhere</AlertTitle>
            <AlertDescription>
              Their current password stops working. At the next sign-in they'll be asked to set
              their own password, or they can keep the new one.
            </AlertDescription>
          </Alert>
          <FormError title="Could not set the password" message={failed} />
          <StartingPassword value={password} onChange={setPassword} error={error} disabled={busy} />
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
          <Button type="submit" variant="warning" loading={busy} className="h-10 sm:h-auto">
            Set new password
          </Button>
        </DialogFooter>
      </form>
    );
  }

  return (
    <Dialog open={member !== null} onOpenChange={(next) => !busy && !next && onClose()}>
      <DialogContent size="medium" {...sheet}>
        {body}
      </DialogContent>
    </Dialog>
  );
}
