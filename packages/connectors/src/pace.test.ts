import { describe, expect, it } from "vitest";
import { type PaceClock, SharedPace } from "./http.ts";
import { CLOUD_SPACING_MS, CLOUD_WINDOW } from "./umami/client.ts";

/**
 * A fake clock that can stall like a busy event loop: during a stall time
 * moves on but no timer fires, then every overdue timer fires at once, late.
 */
function stallingClock() {
  let time = 0;
  const timers: { at: number; fire: () => void }[] = [];
  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  const clock: PaceClock = {
    now: () => time,
    sleep: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        const timer = { at: time + ms, fire: resolve };
        timers.push(timer);
        signal?.addEventListener("abort", () => {
          timers.splice(timers.indexOf(timer), 1);
          reject(signal.reason);
        });
      }),
  };
  /** Fires the due timers, earliest first, each when the clock reaches it. */
  const runUntil = async (end: number) => {
    await settle();
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      time = Math.max(time, next.at);
      next.fire();
      await settle();
    }
    time = Math.max(time, end);
  };
  /** The event loop is busy for `ms`: nothing fires, then all overdue timers fire together. */
  const stall = async (ms: number) => {
    time += ms;
    const due = timers.filter((t) => t.at <= time);
    for (const t of due) timers.splice(timers.indexOf(t), 1);
    for (const t of due) t.fire();
    await settle();
  };
  return { clock, runUntil, stall, now: () => time };
}

const busiest = (times: number[], windowMs: number) =>
  Math.max(...times.map((s) => times.filter((t) => t >= s && t < s + windowMs).length));
const gaps = (times: number[]) => times.slice(1).map((t, i) => t - (times[i] as number));

describe("SharedPace after the event loop stalls", () => {
  for (const [stallMs, takers] of [
    [1900, 6],
    [17_500, 60],
  ] as const) {
    it(`keeps real starts ${CLOUD_SPACING_MS} ms apart and ≤ 45 in 15 s after a ${stallMs} ms stall (${takers} waiters)`, async () => {
      const fake = stallingClock();
      const pace = new SharedPace(CLOUD_SPACING_MS, CLOUD_WINDOW, fake.clock);
      const starts: number[] = [];
      const all = Promise.all(
        Array.from({ length: takers }, () => pace.take().then(() => starts.push(fake.now()))),
      );
      await fake.runUntil(50);
      expect(starts.length).toBe(1);
      await fake.stall(stallMs);
      await fake.runUntil(fake.now() + takers * CLOUD_SPACING_MS + 60_000);
      await all;
      expect(starts.length).toBe(takers);
      expect(Math.min(...gaps(starts))).toBeGreaterThanOrEqual(CLOUD_SPACING_MS);
      expect(busiest(starts, 15_000)).toBeLessThanOrEqual(45);
    });
  }

  it("never lets more than the window's cap through, even with a short spacing", async () => {
    const fake = stallingClock();
    const pace = new SharedPace(10, { maxPerWindow: 5, windowMs: 1000 }, fake.clock);
    const starts: number[] = [];
    const all = Promise.all(
      Array.from({ length: 12 }, () => pace.take().then(() => starts.push(fake.now()))),
    );
    await fake.runUntil(5000);
    await all;
    expect(starts.length).toBe(12);
    expect(busiest(starts, 1000)).toBe(5);
    expect(Math.min(...gaps(starts))).toBeGreaterThanOrEqual(10);
  });

  it("lets the next waiter go when one stops before its turn, still in order and spaced", async () => {
    const fake = stallingClock();
    const pace = new SharedPace(100, undefined, fake.clock);
    const starts: string[] = [];
    const stop = new AbortController();
    const first = pace.take().then(() => starts.push(`a@${fake.now()}`));
    const second = pace.take(stop.signal).then(
      () => starts.push("b"),
      () => starts.push("b stopped"),
    );
    const third = pace.take().then(() => starts.push(`c@${fake.now()}`));
    await fake.runUntil(10);
    stop.abort();
    await fake.runUntil(1000);
    await Promise.all([first, second, third]);
    expect(starts).toEqual(["a@0", "b stopped", "c@100"]);
  });
});
