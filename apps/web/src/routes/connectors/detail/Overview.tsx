// The Overview card: the connector's name, its status row (a link to the sync history), who uses it, and its actions.

import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronRight, KeyRound, Star, Trash2 } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";
import { InfoTip } from "../../../components/report/InfoTip.tsx";
import { api, type Connector, type Project } from "../../../lib/api.ts";
import {
  bigQueryLine,
  type ConnectorSettings,
  settingsQuery,
} from "../../../lib/connector-detail.ts";
import {
  connectorStatus,
  connectorsPath,
  isAnalytics,
  json,
  SERVICES,
  serviceName,
  tokenWarning,
  usesKey,
} from "../../../lib/connectors.ts";
import { projectsQuery } from "../../../lib/projects.ts";
import { queryClient } from "../../../lib/query.ts";
import { syncSchedule } from "../../../lib/sync-schedule.ts";
import { Button } from "../../../ui/supabase/src/components/Button/Button.tsx";
import { Badge } from "../../../ui/supabase/src/components/shadcn/ui/badge.tsx";
import { Card } from "../../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { cn } from "../../../ui/supabase/src/lib/utils/cn.ts";
import { FormError } from "../../auth/parts.tsx";
import { BetaBadge, LogoBox } from "../parts.tsx";
import { DOT, FirstSyncBar } from "../progress.tsx";
import { NameField } from "./NameField.tsx";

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

export function Overview({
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
