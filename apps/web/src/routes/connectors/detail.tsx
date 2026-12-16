// /p/SLUG/settings/connectors/CONNECTOR_ID: one connector's page (the cards in
// the connector list open it). Everyone who can see the project reads it;
// admins and the project's managers also get its actions (rename, make
// primary, change key, remove), its settings form and the history copy buttons.
//
//   GET   …/connectors                                → the connector (name, status, primary)
//   PATCH …/connectors/CONNECTOR  { name }            → the connector (Rename)
//   POST  …/connectors/CONNECTOR/primary
//   PUT   …/connectors/CONNECTOR/key                  (the list's Change key dialog)
//   DELETE …/connectors/CONNECTOR                     (the list's Remove dialog)
//   GET   …/connectors/CONNECTOR/settings             → usedBy, canChange, reason, settings
//   PATCH …/connectors/CONNECTOR/settings  { changed keys only }
//   GET   …/connectors/CONNECTOR/history-copy         → available, note, copy, progress
//   POST  …/connectors/CONNECTOR/history-copy  { mode: "all" }   (202)
//   POST  …/connectors/CONNECTOR/history-copy/stop
//
// Contract: docs/api.md, "Connectors", "Connector settings" and "History copy".

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  KeyRound,
  Pencil,
  RefreshCw,
  Star,
  Trash2,
} from "lucide-react";
import {
  type FormEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Note } from "../../components/dashboard/Note.tsx";
import { InfoTip } from "../../components/report/InfoTip.tsx";
import { APP_NAME } from "../../components/shell/brand.tsx";
import { ApiError, api, type Connector, type Project } from "../../lib/api.ts";
import {
  bigQueryLine,
  type ConnectorSetting,
  type ConnectorSettings,
  connectorPath,
  draftOf,
  fieldOfError,
  settingChanges,
  settingError,
  settingsEdited,
  settingsPath,
  settingsQuery,
} from "../../lib/connector-detail.ts";
import { connectorNameError } from "../../lib/connector-name.ts";
import {
  connectorStatus,
  connectorsPath,
  connectorsQuery,
  isAnalytics,
  json,
  SERVICES,
  serviceName,
  tokenWarning,
  usesKey,
} from "../../lib/connectors.ts";
import { LOCALE } from "../../lib/locale.ts";
import { meQuery } from "../../lib/me.ts";
import { projectsQuery, useProjects } from "../../lib/projects.ts";
import { queryClient } from "../../lib/query.ts";
import { syncSchedule } from "../../lib/sync-schedule.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import { Badge } from "../../ui/supabase/src/components/shadcn/ui/badge.tsx";
import { Card, CardContent, CardFooter } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { FormError } from "../auth/parts.tsx";
import { SectionTitle, SettingsPage } from "../settings-nav.tsx";
import { useSignInReturn } from "./ads-forms.tsx";
import { ChangeKeyDialog, flashOnList, RemoveDialog } from "./list.tsx";
import { BetaBadge, LogoBox } from "./parts.tsx";
import { DOT, FirstSyncBar, HistoryCard, useHistoryCopy } from "./progress.tsx";

const loadTagSections = () => import("./tag.tsx");
const TagScriptSection = lazy(() =>
  loadTagSections().then((m) => ({ default: m.TagScriptSection })),
);
const TagSettingsSection = lazy(() =>
  loadTagSections().then((m) => ({ default: m.TagSettingsSection })),
);

/** 16px text on phones, so iOS does not zoom into the field. */
const fieldText = "text-base md:text-sm";

export function ConnectorPage() {
  const { slug, connectorId } = useParams({ strict: false });
  const project = useProjects().find((p) => p.slug === slug);
  const me = useQuery(meQuery).data;

  if (!project || !connectorId) return null;
  const canEdit = me ? me.isAdmin || project.role === "manager" : false;
  return (
    <SettingsPage slug={project.slug} tab="connectors">
      <Link
        to="/p/$slug/settings/connectors"
        params={{ slug: project.slug }}
        className="mb-4 inline-flex items-center gap-1.5 rounded-sm text-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
      >
        <ArrowLeft size={14} aria-hidden /> Connectors
      </Link>
      <ConnectorScreen
        key={connectorId}
        project={project}
        connectorId={connectorId}
        canEdit={canEdit}
      />
    </SettingsPage>
  );
}

function ConnectorScreen({
  project,
  connectorId,
  canEdit,
}: {
  project: Project;
  connectorId: string;
  canEdit: boolean;
}) {
  const navigate = useNavigate();
  const connectors = useQuery({
    ...connectorsQuery(project.id),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const connector = connectors.data?.connectors.find((c) => c.id === connectorId);
  const [changing, setChanging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  // Back from Google for an AdSense key change: its dialog opens again.
  const back = useSignInReturn();
  const returned = !!back.flow && back.key === connectorId && connector?.type === "adsense";
  useEffect(() => {
    if (canEdit && returned) setChanging(true);
  }, [canEdit, returned]);

  useEffect(() => {
    const name = connector ? connector.name : "Connector";
    document.title = `${name} · ${project.name} · ${APP_NAME}`;
  }, [connector, project.name]);

  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(null), 6000);
    return () => clearTimeout(timer);
  }, [done]);

  if (connectors.isPending) return <Skeleton className="h-64 w-full rounded-lg" aria-busy />;
  if (connectors.isError)
    return (
      <Card>
        <div className="flex flex-col items-start gap-3 p-4">
          <FormError title="Could not load the connector" message={connectors.error.message} />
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
    );
  // Removed meanwhile (here, or in another tab): back to the list.
  if (!connector)
    return (
      <Card>
        <CardContent className="flex flex-col items-start gap-3 text-sm">
          <p className="text-foreground-light">This connector isn't in {project.name} any more.</p>
          <Button asChild type="button" variant="default">
            <Link to="/p/$slug/settings/connectors" params={{ slug: project.slug }}>
              Back to connectors
            </Link>
          </Button>
        </CardContent>
      </Card>
    );

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
    return queryClient.invalidateQueries({ queryKey: ["connectors", project.id] });
  };
  return (
    <div className="flex flex-col gap-8 md:gap-10">
      <Overview
        project={project}
        connector={connector}
        canEdit={canEdit}
        done={done}
        onDone={setDone}
        onChangeKey={() => setChanging(true)}
        onRemove={() => setRemoving(true)}
      />
      {connector.type === "pragnatics" ? (
        // The Pragnatics script: its snippet and live status, then its own settings.
        // It has no sync, so no history copy.
        <Suspense
          fallback={
            <div className="flex flex-col gap-8">
              <Skeleton className="h-52 w-full rounded-lg" />
              <Skeleton className="h-44 w-full rounded-lg" />
            </div>
          }
        >
          <TagScriptSection project={project} connector={connector} />
          <TagSettingsSection project={project} connector={connector} canEdit={canEdit} />
        </Suspense>
      ) : (
        <>
          <SettingsSection project={project} connector={connector} canEdit={canEdit} />
          <HistorySection project={project} connector={connector} canEdit={canEdit} />
        </>
      )}
      {canEdit && (
        <>
          <ChangeKeyDialog
            project={project}
            connector={changing ? connector : null}
            onClose={() => setChanging(false)}
            onSaved={(c) => {
              setChanging(false);
              void refresh();
              setDone(`New key saved for ${serviceName(c.type)} (${c.name}).`);
            }}
          />
          <RemoveDialog
            project={project}
            connector={removing ? connector : null}
            onClose={() => setRemoving(false)}
            onRemoved={(c, message) => {
              setRemoving(false);
              flashOnList(message ?? `Removed ${serviceName(c.type)} (${c.name}).`);
              void refresh();
              void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
              void navigate({
                to: "/p/$slug/settings/connectors",
                params: { slug: project.slug },
              });
            }}
          />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Overview: name (with Rename), status, who uses it
// ---------------------------------------------------------------------------

/** A label left and its value right (stacked on phones), like the General card. */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 px-4 py-3 text-sm md:grid-cols-12 md:gap-6 md:px-6">
      <dt className="text-foreground-lighter md:col-span-4 md:pt-px">{label}</dt>
      <dd className="flex min-w-0 flex-col gap-1.5 text-foreground md:col-span-8">{children}</dd>
    </div>
  );
}

/**
 * The Status row, one link to the sync history: the whole row opens it, with
 * a chevron on the right like a phone's settings rows (a stretched link, so
 * the dt and dd stay in the list).
 */
function StatusRow({
  project,
  connectorId,
  statusId,
  children,
}: {
  project: Project;
  connectorId: string;
  statusId: string;
  children: ReactNode;
}) {
  return (
    <div className="relative grid gap-1 py-3 pl-4 pr-11 text-sm transition-colors hover:bg-surface-200 has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-inset has-[a:focus-visible]:ring-foreground-muted md:grid-cols-12 md:gap-6 md:pl-6 md:pr-12">
      <dt className="text-foreground-lighter md:col-span-4 md:pt-px">
        <Link
          to="/p/$slug/settings/connectors/$connectorId/syncs"
          params={{ slug: project.slug, connectorId }}
          aria-describedby={statusId}
          className="after:absolute after:inset-0 after:content-[''] focus-visible:outline-none"
        >
          Status
          <span className="sr-only">, open the sync history</span>
        </Link>
      </dt>
      <dd className="flex min-w-0 flex-col gap-1.5 text-foreground md:col-span-8">{children}</dd>
      <ChevronRight
        size={16}
        aria-hidden
        className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-foreground-lighter md:right-6"
      />
    </div>
  );
}

function Overview({
  project,
  connector: c,
  canEdit,
  done,
  onDone,
  onChangeKey,
  onRemove,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
  done: string | null;
  onDone: (message: string) => void;
  onChangeKey: () => void;
  onRemove: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const settings = useQuery(settingsQuery(project.id, c.id)).data;

  const status = connectorStatus(c, now);
  const expiry = tokenWarning(c, now);
  const schedule = syncSchedule(c, now);
  const bigQuery = bigQueryLine(c);
  const service = serviceName(c.type);
  const isRepo = c.type === "github";
  const bad = status.tone === "bad";
  const statusId = useId();

  const makePrimary = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await api(`${connectorsPath(project.id)}/${encodeURIComponent(c.id)}/primary`, json("POST"));
      await queryClient.invalidateQueries({ queryKey: ["connectors", project.id] });
      void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: ["connector-settings", project.id, c.id] });
      onDone(`${service} (${c.name}) now answers this project's website numbers.`);
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="connector-title" className="flex flex-col gap-3">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <LogoBox type={c.type} className="size-10 text-foreground" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2
              id="connector-title"
              className="flex min-w-0 items-center gap-2 text-base text-foreground"
            >
              <span className={cn("truncate", isRepo && "font-mono text-sm")}>
                {isRepo ? c.label : c.name}
              </span>
              {c.primary && (
                <Badge variant="success" className="shrink-0">
                  Primary
                </Badge>
              )}
              {SERVICES[c.type].beta && <BetaBadge />}
            </h2>
            <span className="truncate text-xs text-foreground-lighter" title={c.label}>
              {isRepo ? service : `${service} · ${c.label}`}
            </span>
          </div>
        </div>
        {canEdit && (
          <div className="flex shrink-0 flex-wrap gap-2">
            {isAnalytics(c.type) && !c.primary && (
              <Button
                type="button"
                variant="default"
                icon={<Star />}
                loading={busy}
                className="h-9 md:h-auto"
                onClick={() => void makePrimary()}
              >
                Make primary
              </Button>
            )}
            {usesKey(c.type) && (
              <Button
                type="button"
                variant="default"
                icon={<KeyRound />}
                className="h-9 md:h-auto"
                onClick={onChangeKey}
              >
                Change key
              </Button>
            )}
            <Button
              type="button"
              variant="default"
              icon={<Trash2 />}
              className="h-9 text-destructive md:h-auto"
              onClick={onRemove}
            >
              Remove
            </Button>
          </div>
        )}
      </div>

      {done && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-sm text-foreground-light animate-in fade-in-0"
        >
          <Check size={14} className="shrink-0 text-brand-600" /> {done}
        </p>
      )}
      <FormError title="Could not change the connector" message={failed} />

      <Card className={cn(bad && "border-destructive-500")}>
        <dl className="divide-y divide-default">
          <Row label="Name">
            <NameField project={project} connector={c} canEdit={canEdit} settings={settings} />
          </Row>
          {/* The Pragnatics script never syncs: its live status is in the Script section. */}
          {usesKey(c.type) && (
            <StatusRow project={project} connectorId={c.id} statusId={statusId}>
              <span className="flex min-w-0 items-start gap-2">
                <span
                  aria-hidden
                  className={cn("mt-1.5 size-2 shrink-0 rounded-full", DOT[status.tone])}
                />
                <span className={cn("min-w-0 break-words leading-snug", bad && "text-destructive")}>
                  <span id={statusId}>{status.short}</span>
                  {/* Above the row's stretched link, so a tap opens the tip, not the sync history. */}
                  {status.problemDetail && (
                    <InfoTip label="Error details" className="relative z-10 ml-1 align-middle">
                      <span className="[overflow-wrap:anywhere]">{status.problemDetail}</span>
                    </InfoTip>
                  )}
                </span>
              </span>
              {status.detail && (
                <p className="break-words leading-snug text-foreground-light">{status.detail}</p>
              )}
              {expiry && <p className="leading-snug text-warning-600">{expiry}</p>}
              {status.progress !== undefined && (
                <FirstSyncBar progress={status.progress} className="max-w-sm" />
              )}
            </StatusRow>
          )}
          {schedule && usesKey(c.type) && (
            <Row label="Syncs">
              <span title={schedule.title}>{schedule.text}</span>
            </Row>
          )}
          {bigQuery && <Row label="BigQuery export">{bigQuery}</Row>}
          <Row label="Used by">
            <UsedBy project={project} usedBy={settings?.usedBy} />
          </Row>
        </dl>
      </Card>
    </section>
  );
}

/**
 * The connector's name, and Rename for admins and managers: the row turns
 * into a field with Save and Cancel (Enter saves, Escape cancels). A shared
 * connector some project's people can't change (`canChange: false`) keeps
 * Rename greyed out with the API's reason under it. Viewers see the name only.
 */
function NameField({
  project,
  connector: c,
  canEdit,
  settings,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
  settings: ConnectorSettings | undefined;
}) {
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const backToButton = useRef(false);
  const canRename = settings?.canChange === true;

  // After Save or Cancel, focus goes back to Rename.
  useEffect(() => {
    if (editing || !backToButton.current) return;
    backToButton.current = false;
    renameButton.current?.focus();
  }, [editing]);

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 6000);
    return () => clearTimeout(timer);
  }, [saved]);

  const start = () => {
    setDraft(c.name);
    setError(null);
    setSaved(false);
    setEditing(true);
  };

  const stop = () => {
    backToButton.current = true;
    setEditing(false);
    setError(null);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const problem = connectorNameError(draft);
    if (problem) {
      setError(problem);
      return;
    }
    const name = draft.trim();
    if (name === c.name) {
      stop();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { connector: next } = await api<{ connector: Connector }>(
        connectorPath(project.id, c.id),
        json("PATCH", { name }),
      );
      showConnectorName(project.id, next);
      stop();
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
      // Someone may have changed who uses it: ask again for canChange and reason.
      if (e instanceof ApiError && e.code === "shared_connector")
        void queryClient.invalidateQueries({
          queryKey: settingsQuery(project.id, c.id).queryKey,
        });
    } finally {
      setBusy(false);
    }
  };

  if (editing)
    return (
      <form noValidate onSubmit={save} className="flex flex-col gap-1.5">
        <div className="flex flex-col gap-2 md:flex-row md:items-center">
          <Input
            id={id}
            aria-label="Name"
            value={draft}
            autoFocus
            autoComplete="off"
            disabled={busy}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(e) => {
              setDraft(e.target.value);
              setError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !busy) {
                e.preventDefault();
                stop();
              }
            }}
            className={cn(fieldText, "md:max-w-sm")}
          />
          <div className="flex shrink-0 gap-2">
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              className="h-9 flex-1 md:h-auto md:flex-none"
            >
              Save
            </Button>
            <Button
              type="button"
              variant="default"
              disabled={busy}
              className="h-9 flex-1 md:h-auto md:flex-none"
              onClick={stop}
            >
              Cancel
            </Button>
          </div>
        </div>
        {error && (
          <p id={`${id}-error`} className="leading-snug text-destructive">
            {error}
          </p>
        )}
      </form>
    );

  return (
    <>
      <div className="flex min-w-0 items-start justify-between gap-3">
        <span className="min-w-0 break-words">{c.name}</span>
        {canEdit && (
          <Button
            ref={renameButton}
            type="button"
            variant="default"
            size="tiny"
            icon={<Pencil />}
            disabled={!canRename}
            aria-describedby={settings && !canRename && settings.reason ? `${id}-why` : undefined}
            className="shrink-0"
            onClick={start}
          >
            Rename
          </Button>
        )}
      </div>
      {saved && (
        <p
          role="status"
          className="flex items-center gap-1.5 text-foreground-light animate-in fade-in-0"
        >
          <Check size={14} className="shrink-0 text-brand-600" /> Saved
        </p>
      )}
      {canEdit && settings && !canRename && settings.reason && (
        <p id={`${id}-why`} className="leading-snug text-foreground-lighter">
          {settings.reason}
        </p>
      )}
    </>
  );
}

/**
 * A renamed connector's new name, everywhere at once: this project's list,
 * the projects list (the switcher and project cards), and the connector's
 * settings answer. Then all of them are asked again, since a shared connector
 * shows in other projects too.
 */
function showConnectorName(projectId: string, next: Connector) {
  queryClient.setQueryData(connectorsQuery(projectId).queryKey, (old) =>
    old
      ? { connectors: old.connectors.map((x) => (x.id === next.id ? { ...x, ...next } : x)) }
      : old,
  );
  queryClient.setQueryData(projectsQuery.queryKey, (old) =>
    old
      ? {
          projects: old.projects.map((p) =>
            p.connectors?.some((x) => x.id === next.id)
              ? {
                  ...p,
                  connectors: p.connectors.map((x) =>
                    x.id === next.id ? { ...x, name: next.name } : x,
                  ),
                }
              : p,
          ),
        }
      : old,
  );
  queryClient.setQueryData(settingsQuery(projectId, next.id).queryKey, (old) =>
    old ? { ...old, connector: { ...old.connector, name: next.name } } : old,
  );
  void queryClient.invalidateQueries({ queryKey: ["connectors"] });
  void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
  void queryClient.invalidateQueries({ queryKey: ["connector-settings"] });
}

function UsedBy({
  project,
  usedBy,
}: {
  project: Project;
  usedBy: ConnectorSettings["usedBy"] | undefined;
}) {
  if (!usedBy) return <Skeleton className="h-4 w-40" />;
  const others = usedBy.projects.filter((p) => p.id !== project.id);
  if (!others.length && !usedBy.others) return <span>Only {project.name}</span>;
  return (
    <>
      <ul className="flex flex-col gap-1">
        {usedBy.projects.map((p) => (
          <li key={p.id} className="flex min-w-0 items-center gap-2">
            <span className="truncate">{p.name}</span>
            {p.id === project.id && (
              <span className="shrink-0 text-xs text-foreground-lighter">this project</span>
            )}
            {p.primary && (
              <Badge variant="success" className="shrink-0">
                Primary
              </Badge>
            )}
          </li>
        ))}
        {usedBy.others > 0 && (
          <li className="text-foreground-light">
            {usedBy.others} other {usedBy.others === 1 ? "project" : "projects"} you can't see
          </li>
        )}
      </ul>
      <p className="leading-snug text-foreground-lighter">
        Its settings and data are shared: a change here applies to every project above.
      </p>
    </>
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function SettingsSection({
  project,
  connector,
  canEdit,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
}) {
  const settings = useQuery(settingsQuery(project.id, connector.id));
  // Only the settings people can change show. Show a skeleton while pending
  // for connector types known to carry editable settings so HistorySection below doesn't jump.
  if (settings.isPending) {
    if (connector.type === "umami" || connector.type === "ga4")
      return (
        <section aria-busy>
          <SectionTitle>Settings</SectionTitle>
          <Skeleton className="h-36 w-full rounded-lg" />
        </section>
      );
    return null;
  }
  const notes = settings.isError ? [] : (settings.data.notes ?? []);
  const editable = !settings.isError && settings.data.settings.some((s) => s.editable);
  if (!settings.isError && !editable && !notes.length) return null;
  return (
    <section aria-labelledby="connector-settings-title">
      <SectionTitle>
        <span id="connector-settings-title">Settings</span>
      </SectionTitle>
      {notes.length > 0 && (
        <div className="mb-3 flex flex-col gap-2">
          {notes.map((note) => (
            <Note key={note} kind="warning">
              {note}
            </Note>
          ))}
        </div>
      )}
      {!settings.isError && !editable ? null : settings.isError ? (
        <Card>
          <div className="flex flex-col items-start gap-3 p-4">
            <FormError title="Could not load the settings" message={settings.error.message} />
            <Button
              type="button"
              variant="default"
              icon={<RefreshCw />}
              onClick={() => void settings.refetch()}
            >
              Try again
            </Button>
          </div>
        </Card>
      ) : (
        <SettingsForm
          project={project}
          connectorId={connector.id}
          answer={settings.data}
          canEdit={canEdit}
        />
      )}
    </section>
  );
}

function SettingsForm({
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
  const [draft, setDraft] = useState(() => draftOf(answer.settings));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  // New values from the API (after Save, or changed elsewhere): the form starts
  // from them. A refetch with the same values keeps what is being typed.
  const values = JSON.stringify(answer.settings.map((s) => s.value));
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the values change.
  useEffect(() => {
    setDraft(draftOf(answer.settings));
    setErrors({});
  }, [values]);
  const canChange = canEdit && answer.canChange;
  const editable = answer.settings.filter((s) => s.editable);
  // Any edit, valid or not, turns Save on: Save then says what is wrong.
  const dirty = settingsEdited(answer.settings, draft);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!canChange || busy) return;
    const found = settingChanges(answer.settings, draft);
    setErrors(found.errors);
    setSaved(false);
    if (Object.keys(found.errors).length || !Object.keys(found.changes).length) return;
    setBusy(true);
    setFailed(null);
    try {
      const next = await api<ConnectorSettings>(
        settingsPath(project.id, connectorId),
        json("PATCH", found.changes),
      );
      queryClient.setQueryData(settingsQuery(project.id, connectorId).queryKey, next);
      setSaved(true);
    } catch (error) {
      const message = (error as Error).message;
      const field =
        error instanceof ApiError && error.status === 400
          ? fieldOfError(message, Object.keys(found.changes))
          : null;
      if (field) setErrors({ [field]: message });
      else setFailed(message);
      // Someone may have changed who uses it: ask again for canChange and reason.
      if (error instanceof ApiError && error.code === "shared_connector")
        void queryClient.invalidateQueries({
          queryKey: settingsQuery(project.id, connectorId).queryKey,
        });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form noValidate onSubmit={save}>
      <Card>
        {canEdit && !answer.canChange && answer.reason && (
          <CardContent>
            <Alert variant="warning">
              <AlertTitle>You can't change these settings</AlertTitle>
              <AlertDescription>{answer.reason}</AlertDescription>
            </Alert>
          </CardContent>
        )}
        {failed && (
          <CardContent>
            <FormError title="Could not save the settings" message={failed} />
          </CardContent>
        )}
        {editable.map((s) => (
          <NumberSetting
            key={s.key}
            setting={s}
            value={draft[s.key] ?? ""}
            error={errors[s.key]}
            disabled={!canChange || busy}
            readOnly={!canChange}
            onChange={(v) => {
              setDraft((d) => ({ ...d, [s.key]: v }));
              setErrors((e) => {
                const { [s.key]: _, ...rest } = e;
                return rest;
              });
              setSaved(false);
            }}
            onBlur={() => {
              const error = settingError(s, draft);
              setErrors((e) => {
                const { [s.key]: _, ...rest } = e;
                return error ? { ...rest, [s.key]: error } : rest;
              });
            }}
          />
        ))}
        {canChange && editable.length > 0 ? (
          <CardFooter className="flex-col-reverse items-stretch gap-3 border-t md:flex-row md:items-center md:justify-end">
            {saved && (
              <p
                role="status"
                className="flex items-center gap-1.5 text-sm text-foreground-light md:mr-auto"
              >
                <Check size={14} className="shrink-0 text-brand-600" /> Saved. The next sync uses
                the new settings.
              </p>
            )}
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={!dirty}
              className="h-10 md:h-auto"
            >
              Save
            </Button>
          </CardFooter>
        ) : !canEdit && editable.length > 0 ? (
          <CardFooter className="border-t text-sm text-foreground-lighter">
            Only admins and managers can change settings.
          </CardFooter>
        ) : null}
      </Card>
    </form>
  );
}

function NumberSetting({
  setting: s,
  value,
  error,
  disabled,
  readOnly,
  onChange,
  onBlur,
}: {
  setting: ConnectorSetting;
  value: string;
  error?: string;
  disabled: boolean;
  readOnly: boolean;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const id = useId();
  const fmt = (n: unknown) => (typeof n === "number" ? n.toLocaleString(LOCALE) : "none");
  const range = s.max === undefined ? "" : ` From ${fmt(s.min ?? 0)} to ${fmt(s.max)}.`;
  return (
    <CardContent className="grid gap-2 text-sm md:grid-cols-12 md:gap-6">
      <div className="md:col-span-4 md:pt-1.5">
        <label htmlFor={id} className="text-foreground-light">
          {s.label}
        </label>
      </div>
      <div className="flex min-w-0 flex-col gap-2 md:col-span-8">
        <div className="flex items-center gap-2">
          <Input
            id={id}
            inputMode="numeric"
            autoComplete="off"
            value={readOnly ? Number(value || 0).toLocaleString(LOCALE) : value}
            disabled={disabled}
            readOnly={readOnly}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-message`}
            onChange={(e) => onChange(e.target.value)}
            onBlur={onBlur}
            className={cn(fieldText, "tabular w-36 shrink-0")}
          />
          {s.unit && <span className="text-foreground-lighter">{s.unit}</span>}
        </div>
        <div id={`${id}-message`} className="flex flex-col gap-1">
          {error && <p className="text-destructive">{error}</p>}
          <p className="text-foreground-lighter leading-normal">
            {s.help} Default {fmt(s.default)}.{range}
          </p>
        </div>
      </div>
    </CardContent>
  );
}

// ---------------------------------------------------------------------------
// History copy (Umami only)
// ---------------------------------------------------------------------------

function HistorySection({
  project,
  connector,
  canEdit,
}: {
  project: Project;
  connector: Connector;
  canEdit: boolean;
}) {
  const history = useHistoryCopy(project.id, connector);
  // Services whose regular sync copies their history have nothing to start
  // here: no section.
  if (history.isPending || (history.isSuccess && !history.data.available)) return null;
  return (
    <section aria-labelledby="history-copy-title">
      <SectionTitle>
        <span id="history-copy-title">History copy</span>
      </SectionTitle>
      {history.isError ? (
        <Card>
          <div className="flex flex-col items-start gap-3 p-4">
            <FormError title="Could not load the history copy" message={history.error.message} />
            <Button
              type="button"
              variant="default"
              icon={<RefreshCw />}
              onClick={() => void history.refetch()}
            >
              Try again
            </Button>
          </div>
        </Card>
      ) : (
        <HistoryCard
          project={project}
          connector={connector}
          answer={history.data}
          canEdit={canEdit}
        />
      )}
    </section>
  );
}
