// Placeholder for each section until its screen is designed.

import { useParams } from "@tanstack/react-router";
import { useEffect } from "react";
import { APP_NAME } from "../components/shell/brand.tsx";
import { findSection } from "../lib/nav.ts";
import { useProjects } from "../lib/projects.ts";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../ui/supabase/ui-patterns/src/PageContainer/index.tsx";

export function SectionPlaceholder({ section: fixed }: { section?: string } = {}) {
  const { slug, section: param } = useParams({ strict: false });
  const section = fixed ?? param;
  const project = useProjects().find((p) => p.slug === slug);
  const found = project && findSection(project.type, section);

  useEffect(() => {
    if (project && found) document.title = `${found.label} · ${project.name} · ${APP_NAME}`;
  }, [project, found]);

  if (!project || !found) return null;
  return (
    <PageContainer
      key={found.key}
      size="large"
      className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <header className="mb-6 flex flex-col gap-1 md:mb-8">
        <h1 className="text-2xl tracking-tight text-foreground">{found.label}</h1>
        <p className="text-sm text-foreground-light">{project.name}</p>
      </header>
      <EmptyStatePresentational
        icon={found.icon}
        title="Coming soon"
        description={`The ${found.label} screen is being designed.`}
      />
    </PageContainer>
  );
}
