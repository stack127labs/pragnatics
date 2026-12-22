// The search box: its options, what each key does, and the recent searches kept in this browser.
import { fullNumber } from "../analytics.ts";
import type { Suggestion } from "./answers.ts";

// ---------------------------------------------------------------------------
// The search box (a combobox): which option is active, what Enter opens
// ---------------------------------------------------------------------------

export interface BoxOption {
  /** What the report opens with: a page key or the address. */
  value: string;
  /** What the row shows. */
  label: string;
  /** "2,140 views", or "Recent". */
  detail?: string;
}

/**
 * Suggestions as options, in the API's order (most viewed first, then pages
 * the site reader knows). No count when the project has no analytics answer
 * (`views: null`): never "0 views" for a number nobody has.
 */
export const suggestionOptions = (pages: Suggestion[]): BoxOption[] =>
  pages.map((p) => ({
    value: p.pageKey,
    label: p.pageKey,
    ...(typeof p.views === "number"
      ? { detail: `${fullNumber(p.views)} ${p.views === 1 ? "view" : "views"}` }
      : {}),
  }));

export type BoxAction =
  | { type: "move"; active: number }
  | { type: "pick"; index: number }
  | { type: "open"; value: string }
  | { type: "close" }
  | { type: "none" };

/**
 * A key in the box. Arrows move through the options (wrapping; −1 is the
 * text itself), Enter picks the active option or else opens the typed
 * text (a path or a pasted address), Escape closes the list.
 */
export function boxKey(
  key: string,
  { active, count, open, text }: { active: number; count: number; open: boolean; text: string },
): BoxAction {
  switch (key) {
    case "ArrowDown":
      if (!count) return { type: "none" };
      return { type: "move", active: !open ? 0 : active + 1 >= count ? -1 : active + 1 };
    case "ArrowUp":
      if (!count) return { type: "none" };
      return { type: "move", active: !open ? count - 1 : active <= -1 ? count - 1 : active - 1 };
    case "Enter":
      if (open && active >= 0 && active < count) return { type: "pick", index: active };
      return text.trim() ? { type: "open", value: text.trim() } : { type: "none" };
    case "Escape":
      return open ? { type: "close" } : { type: "none" };
    default:
      return { type: "none" };
  }
}

// ---------------------------------------------------------------------------
// Recent searches, kept in this browser (localStorage)
// ---------------------------------------------------------------------------

export const RECENT_KEY = "pragnatics-page-report-recent";
export const RECENT_MAX = 6;

type Store = Pick<Storage, "getItem" | "setItem">;

const localStore = (): Store | null => {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
};

const recentKey = (projectId: string) => `${RECENT_KEY}:${projectId}`;

/** The project's recent searches, newest first; [] when there are none or storage is blocked. */
export function readRecent(projectId: string, store: Store | null = localStore()): string[] {
  try {
    const raw = store?.getItem(recentKey(projectId));
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list)
      ? list.filter((v): v is string => typeof v === "string" && !!v.trim()).slice(0, RECENT_MAX)
      : [];
  } catch {
    return [];
  }
}

/** The list with this search first, once, at most RECENT_MAX long. */
export const addRecent = (list: string[], value: string): string[] =>
  [value, ...list.filter((v) => v !== value)].slice(0, RECENT_MAX);

/** Saves a search first in the project's list; the new list (kept in memory when storage fails). */
export function saveRecent(
  projectId: string,
  value: string,
  store: Store | null = localStore(),
): string[] {
  const next = addRecent(readRecent(projectId, store), value);
  try {
    store?.setItem(recentKey(projectId), JSON.stringify(next));
  } catch {
    // Private windows and full storage: the list just isn't kept.
  }
  return next;
}

export const recentOptions = (list: string[]): BoxOption[] =>
  list.map((v) => ({ value: v, label: v, detail: "Recent" }));
