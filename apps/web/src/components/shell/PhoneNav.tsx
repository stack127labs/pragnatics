// Phone navigation (below md): a fixed top bar with the project, a fixed
// bottom tab bar with the sections and "More", and a lazily loaded bottom
// drawer (PhoneMoreDrawer.tsx) so desktop loads never pull vaul.

import { Link } from "@tanstack/react-router";
import { ChevronsUpDown, Ellipsis } from "lucide-react";
import { lazy, type MouseEvent, Suspense, useRef, useState } from "react";
import type { Project } from "../../lib/api.ts";
import { projectSections } from "../../lib/nav.ts";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import { APP_NAME, BrandMark } from "./brand.tsx";
import { sectionLink } from "./common.tsx";
import { NewVersionLine } from "./NewVersion.tsx";

const loadMoreDrawer = () => import("./PhoneMoreDrawer.tsx");
const PhoneMoreDrawer = lazy(loadMoreDrawer);

const ICON = { size: 20, strokeWidth: 1.5 } as const;

const bar = "fixed inset-x-0 z-40 bg-dash-sidebar/90 backdrop-blur-md md:hidden";
const tab = cn(
  "flex h-14 w-full flex-col items-center justify-center gap-1 text-[11px] font-medium leading-none",
  "text-foreground-lighter transition-colors duration-150 active:text-foreground",
  "data-[active=true]:text-brand-600",
);

export function PhoneNav({
  project,
  section,
  newVersion = false,
}: {
  project: Project;
  section: string;
  /** Show the New version line at the bar's right end (NewVersion.tsx). */
  newVersion?: boolean;
}) {
  const [more, setMore] = useState(false);
  const [everOpened, setEverOpened] = useState(false);
  // The button that opened the drawer gets focus back when it closes.
  const opener = useRef<HTMLElement | null>(null);
  const openMore = (e: MouseEvent<HTMLElement>) => {
    opener.current = e.currentTarget;
    setEverOpened(true);
    setMore(true);
  };
  const preloadMore = () => void loadMoreDrawer();
  const changeMore = (open: boolean) => {
    setMore(open);
    if (!open) requestAnimationFrame(() => opener.current?.focus());
  };
  const sections = projectSections(project.type);
  const tabs = sections.filter((s) => s.tab);
  const moreActive = !tabs.some((s) => s.key === section);

  return (
    <>
      <header className={cn(bar, "top-0 border-b pt-(--safe-top)")}>
        <div className="flex h-12 items-center gap-2 px-4">
          <BrandMark />
          <span className="sr-only">{APP_NAME}</span>
          <span aria-hidden className="text-foreground-muted">
            /
          </span>
          <button
            type="button"
            onPointerDown={preloadMore}
            onClick={openMore}
            className="-mx-1 flex h-11 min-w-0 items-center gap-1.5 rounded-md px-1 text-sm font-medium text-foreground active:bg-surface-200"
            aria-label={`Project: ${project.name}. Switch project`}
          >
            <span className="truncate">{project.name}</span>
            <ChevronsUpDown size={14} className="shrink-0 text-foreground-lighter" />
          </button>
          <NewVersionLine show={newVersion} className="ml-auto" />
        </div>
      </header>

      <nav aria-label="Sections" className={cn(bar, "bottom-0 border-t pb-(--safe-bottom)")}>
        <ul
          className="grid px-1"
          // The tabs and More, in equal columns.
          style={{ gridTemplateColumns: `repeat(${tabs.length + 1}, minmax(0, 1fr))` }}
        >
          {tabs.map((s) => (
            <li key={s.key}>
              <Link
                {...sectionLink(project.slug, s.key)}
                data-active={section === s.key}
                aria-current={section === s.key ? "page" : undefined}
                className={tab}
              >
                <s.icon {...ICON} />
                <span>{s.short}</span>
              </Link>
            </li>
          ))}
          <li>
            <button
              type="button"
              onPointerDown={preloadMore}
              onClick={openMore}
              data-active={moreActive}
              className={tab}
            >
              <Ellipsis {...ICON} />
              <span>More</span>
            </button>
          </li>
        </ul>
      </nav>

      {everOpened && (
        <Suspense fallback={null}>
          <PhoneMoreDrawer
            project={project}
            section={section}
            open={more}
            onOpenChange={changeMore}
          />
        </Suspense>
      )}
    </>
  );
}
