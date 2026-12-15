// The app's frame: the sidebar on desktop, the top and bottom bars on phones,
// and the screen in between. The routes (router.tsx) load the projects and
// check the address before this shows. Project screens use ProjectShell; the
// account page uses Shell with the project last open (or SimpleShell when the
// person has no project).

import { Navigate, Outlet, useLocation, useParams } from "@tanstack/react-router";
import { type ReactNode, useEffect, useState } from "react";
import { useLiveData } from "../../hooks/use-live-data.ts";
import type { Project } from "../../lib/api.ts";
import {
  connectorSection,
  GITHUB_SECTION_KEYS,
  homeSection,
  SITE_SECTION_KEYS,
} from "../../lib/nav.ts";
import { rememberProject, useProjects } from "../../lib/projects.ts";
import { useSidebarBehaviour } from "../../lib/sidebar-behaviour.ts";
import { SidebarProvider } from "../../ui/supabase/src/components/shadcn/ui/sidebar.tsx";
import { TooltipProvider } from "../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { BrandMark, Wordmark } from "./brand.tsx";
import { ThemeButton } from "./common.tsx";
import { DesktopSidebar } from "./DesktopSidebar.tsx";
import { HALO, NewVersionLine, newVersionOut } from "./NewVersion.tsx";
import { PhoneNav } from "./PhoneNav.tsx";

/** Fixed project sub-paths that have their own routes instead of `$section`. */
const FIXED_SECTIONS = new RegExp(
  `^/p/[^/]+/(settings|groups|page-report|${[...SITE_SECTION_KEYS, ...GITHUB_SECTION_KEYS].join("|")})(/|$)`,
);

/** The route component for /p/SLUG/…: the shell around that project's screens. */
export function ProjectShell() {
  const params = useParams({ strict: false });
  const { slug } = params;
  // Settings, Page groups, Page report, website sections, GitHub sections and
  // connector pages have their own routes (no $section), so read them from the
  // address. Settings first: its connector pages have a connectorId too.
  const fixed = useLocation({
    select: (l) => FIXED_SECTIONS.exec(l.pathname)?.[1],
  });
  const project = useProjects().find((p) => p.slug === slug);
  const section =
    params.section ??
    fixed ??
    (params.connectorId
      ? connectorSection(params.connectorId)
      : project
        ? homeSection(project.type)
        : "overview");

  useEffect(() => {
    if (project) rememberProject(project.id);
  }, [project]);

  // The project went away (a refresh of the list no longer has it): start again
  // from the first project, or /new when there is none.
  if (!project) return <Navigate to="/" replace />;
  return (
    <Shell project={project} section={section} live>
      <Outlet />
    </Shell>
  );
}

/**
 * The frame for one project. `section` is the active sidebar entry: a section
 * key, "settings", or "account" (the account page). `live`: the project's
 * own pages, which refetch when its data changes (hooks/use-live-data.ts);
 * the other screens in this frame only watch for a new version.
 */
export function Shell({
  project,
  section,
  live = false,
  children,
}: {
  project: Project;
  section: string;
  live?: boolean;
  children: ReactNode;
}) {
  const [behaviour, setBehaviour] = useSidebarBehaviour();
  const [hover, setHover] = useState(false);
  const [menu, setMenu] = useState(false);
  // Keyboard focus inside the sidebar opens it too, so the pin button and
  // labels are reachable without a mouse.
  const [focus, setFocus] = useState(false);
  const open = behaviour === "open" || (behaviour === "expandable" && (hover || menu || focus));
  // New data without a reload, and the New version line (NewVersion.tsx).
  const newVersion = newVersionOut(useLiveData(live ? project : null));

  return (
    <SidebarProvider open={open} onOpenChange={() => {}} className="h-svh min-h-0 overflow-hidden">
      <DesktopSidebar
        project={project}
        section={section}
        behaviour={behaviour}
        setBehaviour={(next) => {
          setBehaviour(next);
          setHover(false);
        }}
        onHover={setHover}
        onMenu={setMenu}
        onFocus={setFocus}
      />
      <main
        className={
          // The one scroll area (`relative` keeps `sr-only` and other absolute
          // descendants clipped inside `<main>` so they never stretch `<html>`).
          // On phones it runs under the fixed bars; bottom padding lives on the
          // inner wrapper so `position: sticky; bottom: var(--shell-bottom)`
          // measures identically across Chrome, Safari and Firefox.
          "relative min-w-0 flex-1 overflow-y-auto overscroll-none bg-background " +
          "pt-[calc(var(--safe-top)+3rem)] " +
          "[--shell-bottom:calc(var(--safe-bottom)+3.5rem)] [--shell-safe-bottom:0px] " +
          "md:pt-0 md:[--shell-bottom:0px]"
        }
      >
        <div className="pb-[calc(var(--safe-bottom)+3.5rem)] md:pb-0">{children}</div>
      </main>
      <PhoneNav project={project} section={section} newVersion={newVersion} />
      <NewVersionLine
        show={newVersion}
        className={cn("fixed top-3 right-4 z-40 hidden md:block", HALO)}
      />
    </SidebarProvider>
  );
}

/** For a person with no project yet: a top bar (mark, name, theme) and the screen. */
export function SimpleShell({ children }: { children: ReactNode }) {
  const newVersion = newVersionOut(useLiveData(null));
  // The sidebar has its own tooltip provider (Shell); this bar needs one too.
  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex h-svh min-h-0 flex-col overflow-hidden bg-background">
        <header className="shrink-0 border-b bg-dash-sidebar pt-(--safe-top)">
          <div
            className="flex h-12 items-center gap-2"
            style={{
              paddingLeft: "max(16px, var(--safe-left))",
              paddingRight: "max(12px, var(--safe-right))",
            }}
          >
            <BrandMark />
            <Wordmark className="flex-1 text-sm" />
            <NewVersionLine show={newVersion} />
            <ThemeButton side="bottom" className="size-10 md:size-8" />
          </div>
        </header>
        <main className="relative min-h-0 flex-1 overflow-y-auto overscroll-none pb-(--safe-bottom)">
          {children}
        </main>
      </div>
    </TooltipProvider>
  );
}
