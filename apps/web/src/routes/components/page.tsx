// /components: the list of shared dashboard components, each linking to its
// own page (/components/SLUG, detail.tsx) with every state in sample data.
// Admins only (the routes in router.tsx show Not found to everyone else). Not
// in the sidebar. Like the account page, it keeps the shell of the project
// last open, or a plain top bar with none. No API calls beyond the shell's
// own: the numbers are fixed in sample-data.ts.
//
// To add a component: add it to COMPONENTS in registry.ts, write its examples
// (Example in showcase.tsx), and map its slug in detail.tsx.

import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { Shell, SimpleShell } from "../../components/shell/AppShell.tsx";
import { screenTitle } from "../../lib/auth.ts";
import { useLastProject } from "../../lib/projects.ts";
import { PageContainer } from "../../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { COMPONENTS } from "./registry.ts";

/** The frame of every components page: the shell, the page width, the tab title. */
export function ComponentsFrame({ title, children }: { title: string; children: ReactNode }) {
  const project = useLastProject();
  useEffect(() => {
    document.title = screenTitle(title);
  }, [title]);
  const page = (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      {children}
    </PageContainer>
  );
  return project ? (
    <Shell project={project} section="components">
      {page}
    </Shell>
  ) : (
    <SimpleShell>{page}</SimpleShell>
  );
}

export function ComponentsRoute() {
  return (
    <ComponentsFrame title="Components">
      <header className="mb-8 md:mb-10">
        <h1 className="text-2xl tracking-tight text-foreground">Components</h1>
        <p className="mt-1 text-sm text-foreground-light">
          Dashboard parts with sample data. Admins only.
        </p>
      </header>
      <ul className="divide-y overflow-hidden rounded-lg border bg-surface-100">
        {COMPONENTS.map((c) => (
          <li key={c.slug}>
            <Link
              to="/components/$component"
              params={{ component: c.slug }}
              className="flex items-center gap-4 px-4 py-4 transition-colors hover:bg-surface-200 focus-visible:bg-surface-200 focus-visible:outline-none"
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">{c.name}</div>
                <p className="mt-0.5 text-sm text-foreground-light">{c.description}</p>
              </div>
              <span className="shrink-0 text-xs text-foreground-lighter">
                {c.examples} {c.examples === 1 ? "example" : "examples"}
              </span>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-foreground-lighter" />
            </Link>
          </li>
        ))}
      </ul>
    </ComponentsFrame>
  );
}
