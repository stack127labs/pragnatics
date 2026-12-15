import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answerOf,
  awaitingAnswer,
  delayedFlag,
  reloading,
  SKELETON_DELAY,
} from "./use-delayed-busy.ts";

describe("delayedFlag (the placeholder after a slow reload)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = () => {
    const changes: boolean[] = [];
    const flag = delayedFlag(SKELETON_DELAY, (on) => changes.push(on));
    return { flag, changes };
  };

  it("waits 300 ms", () => {
    expect(SKELETON_DELAY).toBe(300);
  });

  it("a fast answer never shows the placeholder", () => {
    const { flag, changes } = make();
    flag.busy(true);
    vi.advanceTimersByTime(SKELETON_DELAY - 1);
    flag.busy(false);
    vi.advanceTimersByTime(SKELETON_DELAY * 2);
    expect(changes).toEqual([]);
  });

  it("a slow answer shows it after the wait, until the answer comes", () => {
    const { flag, changes } = make();
    flag.busy(true);
    vi.advanceTimersByTime(SKELETON_DELAY - 1);
    expect(changes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([true]);
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual([true]);
    flag.busy(false);
    expect(changes).toEqual([true, false]);
  });

  it("staying busy over more renders doesn't restart the wait", () => {
    const { flag, changes } = make();
    flag.busy(true);
    vi.advanceTimersByTime(200);
    flag.busy(true);
    vi.advanceTimersByTime(100);
    expect(changes).toEqual([true]);
    flag.busy(true);
    expect(changes).toEqual([true]);
  });

  it("each new change waits again from the start", () => {
    const { flag, changes } = make();
    flag.busy(true);
    vi.advanceTimersByTime(SKELETON_DELAY);
    flag.busy(false);
    flag.busy(true);
    vi.advanceTimersByTime(SKELETON_DELAY - 1);
    expect(changes).toEqual([true, false]);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([true, false, true]);
  });

  it("stop drops a wait that hasn't ended", () => {
    const { flag, changes } = make();
    flag.busy(true);
    flag.stop();
    vi.advanceTimersByTime(SKELETON_DELAY * 2);
    expect(changes).toEqual([]);
  });
});

describe("reloading (an older answer while the new one loads)", () => {
  it("is the placeholder while it fetches", () => {
    expect(reloading({ isPlaceholderData: true, isFetching: true })).toBe(true);
  });
  it("not a query turned off on a new key: it keeps the older answer for good", () => {
    expect(reloading({ isPlaceholderData: true, isFetching: false })).toBe(false);
  });
  it("not the query's own answer, even while it fetches again", () => {
    expect(reloading({ isPlaceholderData: false, isFetching: true })).toBe(false);
  });
  it("a paused fetch (offline) is still loading: never shown as current", () => {
    expect(reloading({ isPlaceholderData: true, isFetching: false, isPaused: true })).toBe(true);
  });
  it("a made-up answer without isFetching counts its placeholder", () => {
    expect(reloading({ isPlaceholderData: true })).toBe(true);
    expect(reloading({ isPlaceholderData: false })).toBe(false);
  });
});

describe("answerOf (only an answer for what the page asks now)", () => {
  const old = { rows: 1 };
  it("a query switched off on a new key: no answer, not the older key's", () => {
    expect(answerOf({ isPlaceholderData: true, isFetching: false, data: old })).toBeUndefined();
  });
  it("while reloading (fetching or paused) the older answer, for the card to show as such", () => {
    expect(answerOf({ isPlaceholderData: true, isFetching: true, data: old })).toBe(old);
    expect(
      answerOf({ isPlaceholderData: true, isFetching: false, isPaused: true, data: old }),
    ).toBe(old);
  });
  it("its own answer", () => {
    expect(answerOf({ isPlaceholderData: false, isFetching: false, data: old })).toBe(old);
  });
});

describe("awaitingAnswer (a part still to come for this key)", () => {
  const q = (
    fetchStatus: "fetching" | "paused" | "idle",
    isPending: boolean,
    isPlaceholderData = false,
  ) => ({
    fetchStatus,
    isPending,
    isPlaceholderData,
  });
  it("a first load and a reload, fetching or paused", () => {
    expect(awaitingAnswer(q("fetching", true))).toBe(true);
    expect(awaitingAnswer(q("fetching", false, true))).toBe(true);
    expect(awaitingAnswer(q("paused", true))).toBe(true);
  });
  it("a query switched off (no valid range) never waits for good", () => {
    expect(awaitingAnswer(q("idle", true))).toBe(false);
    expect(awaitingAnswer(q("idle", false, true))).toBe(false);
  });
  it("an answer in hand, even while refreshing it", () => {
    expect(awaitingAnswer(q("fetching", false))).toBe(false);
  });
});
