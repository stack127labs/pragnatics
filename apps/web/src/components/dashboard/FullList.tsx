// Lazy wrapper around FullListInner so the full-list modal (~29 KB) is only
// downloaded when a user opens "View all".

import { lazy, Suspense, useEffect, useState } from "react";
import type { FullListProps } from "./FullListInner.tsx";

export type {
  FullListColumn,
  FullListProps,
  FullListRow,
  FullListSort,
  FullListTab,
} from "./FullListInner.tsx";

const loadFullList = () => import("./FullListInner.tsx");
const FullListInner = lazy(() => loadFullList().then((m) => ({ default: m.FullList })));

export function preloadFullList(): void {
  void loadFullList();
}

export function FullList(props: FullListProps) {
  const [mounted, setMounted] = useState(props.open);
  useEffect(() => {
    if (props.open) setMounted(true);
  }, [props.open]);
  if (!mounted && !props.open) return null;
  return (
    <Suspense fallback={null}>
      <FullListInner {...props} />
    </Suspense>
  );
}
