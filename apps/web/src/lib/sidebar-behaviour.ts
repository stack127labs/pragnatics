// How the desktop sidebar behaves: kept open ("open"), or an icon rail that
// expands while the pointer is over it ("expandable", the default). The pin
// button beside the name switches between them; the choice is kept in this
// browser.

import { useCallback, useState } from "react";

export type SidebarBehaviour = "open" | "expandable";
const KEY = "pragnatics-sidebar";

function read(): SidebarBehaviour {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === "open" ? "open" : "expandable";
  } catch {
    return "expandable";
  }
}

export function useSidebarBehaviour() {
  const [behaviour, setState] = useState(read);
  const setBehaviour = useCallback((next: SidebarBehaviour) => {
    setState(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {}
  }, []);
  return [behaviour, setBehaviour] as const;
}
