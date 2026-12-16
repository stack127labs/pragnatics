// One rule for every dashboard card when its numbers load again after a
// change (dates, Source, Compare, a filter, a tab, the chart's step):
//
//   - the new answer comes within SKELETON_DELAY: the old view stays exactly
//     as it is (no dimming, no flash), then the new one shows;
//   - it takes longer: the card shows its first-load placeholder until the
//     new answer comes, at the height the card had, so nothing moves.
//
// `useDelayedBusy(busy)` says when to show the placeholder; `useHeldHeight`
// keeps the card's height while it shows.

import {
  type CSSProperties,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

/** What `reloading` and `answerOf` read from a query (React Query's result has it all). */
export interface ReloadState {
  isPlaceholderData: boolean;
  /** Asking now. */
  isFetching?: boolean;
  /** Would ask now, but is waiting (offline): still loading. */
  isPaused?: boolean;
}

/** The query is asking for its answer, or waiting to (paused): not switched off. */
const asking = (q: ReloadState) =>
  q.isFetching === undefined ? true : q.isFetching || q.isPaused === true;

/**
 * A query shows an older answer while its new one loads: React Query's
 * `isPlaceholderData` (keepPreviousData), while it is fetching or paused. A
 * query switched off on its new key (Compare: Nothing, dates that aren't
 * valid) keeps the older answer as a placeholder for good, and is not
 * loading anything: never show that answer as current (`answerOf`).
 */
export function reloading(q: ReloadState): boolean {
  return q.isPlaceholderData && asking(q);
}

/**
 * The query's answer, if it is for what the page asks now: undefined for a
 * query switched off on a new key, whose `data` is an older key's answer
 * that will never load again. While reloading, the older answer is given
 * (the card decides how to show it).
 */
export function answerOf<T>(q: ReloadState & { data: T | undefined }): T | undefined {
  return q.isPlaceholderData && !asking(q) ? undefined : q.data;
}

/**
 * The query has no answer for its key yet and is asking for it (or waiting
 * to): a first load or a reload. A query switched off is not waiting, so
 * whatever waits on it never waits for good.
 */
export function awaitingAnswer(q: {
  fetchStatus: "fetching" | "paused" | "idle";
  isPending: boolean;
  isPlaceholderData: boolean;
}): boolean {
  return q.fetchStatus !== "idle" && (q.isPending || q.isPlaceholderData);
}

/**
 * The value as it was the last time `settling` was false: while parts of a
 * view load at different times, what is worked out from them stays whole
 * (never a new part with an older one) until all of them are in.
 */
export function useWhole<T>(value: T, settling: boolean): T {
  const last = useRef(value);
  if (!settling) last.current = value;
  return settling ? last.current : value;
}

/** The outline a card shows when it takes the focus (useFocusKept). */
export const FOCUS_KEPT =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand";

/**
 * Keyboard focus in a card whose rows or controls give way to its
 * placeholder (`replaced` turns on): if focus was inside the card, it goes to
 * the card itself (which says its title) instead of being lost to the page.
 */
export function useFocusKept(ref: RefObject<HTMLElement | null>, replaced: boolean): void {
  const inside = useRef(false);
  // Rendering, the older view is still on the page: where the focus is now.
  if (typeof document !== "undefined")
    inside.current = !!ref.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!replaced || !el || !inside.current) return;
    const now = document.activeElement;
    if (now && now !== document.body && now.isConnected) return;
    if (!el.hasAttribute("tabindex")) {
      el.tabIndex = -1;
      el.addEventListener("blur", () => el.removeAttribute("tabindex"), { once: true });
    }
    el.focus({ preventScroll: true });
  }, [ref, replaced]);
}

/** How long (ms) an older answer stays as it is before its card shows the placeholder. */
export const SKELETON_DELAY = 300;

/**
 * The rule without React: `busy(true)` starts the wait (once; more calls
 * while busy don't restart it), and `onChange(true)` comes when it is over;
 * `busy(false)` ends it at once (`onChange(false)` if it was on).
 */
export function delayedFlag(delay: number, onChange: (on: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let on = false;
  const clear = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    busy(isBusy: boolean) {
      if (isBusy) {
        if (timer === null && !on)
          timer = setTimeout(() => {
            timer = null;
            on = true;
            onChange(true);
          }, delay);
        return;
      }
      clear();
      if (on) {
        on = false;
        onChange(false);
      }
    },
    /** Stops the wait (the component is gone); `on` is left as it is. */
    stop: clear,
  };
}

/**
 * True once `busy` (an older answer shown while the new one loads) has lasted
 * `delay` ms; false again the moment it ends (in the same render).
 */
export function useDelayedBusy(busy: boolean, delay = SKELETON_DELAY): boolean {
  const [late, setLate] = useState(false);
  const flag = useMemo(() => delayedFlag(delay, setLate), [delay]);
  useEffect(() => {
    flag.busy(busy);
  }, [flag, busy]);
  useEffect(
    () => () => {
      flag.stop();
      flag.busy(false);
    },
    [flag],
  );
  return busy && late;
}

/**
 * While `hold`, the element keeps the height it last had without it (its
 * placeholder may be shorter or taller than the loaded view): what's under
 * and beside it never moves. Spread the returned style on the element `ref`
 * points to; nothing (undefined) when not holding. The element may change
 * (a card that draws another root while loading): the new one is watched.
 * The width changing while holding (a turned phone, a resized window) lets
 * go: the old height was for the old width.
 */
export function useHeldHeight(
  ref: RefObject<HTMLElement | null>,
  hold: boolean,
): CSSProperties | undefined {
  const size = useRef<{ height: number; width: number } | null>(null);
  const holding = useRef(hold);
  const released = useRef(false);
  const [, rerender] = useState(0);
  const watched = useRef<{ el: HTMLElement; observer: ResizeObserver } | null>(null);

  // Follow element swaps (cheap pointer check) without forcing layout on every render.
  useLayoutEffect(() => {
    holding.current = hold;
    if (!hold) released.current = false;
    const el = ref.current;
    if (watched.current?.el !== el) {
      watched.current?.observer.disconnect();
      watched.current = null;
      if (el) {
        const observer = new ResizeObserver((entries) => {
          if (!el.isConnected) return;
          const entry = entries[0];
          const box = entry?.borderBoxSize?.[0];
          const width = box ? box.inlineSize : el.getBoundingClientRect().width;
          const height = box ? box.blockSize : el.getBoundingClientRect().height;
          if (!holding.current) size.current = { height, width };
          else if (!released.current && size.current && Math.abs(width - size.current.width) > 1) {
            released.current = true;
            rerender((n) => n + 1);
          }
        });
        observer.observe(el);
        watched.current = { el, observer };
        if (!hold) {
          const r = el.getBoundingClientRect();
          size.current = { height: r.height, width: r.width };
        }
      }
    }
  });

  useEffect(() => () => watched.current?.observer.disconnect(), []);
  return hold && !released.current && size.current
    ? { height: size.current.height, overflow: "hidden" }
    : undefined;
}
