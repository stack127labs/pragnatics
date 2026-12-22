// Asking when someone reads a range (ga4RangeVisitors): a fresh kept answer, else one live ask with a time limit.

import { createHash } from "node:crypto";
import {
  Ga4Client,
  type Ga4Config,
  type Ga4Quota,
  ga4Config,
  ga4Key,
  HttpError,
  THRESHOLDING_NOTE,
} from "@pragnatics/connectors";
import { decryptSecret } from "@pragnatics/core";
import { today } from "@pragnatics/core/range";
import type { Database } from "@pragnatics/db";
import { and, eq } from "drizzle-orm";
import { connectorKeys } from "../credentials.ts";
import { describeError } from "../engine.ts";
import { knownCode } from "../errors.ts";
import { ga4ZoneOn } from "../ga4-zones.ts";
import {
  addDays,
  daysIn,
  groupOnly,
  LEFT_OUT_MS,
  LONG_KEPT_MS,
  LONG_RANGE_DAYS,
  lowBudget,
  NOT_ISO_WEEKS,
  RANGE_BACKGROUND_MS,
  RANGE_TIMEOUT_MS,
  type RangeVisitorsAnswer,
  type RangeVisitorsAsk,
  STEP_WINDOWS_MAX,
  type StepVisitorsAnswer,
  type StepVisitorsAsk,
  syncState,
} from "./ask.ts";
import { hourFilter, windowed } from "./exact-hours.ts";
import { type Kept, keep, keptRow, settledRange } from "./kept.ts";
import { rangeQuestion } from "./question.ts";
import {
  keepSteps,
  keptAnswers,
  keptWindows,
  type Span,
  STEP_DIMENSIONS,
  stepSpan,
  stepStart,
} from "./steps.ts";

/** The property's zone on each day (a day before a zone change keeps the old one). */
const zoneOf = (raw: Record<string, unknown>, config: Ga4Config) => (day: string) =>
  ga4ZoneOn(raw, day, config.timeZone);

// ---------------------------------------------------------------------------
// Asking when someone reads a range
// ---------------------------------------------------------------------------

/**
 * Chart steps when the missing ones could not be asked (a pause, a failure,
 * a late answer): the exact steps from fresh kept answers are still given,
 * and the others keep their range with the reason (`missing`). None kept: the
 * reason alone.
 */
function partly(
  visitors: Record<string, number>,
  visits: Record<string, number>,
  reason: string,
  counted: { countedAt?: string } = {},
): StepVisitorsAnswer {
  if (!Object.keys(visitors).length && !Object.keys(visits).length) return { reason };
  return { visitors, visits, saved: false, missing: reason, ...counted };
}

export interface RangeVisitorsOptions {
  db: Database;
  /** Decrypts the connector keys (PRAGNATICS_SECRET_KEY). */
  secretKey: string;
  /** Default 4 seconds. */
  timeoutMs?: number;
  /** How long an ask goes on after the read stopped waiting (default RANGE_BACKGROUND_MS). */
  backgroundMs?: number;
  now?: () => Date;
  /** Tests point the client at a local GA4. */
  createClient?: (key: ReturnType<typeof ga4Key>, config: Ga4Config) => Ga4Client;
}

/**
 * The function the stats layer calls (StatsStores.rangeVisitors): a kept
 * answer when fresh, else one live ask to GA4. Its `steps` answers a chart's
 * steps the same way, with one report for all of them. Never throws.
 *
 * A read waits for GA4 at most `timeoutMs`; the ask itself goes on in the
 * background for up to `backgroundMs` and keeps GA4's answer, so the next
 * read is exact. When the ask fails or is late, the caller keeps the range
 * from the stored days: an answer kept earlier that is no longer fresh (read
 * before the latest job that read its days again) is not exact any more, so
 * it never stands in.
 * `settle()` waits for the asks still going on (tests).
 */
export function ga4RangeVisitors(options: RangeVisitorsOptions) {
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? RANGE_TIMEOUT_MS;
  const backgroundMs = Math.max(options.backgroundMs ?? RANGE_BACKGROUND_MS, timeoutMs);
  /** Asks and writes still going on, read or not. */
  const running = new Set<Promise<unknown>>();
  /** Follows work nobody waits for, until it ends (never unhandled). */
  const track = (work: Promise<unknown>) => {
    const done = work.then(
      () => {},
      () => {},
    );
    running.add(done);
    void done.then(() => running.delete(done));
    return done;
  };
  /**
   * No live asks until then, with the reason: per connector (a refused key)
   * and per GA4 property (`property:<id>`: GA4's quota answer, tokens half used).
   */
  const paused = new Map<string, { until: Date; reason: string }>();
  /** One signed-in client per connector and key. */
  const clients = new Map<string, Ga4Client>();
  /** Identical questions asked at once share one ask. */
  const inflight = new Map<string, Promise<unknown>>();
  /**
   * Asks go to GA4 one at a time per property, each after the one before has
   * answered: so the pause a quota answer sets is seen by the next ask.
   */
  const lanes = new Map<string, Promise<void>>();
  /**
   * Questions of exact hours GA4 answered with data left out (a long range
   * whose hour filter GA4 groups into "(other)"): not asked again until then,
   * so each read does not spend its time limit on the same incomplete answer
   * (the stats layer asks the whole days instead).
   */
  const leftOut = new Map<string, { until: number; reason: string }>();
  const pause = (id: string, until: Date, reason: string) => paused.set(id, { until, reason });
  const pausedNow = (ids: string[], at: Date) =>
    ids.map((id) => paused.get(id)).find((p) => p && p.until > at);

  /** Waits for the property's earlier asks; false when the deadline came first. */
  async function turn(property: string, deadline: AbortSignal) {
    const before = lanes.get(property) ?? Promise.resolve();
    let release = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = before.then(() => mine);
    lanes.set(property, chain);
    // The lane is dropped only once every ask in it has finished: a waiter
    // that gave up early must not let the next ask skip a running one.
    const done = () => {
      release();
      void chain.then(() => {
        if (lanes.get(property) === chain) lanes.delete(property);
      });
    };
    const timedOut = await new Promise<boolean>((resolve) => {
      if (deadline.aborted) return resolve(true);
      const onAbort = () => resolve(true);
      deadline.addEventListener("abort", onAbort, { once: true });
      before.then(() => {
        deadline.removeEventListener("abort", onAbort);
        resolve(false);
      });
    });
    return { timedOut, done };
  }

  /**
   * One request to GA4 for the connector, in the property's lane: the pauses,
   * the sync's wait, the key and the client, GA4's answer (`send`), the low
   * budget pause, then `store` (kept for later reads; awaited within the
   * read's time, `reading`: a write still running then finishes on its own).
   * `deadline` and `within` bound the ask, which goes on after the read.
   */
  async function live<T>(
    c: RangeVisitorsAsk["connector"],
    config: Ga4Config,
    deadline: AbortSignal,
    within: Within,
    reading: Within,
    send: (
      client: Ga4Client,
    ) => Promise<{ value: T; quota: Ga4Quota | null; incomplete: string | null }>,
    store: (value: T, at: Date) => Promise<void>,
  ): Promise<{ value: T } | { reason: string; incomplete?: boolean }> {
    const { db } = options;
    const property = `property:${config.propertyId}`;
    const { timedOut, done } = await turn(property, deadline);
    try {
      if (timedOut) throw deadline.reason;
      // Checked right before sending: an earlier ask may have paused asks.
      const at = now();
      const stop = pausedNow([c.id, property], at);
      if (stop) return { reason: stop.reason };
      // The sync is waiting for GA4 (quota or server errors): so do live asks.
      const [wait] = await within(
        db
          .select({ cursor: syncState.cursor })
          .from(syncState)
          .where(and(eq(syncState.connectorId, c.id), eq(syncState.stream, "properties"))),
      );
      if (wait?.cursor && wait.cursor > at)
        return {
          reason: `GA4 asked Pragnatics to wait until ${wait.cursor.toISOString()} (token budget or server errors)`,
        };
      const [key] = await within(connectorKeys(db, c.id));
      if (!key) return { reason: "the connector has no saved key" };
      const secret = decryptSecret(key.secretEncrypted, options.secretKey);
      const id = `${c.id}|${createHash("sha256").update(key.secretEncrypted).digest("hex")}`;
      let client = clients.get(id);
      if (!client) {
        client = (
          options.createClient ??
          ((k, cfg) =>
            new Ga4Client({
              key: k,
              serviceLevel: cfg.serviceLevel,
              timeoutMs: backgroundMs,
              retryMs: 500,
            }))
        )(ga4Key(secret), config);
        clients.set(id, client);
      }
      let answer: { value: T; quota: Ga4Quota | null; incomplete: string | null };
      try {
        answer = await within(send(client));
      } catch (error) {
        // GA4 did not take this question (HTTP 400, such as INVALID_ARGUMENT
        // for a filter too long or one it can't read). The key is fine (a
        // refused key is 401 or 403; Google's token answers are 401 too), so
        // only this question fails: no pause, the client is kept.
        if (error instanceof HttpError && error.status === 400) {
          const code = knownCode(error.message);
          return {
            reason: `GA4 did not accept this question (HTTP 400${code ? ` ${code}` : ""}); the key works, and other questions are still asked`,
          };
        }
        clients.delete(id);
        if (error instanceof HttpError && (error.status === 429 || error.status === 503)) {
          const until = new Date(at.getTime() + Math.max(60_000, error.retryAfter ?? 3_600_000));
          const reason = `GA4 asked Pragnatics to wait (token budget or server errors) until ${until.toISOString()}`;
          pause(property, until, reason);
          return { reason };
        }
        if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
          const reason = "GA4 refused the connector's key";
          pause(c.id, new Date(at.getTime() + 15 * 60_000), reason);
          return { reason };
        }
        throw error;
      }
      const low = lowBudget(answer.quota, config.serviceLevel, at);
      // A client that saw a low budget refuses every later call with its old
      // wait: drop it, so the ask after the pause starts with a new one.
      if (low) clients.delete(id);
      if (low)
        pause(
          property,
          low,
          `half or less of the property's GA4 tokens are left, so Pragnatics keeps them for the sync until ${low.toISOString()}`,
        );
      // GA4 says it left data out (sampling, an "(other)" row, truncation,
      // an empty reason, rows past one page): not exact, so neither kept nor
      // given; the stats layer keeps its range and says why.
      if (answer.incomplete) return { reason: answer.incomplete, incomplete: true };
      // Kept for later reads, awaited only within the read's time (a write
      // still running then finishes on its own). Not kept (late or failed):
      // the next read asks again.
      const kept = within(store(answer.value, at));
      track(kept);
      try {
        await reading(kept);
      } catch {
        // Late: the answer is given now.
      }
      return { value: answer.value };
    } finally {
      done();
    }
  }

  /**
   * The deadline of one read, and how a failure reads; `background`: the
   * longer deadline of its ask to GA4, which goes on after the read stopped
   * waiting (`asking`, `failedAsk`). `stop` (the ask's `signal`): the
   * caller stops waiting for GA4 then (`waiting`), though not for kept
   * answers.
   */
  function read(stop?: AbortSignal) {
    // The time limit counts from here: reading the question and kept answers,
    // waiting for earlier asks and GA4's answer all fit in it.
    const deadline = AbortSignal.timeout(timeoutMs);
    const within = bound(deadline);
    const waitUntil = stop ? AbortSignal.any([deadline, stop]) : deadline;
    const background = AbortSignal.timeout(backgroundMs);
    const asking = bound(background);
    // Keeping GA4's answer is awaited only until a little before the
    // deadline, so an answer that came in time is given in time.
    const storing = bound(AbortSignal.timeout(timeoutMs - Math.min(250, timeoutMs / 4)));
    const failedIn = (signal: AbortSignal, ms: number) => (error: unknown) =>
      signal.aborted || isTimeout(error)
        ? { reason: `GA4 did not answer within ${ms / 1000} seconds` }
        : { reason: `GA4 could not be asked: ${describeError(error).slice(0, 200)}` };
    return {
      deadline,
      within,
      waiting: bound(waitUntil),
      failed: (error: unknown) =>
        stop?.aborted && !deadline.aborted
          ? { reason: "GA4 did not answer in time; Pragnatics goes on asking, for the next view" }
          : failedIn(deadline, timeoutMs)(error),
      background,
      asking,
      storing,
      failedAsk: failedIn(background, backgroundMs),
    };
  }

  /**
   * Identical questions asked at once share one ask, which goes on after
   * every read stopped waiting; each read waits within its own time limit.
   */
  function shared<T>(same: string, within: Within, ask: () => Promise<T>): Promise<T> {
    const there = inflight.get(same) as Promise<T> | undefined;
    if (there) return within(there);
    const mine = ask();
    inflight.set(same, mine);
    void track(mine).then(() => inflight.delete(same));
    return within(mine);
  }

  /** An ask nobody else shares, going on after the read stopped waiting. */
  const alone = <T>(within: Within, ask: () => Promise<T>) =>
    shared(`alone|${Math.random()}`, within, ask);

  const range = async (ask: RangeVisitorsAsk): Promise<RangeVisitorsAnswer> => {
    const { db } = options;
    const c = ask.connector;
    if (c.type !== "ga4")
      return { reason: "this connector cannot be asked for a range's visitors", quiet: true };
    const { within, waiting, failed, background, asking, storing, failedAsk } = read(ask.signal);
    try {
      const config = ga4Config(c.config);
      const base = await within(rangeQuestion(db, ask));
      if (typeof base === "string") return { reason: base };
      // Exact hours: the hours of the asked days outside the window left out.
      const q = ask.window
        ? windowed(base, hourFilter(ask.start, ask.end, ask.window, zoneOf(c.config, config)))
        : base;
      if (q.never) return { visitors: 0, visits: 0, saved: false };
      const lastDay = addDays(ask.end, -1);
      const saved = await within(
        keptRow(db, c.id, ask.start, lastDay, q.key, ask.visits !== false),
      );
      if (saved?.fresh) return { ...saved.kept, saved: true };
      // A page group's long range: GA4's count of the same question and days
      // within LONG_KEPT_MS stands in so a read doesn't ask GA4 again for it in between.
      if (
        saved &&
        groupOnly(ask) &&
        daysIn(ask.start, lastDay) >= LONG_RANGE_DAYS &&
        now().getTime() - saved.readAt.getTime() <= LONG_KEPT_MS
      )
        return { ...saved.kept, saved: true, countedAt: saved.readAt.toISOString() };
      const same = `${c.id}|${ask.start}|${lastDay}|${q.key}`;
      const known = ask.window ? leftOut.get(same) : undefined;
      if (known && known.until > now().getTime()) return { reason: known.reason };
      const stop = pausedNow([c.id, `property:${config.propertyId}`], now());
      if (stop) return { reason: stop.reason };
      // The read waits within its deadline; the ask (every wait in live())
      // within the longer background one, and keeps GA4's answer.
      const answer = await shared(same, waiting, async (): Promise<RangeVisitorsAnswer> => {
        const a = await live(
          c,
          config,
          background,
          asking,
          storing,
          async (client) => {
            const r = await client.rangeUsers(
              config.propertyId,
              ask.start,
              lastDay,
              q.metric,
              q.filter,
              background,
            );
            return {
              value: { visitors: Math.round(r.users), visits: Math.round(r.sessions) },
              quota: r.quota,
              incomplete: r.incomplete,
            };
          },
          (value, at) =>
            keep(
              db,
              c.id,
              ask.start,
              lastDay,
              q,
              value,
              settledRange(lastDay, config.timeZone, at),
              at,
            ),
        ).catch(failedAsk);
        if ("incomplete" in a && a.incomplete && ask.window)
          leftOut.set(same, { until: now().getTime() + LEFT_OUT_MS, reason: a.reason });
        return "value" in a ? { ...a.value, saved: false } : { reason: a.reason };
      }).catch(failed);
      return answer;
    } catch (error) {
      return failed(error);
    }
  };

  /**
   * Every chart step's visitors in one GA4 report with the step's time
   * dimension: kept answers when fresh (each step is kept as the answer for
   * its days, as a range's), else one ask for the steps from the first to the
   * last one missing.
   */
  /**
   * Chart steps with exact instants: one
   * question per step (hourFilter), kept like a range's, the missing ones
   * asked 5 to a batchRunReports request, at most STEP_WINDOWS_MAX a read.
   */
  const windowSteps = async (
    ask: StepVisitorsAsk,
    windows: NonNullable<StepVisitorsAsk["windows"]>,
  ): Promise<StepVisitorsAnswer> => {
    const { db } = options;
    const c = ask.connector;
    const { within, waiting, failed, background, asking, storing, failedAsk } = read(ask.signal);
    try {
      const config = ga4Config(c.config);
      const zoneOn = zoneOf(c.config, config);
      const base = await within(rangeQuestion(db, ask));
      if (typeof base === "string") return { reason: base };
      const dayOf = (ms: number) =>
        today(
          zoneOn(today(zoneOn(today(config.timeZone, new Date(ms))), new Date(ms))),
          new Date(ms),
        );
      const list = [...new Set(ask.steps)].flatMap((key) => {
        const w = windows[key];
        if (!w) return [];
        const start = dayOf(Date.parse(w.from));
        const lastDay = dayOf(Date.parse(w.to) - 1);
        const q = windowed(base, hourFilter(start, addDays(lastDay, 1), w, zoneOn));
        return [{ key, start, lastDay, q }];
      });
      const visitors: Record<string, number> = {};
      const visits: Record<string, number> = {};
      if (base.never) {
        for (const x of list) visitors[x.key] = visits[x.key] = 0;
        return { visitors, visits, saved: false };
      }
      const saved = await within(keptWindows(db, c.id, list, ask.visits !== false));
      const missing = list.filter((x) => {
        const v = saved.get(x.q.key + x.start + x.lastDay);
        if (v === undefined) return true;
        visitors[x.key] = v.visitors;
        if (v.visits !== undefined) visits[x.key] = v.visits;
        return false;
      });
      if (!missing.length) return { visitors, visits, saved: true };
      const stop = pausedNow([c.id, `property:${config.propertyId}`], now());
      if (stop) return partly(visitors, visits, stop.reason);
      const asked = missing.slice(0, STEP_WINDOWS_MAX);
      const a = await alone(waiting, () =>
        live(
          c,
          config,
          background,
          asking,
          storing,
          async (client) => {
            const batches: (typeof asked)[] = [];
            for (let i = 0; i < asked.length; i += 5) batches.push(asked.slice(i, i + 5));
            const answers = await Promise.all(
              batches.map((b) =>
                client.batchRangeUsers(
                  config.propertyId,
                  b.map((x) => ({
                    startDate: x.start,
                    endDate: x.lastDay,
                    metric: x.q.metric,
                    filter: x.q.filter,
                  })),
                  background,
                ),
              ),
            );
            const value = new Map<string, Required<Kept> | string>();
            let quota: Ga4Quota | null = null;
            batches.forEach((b, i) => {
              const r = answers[i];
              if (r?.quota) quota = r.quota;
              b.forEach((x, j) => {
                const n = r?.[j];
                if (!n) return;
                value.set(
                  x.key,
                  n.incomplete ?? { visitors: Math.round(n.users), visits: Math.round(n.sessions) },
                );
              });
            });
            return { value, quota, incomplete: null };
          },
          async (value, at) => {
            for (const x of asked) {
              const v = value.get(x.key);
              if (v && typeof v !== "string")
                await keep(
                  db,
                  c.id,
                  x.start,
                  x.lastDay,
                  x.q,
                  v,
                  settledRange(x.lastDay, config.timeZone, at),
                  at,
                );
            }
          },
        ).catch(failedAsk),
      ).catch(failed);
      if (!("value" in a)) return partly(visitors, visits, a.reason);
      const why: string[] = [];
      for (const x of asked) {
        const v = a.value.get(x.key);
        if (v === undefined) continue;
        if (typeof v === "string") why.push(v);
        else {
          visitors[x.key] = v.visitors;
          visits[x.key] = v.visits;
        }
      }
      if (missing.length > asked.length)
        why.push(
          `GA4 is asked for at most ${STEP_WINDOWS_MAX} chart steps of exact hours at a time; the others are asked when the chart is read again`,
        );
      return {
        visitors,
        visits,
        saved: false,
        ...(why.length ? { missing: [...new Set(why)].join("; ") } : {}),
      };
    } catch (error) {
      return failed(error);
    }
  };

  const steps = async (ask: StepVisitorsAsk): Promise<StepVisitorsAnswer> => {
    const { db } = options;
    const c = ask.connector;
    if (c.type !== "ga4")
      return { reason: "this connector cannot be asked for a range's visitors", quiet: true };
    if (ask.windows) return windowSteps(ask, ask.windows);
    if (ask.step === "hour") return { reason: "hour steps are asked only with their exact hours" };
    const step = ask.step;
    const { within, waiting, failed, background, asking, storing, failedAsk } = read(ask.signal);
    try {
      const config = ga4Config(c.config);
      // GA4's week dimension is the ISO week (Monday to Sunday): a project
      // whose weeks start on another day can't have its week steps from it.
      if (
        step === "week" &&
        ask.steps.some((first) => new Date(`${first}T00:00:00Z`).getUTCDay() !== 1)
      )
        return { reason: NOT_ISO_WEEKS };
      const spans: Span[] = [...new Set(ask.steps)].sort().flatMap((first) => {
        const s = stepSpan(step, first, ask);
        return s ? [{ first, start: s.start, lastDay: addDays(s.end, -1) }] : [];
      });
      const q = await within(rangeQuestion(db, ask));
      if (typeof q === "string") return { reason: q };
      if (q.never) {
        const zeros = () => Object.fromEntries(spans.map((s) => [s.first, 0]));
        return { visitors: zeros(), visits: zeros(), saved: false };
      }
      // A page group's weeks and months of a long chart (LONG_RANGE_DAYS or
      // more): GA4's count within LONG_KEPT_MS stands in.
      const since =
        step !== "day" &&
        groupOnly(ask) &&
        daysIn(ask.start, addDays(ask.end, -1)) >= LONG_RANGE_DAYS
          ? new Date(now().getTime() - LONG_KEPT_MS)
          : undefined;
      const saved = await within(keptAnswers(db, c.id, q.key, spans, ask.visits !== false, since));
      const visitors: Record<string, number> = {};
      const visits: Record<string, number> = {};
      const missing: Span[] = [];
      let countedAt: Date | undefined;
      for (const s of spans) {
        const v = saved.get(`${s.start}|${s.lastDay}`);
        if (v === undefined) missing.push(s);
        else {
          visitors[s.first] = v.visitors;
          if (v.visits !== undefined) visits[s.first] = v.visits;
          if (v.countedAt && (!countedAt || v.countedAt < countedAt)) countedAt = v.countedAt;
        }
      }
      const counted = countedAt ? { countedAt: countedAt.toISOString() } : {};
      const head = missing[0];
      const tail = missing.at(-1);
      if (!head || !tail) return { visitors, visits, saved: true, ...counted };
      const stop = pausedNow([c.id, `property:${config.propertyId}`], now());
      if (stop) return partly(visitors, visits, stop.reason, counted);
      // The steps from the first missing one to the last: GA4 cuts the edge
      // steps to the asked days, as the chart does.
      const asked = spans.filter((s) => s.first >= head.first && s.first <= tail.first);
      const same = `${c.id}|${step}|${head.start}|${tail.lastDay}|${q.key}`;
      const a = await shared(same, waiting, () =>
        live(
          c,
          config,
          background,
          asking,
          storing,
          async (client) => {
            const r = await client.stepUsers(
              config.propertyId,
              head.start,
              tail.lastDay,
              STEP_DIMENSIONS[step],
              q.metric,
              q.filter,
              background,
            );
            const users = new Map<string, Required<Kept>>();
            for (const [key, n] of r.users) {
              const first = stepStart(step, key);
              if (first === null)
                throw new Error(
                  `GA4 gave a ${STEP_DIMENSIONS[step]} Pragnatics cannot read: ${key}`,
                );
              users.set(first, {
                visitors: Math.round(n),
                visits: Math.round(r.sessions.get(key) ?? 0),
              });
            }
            return {
              value: { users, thresholded: r.thresholded },
              quota: r.quota,
              incomplete: r.incomplete,
            };
          },
          (value, at) =>
            keepSteps(
              db,
              c.id,
              // Thresholded: only the steps GA4 gave are exact.
              value.thresholded ? asked.filter((s) => value.users.has(s.first)) : asked,
              value.users,
              q,
              config.timeZone,
              at,
            ),
        ).catch(failedAsk),
      ).catch(failed);
      if (!("value" in a)) return partly(visitors, visits, a.reason, counted);
      // A step without a row had no users, unless the report is subject to
      // thresholding: then GA4 may have withheld it, so it keeps its range
      // (live() turns a report that left data out into a reason).
      for (const s of asked) {
        const n = a.value.users.get(s.first);
        if (n !== undefined) {
          visitors[s.first] = n.visitors;
          visits[s.first] = n.visits;
        } else if (!a.value.thresholded) {
          visitors[s.first] = 0;
          visits[s.first] = 0;
        }
      }
      const withheld = missing.some((s) => visitors[s.first] === undefined);
      return {
        visitors,
        visits,
        saved: false,
        ...(withheld ? { missing: THRESHOLDING_NOTE } : {}),
        ...counted,
      };
    } catch (error) {
      return failed(error);
    }
  };

  /** Waits for every ask still going on (each ends by its background deadline). */
  const settle = async () => {
    while (running.size) await Promise.all([...running]);
  };

  return Object.assign(range, { steps, settle });
}

/** Waits for a promise, or rejects once the deadline passes (the work goes on, unawaited). */
type Within = <T>(work: Promise<T>) => Promise<T>;

const isTimeout = (error: unknown) =>
  (error as Error)?.name === "TimeoutError" || (error as Error)?.name === "AbortError";

function bound(deadline: AbortSignal): Within {
  return <T>(work: Promise<T>) => {
    // A failure after the deadline is nobody's answer: never unhandled.
    work.catch(() => {});
    if (deadline.aborted) return Promise.reject(deadline.reason);
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(deadline.reason);
      deadline.addEventListener("abort", onAbort, { once: true });
      work.then(
        (v) => {
          deadline.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          deadline.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  };
}
