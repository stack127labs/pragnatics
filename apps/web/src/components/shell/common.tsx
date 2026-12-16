// Small parts the desktop sidebar and the phone bars share.

import { useQuery } from "@tanstack/react-query";
import { type LinkProps, useNavigate } from "@tanstack/react-router";
import { Monitor, Moon, Sun } from "lucide-react";
import { useCallback, useMemo } from "react";
import type { Me, Project, ProjectConnector } from "../../lib/api.ts";
import { connectorsQuery, sidebarConnectors } from "../../lib/connectors.ts";
import { findSection, GROUPS, homeSection, PAGE_REPORT } from "../../lib/nav.ts";
import { type ThemeChoice, useTheme } from "../../lib/theme.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../ui/supabase/src/components/shadcn/ui/tooltip.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

/** The project's first letter in a small square, like Supabase's org and project marks. */
export function ProjectAvatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-[5px] border border-strong bg-surface-300 text-[11px] font-medium uppercase text-foreground",
        className,
      )}
    >
      {name.trim().charAt(0) || "?"}
    </span>
  );
}

export const THEME_OPTIONS: { value: ThemeChoice; label: string; icon: typeof Sun }[] = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
];

/** Up to two letters for a person: from their name, else from their email. */
export function initials(name: string | undefined, email: string) {
  return (
    (name?.trim() || email)
      .split(/[\s@._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join("") || "?"
  );
}

/** The signed-in person's name, or their email when the account has none. */
export const displayName = (me: Pick<Me, "name" | "email">) => me.name?.trim() || me.email;

/** A person's initials in a circle (the project mark is a square). */
export function PersonAvatar({
  name,
  email,
  className,
}: {
  name?: string;
  email: string;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full border border-strong bg-surface-300 text-[9px] font-medium text-foreground",
        className,
      )}
    >
      {initials(name, email)}
    </span>
  );
}

/**
 * A small icon button showing the current theme (sun, moon or screen); it
 * opens the light, dark and system menu. Used beside the account in the
 * sidebar and the phone drawer.
 */
export function ThemeButton({
  onMenu,
  side = "right",
  tooltip = true,
  className,
  iconClassName,
}: {
  /** Off in the phone drawer (touch has no hover, and it would take the first Escape). */
  tooltip?: boolean;
  /** The menu opened or closed (the sidebar stays expanded while it is open). */
  onMenu?: (open: boolean) => void;
  side?: "right" | "top" | "bottom";
  className?: string;
  iconClassName?: string;
}) {
  const { choice, setChoice } = useTheme();
  const current = THEME_OPTIONS.find((o) => o.value === choice) ?? THEME_OPTIONS[0];
  const label = `Theme: ${current.label}`;
  return (
    <DropdownMenu onOpenChange={onMenu}>
      <Tooltip open={tooltip ? undefined : false}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`${label}. Change theme`}
              className={cn(
                "flex size-8 shrink-0 items-center justify-center rounded-md text-foreground-lighter",
                "transition-colors hover:bg-sidebar-accent hover:text-foreground",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
                "data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground",
                className,
              )}
            >
              <current.icon size={16} strokeWidth={1.5} className={iconClassName} />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side={side}>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent side={side} align="end" className="w-40">
        <DropdownMenuLabel>Theme</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={choice} onValueChange={(v) => setChoice(v as ThemeChoice)}>
          {THEME_OPTIONS.map((o) => (
            <DropdownMenuRadioItem key={o.value} value={o.value} className="gap-2 py-2 md:py-1.5">
              <o.icon size={14} strokeWidth={1.5} className="text-foreground-lighter" />
              {o.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Goes to another project, keeping the section when that project has it. */
export function useSwitchProject(section: string | undefined) {
  const navigate = useNavigate();
  return useCallback(
    (target: Project) => {
      const keep = findSection(target.type, section);
      navigate(sectionLink(target.slug, keep?.key ?? homeSection(target.type)));
    },
    [navigate, section],
  );
}

const EMPTY_CONNECTORS: ProjectConnector[] = [];

/**
 * The project's connectors for the sidebar, derived directly from the
 * already-loaded project list (zero extra `/connectors` request per page),
 * while also reacting immediately if `connectorsQuery` is already cached.
 */
export function useSidebarConnectors(project: Project): ProjectConnector[] {
  const cached = useQuery({ ...connectorsQuery(project.id), enabled: false }).data?.connectors;
  const source = cached ?? project.connectors;
  return useMemo(
    () => (source && source.length > 0 ? sidebarConnectors(source) : EMPTY_CONNECTORS),
    [source],
  );
}

/**
 * A section's link. Page groups and Page report have their own routes
 * (/p/SLUG/groups, /p/SLUG/page-report), so they are linked by those
 * routes, not as a $section.
 */
export function sectionLink(slug: string, key: string): LinkProps {
  if (key === GROUPS.key) return { to: "/p/$slug/groups", params: { slug } };
  if (key === PAGE_REPORT.key) return { to: "/p/$slug/page-report", params: { slug } };
  return { to: "/p/$slug/$section", params: { slug, section: key } };
}
