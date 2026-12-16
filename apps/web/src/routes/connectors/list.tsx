// /p/SLUG/settings/connectors: the project's connectors. Everyone
// who can see the project sees the list, and each card opens the connector's
// page (detail.tsx); admins and the project's managers
// also get "Add connector" (in the header and as a dashed card after the last card)
// and each card's menu (make primary, change key, remove).
//
//   GET    /api/projects/ID/connectors                      → { connectors }
//   POST   /api/projects/ID/connectors/CONNECTOR/primary
//   PUT    /api/projects/ID/connectors/CONNECTOR/key  { key fields } → { connector }
//   DELETE /api/projects/ID/connectors/CONNECTOR            (unlink; the data stays)

import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Check, Ellipsis, KeyRound, Plug, Plus, RefreshCw, Star, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useId, useState } from "react";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import {
  api,
  type Connector,
  type ConnectorKeyBody,
  type ConnectorRemoved,
  type ConnectorType,
  type Project,
} from "../../lib/api.ts";
import {
  adsenseReturnTo,
  connectorStatus,
  connectorsPath,
  connectorsQuery,
  isAd,
  isAnalytics,
  isFull,
  json,
  SERVICES,
  type StatusLine,
  serviceName,
  tokenWarning,
  typesFor,
  usesKey,
  WEBSITE_GROUPS,
} from "../../lib/connectors.ts";
import { meQuery } from "../../lib/me.ts";
import { projectsQuery, useProjects } from "../../lib/projects.ts";
import { queryClient } from "../../lib/query.ts";
import { tagCardStatus, tagStatusQuery } from "../../lib/tag.ts";
import { isUmamiCloud } from "../../lib/umami-address.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "../../ui/supabase/src/components/shadcn/ui/alert-dialog.tsx";
import { Badge } from "../../ui/supabase/src/components/shadcn/ui/badge.tsx";
import { Card, CardContent } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Checkbox } from "../../ui/supabase/src/components/shadcn/ui/checkbox.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
} from "../../ui/supabase/src/components/shadcn/ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { FormError, PasswordField } from "../auth/parts.tsx";
import { SettingsPage } from "../settings-nav.tsx";
import {
  AdKeyFields,
  adKeyBody,
  adKeyErrors,
  flowProblem,
  startAdsenseSignIn,
  useAdsenseFlow,
  useSignInReturn,
} from "./ads-forms.tsx";
import {
  BetaBadge,
  emptyUmamiAuth,
  LogoBox,
  type ServiceAccountKey,
  ServiceAccountKeyField,
  type UmamiAuth,
  UmamiAuthFields,
  umamiAuthBody,
  umamiAuthErrors,
} from "./parts.tsx";
import { DOT, FirstSyncBar } from "./progress.tsx";

/** Bottom sheet on phones (the shell's pattern), centred from sm up. */
const sheet = {
  className: "rounded-t-lg pb-(--safe-bottom) sm:pb-0",
  dialogOverlayProps: { className: "place-items-end py-0 sm:place-items-center sm:py-8" },
};

export function ProjectConnectors() {
  const { slug } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  const me = useQuery(meQuery).data;

  useEffect(() => {
    if (project) document.title = `Connectors · ${project.name} · ${APP_NAME}`;
  }, [project]);

  if (!project) return null;
  const canEdit = me ? me.isAdmin || project.role === "manager" : false;
  return (
    <SettingsPage slug={project.slug} tab="connectors">
      <Connectors project={project} canEdit={canEdit} />
    </SettingsPage>
  );
}

// A message for the list's next showing (a connector's page removed it, then came back here).
let flash: string | null = null;
export const flashOnList = (message: string) => {
  flash = message;
};

function Connectors({ project, canEdit }: { project: Project; canEdit: boolean }) {
  const connectors = useQuery({
    ...connectorsQuery(project.id),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const [done, setDone] = useState<string | null>(() => flash);
  useEffect(() => {
    flash = null;
  }, []);
  const [failed, setFailed] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [changing, setChanging] = useState<Connector | null>(null);
  const [removing, setRemoving] = useState<Connector | null>(null);
  // "Synced 4 min ago" stays right while the screen is open.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(null), 6000);
    return () => clearTimeout(timer);
  }, [done]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
    return queryClient.invalidateQueries({ queryKey: ["connectors", project.id] });
  };
  const list = [...(connectors.data?.connectors ?? [])].sort(
    (a, b) => Number(b.primary) - Number(a.primary),
  );

  // Back from Google for an AdSense key change: its dialog opens again.
  const back = useSignInReturn();
  const returned = connectors.data?.connectors.find(
    (c) => c.id === back.key && c.type === "adsense",
  );
  useEffect(() => {
    if (canEdit && returned && back.flow) setChanging(returned);
  }, [canEdit, returned, back.flow]);

  const groups = groupsFor(project, list);
  const addable = addableTypes(project, list);

  const makePrimary = async (c: Connector) => {
    setBusyId(c.id);
    setFailed(null);
    try {
      await api(`${connectorsPath(project.id)}/${encodeURIComponent(c.id)}/primary`, json("POST"));
      await refresh();
      setDone(`${serviceName(c.type)} (${c.name}) now answers this project's website numbers.`);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section aria-labelledby="connectors-title">
      <div className="mb-3 flex items-center justify-between gap-3 md:mb-4">
        <h2 id="connectors-title" className="text-base text-foreground">
          Connectors
          {connectors.data && (
            <span className="ml-2 text-sm text-foreground-lighter tabular">{list.length}</span>
          )}
        </h2>
        {/* With no connectors, the empty state's button is the one. */}
        {canEdit && !(connectors.data && list.length === 0) && (
          <Button asChild type="button" variant="primary" size="small" icon={<Plus />}>
            <Link to="/p/$slug/settings/connectors/new" params={{ slug: project.slug }}>
              Add connector
            </Link>
          </Button>
        )}
      </div>

      <div className="flex flex-col gap-3">
        {done && (
          <p
            role="status"
            className="flex items-center gap-1.5 text-sm text-foreground-light animate-in fade-in-0"
          >
            <Check size={14} className="shrink-0 text-brand-600" /> {done}
          </p>
        )}
        <FormError title="Could not change the connector" message={failed} />

        {connectors.isPending ? (
          <div className="grid gap-3 md:grid-cols-2" aria-busy>
            <Skeleton className="h-32 w-full rounded-lg" />
            <Skeleton className="h-32 w-full rounded-lg" />
          </div>
        ) : connectors.isError ? (
          <Card>
            <div className="flex flex-col items-start gap-3 p-4">
              <FormError title="Could not load the connectors" message={connectors.error.message} />
              <Button
                type="button"
                variant="default"
                icon={<RefreshCw />}
                onClick={() => void connectors.refetch()}
              >
                Try again
              </Button>
            </div>
          </Card>
        ) : list.length === 0 ? (
          <Card>
            <CardContent>
              <EmptyStatePresentational
                icon={Plug}
                title="No connectors yet"
                description={
                  canEdit
                    ? `Add one to bring ${project.name}'s numbers into Pragnatics.`
                    : "An admin or a manager of this project can add one."
                }
              >
                {canEdit && (
                  <Button asChild variant="default" icon={<Plus />}>
                    <Link to="/p/$slug/settings/connectors/new" params={{ slug: project.slug }}>
                      Add connector
                    </Link>
                  </Button>
                )}
              </EmptyStatePresentational>
            </CardContent>
          </Card>
        ) : (
          <div className="flex flex-col gap-6">
            {groups.map((group) => (
              <section key={group.title} aria-label={group.title} className="flex flex-col gap-2">
                {group.heading && (
                  <h3 className="text-xs font-medium uppercase tracking-wider text-foreground-lighter">
                    {group.title}
                  </h3>
                )}
                <ul className="grid gap-3 md:grid-cols-2">
                  {group.connectors.map((c) => (
                    <ConnectorCard
                      key={c.id}
                      projectId={project.id}
                      slug={project.slug}
                      connector={c}
                      now={now}
                      canEdit={canEdit}
                      busy={busyId === c.id}
                      onPrimary={() => void makePrimary(c)}
                      onChangeKey={() => setChanging(c)}
                      onRemove={() => setRemoving(c)}
                    />
                  ))}
                </ul>
              </section>
            ))}
            {canEdit && addable.length > 0 && (
              <ul className="grid gap-3 md:grid-cols-2">
                <AddCard slug={project.slug} types={addable} />
              </ul>
            )}
          </div>
        )}
        {!canEdit && connectors.data && list.length > 0 && (
          <p className="text-sm text-foreground-lighter">
            Only admins and managers can add or change connectors.
          </p>
        )}
      </div>

      {canEdit && (
        <>
          <ChangeKeyDialog
            project={project}
            connector={changing}
            onClose={() => setChanging(null)}
            onSaved={(c) => {
              setChanging(null);
              void refresh();
              setDone(`New key saved for ${serviceName(c.type)} (${c.name}).`);
            }}
          />
          <RemoveDialog
            project={project}
            connector={removing}
            onClose={() => setRemoving(null)}
            onRemoved={(c, message) => {
              setRemoving(null);
              void refresh();
              setDone(message ?? `Removed ${serviceName(c.type)} (${c.name}).`);
            }}
          />
        </>
      )}
    </section>
  );
}

interface Group {
  title: string;
  /** A project with one group (GitHub) shows no heading. */
  heading: boolean;
  connectors: Connector[];
}

/** Website projects: Website analytics, then Search; empty groups are hidden. GitHub: one. */
function groupsFor(project: Project, list: Connector[]): Group[] {
  if (project.type === "github")
    return [{ title: "Repositories", heading: false, connectors: list }];
  return WEBSITE_GROUPS.map((g) => ({
    title: g.title,
    heading: true,
    connectors: list.filter((c) => g.types.includes(c.type)),
  })).filter((g) => g.connectors.length > 0);
}

/** What the project can still add (Search Console and Bing: up to their limit). */
const addableTypes = (project: Project, list: Connector[]): ConnectorType[] =>
  typesFor(project.type).filter((t) => !isFull(t, list));

/**
 * "Umami or Google Analytics 4"; with more than three, the groups instead:
 * "Website analytics, Search or Ad revenue".
 */
const orList = (types: ConnectorType[]) => {
  const names =
    types.length > 3
      ? WEBSITE_GROUPS.filter((g) => g.types.some((t) => types.includes(t))).map((g) => g.title)
      : types.map(serviceName);
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names[0];
};

/** The dashed card after the last card. Beside a card it takes the card's height; on its
 *  own row it stays short. One service left: straight to its form. */
function AddCard({ slug, types }: { slug: string; types: ConnectorType[] }) {
  return (
    <li className="min-h-20">
      <Link
        to="/p/$slug/settings/connectors/new"
        params={{ slug }}
        search={types.length === 1 ? { type: types[0] } : {}}
        className={cn(
          "flex h-full min-h-20 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-strong px-4 py-4 text-center",
          "text-sm text-foreground-light transition-colors hover:border-foreground-muted hover:bg-surface-100 hover:text-foreground",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted",
        )}
      >
        <span className="flex items-center gap-1.5">
          <Plus size={14} aria-hidden /> Add connector
        </span>
        {types[0] !== "github" && (
          <span className="text-xs text-foreground-lighter">{orList(types)}</span>
        )}
      </Link>
    </li>
  );
}

function ConnectorCard({
  projectId,
  slug,
  connector: c,
  now,
  canEdit,
  busy,
  onPrimary,
  onChangeKey,
  onRemove,
}: {
  projectId: string;
  slug: string;
  connector: Connector;
  now: number;
  canEdit: boolean;
  busy: boolean;
  onPrimary: () => void;
  onChangeKey: () => void;
  onRemove: () => void;
}) {
  const tag = useQuery({
    ...tagStatusQuery(projectId, c.id),
    enabled: c.type === "pragnatics" && c.status !== "paused",
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const own = connectorStatus(c, now);
  const live = c.type === "pragnatics" && own.tone === "idle" && c.status !== "paused";
  const status: StatusLine = (live && tagCardStatus(tag.data)) || own;
  const expiry = tokenWarning(c, now);
  const service = serviceName(c.type);
  const isRepo = c.type === "github";
  const canPrimary = isAnalytics(c.type) && !c.primary;
  const noTraffic = isRepo && c.github && !c.github.traffic;
  const bad = status.tone === "bad";
  return (
    <li
      data-connector={c.id}
      className={cn(
        "relative flex min-w-0 flex-col gap-3 rounded-lg border bg-surface-100 p-4 transition-colors",
        "hover:bg-surface-200 has-[a[data-card-link]:focus-visible]:ring-2 has-[a[data-card-link]:focus-visible]:ring-foreground-muted",
        bad ? "border-destructive-500" : "border-default",
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <LogoBox type={c.type} className="size-8 text-foreground" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5" title={c.name}>
          <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
            {/* The whole card opens the connector's page (the link's ::after covers it);
                the menu and buttons sit above it. */}
            <Link
              to="/p/$slug/settings/connectors/$connectorId"
              params={{ slug, connectorId: c.id }}
              data-card-link
              className={cn(
                "truncate focus-visible:outline-none after:absolute after:inset-0 after:rounded-lg after:content-['']",
                isRepo && "font-mono text-[13px]",
              )}
            >
              {isRepo ? c.label : c.name}
            </Link>
            {c.primary && (
              <Badge variant="success" className="shrink-0" title="Answers the website numbers">
                Primary
              </Badge>
            )}
            {SERVICES[c.type].beta && <BetaBadge />}
          </span>
          <span className="min-w-0 truncate text-xs text-foreground-lighter" title={c.label}>
            {isRepo ? service : `${service} · ${c.label}`}
          </span>
        </div>
        {canEdit && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="text"
                className="relative z-10 -mr-2 -mt-1 size-8 shrink-0 px-0"
                loading={busy}
                disabled={busy}
                icon={busy ? undefined : <Ellipsis />}
                aria-label={`Change ${c.name}`}
                title="Change"
              />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel className="truncate font-normal text-foreground-lighter">
                {c.name}
              </DropdownMenuLabel>
              {canPrimary && (
                <DropdownMenuItem className="gap-2 py-2 md:py-1.5" onSelect={onPrimary}>
                  <Star size={14} className="text-foreground-lighter" />
                  Make primary
                </DropdownMenuItem>
              )}
              {usesKey(c.type) && (
                <DropdownMenuItem className="gap-2 py-2 md:py-1.5" onSelect={onChangeKey}>
                  <KeyRound size={14} className="text-foreground-lighter" />
                  Change key
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="gap-2 py-2 text-destructive focus:text-destructive md:py-1.5"
                onSelect={onRemove}
              >
                <Trash2 size={14} />
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {status.detail && (
        <p className="break-words text-xs leading-snug text-foreground-light">{status.detail}</p>
      )}
      {status.progress !== undefined && <FirstSyncBar progress={status.progress} />}
      {expiry && <p className="text-xs leading-snug text-warning-600">{expiry}</p>}
      {noTraffic && (
        <p className="text-xs leading-snug text-foreground-lighter">
          No traffic: the token needs write access to this repo.
        </p>
      )}

      <div className="mt-auto flex min-h-7 items-center justify-between gap-3 border-t border-default pt-3 text-xs">
        <span className={cn("flex min-w-0 gap-2", bad ? "items-start" : "items-center")}>
          <span
            aria-hidden
            className={cn("size-2 shrink-0 rounded-full", bad && "mt-1", DOT[status.tone])}
          />
          {bad ? (
            <span className="min-w-0 break-words leading-snug text-destructive">
              {status.short}
              {/* Above the card's stretched link, inline so it wraps with the last word. */}
              {status.problemDetail && (
                <InfoTip label="Error details" className="relative z-10 ml-1 align-middle">
                  <span className="[overflow-wrap:anywhere]">{status.problemDetail}</span>
                </InfoTip>
              )}
            </span>
          ) : (
            <span title={status.short} className="min-w-0 truncate text-foreground-light">
              {status.short}
            </span>
          )}
        </span>
        {canEdit && status.needsKey && (
          <Button
            type="button"
            variant="default"
            size="tiny"
            className="relative z-10 shrink-0"
            icon={<KeyRound />}
            onClick={onChangeKey}
          >
            Change key
          </Button>
        )}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Change key
// ---------------------------------------------------------------------------

export function ChangeKeyDialog({
  project,
  connector,
  onClose,
  onSaved,
}: {
  project: Project;
  connector: Connector | null;
  onClose: () => void;
  onSaved: (connector: Connector) => void;
}) {
  // Keep the last connector while the dialog closes, so its text does not vanish.
  const [shown, setShown] = useState(connector);
  const [token, setToken] = useState("");
  const [noToken, setNoToken] = useState(false);
  const [googleKey, setGoogleKey] = useState<ServiceAccountKey | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [umami, setUmami] = useState<UmamiAuth>(emptyUmamiAuth);
  const [adKey, setAdKey] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const noTokenId = useId();

  // AdSense: a new "Sign in with Google", back here with its id in the address.
  const back = useSignInReturn();
  const flowId =
    shown?.type === "adsense" && back.key === shown.id && back.flow ? back.flow : undefined;
  const flow = useAdsenseFlow(project.id, flowId);
  const signedIn = flow.data?.status === "signed_in";
  const flowWaiting = !!flowId && (flow.isPending || flow.data?.status === "waiting");
  const flowError = flowId ? flowProblem(flow, back.failed) : null;
  const close = () => {
    back.clear();
    onClose();
  };

  useEffect(() => {
    if (connector) {
      setShown(connector);
      setToken("");
      setNoToken(false);
      setGoogleKey(null);
      setApiKey("");
      setUmami(emptyUmamiAuth);
      setAdKey({});
      setErrors({});
      setFailed(null);
    }
  }, [connector]);

  // Nothing of a key stays once the dialog is closed.
  useEffect(() => {
    if (!connector) {
      setToken("");
      setGoogleKey(null);
      setApiKey("");
      setUmami(emptyUmamiAuth);
      setAdKey({});
    }
  }, [connector]);

  /** Umami Cloud (its label is the connector's address): an API key only. */
  const cloud = shown?.type === "umami" && isUmamiCloud(shown.label);
  const umamiKey: UmamiAuth = cloud ? { ...umami, method: "apiKey" } : umami;

  const body = (): ConnectorKeyBody | null => {
    if (!shown) return null;
    switch (shown.type) {
      case "github":
        return noToken ? { token: null } : { token: token.trim() };
      case "gsc":
      case "ga4":
        return { key: googleKey?.text ?? "" };
      case "bing":
        return { apiKey: apiKey.trim() };
      case "umami":
        return umamiAuthBody(umamiKey);
      // The Pragnatics script has no key: its menu never opens this dialog.
      case "pragnatics":
        return null;
      case "adsense":
        return { flow: flowId ?? "" };
      case "mediavine":
      case "ezoic":
      case "raptive":
      case "gam":
      case "mgid":
      case "sovrn":
      case "freestar": {
        const { type: _, ...fields } = adKeyBody(shown.type, adKey);
        return fields as ConnectorKeyBody;
      }
    }
  };

  const missing = (): Record<string, string> => {
    if (!shown) return {};
    switch (shown.type) {
      case "github":
        return !noToken && !token.trim() ? { token: "Token is required" } : {};
      case "gsc":
      case "ga4":
        return googleKey ? {} : { key: errors.key ?? "Add the service account key first." };
      case "bing":
        return apiKey.trim() ? {} : { apiKey: "API key is required" };
      case "umami":
        return umamiAuthErrors(umamiKey);
      case "pragnatics":
        return {};
      case "adsense":
        return {};
      case "mediavine":
      case "ezoic":
      case "raptive":
      case "gam":
      case "mgid":
      case "sovrn":
      case "freestar":
        return adKeyErrors(shown.type, adKey);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!shown || busy || flowWaiting) return;
    // AdSense without a finished sign-in: off to Google, back to this page.
    if (shown.type === "adsense" && !signedIn) {
      setBusy(true);
      setFailed(null);
      try {
        await startAdsenseSignIn(
          project.id,
          adsenseReturnTo(window.location, { adsenseKey: shown.id }),
        );
      } catch (error) {
        setFailed((error as Error).message);
        setBusy(false);
      }
      return;
    }
    const found = missing();
    setErrors(found);
    if (Object.keys(found).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const result = await api<{ connector: Connector }>(
        `${connectorsPath(project.id)}/${encodeURIComponent(shown.id)}/key`,
        json("PUT", body()),
      );
      back.clear();
      onSaved(result.connector);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const service = shown ? serviceName(shown.type) : "";
  return (
    <Dialog open={connector !== null} onOpenChange={(next) => !busy && !next && close()}>
      <DialogContent size="medium" {...sheet}>
        <form noValidate onSubmit={submit}>
          <DialogHeader padding="small" className="border-b">
            <DialogTitle>Change the key for {shown?.name}</DialogTitle>
            <DialogDescription>
              {service} · {shown?.label}. Pragnatics checks the new key with {service} before it
              replaces the old one.
            </DialogDescription>
          </DialogHeader>
          <DialogSection className="flex flex-col gap-4">
            <FormError title="Could not change the key" message={failed ?? flowError} />
            {shown?.type === "github" && (
              <>
                <PasswordField
                  label="Access token"
                  secretName="token"
                  placeholder="github_pat_…"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono"
                  value={token}
                  disabled={busy || noToken}
                  autoFocus
                  error={errors.token}
                  onChange={(e) => setToken(e.target.value)}
                />
                <div className="flex items-start gap-2 text-sm">
                  <Checkbox
                    id={noTokenId}
                    checked={noToken}
                    disabled={busy}
                    onCheckedChange={(v) => {
                      setNoToken(v === true);
                      setErrors({});
                    }}
                    className="mt-0.5"
                  />
                  <label htmlFor={noTokenId} className="text-foreground-light leading-snug">
                    Use no token. Pragnatics then reads public repos only, with no traffic, and 60
                    calls an hour.
                  </label>
                </div>
              </>
            )}
            {(shown?.type === "gsc" || shown?.type === "ga4") && (
              <ServiceAccountKeyField
                value={googleKey}
                onChange={setGoogleKey}
                error={errors.key}
                onError={(m) => setErrors(m ? { key: m } : {})}
                disabled={busy}
              />
            )}
            {shown?.type === "bing" && (
              <PasswordField
                label="API key"
                secretName="API key"
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                value={apiKey}
                disabled={busy}
                autoFocus
                error={errors.apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                description="In Bing Webmaster Tools: Settings → API access → API key."
              />
            )}
            {shown?.type === "umami" && (
              <UmamiAuthFields
                cloud={cloud}
                value={umamiKey}
                onChange={setUmami}
                errors={errors}
                disabled={busy}
              />
            )}
            {shown && isAd(shown.type) && shown.type !== "adsense" && (
              <AdKeyFields
                type={shown.type}
                values={adKey}
                errors={errors}
                disabled={busy}
                onChange={(field, value) => {
                  setAdKey((v) => ({ ...v, [field]: value }));
                  setErrors(({ [field]: _, ...rest }) => rest);
                }}
                onKeyError={(m) => setErrors(m ? { key: m } : {})}
              />
            )}
            {shown?.type === "adsense" && (
              <p className="text-sm leading-normal text-foreground-light" aria-live="polite">
                {signedIn
                  ? "Signed in with Google. Check and save to use this sign-in from now on."
                  : flowWaiting
                    ? "Checking your Google sign-in…"
                    : "Sign in with Google with an account that can read this AdSense account. You come back here after."}
              </p>
            )}
          </DialogSection>
          <DialogFooter padding="small">
            <Button
              type="button"
              variant="default"
              disabled={busy}
              className="h-10 sm:h-auto"
              onClick={close}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={busy || flowWaiting}
              className="h-10 sm:h-auto"
            >
              {shown?.type === "adsense" && !signedIn
                ? flowError
                  ? "Sign in again"
                  : "Sign in with Google"
                : "Check and save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Remove
// ---------------------------------------------------------------------------

export function RemoveDialog({
  project,
  connector,
  onClose,
  onRemoved,
}: {
  project: Project;
  connector: Connector | null;
  onClose: () => void;
  onRemoved: (connector: Connector, message?: string) => void;
}) {
  const [shown, setShown] = useState(connector);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (connector) {
      setShown(connector);
      setFailed(null);
    }
  }, [connector]);

  const remove = async (event: FormEvent) => {
    event.preventDefault();
    if (!shown || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      const answer = await api<ConnectorRemoved | null>(
        `${connectorsPath(project.id)}/${encodeURIComponent(shown.id)}`,
        json("DELETE"),
      );
      onRemoved(shown, answer?.message);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const service = shown ? serviceName(shown.type) : "";
  return (
    <AlertDialog open={connector !== null} onOpenChange={(next) => !busy && !next && onClose()}>
      <AlertDialogContent size="small" {...sheet}>
        <form noValidate onSubmit={remove}>
          <AlertDialogTitle>
            Remove {service} from {project.name}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="flex flex-col gap-4">
              <p className="leading-normal">
                {project.name} stops using <span className="text-foreground">{shown?.name}</span> (
                {shown?.label}). The data Pragnatics has copied stays: add it again later and the
                numbers are there at once.
              </p>
              <FormError title="Could not remove" message={failed} />
            </div>
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} className="h-10 sm:h-auto">
              Cancel
            </AlertDialogCancel>
            <Button type="submit" variant="danger" loading={busy} className="h-10 sm:h-auto">
              Remove
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
