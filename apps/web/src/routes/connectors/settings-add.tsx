// /p/SLUG/settings/connectors/new?type=TYPE: Settings → Connectors →
// Add connector. The same steps as after Create project; Cancel and the
// finish button go back to the connector list.

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Lock } from "lucide-react";
import { useEffect } from "react";
import { APP_NAME } from "../../components/shell/brand.tsx";
import type { ConnectorType } from "../../lib/api.ts";
import { meQuery } from "../../lib/me.ts";
import { useProjects } from "../../lib/projects.ts";
import { Card, CardContent } from "../../ui/supabase/src/components/shadcn/ui/card.tsx";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { SettingsPage } from "../settings-nav.tsx";
import { AddConnector } from "./add.tsx";

export function SettingsAddConnector() {
  const { slug } = useParams({ strict: false });
  const { type } = useSearch({ from: "/p/$slug/settings/connectors/new" });
  const navigate = useNavigate();
  const project = useProjects().find((p) => p.slug === slug);
  const me = useQuery(meQuery).data;

  useEffect(() => {
    if (project) document.title = `Add a connector · ${project.name} · ${APP_NAME}`;
  }, [project]);

  if (!project) return null;
  const canEdit = me ? me.isAdmin || project.role === "manager" : undefined;
  const toList = () =>
    void navigate({ to: "/p/$slug/settings/connectors", params: { slug: project.slug } });

  return (
    <SettingsPage slug={project.slug} tab="connectors">
      <Link
        to="/p/$slug/settings/connectors"
        params={{ slug: project.slug }}
        className="mb-4 inline-flex items-center gap-1.5 rounded-sm text-sm text-foreground-light hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted"
      >
        <ArrowLeft size={14} aria-hidden /> Connectors
      </Link>
      {canEdit === undefined ? (
        <Skeleton className="h-[420px] w-full rounded-lg" />
      ) : canEdit ? (
        <AddConnector
          key={type ?? "list"}
          project={project}
          type={type}
          onChoose={(next: ConnectorType | undefined) =>
            void navigate({
              to: "/p/$slug/settings/connectors/new",
              params: { slug: project.slug },
              search: { type: next },
            })
          }
          leave={{ label: "Cancel", go: toList }}
          finish={{ label: "Back to connectors", go: toList }}
        />
      ) : (
        <Card>
          <CardContent>
            <EmptyStatePresentational
              icon={Lock}
              title="Only admins and managers can add connectors."
              description="Ask a manager of this project to add one."
            />
          </CardContent>
        </Card>
      )}
    </SettingsPage>
  );
}
