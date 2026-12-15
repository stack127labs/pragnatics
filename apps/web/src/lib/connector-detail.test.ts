import { describe, expect, it } from "vitest";
import {
  bigQueryLine,
  type ConnectorSetting,
  canCopy,
  copyActive,
  copyState,
  duration,
  fieldOfError,
  firstSyncPhase,
  type HistoryCopyState,
  type HistoryProgress,
  settingChanges,
  settingError,
  settingsEdited,
  timeLeft,
  wholeNumber,
} from "./connector-detail.ts";

const limit = (over: Partial<ConnectorSetting> = {}): ConnectorSetting => ({
  key: "pageLimit",
  label: "Pages read each week",
  help: "…",
  kind: "number",
  value: 1000,
  default: 1000,
  min: 0,
  max: 10_000,
  unit: "pages a week",
  editable: true,
  ...over,
});

describe("settings", () => {
  it("reads whole numbers in range, with separators", () => {
    expect(wholeNumber("500", limit())).toEqual({ value: 500 });
    expect(wholeNumber(" 10,000 ", limit())).toEqual({ value: 10_000 });
    expect(wholeNumber("0", limit())).toEqual({ value: 0 });
    expect(wholeNumber("", limit())).toEqual({ error: "Enter a number" });
    for (const bad of ["10001", "-1", "1.5", "1e3", "abc"])
      expect(wholeNumber(bad, limit())).toEqual({
        error: "Enter a whole number from 0 to 10,000",
      });
  });

  it("sends only the editable numbers that changed", () => {
    const settings = [
      limit(),
      limit({ key: "pairLimit", value: 2000, max: 20_000 }),
      limit({ key: "propertiesDays", value: null, editable: false }),
    ];
    expect(
      settingChanges(settings, { pageLimit: "1000", pairLimit: "0", propertiesDays: "5" }),
    ).toEqual({ changes: { pairLimit: 0 }, errors: {} });
    expect(settingChanges(settings, { pageLimit: "x", pairLimit: "2000" })).toEqual({
      changes: {},
      errors: { pageLimit: "Enter a whole number from 0 to 10,000" },
    });
  });

  it("counts any edit, valid or not, so Save can say what is wrong", () => {
    const settings = [limit(), limit({ key: "propertiesDays", value: null, max: undefined })];
    // Untouched (a blank field with no value too): nothing edited, nothing to say.
    const start = { pageLimit: "1000", propertiesDays: "" };
    expect(settingsEdited(settings, start)).toBe(false);
    expect(settingChanges(settings, start)).toEqual({ changes: {}, errors: {} });
    for (const bad of ["abc", "", "10001"]) {
      const draft = { ...start, pageLimit: bad };
      expect(settingsEdited(settings, draft)).toBe(true);
      expect(settingError(settings[0] as ConnectorSetting, draft)).toBe(
        bad ? "Enter a whole number from 0 to 10,000" : "Enter a number",
      );
      expect(settingChanges(settings, draft).changes).toEqual({});
    }
    expect(settingError(settings[0] as ConnectorSetting, start)).toBeNull();
    expect(settingError(settings[0] as ConnectorSetting, { pageLimit: "500" })).toBeNull();
  });

  it("puts a refusal under the field it names", () => {
    expect(
      fieldOfError('"pairLimit" must be a whole number from 0 to 20000', [
        "pageLimit",
        "pairLimit",
      ]),
    ).toBe("pairLimit");
    expect(fieldOfError("Something else", ["pageLimit"])).toBe("pageLimit");
    expect(fieldOfError("Something else", ["pageLimit", "pairLimit"])).toBeNull();
  });
});

const copy = (over: Partial<HistoryCopyState> = {}): HistoryCopyState => ({
  mode: "copy",
  status: "running",
  requestedAt: "2026-11-27T09:00:00.000Z",
  requestedBy: null,
  startedAt: null,
  finishedAt: null,
  stopRequestedAt: null,
  turns: 4,
  message: null,
  ...over,
});

const progress = (secondsLeft: HistoryProgress["secondsLeft"], complete = false) =>
  ({
    complete,
    copiedUpTo: null,
    secondsLeft,
    atLeast: { mainData: false, checks: false, properties: false },
    left: { pageviews: null, checkDays: 0, propertyEvents: 0 },
    unresolvedDays: 0,
    measuredAt: null,
  }) satisfies HistoryProgress;

describe("history copy", () => {
  it("says time left in plain words", () => {
    expect(duration(30)).toBe("under a minute");
    expect(duration(25 * 60)).toBe("25 min");
    expect(duration(5400)).toBe("1 h 30 min");
    expect(duration(7200)).toBe("2 h");
    expect(duration(3 * 86_400 + 4 * 3600)).toBe("3 days 4 h");
    expect(timeLeft(null)).toBeNull();
    expect(timeLeft(progress({ mainData: null, checks: null, properties: null }))).toBeNull();
    expect(timeLeft(progress({ mainData: 100, checks: 200, properties: 5400 }))).toBe(
      "about 1 h 30 min left",
    );
    // Event properties not measured yet: the checks' time is only a minimum.
    expect(timeLeft(progress({ mainData: 100, checks: 7200, properties: null }))).toBe(
      "at least 2 h left",
    );
    expect(timeLeft(progress({ mainData: 0, checks: 0, properties: 0 }, true))).toBeNull();
  });

  it("asks again only while queued or running", () => {
    expect(copyActive(copy({ status: "queued" }))).toBe(true);
    expect(copyActive(copy({ status: "running" }))).toBe(true);
    for (const status of ["estimated", "main-ready", "done", "stopped"] as const)
      expect(copyActive(copy({ status }))).toBe(false);
    expect(copyActive(null)).toBe(false);
  });

  it("offers Copy history only while something is left", () => {
    expect(canCopy(null)).toBe(true);
    expect(canCopy(progress({ mainData: 100, checks: 200, properties: null }))).toBe(true);
    expect(canCopy(progress({ mainData: 0, checks: 0, properties: 500 }))).toBe(true);
    expect(canCopy(progress({ mainData: 0, checks: 0, properties: 0 }, true))).toBe(false);
  });

  it("says when a copy is stopping", () => {
    expect(copyState(null).title).toBe("Not started");
    expect(copyState(null).line).toBeNull();
    // Complete without a copy from the page, or after an older copy stopped: Done.
    const complete = progress({ mainData: 0, checks: 0, properties: 0 }, true);
    expect(copyState(null, complete)).toEqual({ title: "Done", line: null });
    expect(copyState(copy({ status: "stopped" }), complete).title).toBe("Done");
    expect(copyState(copy({ status: "running" }), complete).title).toBe("Copying");
    // Not complete: copied data without a running copy is "Partly copied", whatever the
    // last request said; a stop keeps its title and reason.
    const partlyCopied = {
      ...progress({ mainData: 100, checks: 200, properties: null }),
      copiedUpTo: "2025-03-03",
    };
    expect(copyState(null, partlyCopied).title).toBe("Partly copied");
    expect(copyState(copy({ status: "done" }), partlyCopied).title).toBe("Partly copied");
    expect(copyState(copy({ status: "estimated" }), partlyCopied).title).toBe("Partly copied");
    expect(copyState(copy({ status: "stopped" }), partlyCopied).title).toBe("Stopped");
    expect(copyState(copy()).title).toBe("Copying");
    expect(copyState(copy({ stopRequestedAt: "2026-11-27T09:10:00.000Z" })).line).toContain(
      "up to 10 minutes",
    );
    expect(copyState(copy({ status: "stopped", message: "Stopped on request." })).line).toBe(
      "Stopped on request.",
    );
    expect(
      copyState(
        copy({
          status: "stopped",
          message:
            "3 turns in a row moved nothing forward. Progress is saved. See pnpm cli status and pnpm cli checks for the reason.",
        }),
      ).line,
    ).toBe("3 turns in a row moved nothing forward. Progress is saved.");
    // Finished: the progress line says it; no turn counts or CLI hints.
    expect(
      copyState(copy({ status: "done", message: "… (pnpm cli checks shows why)." })).line,
    ).toBeNull();
    expect(
      copyState(copy({ status: "main-ready", message: "… pnpm cli checks …" }), partlyCopied).line,
    ).toBe("Event properties go on with the regular sync.");
  });

  it("says a queued copy starts within 5 minutes", () => {
    expect(copyState(copy({ status: "queued" }))).toEqual({
      title: "Waiting to start",
      line: "Starts within 5 minutes.",
    });
  });

  it("follows the first sync when no copy was asked for", () => {
    const partlyCopied = {
      ...progress({ mainData: 100, checks: null, properties: null }),
      copiedUpTo: "2025-03-03",
    };
    // Never "Not started" while the first sync copies the history.
    expect(copyState(null, null, "copying")).toEqual({
      title: "Copying with the first sync",
      line: null,
      busy: true,
    });
    expect(copyState(null, partlyCopied, "copying")).toEqual({
      title: "Partly copied",
      line: "The first sync goes on copying.",
      busy: true,
    });
    expect(copyState(null, null, "waiting").title).toBe("Waiting for first sync");
    // A copy that was asked for keeps its own state; done is done.
    expect(copyState(copy({ status: "queued" }), null, "copying").title).toBe("Waiting to start");
    const complete = progress({ mainData: 0, checks: 0, properties: 0 }, true);
    expect(copyState(null, complete, "copying").title).toBe("Done");
    expect(copyState(null, null, null).title).toBe("Not started");
  });

  it("tells a first sync waiting, copying or done", () => {
    expect(firstSyncPhase({ status: "waiting", firstSync: { done: false, detail: "x" } })).toBe(
      "waiting",
    );
    expect(firstSyncPhase({ status: "syncing", firstSync: { done: false, detail: "x" } })).toBe(
      "copying",
    );
    expect(firstSyncPhase({ status: "ok", firstSync: { done: false, detail: "x" } })).toBe(
      "copying",
    );
    // Paused or failing: Status says why, so the card isn't busy.
    expect(
      firstSyncPhase({ status: "paused", firstSync: { done: false, detail: "x" } }),
    ).toBeNull();
    expect(
      firstSyncPhase({ status: "failing", firstSync: { done: false, detail: "x" } }),
    ).toBeNull();
    expect(firstSyncPhase({ status: "ok", firstSync: null })).toBeNull();
    expect(firstSyncPhase({ status: "ok", firstSync: { done: true, detail: "" } })).toBeNull();
  });
});

describe("GA4's BigQuery export row", () => {
  it("is only for GA4, and says what the last check found in plain words", () => {
    expect(bigQueryLine({ type: "umami", bigQuery: undefined })).toBeUndefined();
    expect(bigQueryLine({ type: "ga4" })).toBeUndefined();
    expect(bigQueryLine({ type: "ga4", bigQuery: null })).toMatch(/^Not checked yet/);
    expect(bigQueryLine({ type: "ga4", bigQuery: { status: "ready", streaming: false } })).toBe(
      "Linked: each day's visits are copied from BigQuery once Google writes the day.",
    );
    expect(bigQueryLine({ type: "ga4", bigQuery: { status: "ready", streaming: true } })).toMatch(
      /streaming export/,
    );
    expect(
      bigQueryLine({ type: "ga4", bigQuery: { status: "no_link", streaming: false } }),
    ).toMatch(/^Not linked, so the numbers come from GA4's reports\./);
    for (const status of ["daily_off", "no_access", "pending", "error", "new_one"])
      expect(bigQueryLine({ type: "ga4", bigQuery: { status, streaming: false } })).not.toMatch(
        /_|GA4 Admin API|HTTP/,
      );
  });
});
