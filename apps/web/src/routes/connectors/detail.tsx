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
import { ArrowLeft, RefreshCw } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { APP_NAME } from "../../components/shell/brand.tsx";
import type { Project } from "../../lib/api.ts";
import { connectorsQuery, serviceName } from "../../lib/connectors.ts";
import { meQuery } from "../../lib/me.ts";
import { projectsQuery, useProjects } from "../../lib/projects.ts";
import { queryClient } from "../../lib/query.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import { Card, CardContent } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { FormError } from "../auth/parts.tsx";
import { SettingsPage } from "../settings-nav.tsx";
import { useSignInReturn } from "./ads-forms.tsx";
import { HistorySection } from "./detail/HistorySection.tsx";
import { Overview } from "./detail/Overview.tsx";
import { SettingsSection } from "./detail/SettingsSection.tsx";
import { ChangeKeyDialog, flashOnList, RemoveDialog } from "./list.tsx";

const loadTagSections = () => import("./tag.tsx");
const TagScriptSection = lazy(() =>
  loadTagSections().then((m) => ({ default: m.TagScriptSection })),
);
const TagSettingsSection = lazy(() =>
  loadTagSections().then((m) => ({ default: m.TagSettingsSection })),
);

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
