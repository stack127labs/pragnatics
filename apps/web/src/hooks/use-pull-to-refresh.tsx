// Pull to refresh for touch screens: pulling down from the top of the page
// shows a small spinner and calls `onRefresh` (for example a query's refetch),
// which reloads the data, not the page. Not wired to screens yet.

import { RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";

/** How far (px) the indicator must come down before letting go refreshes. */
const TRIGGER = 64;
const MAX = 96;

export function usePullToRefresh(onRefresh: () => Promise<unknown> | unknown) {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(onRefresh);
  latest.current = onRefresh;

  useEffect(() => {
    let startY: number | null = null;
    let distance = 0;
    let busy = false;

    const start = (e: TouchEvent) => {
      startY =
        window.scrollY <= 0 && !busy && e.touches.length === 1
          ? (e.touches[0]?.clientY ?? null)
          : null;
    };
    const move = (e: TouchEvent) => {
      if (startY === null) return;
      const dy = (e.touches[0]?.clientY ?? startY) - startY;
      if (dy <= 0 || window.scrollY > 0) {
        distance = 0;
        return setPull(0);
      }
      // Resistance: the indicator moves slower than the finger.
      distance = Math.min(MAX, dy * 0.5);
      setPull(distance);
    };
    const end = async () => {
      if (startY === null) return;
      startY = null;
      const fire = distance >= TRIGGER;
      distance = 0;
      if (!fire) return setPull(0);
      busy = true;
      setRefreshing(true);
      setPull(TRIGGER / 2);
      try {
        await latest.current();
      } finally {
        busy = false;
        setRefreshing(false);
        setPull(0);
      }
    };

    // The browser cancelled the gesture: reset without refreshing.
    const cancel = () => {
      if (startY === null) return;
      startY = null;
      distance = 0;
      setPull(0);
    };

    window.addEventListener("touchstart", start, { passive: true });
    window.addEventListener("touchmove", move, { passive: true });
    window.addEventListener("touchend", end);
    window.addEventListener("touchcancel", cancel);
    return () => {
      window.removeEventListener("touchstart", start);
      window.removeEventListener("touchmove", move);
      window.removeEventListener("touchend", end);
      window.removeEventListener("touchcancel", cancel);
    };
  }, []);

  const ready = pull >= TRIGGER;
  const indicator =
    pull > 0 || refreshing ? (
      <div
        aria-hidden
        className="pointer-events-none fixed inset-x-0 z-50 flex justify-center"
        style={{ top: "calc(var(--safe-top) + 8px)", transform: `translateY(${pull - 24}px)` }}
      >
        <div className="flex size-9 items-center justify-center rounded-full border bg-overlay floating-surface-shadow-md">
          <RefreshCw
            className={`size-4 ${ready || refreshing ? "text-brand" : "text-foreground-lighter"} ${refreshing ? "animate-spin" : ""}`}
            style={refreshing ? undefined : { transform: `rotate(${pull * 4}deg)` }}
          />
        </div>
      </div>
    ) : null;

  return { indicator, refreshing };
}
