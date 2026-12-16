// Lazily loaded phone bottom drawer (vaul) for PhoneNav so desktop users never
// download or mount the drawer library.

import { Link } from "@tanstack/react-router";
import { Check, ChevronRight, LayoutGrid, Plus, UserRound } from "lucide-react";
import type { ReactNode } from "react";
import type { Project } from "../../lib/api.ts";
import { useCanCreateProject } from "../../lib/me.ts";
import { connectorSection, projectSections, projectTypeLabel, SETTINGS } from "../../lib/nav.ts";
import { useProjects } from "../../lib/projects.ts";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "../../ui/supabase/src/components/shadcn/ui/drawer.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { ConnectorIcon } from "../brand-icons.tsx";
import {
  ProjectAvatar,
  sectionLink,
  ThemeButton,
  useSidebarConnectors,
  useSwitchProject,
} from "./common.tsx";

const ICON = { size: 20, strokeWidth: 1.5 } as const;
const row = cn(
  "flex min-h-11 w-full items-center gap-3 rounded-md px-3 text-left text-sm text-foreground-light",
  "transition-colors duration-150 active:bg-surface-200",
  "data-[active=true]:bg-selection data-[active=true]:text-foreground",
);

export function PhoneMoreDrawer({
  project,
  section,
  open,
  onOpenChange,
}: {
  project: Project;
  section: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const projects = useProjects();
  const switchProject = useSwitchProject(section);
  const canCreate = useCanCreateProject();
  const close = () => onOpenChange(false);
  const rest = [...projectSections(project.type).filter((s) => !s.tab), SETTINGS];
  const connectors = useSidebarConnectors(project);

  return (
    <Drawer open={open} onOpenChange={onOpenChange} autoFocus>
      <DrawerContent className="pb-(--safe-bottom)">
        <DrawerHeader className="sr-only">
          <DrawerTitle>More</DrawerTitle>
          <DrawerDescription>
            Sources, project settings, projects, your account and the theme.
          </DrawerDescription>
        </DrawerHeader>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-3 pt-3 pb-4">
          {connectors.length > 0 && (
            <Group label="Sources">
              {connectors.map((c) => (
                <Link
                  key={c.id}
                  to="/p/$slug/connectors/$connectorId"
                  params={{ slug: project.slug, connectorId: c.id }}
                  onClick={close}
                  data-active={section === connectorSection(c.id)}
                  className={row}
                >
                  <ConnectorIcon type={c.type} size={20} className="shrink-0" />
                  <span className="truncate">{c.name}</span>
                </Link>
              ))}
            </Group>
          )}

          <Group label={project.name}>
            {rest.map((s) => (
              <Link
                key={s.key}
                {...sectionLink(project.slug, s.key)}
                onClick={close}
                data-active={section === s.key}
                className={row}
              >
                <s.icon {...ICON} className="shrink-0" />
                <span className="truncate">{s.label}</span>
              </Link>
            ))}
          </Group>

          <Group label="Projects">
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                data-active={p.id === project.id}
                className={row}
                onClick={() => {
                  close();
                  if (p.id !== project.id) switchProject(p);
                }}
              >
                <ProjectAvatar name={p.name} />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="shrink-0 text-xs text-foreground-lighter">
                  {projectTypeLabel(p.type)}
                </span>
                {p.id === project.id && <Check size={16} className="shrink-0 text-brand-600" />}
              </button>
            ))}
            {canCreate && (
              <Link to="/new" search={{ from: project.slug }} onClick={close} className={row}>
                <Plus {...ICON} className="shrink-0" />
                <span>New project</span>
              </Link>
            )}
            <Link to="/p" onClick={close} data-active={section === "projects"} className={row}>
              <LayoutGrid {...ICON} className="shrink-0" />
              <span>All projects</span>
            </Link>
          </Group>

          <div className="mt-2 flex items-center gap-1 border-t border-default pt-3">
            <Link
              to="/account"
              onClick={close}
              data-active={section === "account"}
              className={cn(row, "min-w-0 flex-1")}
            >
              <UserRound {...ICON} className="shrink-0 text-foreground-light" />
              <span className="flex-1 text-foreground">Account</span>
              <ChevronRight size={16} className="shrink-0 text-foreground-muted" />
            </Link>
            <ThemeButton side="top" tooltip={false} className="size-11" iconClassName="size-5" />
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="mb-4 last:mb-0">
      <h2 className="truncate px-3 pb-1.5 text-xs font-medium text-foreground-lighter">{label}</h2>
      <div className="flex flex-col gap-0.5">{children}</div>
    </section>
  );
}

export default PhoneMoreDrawer;
