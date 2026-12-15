// The Projects page (/p): each person's own order of their projects
// (PUT /api/projects/order), and what a project's card says about its connectors.

import type { Project, ProjectConnector } from "./api.ts";

/** A copy of `list` with the item at `from` moved to `to` (both clamped to the list). */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  if (from < 0 || from >= next.length) return next;
  const target = Math.max(0, Math.min(next.length - 1, to));
  const [item] = next.splice(from, 1) as [T];
  next.splice(target, 0, item);
  return next;
}

/** Whether two lists of IDs differ in order or content. */
export function orderChanged(before: readonly string[], after: readonly string[]): boolean {
  return before.length !== after.length || before.some((id, i) => id !== after[i]);
}

/**
 * The connector a project's card names: the primary (website analytics), else
 * the first one (a GitHub project's first repo, or a website with only Search).
 */
export function mainConnector(project: Pick<Project, "connectors">): ProjectConnector | undefined {
  const connectors = project.connectors ?? [];
  return connectors.find((c) => c.primary) ?? connectors[0];
}

/** What a screen reader hears after a move: "Example moved to position 2 of 5." */
export function movedText(list: readonly Pick<Project, "id" | "name">[], id: string): string {
  const at = list.findIndex((p) => p.id === id);
  const p = list[at];
  return p ? `${p.name} moved to position ${at + 1} of ${list.length}.` : "";
}

export const connectorCount = (n: number) => (n === 1 ? "1 connector" : `${n} connectors`);

export const ROLE_LABELS: Record<NonNullable<Project["role"]>, string> = {
  admin: "Admin",
  manager: "Manager",
  viewer: "Viewer",
};
