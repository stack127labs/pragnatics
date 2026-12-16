// Light and dark follow the system setting unless the person picks one; the
// pick is kept in this browser. public/theme-init.js applies it before the
// first paint; this keeps it applied and lets screens change it.

import { useCallback, useSyncExternalStore } from "react";
import { clearColorCache, resolveColor } from "./color.ts";

export type ThemeChoice = "system" | "light" | "dark";
const KEY = "pragnatics-theme";
const query = () => window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function readChoice(): ThemeChoice {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

function apply() {
  const choice = readChoice();
  const dark = choice === "dark" || (choice === "system" && query().matches);
  const root = document.documentElement;
  root.dataset.theme = dark ? "dark" : "light";
  root.style.colorScheme = dark ? "dark" : "light";
  clearColorCache();
  // The browser bar and the installed app's title bar take the page colour.
  const background = resolveColor("var(--background)");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", background);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** The theme now shown: "light" or "dark". */
export const currentTheme = () =>
  document.documentElement.dataset.theme === "light" ? "light" : "dark";

/** Starts following the system setting. Call once at start-up. */
export function startTheme() {
  query().addEventListener("change", apply);
  window.addEventListener("storage", (e) => e.key === KEY && apply());
  apply();
}

/** The saved choice, the theme shown, and a setter. */
export function useTheme() {
  const choice = useSyncExternalStore(subscribe, readChoice);
  const theme = useSyncExternalStore(subscribe, currentTheme);
  const setChoice = useCallback((next: ThemeChoice) => {
    try {
      if (next === "system") localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, next);
    } catch {}
    apply();
  }, []);
  return { choice, theme, setChoice };
}

/** Calls back when the theme changes (for code outside React state, like charts). */
export const onThemeChange = subscribe;
