// The frame of the project settings screens: the title and a small tab row
// (General, Connectors, Members), after the tabs on Supabase Studio's settings pages. The
// row scrolls sideways on narrow phones if more tabs come.

import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";
import { PageContainer } from "../ui/supabase/ui-patterns/src/PageContainer/index.tsx";

const TABS = [
  { key: "general", label: "General", to: "/p/$slug/settings" },
  { key: "connectors", label: "Connectors", to: "/p/$slug/settings/connectors" },
  { key: "members", label: "Members", to: "/p/$slug/settings/members" },
] as const;

export type SettingsTab = (typeof TABS)[number]["key"];

export function SettingsPage({
  slug,
  tab,
  children,
}: {
  slug: string;
  tab: SettingsTab;
  children: ReactNode;
}) {
  return (
    <PageContainer
      size="small"
      className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <header className="mb-4 md:mb-6">
        <h1 className="text-2xl tracking-tight text-foreground">Project settings</h1>
      </header>
      <nav
        aria-label="Settings"
        className="-mx-4 mb-6 overflow-x-auto border-b border-default px-4 md:mx-0 md:mb-8 md:px-0"
      >
        <ul className="flex gap-5">
          {TABS.map((t) => {
            const active = t.key === tab;
            return (
              <li key={t.key}>
                <Link
                  to={t.to}
                  params={{ slug }}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "-mb-px flex h-10 items-center border-b-2 text-sm transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground-muted rounded-t-sm",
                    active
                      ? "border-foreground text-foreground"
                      : "border-transparent text-foreground-lighter hover:text-foreground-light",
                  )}
                >
                  {t.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      {children}
    </PageContainer>
  );
}

/** A card's heading on a settings screen. */
export function SectionTitle({ children }: { children: ReactNode }) {
  return <h2 className="mb-3 text-base text-foreground md:mb-4">{children}</h2>;
}
