// /new/connector?project=SLUG&type=TYPE: step 2 after Create project,
// outside the shell like step 1. A website project picks a service first; a
// GitHub project goes straight to the GitHub form. The finish button goes to
// the project; "Skip for now" to its Connectors page, which says how to add
// one (the project's pages have nothing to show without one).

import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Check, Lock } from "lucide-react";
import type { ConnectorType } from "../../lib/api.ts";
import { meQuery } from "../../lib/me.ts";
import { homeSection } from "../../lib/nav.ts";
import { useProjects } from "../../lib/projects.ts";
import { Skeleton } from "../../ui/supabase/src/components/shadcn/ui/skeleton.tsx";
import { TooltipProvider } from "../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";
import { EmptyStatePresentational } from "../../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { useTitle } from "../auth/parts.tsx";
import { FlowTopBar } from "../new-project.tsx";
import { AddConnector } from "./add.tsx";

export function ConnectorSetup() {
  useTitle("Add a connector");
  const { project: slug, type } = useSearch({ from: "/new/connector" });
  const navigate = useNavigate();
  const project = useProjects().find((p) => p.slug === slug);
  const me = useQuery(meQuery).data;
  if (!project) return null;
  const canEdit = me ? me.isAdmin || project.role === "manager" : undefined;

  const toProject = () =>
    void navigate({
      to: "/p/$slug/$section",
      params: { slug: project.slug, section: homeSection(project.type) },
    });
  const toConnectors = () =>
    void navigate({ to: "/p/$slug/settings/connectors", params: { slug: project.slug } });
  const choose = (next: ConnectorType | undefined) =>
    void navigate({ to: "/new/connector", search: { project: project.slug, type: next } });

  // Outside the app shell (which owns the main TooltipProvider), and AddConnector
  // renders InfoTip in its forms and first-sync status.
  return (
    <TooltipProvider delayDuration={200}>
      <div className="min-h-svh bg-background">
        <FlowTopBar />
        <main
          className="mx-auto w-full max-w-2xl px-4 pt-6 md:pt-12"
          style={{ paddingBottom: "calc(var(--safe-bottom) + 24px)" }}
        >
          <p className="mb-3 flex items-center gap-1.5 text-sm text-foreground-lighter">
            <Check size={14} className="shrink-0 text-brand-600" aria-hidden />
            <span className="min-w-0 truncate">
              <span className="text-foreground-light">{project.name}</span> created · Step 2 of 2
            </span>
          </p>
          {canEdit === undefined ? (
            <Skeleton className="h-[420px] w-full rounded-lg" />
          ) : canEdit ? (
            <AddConnector
              key={type ?? "list"}
              project={project}
              type={type}
              onChoose={choose}
              leave={{ label: "Skip for now", go: toConnectors }}
              finish={{ label: `Go to ${project.name}`, go: toProject }}
            />
          ) : (
            <EmptyStatePresentational
              icon={Lock}
              title="Only admins and managers can add connectors."
              description="Ask a manager of this project to add one."
            />
          )}
        </main>
      </div>
    </TooltipProvider>
  );
}
