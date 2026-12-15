// The desktop sidebar (md and up), after Supabase Studio's
// (apps/studio/components/interfaces/Sidebar.tsx): an icon rail that expands
// to show labels. A button beside the name keeps it open; unpinned (the
// default), it expands while the pointer is over it.

import { Link } from "@tanstack/react-router";
import {
  ChevronsUpDown,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  UserRound,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Project } from "../../lib/api.ts";
import { useCanCreateProject } from "../../lib/me.ts";
import {
  connectorSection,
  homeSection,
  projectSections,
  projectTypeLabel,
  SETTINGS,
} from "../../lib/nav.ts";
import { useProjects } from "../../lib/projects.ts";
import type { SidebarBehaviour } from "../../lib/sidebar-behaviour.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import { Separator } from "../../ui/supabase/src/components/shadcn/ui/separator.tsx";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../../ui/supabase/src/components/shadcn/ui/sidebar.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";
import { ConnectorIcon } from "../brand-icons.tsx";
import { APP_NAME, BrandMark, Wordmark } from "./brand.tsx";
import {
  ProjectAvatar,
  sectionLink,
  ThemeButton,
  useSidebarConnectors,
  useSwitchProject,
} from "./common.tsx";

const ICON = { size: 20, strokeWidth: 1.5 } as const;

interface Props {
  project: Project;
  section: string;
  behaviour: SidebarBehaviour;
  setBehaviour: (next: SidebarBehaviour) => void;
  /** The pointer is over the sidebar (expand on hover). */
  onHover: (over: boolean) => void;
  /** A menu from the sidebar is open: keep it expanded until it closes. */
  onMenu: (open: boolean) => void;
  /** Keyboard focus is inside the sidebar (not a mouse click). */
  onFocus: (inside: boolean) => void;
}

export function DesktopSidebar({
  project,
  section,
  behaviour,
  setBehaviour,
  onHover,
  onMenu,
  onFocus,
}: Props) {
  const separator = <Separator className="mx-auto w-[calc(100%-1rem)]" />;
  const connectors = useSidebarConnectors(project);
  return (
    <Sidebar
      collapsible="icon"
      variant="sidebar"
      overflowing={behaviour === "expandable"}
      className="z-50"
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      onFocus={(e) => onFocus(e.target.matches(":focus-visible"))}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onFocus(false);
      }}
    >
      <SidebarHeader className="gap-1">
        <SidebarMenu className="gap-1">
          <SidebarMenuItem className="flex items-center gap-1">
            <SidebarMenuButton asChild tooltip={APP_NAME} className="min-w-0 flex-1">
              <Link
                to="/p/$slug/$section"
                params={{ slug: project.slug, section: homeSection(project.type) }}
                className="text-foreground"
              >
                <BrandMark />
                <Wordmark />
              </Link>
            </SidebarMenuButton>
            <PinButton behaviour={behaviour} setBehaviour={setBehaviour} />
          </SidebarMenuItem>
          <SidebarMenuItem>
            <ProjectSwitcher project={project} section={section} onMenu={onMenu} />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      {separator}
      <SidebarContent className="relative overscroll-contain">
        <nav aria-label="Sections">
          <SidebarGroup className="gap-0.5">
            <SidebarMenu className="gap-0.5">
              {projectSections(project.type).map((s) => (
                <SidebarMenuItem key={s.key}>
                  <SidebarMenuButton asChild isActive={section === s.key} tooltip={s.label}>
                    <Link {...sectionLink(project.slug, s.key)}>
                      <s.icon {...ICON} />
                      <span>{s.label}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>
          {connectors.length > 0 && (
            <>
              {separator}
              <SidebarGroup className="gap-0.5">
                {/* The same word as the phone drawer. As a rail the label
                    keeps its height and only fades, so expanding on hover
                    never moves an icon up or down. */}
                <div
                  aria-hidden="true"
                  className={
                    "flex h-6 shrink-0 items-center px-2 font-medium text-[11px] text-foreground-lighter " +
                    "uppercase tracking-wider transition-opacity duration-100 " +
                    "group-data-[collapsible=icon]:opacity-0"
                  }
                >
                  <span className="truncate">Sources</span>
                </div>
                <SidebarMenu className="gap-0.5" aria-label="Sources">
                  {connectors.map((c) => (
                    <SidebarMenuItem key={c.id}>
                      <SidebarMenuButton
                        asChild
                        isActive={section === connectorSection(c.id)}
                        tooltip={c.name}
                      >
                        <Link
                          to="/p/$slug/connectors/$connectorId"
                          params={{ slug: project.slug, connectorId: c.id }}
                        >
                          <ConnectorIcon type={c.type} size={18} className="shrink-0" />
                          <span className="truncate">{c.name}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroup>
            </>
          )}
        </nav>
      </SidebarContent>
      {separator}
      <SidebarFooter className="gap-0.5">
        <SidebarMenu className="gap-0.5">
          <SidebarMenuItem>
            <SidebarMenuButton asChild isActive={section === SETTINGS.key} tooltip={SETTINGS.label}>
              <Link to="/p/$slug/settings" params={{ slug: project.slug }}>
                <SETTINGS.icon {...ICON} />
                <span>{SETTINGS.label}</span>
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
          <SidebarMenuItem
            // One row: the account, and the theme button on its right. As a
            // rail there is no room beside it, so the theme button is hidden
            // there (it comes back when the sidebar expands) and the account
            // stays at the very bottom.
            className="flex items-center gap-1"
          >
            <AccountButton active={section === "account"} />
            <ThemeButton onMenu={onMenu} className="group-data-[collapsible=icon]:hidden" />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

/** A tooltip shown only while the sidebar is a rail, for buttons that open a menu. */
function RailTip({ label, children }: { label: string; children: ReactNode }) {
  const { state } = useSidebar();
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" hidden={state !== "collapsed"}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function ProjectSwitcher({
  project,
  section,
  onMenu,
}: {
  project: Project;
  section: string;
  onMenu: (open: boolean) => void;
}) {
  const projects = useProjects();
  const switchProject = useSwitchProject(section);
  const canCreate = useCanCreateProject();
  return (
    <DropdownMenu onOpenChange={onMenu}>
      <RailTip label={project.name}>
        <DropdownMenuTrigger asChild>
          <SidebarMenuButton
            className="h-11 data-[state=open]:bg-sidebar-accent"
            aria-label={`Project: ${project.name}. Switch project`}
          >
            <ProjectAvatar name={project.name} />
            <span className="flex min-w-0 flex-1 flex-col leading-tight">
              <span className="truncate text-foreground">{project.name}</span>
              <span className="truncate text-xs text-foreground-lighter">
                {projectTypeLabel(project.type)}
              </span>
            </span>
            <ChevronsUpDown className="ml-auto size-4! text-foreground-lighter" />
          </SidebarMenuButton>
        </DropdownMenuTrigger>
      </RailTip>
      <DropdownMenuContent side="bottom" align="start" className="w-64">
        <DropdownMenuLabel>Projects</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup
          value={project.id}
          onValueChange={(id) => {
            const target = projects.find((p) => p.id === id);
            if (target) switchProject(target);
          }}
        >
          {projects.map((p) => (
            <DropdownMenuRadioItem key={p.id} value={p.id} className="gap-2">
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <span className="shrink-0 text-xs text-foreground-lighter">
                {projectTypeLabel(p.type)}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {canCreate && (
          <DropdownMenuItem asChild className="gap-2">
            <Link to="/new" search={{ from: project.slug }}>
              <Plus size={16} strokeWidth={1.5} />
              New project
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem asChild className="gap-2">
          <Link to="/p">
            <LayoutGrid size={16} strokeWidth={1.5} />
            All projects
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The account page: the icon and "Account", like the other rows. */
function AccountButton({ active }: { active: boolean }) {
  return (
    <SidebarMenuButton
      asChild
      isActive={active}
      tooltip="Account"
      className="min-w-0 flex-1 group-data-[collapsible=icon]:flex-none"
    >
      <Link to="/account">
        <UserRound {...ICON} />
        <span>Account</span>
      </Link>
    </SidebarMenuButton>
  );
}

/**
 * Beside the name: keeps the sidebar open, or lets it go back to the rail that
 * expands on hover. Hidden while the sidebar is a rail (there is no room, and
 * hovering opens it anyway).
 */
function PinButton({
  behaviour,
  setBehaviour,
}: {
  behaviour: SidebarBehaviour;
  setBehaviour: (next: SidebarBehaviour) => void;
}) {
  const pinned = behaviour === "open";
  const label = pinned ? "Collapse sidebar" : "Keep sidebar open";
  const Icon = pinned ? PanelLeftClose : PanelLeftOpen;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={pinned}
          onClick={() => setBehaviour(pinned ? "expandable" : "open")}
          className={
            "flex size-8 shrink-0 items-center justify-center rounded-md text-foreground-lighter " +
            "transition-colors hover:bg-sidebar-accent hover:text-foreground " +
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring " +
            "group-data-[collapsible=icon]:hidden"
          }
        >
          <Icon size={16} strokeWidth={1.5} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}
