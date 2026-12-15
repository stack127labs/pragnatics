// GA4's own visitors of every page group, asked ahead.
//
// Visitors never add up across days or pages, so a page group's visitors on
// GA4's totals days come only from GA4 itself. Asked live, a big group (2,000
// pages, a 95,000-character filter) takes GA4 2 to 3 seconds per report, so a
// chart's steps and the compared period often miss the 4-second limit and
// show only a range. So after each daily job the worker asks GA4, for every
// page group of every project linked to the connector:
//
// - its users and sessions per day, per ISO week and per month: one report
//   per kind with GA4's time dimension (`date`, `isoYearIsoWeek`,
//   `yearMonth`) and the same question as a live group ask (rangeQuestion:
//   the group's pagePath patterns, split into an orGroup when long, and
//   eventName = page_view). Each step is kept in totals_range_visitors as the
//   answer for its own days, under the question's hash: exactly the row a
//   chart step or a range of that day, week or month reads before asking
//   live. A group whose pages or rules change has a new hash, so its new
//   question is asked from scratch (old rows are no longer read).
// - the whole-day ranges of the presets people open most (GROUP_PRESET_TIERS:
//   last 30 days, then last 7 days, this month and last month, then last 90
//   days and all time) and their previous periods, in each linked project's
//   dates as GA4's days: the group page's tiles and the groups list. Every
//   group's default range (last 30 days and its previous period) goes before
//   any group's other presets. Up to 5 ranges go in one batchRunReports
//   request (fewer requests and waits; GA4 still counts each report's tokens).
//
// Days are GA4's (the property's time zone): a project in another time zone
// reads its group visitors per GA4 day (the stats layer says so in one note),
// so the question and its key are the same whatever the project's time zone.
// Except one project day (today, yesterday, their compared days, this month
// on its first day): the stats layer asks its exact hours when the project's
// days cut GA4's (askRange in packages/stats), so it is asked ahead as that
// same question (projectDaysAsk in @pragnatics/core, as aheadRanges does for the
// site), and when GA4 leaves data out of the hours, the whole GA4 day the
// stats layer then falls back to.
// Answers of final days (older than GA4's 48 hours of changes) are kept for
// good; others only while read after the daily job and after the latest
// write of each of their days (freshAnswer), so the recent days, the running
// week and month are asked again after each daily job, and after each today
// job every preset without a fresh answer (the ones that hold its days, a
// whole week or month too, and the ones new since the project's day began:
// their previous periods) and the steps of its days (day steps, and the week
// and month that hold them), as far as the run's GA4 tokens allow
// (todayTokens: half of each budget's room above the guard, spread over the
// today jobs left before it resets; GA4's own count of each request, the
// next one estimated) and at most GROUP_TODAY_MAX reports: every group's
// last 30 days first (within GROUP_TIER0_SHARE of the tokens), then the day
// steps (the charts of last 7 and 30 days), the second tier, the week and
// month steps, the third tier, then the first tier left over; in each, the
// one read longest ago (or never) first, and a range that doesn't fit is
// left for the next run while cheaper ones go on. What is not asked then is
// asked live when read (the groups list waits for GA4 a few seconds in all,
// packages/stats GROUP_CARDS_GA4_MS) or after the next daily job.
// After a daily job the presets' share of the run (GROUP_PRESET_SHARE) is
// split: up to GROUP_TIER0_SHARE of it for every group's last 30 days, the
// rest for the other presets of every group, the one read longest ago (or
// never) first, so each (group, preset) is refreshed in turn even when the
// cap is reached every run. In both, groups go in groupOrder (the GROUP_TOP
// most viewed, by most visitors in their kept answers of the last 30 days,
// first in every run, then the others in a ring that moves on every
// GROUP_TURN_MS by as many groups as fit in a today run's first tier part
// besides them).
// History is asked once, newest first, within RANGE_GROUP_MAX reports a run (the presets first,
// within GROUP_PRESET_SHARE of them, then each group's recent steps, then
// history), GROUP_ASK_MS of a run and half of a token budget (lowBudget,
// checked before every request): what is not asked is asked on the next run.
// A question GA4 does not accept (HTTP 400, or a row the client can't read)
// fails only its own group for the run: a request of several is asked again
// one range at a time, and the others go on. A pause (GA4's 429 or quota, the
// client's own stop, a refused key, server errors) or the run's time stops it.
// The worker asks after the today job, so asking ahead never delays it.

import {
  type Ga4Client,
  type Ga4Config,
  type Ga4Quota,
  ga4Budget,
  HttpError,
  nextPacificMidnight,
  ServiceFormatError,
} from "@pragnatics/connectors";
import {
  addDays,
  compareRange,
  type Preset,
  presetRange,
  today,
  type WeekStart,
} from "@pragnatics/core/range";
import { projectDaysAsk } from "@pragnatics/core/zone-ask";
import { analyticsConnector, type Database, schema } from "@pragnatics/db";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { describeError } from "./engine.ts";
import { inSpans } from "./ga4-bigquery.ts";
import {
  GA4_REGEX_MAX_TOTAL_CHARS,
  hourDays,
  hourFilter,
  type Kept,
  keep,
  keepSteps,
  keptAnswer,
  keptAnswers,
  keptReads,
  lowBudget,
  RANGE_BUDGET_SHARE,
  type RangeQuestion,
  rangeQuestion,
  regexSize,
  type Span,
  STEP_DIMENSIONS,
  type StepKind,
  settledRange,
  stepSpan,
  stepStart,
  storedExactly,
  windowed,
} from "./ga4-range-visitors.ts";

/** Reports a run asks at most (the rest next run). */
export const RANGE_GROUP_MAX = 200;
/**
 * Reports asked at most after a today job, whatever the token budget allows
 * (todayTokens): a site with hundreds of page groups (or GA4 counting few
 * tokens) still sends at most 20 requests (5 reports each), a few seconds
 * each, so the 15-minute job stays small.
 */
export const GROUP_TODAY_MAX = 100;
/** Today jobs an hour (GA4_TODAY_MS: every 15 minutes). */
export const GROUP_TODAY_RUNS_PER_HOUR = 4;
/**
 * The share of a token budget's room above the guard (lowBudget keeps
 * RANGE_BUDGET_SHARE of each for the sync) the page groups' asks after a
 * today job may use, spread over the today jobs left before the budget
 * resets: the other half stays for the site's own syncs, its asks ahead, the
 * daily job and people's live reads, so the guard is not reached by them.
 */
export const GROUP_TODAY_SHARE = 0.5;
/**
 * A report's tokens, estimated before it is sent: GROUP_REPORT_TOKENS, and
 * GROUP_DAY_TOKENS per day of its range (a large group's report, as GA4
 * counted on a live property: about 10 for 7 days, 25 for 30, 65 for 90 and
 * 290 for 433, so about 5 and 0.65 a day). After the first answers, the
 * run's own measure of the tokens per day is used, at most GROUP_DAY_TOKENS.
 */
export const GROUP_REPORT_TOKENS = 5;
export const GROUP_DAY_TOKENS = 1;

/**
 * The GA4 tokens the page groups' asks after one today job may use: of each
 * budget GA4 reported last (per property a day and an hour, per Google
 * project an hour), GROUP_TODAY_SHARE of what is left above the guard
 * (RANGE_BUDGET_SHARE of the budget), divided by the today jobs left before
 * it resets (midnight Pacific Time for the day, the next hour for the
 * hours); the smallest of the three. No quota known yet: the same with every
 * budget whole (a day: 200,000 / 2 / 96 runs / 2, about 520 tokens a job;
 * Analytics 360: ten times more).
 */
export function todayTokens(quota: Ga4Quota | null, serviceLevel: string, now: Date): number {
  const budget = ga4Budget(serviceLevel);
  const runs = (until: Date) =>
    Math.max(1, Math.ceil((until.getTime() - now.getTime()) / GROUP_TURN_MS));
  const room = (part: { remaining: number } | null | undefined, limit: number, until: Date) =>
    ((part ? part.remaining : limit) - limit * RANGE_BUDGET_SHARE) / runs(until);
  const known = quota !== null;
  const hourEnd = new Date((Math.floor(now.getTime() / 3_600_000) + 1) * 3_600_000);
  const day = known
    ? room(quota.tokensPerDay, budget.day, nextPacificMidnight(now))
    : (budget.day * (1 - RANGE_BUDGET_SHARE)) / (24 * GROUP_TODAY_RUNS_PER_HOUR);
  const hour = known
    ? room(quota.tokensPerHour, budget.hour, hourEnd)
    : (budget.hour * (1 - RANGE_BUDGET_SHARE)) / GROUP_TODAY_RUNS_PER_HOUR;
  const projectHour = known
    ? room(quota.tokensPerProjectPerHour, budget.projectHour, hourEnd)
    : (budget.projectHour * (1 - RANGE_BUDGET_SHARE)) / GROUP_TODAY_RUNS_PER_HOUR;
  return Math.max(0, Math.floor(Math.min(day, hour, projectHour) * GROUP_TODAY_SHARE));
}
/** The share of RANGE_GROUP_MAX kept for the presets (the group page's tiles), asked first. */
export const GROUP_PRESET_SHARE = 0.5;
/**
 * The part of the presets' share for the first tier (every group's last 30
 * days and its previous period) when there are more than fit: the rest always
 * goes to the other presets in turns, so none of them waits for ever.
 */
export const GROUP_TIER0_SHARE = 2 / 3;
/** Time a run spends asking at most, so the run ends and the next one (the 15-minute today job) starts on time. */
export const GROUP_ASK_MS = 4 * 60_000;
/** Days of a day report: about a year and a quarter in one request (GA4 returns one row a day). */
export const GROUP_DAY_CHUNK = 460;
/**
 * The presets whose whole-day ranges are asked ahead for each group, with
 * their previous period, in tiers: every group's first tier (the app's
 * default range) before any group's second, and so on.
 */
export const GROUP_PRESET_TIERS: Preset[][] = [
  ["last_30_days"],
  ["last_7_days", "this_month", "last_month"],
  ["last_90_days", "all_time"],
];
export const GROUP_PRESETS: Preset[] = GROUP_PRESET_TIERS.flat();
/**
 * One-day presets asked (in the second tier) only as a project's exact hours
 * (presetRanges): as GA4's whole day they are a stored day step.
 */
export const GROUP_HOUR_PRESETS: Preset[] = ["today", "yesterday"];
/**
 * Ranges in one batchRunReports request (GA4 takes at most 5), with at most
 * GA4_REGEX_MAX_TOTAL_CHARS of page patterns in all: the size one question
 * may have, so a request of several large groups stays as quick as one.
 */
const BATCH = 5;
/**
 * Groups that go first in every run: the most viewed (the most visitors in
 * their kept answers of the last 30 days). The others follow in turns.
 */
export const GROUP_TOP = 2;
/** How often the others' turns move on: the today job's period (GA4_TODAY_MS). */
export const GROUP_TURN_MS = 15 * 60_000;

/**
 * The order groups go in a run, by their ids: the GROUP_TOP most viewed
 * (`visitors`, most first; a group with no kept answer yet is not ranked),
 * then the others in a ring that moves on `step` groups every GROUP_TURN_MS
 * and one more every day (so runs at the same time each day take turns too):
 * a cap reached every run still reaches every group within a few runs.
 */
export function groupOrder(
  ids: string[],
  visitors: Map<string, number>,
  now: Date,
  step: number,
): string[] {
  const top = ids
    .filter((id) => visitors.has(id))
    .sort((a, b) => (visitors.get(b) ?? 0) - (visitors.get(a) ?? 0) || a.localeCompare(b))
    .slice(0, GROUP_TOP);
  const rest = ids.filter((id) => !top.includes(id)).sort();
  if (!rest.length) return top;
  const ms = now.getTime();
  const turns = Math.floor(ms / GROUP_TURN_MS) * Math.max(1, step) + Math.floor(ms / 86_400_000);
  const shift = turns % rest.length;
  return [...top, ...rest.slice(shift), ...rest.slice(0, shift)];
}

/** A step report of one group. */
type Task = {
  /** The group's question (rangeQuestion key). */
  key: string;
  kind: StepKind;
  /** Its first to its last day (the most it asks: for the token estimate). */
  span: { start: string; lastDay: string };
  /** Lower runs first: recent steps of every group, then history. */
  order: number;
  /** The group's place in this run's order (groupOrder). */
  turn?: number;
  /** Asks with `c`: the run's context with its deadline's signal. */
  run: (c: AskContext) => Promise<boolean>;
};

/** A preset range of one group, asked in batches of BATCH. */
type PresetAsk = {
  /** GROUP_PRESET_TIERS: every group's tier 0 first. */
  tier: number;
  /** The group's place in this run's order (groupOrder). */
  turn: number;
  /** The question asked: the group's, or its exact hours (one project day cut from GA4's days). */
  q: RangeQuestion;
  /** Characters of page patterns in its filter (regexSize). */
  chars: number;
  start: string;
  lastDay: string;
  /** Exact hours: the group's question of the same dates as GA4's whole days, asked when the hours come back incomplete. */
  plain?: { q: RangeQuestion; start: string; lastDay: string };
  /** When its kept answer was read (ms; 0: never): the oldest go first after the first tier. */
  readAt: number;
};

type AskContext = Parameters<typeof askGroupVisitorsAhead>[0];

const nextMonth = (d: string) => {
  const [y = 0, m = 1] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
};
const mondayOf = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));

/** Every step of a kind from `first` to `last` (both days included), cut to them. */
export function stepsOf(kind: StepKind, first: string, last: string): Span[] {
  const range = { start: first, end: addDays(last, 1) };
  const out: Span[] = [];
  let at = kind === "day" ? first : kind === "week" ? mondayOf(first) : `${first.slice(0, 7)}-01`;
  while (at <= last) {
    const s = stepSpan(kind, at, range);
    if (s) out.push({ first: at, start: s.start, lastDay: addDays(s.end, -1) });
    at = kind === "day" ? addDays(at, 1) : kind === "week" ? addDays(at, 7) : nextMonth(at);
  }
  return out;
}

/**
 * Asks GA4 ahead for every page group's visitors (above). Never throws: a
 * failure only leaves those numbers to be asked live.
 */
export async function askGroupVisitorsAhead(ctx: {
  db: Database;
  connectorId: string;
  config: Ga4Config;
  client: Ga4Client;
  firstDay: string | null;
  /** The property's time zone on a day (ga4ZoneOn); left out: its time zone now. */
  zoneOn?: (day: string) => string;
  /** Days copied whole from BigQuery: the stats layer counts their day steps itself. */
  copied: [string, string][];
  now: () => Date;
  timeLeft: () => boolean;
  log: (message: string) => void;
  signal?: AbortSignal;
  /** Reports a run at most (a batch of presets counts each); left out: RANGE_GROUP_MAX. */
  max?: number;
  /** Time for asking, from the first request; left out: GROUP_ASK_MS. */
  askMs?: number;
  /**
   * After a today job (the first property day it read again): only the
   * presets without a fresh answer and the steps of its days, within the
   * run's tokens (todayTokens) and GROUP_TODAY_MAX reports.
   */
  from?: string;
}): Promise<{ asked: number; kept: number; groups: number; tooLarge: number }> {
  const out = { asked: 0, kept: 0, groups: 0, tooLarge: 0 };
  const max = ctx.max ?? (ctx.from ? GROUP_TODAY_MAX : RANGE_GROUP_MAX);
  const askMs = ctx.askMs ?? GROUP_ASK_MS;
  // A real deadline: a slow report is cut off at the end of the run's time, not only
  // checked before the next one starts.
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = () =>
    ctx.log(
      "GA4 group visitors: this run's time for asking ahead is used; the rest are asked later",
    );
  try {
    if (!ctx.firstDay || lowBudget(ctx.client.quota, ctx.config.serviceLevel, ctx.now()))
      return out;
    const first = ctx.firstDay;
    const tz = ctx.config.timeZone;
    const last = today(tz, ctx.now());
    const groups = await ctx.db
      .select({
        id: schema.pageGroups.id,
        projectId: schema.pageGroups.projectId,
        tz: schema.projects.timeZone,
        weekStart: schema.projects.weekStart,
      })
      .from(schema.pageGroups)
      .innerJoin(
        schema.projectConnectors,
        eq(schema.projectConnectors.projectId, schema.pageGroups.projectId),
      )
      .innerJoin(schema.projects, eq(schema.projects.id, schema.pageGroups.projectId))
      .where(eq(schema.projectConnectors.connectorId, ctx.connectorId));
    const tasks: Task[] = [];
    const connectors = new Map<string, Awaited<ReturnType<typeof analyticsConnector>>>();
    const asked: { g: (typeof groups)[number]; q: RangeQuestion }[] = [];
    for (const g of groups) {
      let connector = connectors.get(g.projectId);
      if (!connector) {
        connector = await analyticsConnector(ctx.db, g.projectId, ctx.connectorId);
        connectors.set(g.projectId, connector);
      }
      const q = await rangeQuestion(ctx.db, {
        projectId: g.projectId,
        connector,
        filters: [{ field: "group", values: [g.id] }],
      });
      if (typeof q === "string") {
        out.tooLarge++;
        continue;
      }
      if (q.never) continue;
      out.groups++;
      asked.push({ g, q });
    }
    const zoneOn = ctx.zoneOn ?? (() => tz);
    const hours = asked.length ? await hourDays(ctx.db, ctx.connectorId) : null;
    const exact = hours?.any ? { zoneOn, hasHours: (d: string) => !hours.lacking.has(d) } : null;
    // A today run's GA4 tokens (todayTokens), as GA4 counts them.
    const tokens = todayTokens(ctx.client.quota, ctx.config.serviceLevel, ctx.now());
    // The most viewed groups first, then the others taking turns
    // (groupOrder): as many move on each turn as fit in a today run's first
    // tier part besides them (each group's tier 0 ranges, about 30 days each).
    const tier0 = Math.max(
      1,
      ...asked.map((a) => presetRanges(ctx, a.g, first, exact).filter((r) => r.tier === 0).length),
    );
    const order = groupOrder(
      asked.map((a) => a.g.id),
      await recentVisitors(
        ctx,
        asked.map((a) => a.q.key),
        last,
      ).then(
        (v) =>
          new Map(
            asked.flatMap((a): [string, number][] => {
              const n = v.get(a.q.key);
              return n === undefined ? [] : [[a.g.id, n]];
            }),
          ),
      ),
      ctx.now(),
      Math.floor(
        Math.min(
          GROUP_TODAY_MAX,
          (tokens * GROUP_TIER0_SHARE) / (GROUP_REPORT_TOKENS + 30 * GROUP_DAY_TOKENS),
        ) / tier0,
      ) - GROUP_TOP,
    );
    const presets = new Map<string, PresetAsk>();
    for (const { g, q } of asked) {
      const turn = order.indexOf(g.id);
      const { chars } = regexSize(q.filter);
      tasks.push(
        ...(ctx.from
          ? todayStepTasks(ctx, q, first, ctx.from, last)
          : stepTasks(ctx, q, first, last)
        ).map((t) => ({ ...t, turn })),
      );
      for (const r of presetRanges(ctx, g, first, exact)) {
        const lastDay = addDays(r.end, -1);
        // The same question the stats layer asks for those hours (its key).
        const asks = r.window ? windowed(q, hourFilter(r.start, r.end, r.window, zoneOn)) : q;
        // Two groups with the same pages and rules are one question.
        const id = `${asks.key}|${r.start}|${lastDay}`;
        if (!presets.has(id))
          presets.set(id, {
            tier: r.tier,
            turn,
            q: asks,
            chars,
            start: r.start,
            lastDay,
            readAt: 0,
            ...(r.plain
              ? { plain: { q, start: r.plain.start, lastDay: addDays(r.plain.end, -1) } }
              : {}),
          });
      }
    }
    tasks.sort((a, b) => a.order - b.order || (a.turn ?? 0) - (b.turn ?? 0));
    // Only the presets without a fresh answer, each with its read time.
    const open: PresetAsk[] = [];
    const questions = new Map<string, PresetAsk[]>();
    for (const r of presets.values())
      questions.set(r.q.key, [...(questions.get(r.q.key) ?? []), r]);
    for (const [key, mine] of questions) {
      const reads = await keptReads(ctx.db, ctx.connectorId, key, mine, true);
      for (const r of mine) {
        const read = reads.get(`${r.start}|${r.lastDay}`);
        if (read?.fresh) out.kept++;
        else open.push({ ...r, readAt: read?.readAt.getTime() ?? 0 });
      }
    }
    const firstTier = open.filter((r) => r.tier === 0).sort((a, b) => a.turn - b.turn);
    const oldestFirst = (a: PresetAsk, b: PresetAsk) => a.readAt - b.readAt || a.turn - b.turn;
    const until = ctx.now().getTime() + askMs;
    timer = setTimeout(() => deadline.abort(new Error("time for asking ahead is used")), askMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline.signal]) : deadline.signal;
    const run = { ...ctx, signal };
    let stopped = false;
    /** Whether the run may send another request (`stopped` once it must stop). */
    const go = () => {
      if (stopped) return false;
      if (deadline.signal.aborted || ctx.now().getTime() >= until) {
        timeUp();
        stopped = true;
      } else if (!ctx.timeLeft() || ctx.signal?.aborted) stopped = true;
      return !stopped;
    };
    /** After each request: stop while half or less of a token budget is left. */
    const budget = () => {
      if (!lowBudget(ctx.client.quota, ctx.config.serviceLevel, ctx.now())) return;
      ctx.log("GA4 group visitors: half of a token budget is used; the rest are asked later");
      stopped = true;
    };
    /** Questions GA4 did not accept in this run: not asked again until the next. */
    const refused = new Set<string>();
    /**
     * GA4 did not accept the question (HTTP 400) or gave a row the client
     * can't read: only that question fails. Anything else (a pause, a refused
     * key, server errors, the run's time) stops the run.
     */
    const notAccepted = (error: unknown) =>
      (error instanceof HttpError && error.status === 400) || error instanceof ServiceFormatError;
    const refuse = (key: string, error: unknown) => {
      refused.add(key);
      ctx.log(
        `GA4 group visitors: GA4 did not accept a page group's question; the others go on (${describeError(error).slice(0, 200)})`,
      );
    };
    /**
     * Tokens this run has used, as GA4 counted them (the client's tokensUsed;
     * a client that doesn't count: the estimate), and what its reports took,
     * for the estimates (GROUP_REPORT_TOKENS): the tokens per day beyond a
     * report's own, at most GROUP_DAY_TOKENS, less on a property whose
     * reports cost less.
     */
    let spent = 0;
    const measured = { tokens: 0, days: 0, reports: 0 };
    const perDay = () =>
      measured.reports > 0
        ? Math.min(
            GROUP_DAY_TOKENS,
            Math.max(0, measured.tokens - measured.reports * GROUP_REPORT_TOKENS) / measured.days,
          )
        : GROUP_DAY_TOKENS;
    const daysOf = (spans: { start: string; lastDay: string }[]) =>
      spans.reduce((n, r) => n + dayCount(r.start, r.lastDay), 0);
    /** The tokens `spans` (one report each) would take, estimated. */
    const cost = (spans: { start: string; lastDay: string }[]) =>
      spans.length * GROUP_REPORT_TOKENS + daysOf(spans) * perDay();
    const used = () => {
      const n = ctx.client.tokensUsed;
      return typeof n === "number" && Number.isFinite(n) ? n : 0;
    };
    /** Runs one request for `spans` (one report each), counting its tokens. */
    const counted = async <T>(
      spans: { start: string; lastDay: string }[],
      request: () => Promise<T>,
    ) => {
      const before = used();
      try {
        return await request();
      } finally {
        const n = used() - before;
        if (n > 0) {
          spent += n;
          measured.tokens += n;
          measured.days += daysOf(spans);
          measured.reports += spans.length;
        } else spent += cost(spans);
      }
    };
    /** After a today job: the tokens the part being asked may bring the run to (of `tokens`). */
    let tokensLimit = tokens;
    /**
     * Room for `spans` more reports besides `asking` not counted yet: within
     * `limit` reports and the cap, and after a today job within tokensLimit.
     */
    const room = (spans: { start: string; lastDay: string }[], asking: number, limit: number) =>
      out.asked + asking + spans.length <= Math.min(limit, max) &&
      (!ctx.from || spent + cost(spans) <= tokensLimit);
    /**
     * One request for `batch`, its complete answers kept; exact hours GA4
     * left data out of: their whole days in one more request, when not kept
     * and the run has room. Gives the reports of that request (0 or more).
     */
    const send = async (batch: PresetAsk[]): Promise<number> => {
      const answers = await counted(batch, () =>
        ctx.client.batchRangeUsers(
          ctx.config.propertyId,
          batch.map((r) => ({
            startDate: r.start,
            endDate: r.lastDay,
            metric: r.q.metric,
            filter: r.q.filter,
          })),
          signal,
        ),
      );
      const at = ctx.now();
      const keepAll = async (asks: Pick<PresetAsk, "q" | "start" | "lastDay">[], got = answers) => {
        for (const [i, r] of asks.entries()) {
          const a = got[i];
          // GA4 left data out: not exact, not kept (asked again next run, or live).
          if (!a || a.incomplete) continue;
          await keep(
            ctx.db,
            ctx.connectorId,
            r.start,
            r.lastDay,
            r.q,
            { visitors: Math.round(a.users), visits: Math.round(a.sessions) },
            settledRange(r.lastDay, ctx.config.timeZone, at),
            at,
          );
        }
      };
      await keepAll(batch);
      const whole: NonNullable<PresetAsk["plain"]>[] = [];
      for (const [i, r] of batch.entries())
        if (answers[i]?.incomplete && r.plain && room([...whole, r.plain], batch.length, max))
          if (
            (await keptAnswer(
              ctx.db,
              ctx.connectorId,
              r.plain.start,
              r.plain.lastDay,
              r.plain.q.key,
              true,
            )) === null
          )
            whole.push(r.plain);
      if (!whole.length || lowBudget(ctx.client.quota, ctx.config.serviceLevel, ctx.now()))
        return 0;
      const plain = await counted(whole, () =>
        ctx.client.batchRangeUsers(
          ctx.config.propertyId,
          whole.map((r) => ({
            startDate: r.start,
            endDate: r.lastDay,
            metric: r.q.metric,
            filter: r.q.filter,
          })),
          signal,
        ),
      );
      await keepAll(whole, plain);
      return whole.length;
    };
    /**
     * Asks `list` (presets without a fresh answer), BATCH to a request, while
     * the run has room (`limit` reports; after a today job also `tokensLimit`).
     * A range without room ends the part (`skip`: it is left for the next
     * run and the cheaper ones after it still go). Gives the ranges after the
     * one it stopped at (for a later part).
     */
    const askPresets = async (list: PresetAsk[], limit: number, skip = false) => {
      let next = 0;
      while (next < list.length && go()) {
        const batch: PresetAsk[] = [];
        let chars = 0;
        let full = false;
        while (next < list.length && batch.length < BATCH) {
          const r = list[next] as PresetAsk;
          if (refused.has(r.q.key)) {
            next++;
            continue;
          }
          // Too many pattern characters with it: it starts the next request.
          if (batch.length && chars + r.chars > GA4_REGEX_MAX_TOTAL_CHARS) break;
          if (!room([...batch, r], 0, limit)) {
            // No report left in the cap: the part ends.
            if (!skip || !room([], batch.length + 1, limit)) {
              full = true;
              break;
            }
            next++;
            continue;
          }
          next++;
          batch.push(r);
          chars += r.chars;
        }
        if (!batch.length) break;
        try {
          out.asked += batch.length + (await send(batch));
        } catch (error) {
          if (!notAccepted(error)) throw error;
          if (batch.length === 1) {
            out.asked++;
            refuse((batch[0] as PresetAsk).q.key, error);
          }
          // One question GA4 does not accept fails the whole request (no
          // report counted): each range alone once, the refused one left out.
          else
            for (const r of batch) {
              if (refused.has(r.q.key)) continue;
              if (!go()) return list.slice(next);
              out.asked++;
              try {
                out.asked += await send([r]);
              } catch (alone) {
                if (!notAccepted(alone)) throw alone;
                refuse(r.q.key, alone);
              }
              budget();
            }
        }
        budget();
        if (full) break;
      }
      return list.slice(next);
    };
    /** Runs step reports of `list` while the run has room (as askPresets, skipping). */
    const askSteps = async (list: Task[], limit: number) => {
      for (const t of list) {
        if (refused.has(t.key)) continue;
        if (out.asked >= Math.min(limit, max) || !go()) return;
        if (!room([t.span], 0, limit)) continue;
        try {
          if (await counted([t.span], () => t.run(run))) out.asked++;
          else out.kept++;
        } catch (error) {
          if (!notAccepted(error)) throw error;
          out.asked++;
          refuse(t.key, error);
        }
        budget();
      }
    };
    if (ctx.from) {
      // After a today job, within the run's tokens: every group's last 30
      // days first (groups in turns, up to GROUP_TIER0_SHARE of them), the
      // days it read as day steps (the charts of last 7 and 30 days), the
      // second tier, the running week and month as steps, the third tier,
      // then the first tier left over; the ones read longest ago first.
      tokensLimit = tokens * GROUP_TIER0_SHARE;
      const rest = await askPresets(firstTier, max);
      tokensLimit = tokens;
      await askSteps(
        tasks.filter((t) => t.kind === "day"),
        max,
      );
      await askPresets(open.filter((r) => r.tier === 1).sort(oldestFirst), max, true);
      await askSteps(
        tasks.filter((t) => t.kind !== "day"),
        max,
      );
      await askPresets(open.filter((r) => r.tier > 1).sort(oldestFirst), max, true);
      await askPresets(rest, max, true);
    } else {
      // After a daily job: the presets first, until their share of the cap is
      // asked: every group's first tier, groups in turns, within
      // GROUP_TIER0_SHARE of it; then the other presets, the one read
      // longest ago first, then the first tier left over. Then the steps;
      // then presets left over, if the cap has room.
      const share = Math.ceil(max * GROUP_PRESET_SHARE);
      const part = Math.ceil(share * GROUP_TIER0_SHARE);
      const ranges = [
        ...firstTier.slice(0, part),
        ...open
          .filter((r) => r.tier > 0)
          .sort((a, b) => a.readAt - b.readAt || a.tier - b.tier || a.turn - b.turn),
        ...firstTier.slice(part),
      ];
      const rest = await askPresets(ranges, share);
      await askSteps(tasks, max);
      await askPresets(rest, max);
    }
  } catch (error) {
    if (deadline.signal.aborted && !ctx.signal?.aborted) timeUp();
    else
      ctx.log(`GA4 group visitors: stopped asking ahead (${describeError(error).slice(0, 200)})`);
  } finally {
    clearTimeout(timer);
  }
  if (out.asked)
    ctx.log(`GA4 group visitors: ${out.asked} reports for ${out.groups} page groups asked ahead`);
  if (out.tooLarge)
    ctx.log(`GA4 group visitors: ${out.tooLarge} page groups are too large to ask GA4 about`);
  return out;
}

/** Each question's most visitors in its kept answers of the last 30 days (by key). */
async function recentVisitors(
  ctx: Parameters<typeof askGroupVisitorsAhead>[0],
  keys: string[],
  last: string,
): Promise<Map<string, number>> {
  if (!keys.length) return new Map();
  const t = schema.totalsRangeVisitors;
  const rows = await ctx.db
    .select({ key: t.question, visitors: sql<number>`max(${t.visitors})`.mapWith(Number) })
    .from(t)
    .where(
      and(
        eq(t.connectorId, ctx.connectorId),
        inArray(t.question, keys),
        gte(t.start, addDays(last, -30)),
        gte(t.lastDay, addDays(last, -2)),
      ),
    )
    .groupBy(t.question);
  return new Map(rows.map((r) => [r.key, r.visitors]));
}

/**
 * The step reports of one group: months and weeks over the whole history (one
 * report each, about 15 and 62 rows), days in chunks of GROUP_DAY_CHUNK,
 * newest first, leaving out days copied whole from BigQuery. Each asks only
 * from its first to its last step without a fresh kept answer.
 */
function stepTasks(
  ctx: Parameters<typeof askGroupVisitorsAhead>[0],
  q: RangeQuestion,
  first: string,
  last: string,
): Task[] {
  const tasks: Task[] = [];
  const add = (kind: StepKind, spans: Span[], order: number) =>
    spans.length && tasks.push(stepTask(q, kind, spans, order));
  add("month", stepsOf("month", first, last), 1);
  add("week", stepsOf("week", first, last), 1);
  const days = stepsOf("day", first, last).filter((s) => !inSpans(ctx.copied, s.start));
  for (let end = days.length, n = 0; end > 0; end -= GROUP_DAY_CHUNK, n++)
    // The newest chunk with the recent steps; older ones after every group's recent ones.
    add("day", days.slice(Math.max(0, end - GROUP_DAY_CHUNK), end), n === 0 ? 1 : 10 + n);
  return tasks;
}

/** The step report of `spans` (one kind) of a group's question. */
function stepTask(q: RangeQuestion, kind: StepKind, spans: Span[], order: number): Task {
  return {
    key: q.key,
    kind,
    span: { start: spans[0]?.start ?? "", lastDay: spans.at(-1)?.lastDay ?? "" },
    order,
    run: (c) => askSteps(c, q, kind, spans),
  };
}

/**
 * The step reports of one group after a today job (`from`: the first
 * property day it read again, to `last`): the days it read, and the week and
 * the month that hold them (as a chart's step reaching `last` is cut), each
 * from the first step without a fresh kept answer. Days copied whole from
 * BigQuery are left out (the stats layer counts them itself).
 */
function todayStepTasks(
  ctx: Parameters<typeof askGroupVisitorsAhead>[0],
  q: RangeQuestion,
  first: string,
  from: string,
  last: string,
): Task[] {
  const begin = (d: string) => (d < first ? first : d);
  const days = stepsOf("day", begin(from), last).filter((s) => !inSpans(ctx.copied, s.start));
  const weeks = stepsOf("week", begin(mondayOf(from)), last);
  const months = stepsOf("month", begin(`${from.slice(0, 7)}-01`), last);
  return (
    [
      ["day", days],
      ["week", weeks],
      ["month", months],
    ] as const
  ).flatMap(([kind, spans]) => (spans.length ? [stepTask(q, kind, spans, 1)] : []));
}

/** Days from `start` to `lastDay`, both included. */
const dayCount = (start: string, lastDay: string) =>
  Math.max(
    1,
    Math.round(
      (Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000,
    ) + 1,
  );

/** One step report: false when every step already had a fresh kept answer (nothing sent). */
async function askSteps(
  ctx: Parameters<typeof askGroupVisitorsAhead>[0],
  q: RangeQuestion,
  kind: StepKind,
  spans: Span[],
): Promise<boolean> {
  const saved = await keptAnswers(ctx.db, ctx.connectorId, q.key, spans, true);
  const open = spans.filter((s) => !saved.has(`${s.start}|${s.lastDay}`));
  const head = open[0];
  const tail = open.at(-1);
  if (!head || !tail) return false;
  const asked = spans.filter((s) => s.first >= head.first && s.first <= tail.first);
  const r = await ctx.client.stepUsers(
    ctx.config.propertyId,
    head.start,
    tail.lastDay,
    STEP_DIMENSIONS[kind],
    q.metric,
    q.filter,
    ctx.signal,
  );
  // GA4 left data out: nothing kept (asked again next run, or live).
  if (r.incomplete) return true;
  const users = new Map<string, Kept>();
  for (const [key, n] of r.users) {
    const at = stepStart(kind, key);
    if (at !== null)
      users.set(at, { visitors: Math.round(n), visits: Math.round(r.sessions.get(key) ?? 0) });
  }
  await keepSteps(
    ctx.db,
    ctx.connectorId,
    // Thresholded: only the steps GA4 gave are exact; a step without a row is 0 otherwise.
    r.thresholded ? asked.filter((s) => users.has(s.first)) : asked,
    users,
    q,
    ctx.config.timeZone,
    ctx.now(),
  );
  return true;
}

/** A preset range of a group's project: GA4's days, cut to `window` for one project day. */
type GroupRange = {
  tier: number;
  start: string;
  end: string;
  window?: { from: string; to: string };
  /** The project's dates as GA4's whole days, asked when the hours come back incomplete. */
  plain?: { start: string; end: string };
};

/**
 * The presets of one group's project as GA4's whole days (the project's
 * dates), with their previous period, each with its tier
 * (GROUP_PRESET_TIERS). One project day the property's hours cut (`exact`,
 * the project in another time zone) is asked as its exact hours, as the
 * stats layer asks it (askRange; projectDaysAsk); today and yesterday
 * (GROUP_HOUR_PRESETS) only then. Else after a daily job,
 * ranges a stored day, week or month answers are left to the step reports;
 * after a today job (no step reports) they are asked here too.
 */
function presetRanges(
  ctx: Parameters<typeof askGroupVisitorsAhead>[0],
  g: { tz: string; weekStart: number },
  first: string,
  exact: { zoneOn: (day: string) => string; hasHours: (day: string) => boolean } | null,
): GroupRange[] {
  const now = ctx.now();
  const day = today(g.tz, now);
  const ranges = new Map<string, GroupRange>();
  const tiers = exact
    ? GROUP_PRESET_TIERS.map((t, i) => (i === 1 ? [...t, ...GROUP_HOUR_PRESETS] : t))
    : GROUP_PRESET_TIERS;
  for (const [tier, presets] of tiers.entries())
    for (const preset of presets) {
      const hoursOnly = GROUP_HOUR_PRESETS.includes(preset);
      const range = presetRange(preset, day, first, g.weekStart as WeekStart);
      for (const r of [range, compareRange(range, "previous", preset)]) {
        if (!r || r.end <= first) continue;
        const ask =
          exact && r.end === addDays(r.start, 1)
            ? projectDaysAsk(r, g.tz, exact.zoneOn, exact.hasHours, now.getTime())
            : null;
        const got: GroupRange | null = ask?.window
          ? { tier, start: ask.start, end: ask.end, window: ask.window, plain: r }
          : hoursOnly || (!ctx.from && storedExactly(r.start, r.end))
            ? null
            : { tier, ...r };
        if (!got) continue;
        const id = `${got.start}|${got.end}|${got.window?.from ?? ""}`;
        if (!ranges.has(id)) ranges.set(id, got);
      }
    }
  return [...ranges.values()];
}
