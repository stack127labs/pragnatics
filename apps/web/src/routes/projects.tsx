// /p: the signed-in person's projects, in their own order, and a way to change
// that order (only their own list changes; others keep theirs). In the shell
// of the project last open (a plain top bar with no project), like the account
// page.
//
//   GET /api/projects          → { projects } in the person's own order (lib/projects.ts)
//   PUT /api/projects/order  { projects: [ID, …] } (the full list, new order)
//                              → { projects }, the same as GET /api/projects
//
// Reorder: drag a card by its handle (mouse, pen or touch; plain pointer
// events, no library), or use its move up and move down buttons (keyboard and
// phones). Done saves only when the order changed; Cancel puts it back.

import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowDownUp, ArrowUp, FolderOpen, GripVertical, Plus } from "lucide-react";
import { type PointerEvent, useEffect, useRef, useState } from "react";
import { ConnectorIcon } from "../components/brand-icons.tsx";
import { Shell, SimpleShell } from "../components/shell/AppShell.tsx";
import { ProjectAvatar } from "../components/shell/common.tsx";
import { api, type Project } from "../lib/api.ts";
import { screenTitle } from "../lib/auth.ts";
import { json, serviceName } from "../lib/connectors.ts";
import { useCanCreateProject } from "../lib/me.ts";
import { homeSection, projectTypeLabel } from "../lib/nav.ts";
import {
  connectorCount,
  mainConnector,
  movedText,
  moveItem,
  orderChanged,
  ROLE_LABELS,
} from "../lib/project-order.ts";
import { projectsQuery, useLastProject, useProjects } from "../lib/projects.ts";
import { queryClient } from "../lib/query.ts";
import { Button } from "../ui/supabase/src/components/Button/Button.tsx";
import { Badge } from "../ui/supabase/src/components/shadcn/ui/badge.tsx";
import { Card, CardContent } from "../ui/supabase/src/components/shadcn/ui/card.tsx";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";
import { EmptyStatePresentational } from "../ui/supabase/ui-patterns/src/EmptyStatePresentational/index.tsx";
import { PageContainer } from "../ui/supabase/ui-patterns/src/PageContainer/index.tsx";
import { FormError } from "./auth/parts.tsx";

/** The route component: the page inside the shell of the last project. */
export function ProjectsRoute() {
  const project = useLastProject();
  useEffect(() => {
    document.title = screenTitle("Projects");
  }, []);
  return project ? (
    <Shell project={project} section="projects">
      <ProjectsPage />
    </Shell>
  ) : (
    <SimpleShell>
      <ProjectsPage />
    </SimpleShell>
  );
}

type Move = { id: string; dir: "up" | "down" };

function ProjectsPage() {
  const projects = useProjects();
  const canCreate = useCanCreateProject();
  // The order being edited; null when not reordering.
  const [draft, setDraft] = useState<Project[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  // Said to screen readers after each move.
  const [said, setSaid] = useState("");
  // The move button to focus after its card moved (the card's DOM node moves).
  const [refocus, setRefocus] = useState<Move | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const reorderRef = useRef<HTMLButtonElement>(null);

  const editing = draft !== null;
  const shown = draft ?? projects;

  useEffect(() => {
    if (!refocus) return;
    const card = listRef.current?.querySelector(`[data-project="${CSS.escape(refocus.id)}"]`);
    const wanted = card?.querySelector<HTMLButtonElement>(`[data-move="${refocus.dir}"]`);
    const other = card?.querySelector<HTMLButtonElement>(
      `[data-move="${refocus.dir === "up" ? "down" : "up"}"]`,
    );
    (wanted && !wanted.disabled ? wanted : other)?.focus();
    setRefocus(null);
  }, [refocus]);

  const move = (id: string, dir: Move["dir"]) => {
    if (!draft) return;
    const from = draft.findIndex((p) => p.id === id);
    const next = moveItem(draft, from, dir === "up" ? from - 1 : from + 1);
    setDraft(next);
    setSaid(movedText(next, id));
    setRefocus({ id, dir });
  };

  const stopEditing = () => {
    setDraft(null);
    setDragging(null);
    setFailed(null);
    setSaid("");
    requestAnimationFrame(() => reorderRef.current?.focus());
  };

  const save = async () => {
    if (!draft) return;
    const ids = draft.map((p) => p.id);
    if (
      !orderChanged(
        projects.map((p) => p.id),
        ids,
      )
    ) {
      stopEditing();
      return;
    }
    setSaving(true);
    setFailed(null);
    try {
      const answer = await api<{ projects: Project[] }>(
        "/projects/order",
        json("PUT", { projects: ids }),
      );
      queryClient.setQueryData(projectsQuery.queryKey, answer);
      stopEditing();
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // Dragging: the card under the pointer takes the dragged card's place as
  // soon as the pointer is over it (one column and the grid alike). Listens on
  // the window: React may move the dragged card's node, which would drop a
  // pointer capture on it.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  useEffect(() => {
    if (!dragging) return;
    const id = dragging;
    const onMove = (e: globalThis.PointerEvent) => {
      const list = listRef.current;
      if (!list) return;
      const cards = [...list.querySelectorAll<HTMLElement>("[data-project]")];
      const over = cards.findIndex((card) => {
        const r = card.getBoundingClientRect();
        return (
          e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
        );
      });
      if (over !== -1 && cards[over]?.dataset.project !== id) {
        setDraft((d) =>
          d
            ? moveItem(
                d,
                d.findIndex((p) => p.id === id),
                over,
              )
            : d,
        );
      }
      // Near the top or bottom of the scroll area (under the phone bars too), scroll it.
      const main = list.closest("main");
      if (main) {
        const r = main.getBoundingClientRect();
        if (e.clientY < r.top + 104) main.scrollBy(0, -12);
        else if (e.clientY > r.bottom - 112) main.scrollBy(0, 12);
      }
    };
    const onEnd = () => {
      setDragging(null);
      if (draftRef.current) setSaid(movedText(draftRef.current, id));
    };
    // Let go outside the window, or the window lost focus: the drag ends
    // (a mouse that comes back with no button held doesn't move cards).
    const onMoveHeld = (e: globalThis.PointerEvent) => {
      if (e.pointerType === "mouse" && e.buttons === 0) onEnd();
      else onMove(e);
    };
    window.addEventListener("pointermove", onMoveHeld);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
    window.addEventListener("blur", onEnd);
    return () => {
      window.removeEventListener("pointermove", onMoveHeld);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      window.removeEventListener("blur", onEnd);
    };
  }, [dragging]);

  const startDrag = (id: string, e: PointerEvent<HTMLElement>) => {
    if (saving || !e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault();
    setDragging(id);
  };

  return (
    <PageContainer
      size="large"
      className="px-4 py-6 md:px-6 md:py-12 xl:px-10 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
    >
      <header className="mb-6 flex flex-wrap items-center justify-between gap-3 md:mb-8">
        <h1 className="text-2xl tracking-tight text-foreground">
          Projects
          {projects.length > 0 && (
            <span className="ml-2 text-base text-foreground-lighter tabular">
              {projects.length}
            </span>
          )}
        </h1>
        <div className="flex items-center gap-2">
          {editing ? (
            <>
              <Button
                type="button"
                variant="default"
                size="small"
                disabled={saving}
                onClick={stopEditing}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="primary"
                size="small"
                loading={saving}
                disabled={saving}
                onClick={() => void save()}
              >
                Done
              </Button>
            </>
          ) : (
            <>
              {projects.length > 1 && (
                <Button
                  ref={reorderRef}
                  type="button"
                  variant="default"
                  size="small"
                  icon={<ArrowDownUp />}
                  onClick={() => {
                    setFailed(null);
                    setDraft(projects);
                  }}
                >
                  Reorder
                </Button>
              )}
              {canCreate && projects.length > 0 && (
                <Button asChild type="button" variant="primary" size="small" icon={<Plus />}>
                  <Link to="/new" search={{}}>
                    New project
                  </Link>
                </Button>
              )}
            </>
          )}
        </div>
      </header>

      <div className="flex flex-col gap-3">
        <FormError title="Could not save the order" message={failed} />
        {editing && (
          <p className="text-sm text-foreground-light">
            Drag a project by its handle, or use the arrows. Only your own list changes.
          </p>
        )}
        <p aria-live="polite" className="sr-only">
          {said}
        </p>

        {shown.length === 0 ? (
          <Card>
            <CardContent>
              <EmptyStatePresentational
                icon={FolderOpen}
                title="No projects yet"
                description={
                  canCreate
                    ? "Make a project to start bringing in your numbers."
                    : "An admin or a manager can add you to a project."
                }
              >
                {canCreate && (
                  <Button asChild variant="primary" icon={<Plus />}>
                    <Link to="/new" search={{}}>
                      New project
                    </Link>
                  </Button>
                )}
              </EmptyStatePresentational>
            </CardContent>
          </Card>
        ) : (
          <ul
            ref={listRef}
            aria-label={editing ? "Projects, in your order" : "Projects"}
            className="grid gap-3 md:grid-cols-2 xl:grid-cols-3"
          >
            {shown.map((p, i) => (
              <ProjectCard
                key={p.id}
                project={p}
                editing={editing}
                dragged={dragging === p.id}
                first={i === 0}
                last={i === shown.length - 1}
                disabled={saving}
                onMove={(dir) => move(p.id, dir)}
                onDragStart={(e) => startDrag(p.id, e)}
              />
            ))}
          </ul>
        )}
      </div>
    </PageContainer>
  );
}

function ProjectCard({
  project: p,
  editing,
  dragged,
  first,
  last,
  disabled,
  onMove,
  onDragStart,
}: {
  project: Project;
  editing: boolean;
  dragged: boolean;
  first: boolean;
  last: boolean;
  disabled: boolean;
  onMove: (dir: Move["dir"]) => void;
  onDragStart: (e: PointerEvent<HTMLElement>) => void;
}) {
  const main = mainConnector(p);
  const count = p.connectors?.length ?? 0;
  return (
    <li
      data-project={p.id}
      className={cn(
        "relative flex min-w-0 flex-col gap-3 rounded-lg border border-default bg-surface-100 p-4 transition-[background-color,box-shadow]",
        editing
          ? "select-none"
          : "hover:bg-surface-200 has-[a[data-card-link]:focus-visible]:ring-2 has-[a[data-card-link]:focus-visible]:ring-foreground-muted",
        dragged && "z-10 border-strong bg-surface-200 shadow-lg ring-2 ring-brand-500",
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        {editing && (
          // Pointer only (mouse, pen, touch); the arrow buttons do the same from the keyboard.
          <span
            aria-hidden
            title="Drag to move"
            onPointerDown={onDragStart}
            className={cn(
              "-my-1 -ml-2 flex h-11 w-8 shrink-0 touch-none items-center justify-center rounded-md text-foreground-lighter md:h-9",
              dragged
                ? "cursor-grabbing"
                : "cursor-grab hover:bg-surface-300 hover:text-foreground",
            )}
          >
            <GripVertical size={16} />
          </span>
        )}
        <ProjectAvatar name={p.name} className="size-9 rounded-md text-sm" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {editing ? (
            <span className="truncate text-sm text-foreground">{p.name}</span>
          ) : (
            // The whole card opens the project (the link's ::after covers it).
            <Link
              to="/p/$slug/$section"
              params={{ slug: p.slug, section: homeSection(p.type) }}
              data-card-link
              className="truncate text-sm text-foreground focus-visible:outline-none after:absolute after:inset-0 after:rounded-lg after:content-['']"
            >
              {p.name}
            </Link>
          )}
          <span className="truncate text-xs text-foreground-lighter">
            {projectTypeLabel(p.type)}
          </span>
        </div>
        {editing ? (
          <div className="-my-1 -mr-1 flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="default"
              data-move="up"
              className="size-11 px-0 md:size-8"
              icon={<ArrowUp />}
              disabled={first || disabled}
              onClick={() => onMove("up")}
              aria-label={`Move ${p.name} up`}
              title="Move up"
            />
            <Button
              type="button"
              variant="default"
              data-move="down"
              className="size-11 px-0 md:size-8"
              icon={<ArrowDown />}
              disabled={last || disabled}
              onClick={() => onMove("down")}
              aria-label={`Move ${p.name} down`}
              title="Move down"
            />
          </div>
        ) : (
          p.role && (
            <Badge variant={p.role === "admin" ? "warning" : "default"} className="shrink-0">
              {ROLE_LABELS[p.role]}
            </Badge>
          )
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2 border-t border-default pt-3 text-xs text-foreground-light">
        {main ? (
          <>
            <ConnectorIcon type={main.type} size={14} className="shrink-0 text-foreground" />
            <span className="truncate">{serviceName(main.type)}</span>
            <span aria-hidden className="text-foreground-muted">
              ·
            </span>
            <span className="shrink-0 tabular text-foreground-lighter">
              {connectorCount(count)}
            </span>
          </>
        ) : (
          <span className="text-foreground-lighter">No connectors yet</span>
        )}
      </div>
    </li>
  );
}
