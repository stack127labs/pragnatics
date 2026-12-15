// How one worker run shares its time (run-plan.ts): the re-count first in
// its own share, the syncs leaving the site reader its share.

import { describe, expect, it } from "vitest";
import { recountBatchSize } from "./page-rules.ts";
import { planRun, READER_MAX_MS, RECOUNT_MAX_MS } from "./run-plan.ts";

const MIN = 60_000;
const at = (ms: number) => new Date(ms);

describe("a worker run's time", () => {
  it("gives the re-count its share first, and leaves the site reader its share", () => {
    const plan = planRun({ startedAt: 0, runMs: 10 * MIN, readers: true });
    expect(plan.recountUntil).toEqual(at(3 * MIN));
    expect(plan.connectorsUntil).toEqual(at(7 * MIN));
    expect(plan.runUntil).toEqual(at(10 * MIN));
    // Syncs that kept to their deadline: the reader gets the rest.
    expect(plan.readerUntil(7 * MIN)).toEqual(at(10 * MIN));
    // Early: at most READER_MAX_MS.
    expect(plan.readerUntil(2 * MIN)).toEqual(at(2 * MIN + READER_MAX_MS));
  });

  it("gives the syncs the whole run when no project reads its site", () => {
    const plan = planRun({ startedAt: 1000, runMs: 10 * MIN, readers: false });
    expect(plan.connectorsUntil).toEqual(at(1000 + 10 * MIN));
  });

  it("keeps each share at most 30% of a short run", () => {
    const plan = planRun({ startedAt: 0, runMs: 5 * MIN, readers: true });
    expect(plan.recountUntil).toEqual(at(1.5 * MIN));
    expect(plan.connectorsUntil).toEqual(at(3.5 * MIN));
    expect(RECOUNT_MAX_MS).toBe(3 * MIN);
  });
});

describe("a re-count batch's size", () => {
  it("fits the next batch in half the time left, at the last batch's pace", () => {
    expect(recountBatchSize({ full: 5000, left: null, msPerSource: null })).toBe(5000);
    // A batch that ran out of time last run: the next run starts smaller.
    expect(recountBatchSize({ full: 5000, hint: 1250, left: 60_000, msPerSource: null })).toBe(
      1250,
    );
    // 2 ms a source, 10 s left: 2,500 fit in half of it.
    expect(recountBatchSize({ full: 5000, left: 10_000, msPerSource: 2 })).toBe(2500);
    expect(recountBatchSize({ full: 5000, left: 1_000_000, msPerSource: 2 })).toBe(5000);
    // Near the deadline: never below the smallest batch.
    expect(recountBatchSize({ full: 5000, left: 10, msPerSource: 2 })).toBe(100);
    expect(recountBatchSize({ full: 2, left: 10, msPerSource: 2 })).toBe(2);
  });
});
