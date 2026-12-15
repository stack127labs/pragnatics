import { createHash } from "node:crypto";
import {
  CHECK_BREAKDOWNS,
  type CheckBreakdown,
  type EventPropertyRecord,
  PragnaticsError,
  type RawBatch,
  type RejectedRecord,
  type SourceCampaign,
  type Totals,
} from "@pragnatics/core";
import {
  literalPattern,
  METRIC_PAGE_SIZE,
  type MetricScope,
  scopeContains,
  scopeFilter,
  splitMetricScope,
} from "../metric-partition.ts";
import {
  type AnalyticsConnector,
  CAMPAIGN_WINDOW_REQUESTS,
  CampaignBudgetExceeded,
  type ConnectorContext,
  ServiceFormatError,
} from "../types.ts";
import {
  type UmamiAuth,
  UmamiClient,
  type UmamiEvent,
  type UmamiPage,
  type UmamiSession,
} from "./client.ts";
import {
  describeIssues,
  type UmamiEventDataRow,
  umamiEventDataRow,
  umamiEventRow,
  umamiSessionRow,
} from "./schemas.ts";
import {
  campaignFromQuery,
  translateEventData,
  translateEvents,
  utmTypes,
  viewKind,
} from "./translate.ts";

export interface UmamiConfig {
  /** Umami server, for example https://umami.example.com */
  baseUrl: string;
  websiteId: string;
  /** Import custom events. Default true. */
  importEvents?: boolean;
  /**
   * Connect only to a public address, checked when each connection is made
   * (set for an address given by someone who isn't an admin; setup.ts).
   */
  publicOnly?: boolean;
}

/** Signals that a window holds more rows than one batch may; the caller should use a smaller window. */
export class WindowTooLargeError extends PragnaticsError {
  constructor(
    readonly rows: number,
    readonly minimumWindowMs = MIN_SPLIT_MS,
  ) {
    super(`Window has ${rows} rows, more than one batch allows`);
    this.name = "WindowTooLargeError";
  }
}

/** Rows per Umami request (Umami allows up to 10,000). */
const PAGE_SIZE = 10_000;
/** Most rows one window may return. Bigger windows must be split by the caller. */
export const MAX_WINDOW_ROWS = 50_000;
/** At one millisecond Umami must page by page number. */
const MIN_SPLIT_MS = 1;
/** Windows up to this long are fetched directly; longer ones are counted first. */
const SHORT_WINDOW_MS = 60 * 60_000;
/**
 * Rows a window may set aside before Pragnatics assumes Umami's format changed and
 * stops: more than 10 rows and more than 1% of the window.
 */
const MAX_REJECTED = { rows: 10, share: 0.01 };

/** Keep a completed HTTP response so deadlines never require repeating it. */
async function windowRequest<T>(
  ctx: WindowContext | undefined,
  prefix: string,
  args: unknown[],
  read: () => Promise<T>,
): Promise<T> {
  ctx?.signal?.throwIfAborted();
  ctx?.budget.consume(1);
  const work = ctx?.windowWork;
  if (!work) {
    await ctx?.beforeRequest?.();
    return read();
  }
  const key = prefix + createHash("sha256").update(JSON.stringify(args)).digest("hex");
  const saved = await work.load<T>(key);
  if (saved !== undefined) return saved;
  await ctx?.beforeRequest?.();
  const result = await read();
  await work.save(key, result);
  return result;
}

const MAX_WINDOW_REQUESTS = 512;
const MAX_CAMPAIGN_DISCOVERY_PAGES = 512;

class WindowRequestBudget {
  used = 0;

  constructor(
    private readonly limit: number,
    private readonly limitError: (needed: number) => Error,
  ) {}

  require(n: number) {
    if (this.used + n > this.limit) throw this.limitError(this.used + n);
  }

  consume(n: number) {
    this.require(n);
    this.used += n;
  }
}

type WindowContext = ConnectorContext & {
  budget: WindowRequestBudget;
  beforeRequest?: () => Promise<void>;
};
type CampaignValue = { ids: string[]; requests: number };

export class UmamiConnector implements AnalyticsConnector {
  readonly type = "umami";
  readonly client: UmamiClient;
  /**
   * Rows Umami returns per page. Asked for 10,000; lowered if the server sends
   * fewer (a server with a lower limit), so no rows are ever missed.
   */
  private pageLimit = PAGE_SIZE;
  private start: Date | null | undefined;

  constructor(
    private readonly config: UmamiConfig,
    auth: UmamiAuth,
  ) {
    this.client = new UmamiClient({
      baseUrl: config.baseUrl,
      auth,
      publicOnly: config.publicOnly === true,
    });
  }

  private get site() {
    return this.config.websiteId;
  }

  private unsupported(version: string, reason: string) {
    return new ServiceFormatError(
      `Umami ${version} is unsupported: ${reason}. Upgrade to Umami 3.5.0 or newer.`,
    );
  }

  async assertSupported(ctx?: ConnectorContext) {
    this.client.onRetry = ctx?.onRetry;
    const range = await this.client.dateRange(this.site, ctx?.signal);
    if (!("startDate" in range))
      throw this.unsupported("2.x", "the date-range API reports the legacy 2.x format");
    this.start = range.startDate ? new Date(range.startDate) : null;
    if (range.endDate) {
      const end = new Date(Date.parse(range.endDate) + 1);
      const from = new Date(end.getTime() - 60_000);
      const page = await this.client.events(this.site, from, end, { pageSize: 1 }, ctx?.signal);
      if (page.data.length > 0) {
        this.assertVisitIds(page.data);
        return;
      }
    }
    // Older 3.x can have empty sites too. This endpoint was removed in 3.5.
    if (await this.client.hasLegacyConfig(ctx?.signal))
      throw this.unsupported("before 3.5.0", "its raw events API lacks visit IDs");
  }

  async dataStart(ctx?: ConnectorContext): Promise<Date | null> {
    if (this.start === undefined) await this.assertSupported(ctx);
    return this.start ?? null;
  }

  private assertVisitIds(raws: unknown[]) {
    const events = raws.filter(
      (raw): raw is { id: string; sessionId: string; visitId?: unknown } =>
        typeof raw === "object" && raw !== null && "id" in raw && "sessionId" in raw,
    );
    if (events.length && events.every((row) => !Object.hasOwn(row, "visitId")))
      throw this.unsupported("3.x before 3.5.0", "its raw events API lacks visit IDs");
  }

  private eventPage(
    from: Date,
    to: Date,
    opts: Parameters<UmamiClient["events"]>[3],
    ctx: WindowContext | undefined,
    prefix: string,
  ) {
    return windowRequest(ctx, prefix, [from, to, opts], () =>
      this.client.events(this.site, from, to, opts, ctx?.signal),
    );
  }

  /**
   * All events in [from, to), fetched by time window and never by shifting
   * page numbers: a window that is too full is split in half until it fits.
   */
  private async fetchEvents(
    from: Date,
    to: Date,
    filters: Record<string, string> | undefined,
    ctx?: WindowContext,
    includeEnd = false,
    prefix = "raw/",
  ): Promise<unknown[]> {
    const raws = await this.fetchEventsInclusive(from, to, filters, ctx, includeEnd, prefix);
    if (includeEnd) return raws;
    // Umami accepts only millisecond request bounds. Ask through the end instant
    // and trim the boundary in Pragnatics so sub-millisecond Umami rows cannot fall
    // through a gap between two raw requests.
    return raws.filter((raw) => {
      const createdAt = (raw as { createdAt?: unknown } | null)?.createdAt;
      return typeof createdAt !== "string" || !(Date.parse(createdAt) >= to.getTime());
    });
  }

  private async fetchEventsInclusive(
    from: Date,
    to: Date,
    filters: Record<string, string> | undefined,
    ctx: WindowContext | undefined,
    includeEnd: boolean,
    prefix: string,
  ): Promise<unknown[]> {
    const span = to.getTime() - from.getTime();
    // Short windows (regular syncs) usually fit one page: fetch directly.
    if (span <= SHORT_WINDOW_MS) {
      const first = await this.eventPage(from, to, { pageSize: PAGE_SIZE, filters }, ctx, prefix);
      if (first.count <= MAX_WINDOW_ROWS && this.complete(first)) return first.data;
      return this.fetchEventsCounted(from, to, first.count, filters, ctx, includeEnd, prefix);
    }
    // Long windows (history): ask for the count first, so a full page is never downloaded and thrown away.
    const head = await this.eventPage(from, to, { pageSize: 1, filters }, ctx, prefix);
    if (head.count === 0) return [];
    return this.fetchEventsCounted(from, to, head.count, filters, ctx, includeEnd, prefix);
  }

  /**
   * True when a page holds every row of its window. If the server sent fewer
   * rows than asked, its page limit is lower than ours: remember it.
   */
  private complete(page: UmamiPage): boolean {
    if (page.isCapped === true) return false;
    if (page.data.length >= page.count) return true;
    if (page.data.length > 0 && page.data.length < Math.min(page.count, PAGE_SIZE)) {
      this.pageLimit = Math.min(this.pageLimit, page.data.length);
    } else if (page.data.length === 0) {
      throw new ServiceFormatError(
        `Umami counted ${page.count} rows but returned none. Its API may have changed.`,
      );
    }
    return false;
  }

  /** Fetches a window whose row count is known, splitting it by time until each part fits one page. */
  private async fetchEventsCounted(
    from: Date,
    to: Date,
    count: number,
    filters: Record<string, string> | undefined,
    ctx: WindowContext | undefined,
    includeEnd: boolean,
    prefix: string,
  ): Promise<unknown[]> {
    const span = to.getTime() - from.getTime();
    if (count > MAX_WINDOW_ROWS) {
      if (!filters && span > MIN_SPLIT_MS) throw new WindowTooLargeError(count);
      throw new ServiceFormatError(
        `Umami counted ${count} rows in a ${span} ms range at ${from.toISOString()}, over Pragnatics' ${MAX_WINDOW_ROWS}-row window limit, and the range can't be split any further. Pragnatics can't copy it through Umami's API, so the sync stops here and tries again on its next run. If this repeats, report it as a Pragnatics issue with this message.`,
      );
    }
    if (count <= this.pageLimit) {
      const page = await this.eventPage(from, to, { pageSize: PAGE_SIZE, filters }, ctx, prefix);
      if (page.count > MAX_WINDOW_ROWS)
        return this.fetchEventsCounted(from, to, page.count, filters, ctx, includeEnd, prefix);
      if (this.complete(page)) return page.data;
      count = page.count; // More arrived since the count, or a lower page limit: split below.
    }
    if (span > 1) {
      // Equal time slices, sized so each holds about 80% of a page if traffic were even.
      const parts = Math.min(span, 64, Math.max(2, Math.ceil(count / (this.pageLimit * 0.8))));
      const rows: unknown[] = [];
      for (let i = 0; i < parts; i++) {
        const a = new Date(from.getTime() + Math.floor((span * i) / parts));
        const b =
          i === parts - 1 ? to : new Date(from.getTime() + Math.floor((span * (i + 1)) / parts));
        rows.push(
          ...(await this.fetchEvents(a, b, filters, ctx, includeEnd && i === parts - 1, prefix)),
        );
        if (rows.length > MAX_WINDOW_ROWS)
          throw new ServiceFormatError(
            `Umami returned more than ${MAX_WINDOW_ROWS} rows at ${from.toISOString()} after its count changed. Retry with a fresh window.`,
          );
      }
      return rows;
    }
    // A whole millisecond can have more than one page. Accept only a complete, unique set.
    const rows: unknown[] = [];
    const size = this.pageLimit;
    for (let page = 1; page <= Math.ceil(count / size); page++) {
      const next = await this.eventPage(from, to, { page, pageSize: size, filters }, ctx, prefix);
      rows.push(...next.data);
      if (next.data.length < size) break;
    }
    const ids = new Set(rows.map((row) => (row as { id?: unknown } | null)?.id));
    if (rows.length !== count || ids.size !== rows.length || ids.has(undefined))
      throw new ServiceFormatError(
        `Umami returned incomplete or duplicate rows for ${from.toISOString()} (${ids.size} unique IDs, expected ${count}). Retry this range once Umami stops changing. If it repeats, use an Umami version that pages equal timestamps consistently.`,
      );
    return rows;
  }

  /** Umami session details (screen, language, region...) for the given session IDs. */
  private async fetchSessions(
    from: Date,
    to: Date,
    ids: Set<string>,
    ctx?: WindowContext,
  ): Promise<Map<string, UmamiSession>> {
    const found = new Map<string, UmamiSession>();
    if (ids.size === 0) return found;
    let seen = 0;
    for (let page = 1; page <= MAX_WINDOW_ROWS; page++) {
      const result = await windowRequest(ctx, "session/", [from, to, page], () =>
        this.client.sessions(this.site, from, to, { page, pageSize: PAGE_SIZE }, ctx?.signal),
      );
      if (result.count > MAX_WINDOW_ROWS)
        throw new ServiceFormatError(
          `Umami session listing at ${from.toISOString()} exceeds the ${MAX_WINDOW_ROWS}-row import limit.`,
        );
      for (const raw of result.data) {
        // Session details only add detail: a row that does not parse is skipped.
        const parsed = umamiSessionRow.safeParse(raw);
        if (parsed.success && ids.has(parsed.data.id)) found.set(parsed.data.id, parsed.data);
      }
      seen += result.data.length;
      if (result.data.length === 0 || seen >= result.count || found.size === ids.size) break;
    }
    // A few sessions are missing from Umami's list, and fetching them one by
    // one returns "not found" too. Those visitors keep the device and location
    // that come with each event (only screen, language and region are unknown).
    return found;
  }

  async readWindow(
    from: Date,
    to: Date,
    ctx?: ConnectorContext,
  ): Promise<RawBatch & { requests: number }> {
    const before = this.client.requests;
    this.client.onRetry = ctx?.onRetry;
    const window = {
      ...ctx,
      budget: new WindowRequestBudget(
        MAX_WINDOW_REQUESTS,
        () =>
          new ServiceFormatError(
            `Umami needed more than ${MAX_WINDOW_REQUESTS} raw events and session requests for ${from.toISOString()} → ${to.toISOString()}, usually because Umami's answers kept changing. The sync stops here and tries again on its next run. If this repeats, report it as a Pragnatics issue with this message.`,
          ),
      ),
    };
    const raws = await this.fetchEvents(from, to, undefined, window);
    this.assertVisitIds(raws);
    const { rows, rejected } = this.parseEvents(raws);
    const sessionIds = new Set(rows.map((r) => r.sessionId));
    const sessions = await this.fetchSessions(from, to, sessionIds, window);
    const recoveredCampaigns = await this.recoverCampaigns(rows, from, to, window);
    const batch = translateEvents(rows, {
      importEvents: this.config.importEvents ?? true,
      sessions,
      recoveredCampaigns,
    });
    return {
      ...batch,
      rejected: [...rejected, ...(batch.rejected ?? [])],
      requests: this.client.requests - before,
    };
  }

  /** Resolve clipped queries against Umami's persisted, independently parsed UTM columns. */
  private async recoverCampaigns(
    rows: UmamiEvent[],
    from: Date,
    to: Date,
    ctx: WindowContext,
  ): Promise<Map<string, SourceCampaign>> {
    const candidates = rows.filter(
      (r) => viewKind(r.eventType) && (r.urlQuery?.length ?? 0) >= 500,
    );
    const clipped = new Map(candidates.map((r) => [r.id, campaignFromQuery(null)]));
    if (clipped.size === 0) return clipped;

    // PostgreSQL counts code points. Umami truncates JavaScript strings to
    // 500 UTF-16 code units, so derive the filter from the clipped rows.
    const shortest = candidates.reduce(
      (min, row) => Math.min(min, [...(row.urlQuery ?? "")].length),
      500,
    );
    const days = [
      ...new Set(candidates.map((row) => new Date(row.createdAt).toISOString().slice(0, 10))),
    ];
    const recovery = {
      ...ctx,
      budget: new WindowRequestBudget(
        ctx.recoverCampaigns ? Infinity : CAMPAIGN_WINDOW_REQUESTS,
        (needed) =>
          new CampaignBudgetExceeded(
            `Campaign recovery needs at least ${needed} requests for this window (automatic limit: ${CAMPAIGN_WINDOW_REQUESTS})`,
          ),
      ),
      beforeRequest: ctx.recoverCampaigns
        ? undefined
        : () => ctx.reserveCampaignRequest?.(days) ?? Promise.resolve(),
    };
    const filters = { query: `re.^.{250}.{${shortest - 250},250}$` };
    let minimumScans = 0;
    const discovered: { type: (typeof utmTypes)[number]; value: string; sessions: number }[] = [];
    try {
      // Discover first. A single crowded metric page can prove the work is
      // over budget before we send any of the expensive filtered event scans.
      for (const type of utmTypes) {
        const seen = new Set<string>();
        const scopes: MetricScope[] = [[]];
        let pages = 0;
        for (let scope = scopes.pop(); scope; scope = scopes.pop()) {
          if (++pages > MAX_CAMPAIGN_DISCOVERY_PAGES)
            throw this.campaignPagingError(type, from, "too many metric partitions");
          const filter = scopeFilter(scope);
          const metrics = await windowRequest(recovery, "campaign-discover/", [type, scope], () =>
            this.client.metricValues(
              this.site,
              type,
              from,
              to,
              recovery.signal,
              filter ? { ...filters, [type]: filter } : filters,
              true,
              METRIC_PAGE_SIZE + 1,
            ),
          );
          const values = metrics.flatMap(({ x }) => (x ? [x] : []));
          if (
            metrics.length > METRIC_PAGE_SIZE + 1 ||
            !scopeContains(scope, values) ||
            new Set(values).size !== values.length
          )
            throw this.campaignPagingError(type, from, "an invalid metric partition");
          recovery.budget.require(minimumScans + values.length);
          if (metrics.length > METRIC_PAGE_SIZE) {
            const branches = splitMetricScope(scope, values);
            if (!branches)
              throw this.campaignPagingError(type, from, "a metric partition could not be split");
            scopes.push(branches[1], branches[0]);
            continue;
          }
          for (const { x: value, y: sessions } of metrics) {
            if (!value) continue;
            if (seen.has(value) || seen.size >= MAX_WINDOW_ROWS)
              throw this.campaignPagingError(
                type,
                from,
                "a value repeated or there are more values than rows",
              );
            seen.add(value);
            discovered.push({ type, value, sessions });
            minimumScans++;
          }
        }
      }
      for (const { type, value, sessions } of discovered) {
        const hash = createHash("sha256")
          .update(JSON.stringify([type, value]))
          .digest("hex");
        const prefix = `campaign-scan/${hash}/`;
        const saved = await recovery.windowWork?.load<CampaignValue>(`${prefix}ids`);
        if (saved) recovery.budget.consume(saved.requests);
        const resolved =
          saved ??
          (await this.recoverCampaignValue(
            type,
            value,
            sessions,
            from,
            to,
            filters,
            clipped,
            recovery,
            prefix,
          ));
        for (const id of resolved.ids) {
          const campaign = clipped.get(id);
          if (!campaign) continue;
          if (campaign[type] !== null)
            throw this.campaignPagingError(type, from, "an event matched more than one value");
          campaign[type] = value.replaceAll("\u0000", "") || null;
        }
      }
      return clipped;
    } catch (error) {
      if (ctx.recoverCampaigns || !(error instanceof CampaignBudgetExceeded)) throw error;
      return new Map(
        candidates.map((row) => [
          row.id,
          { ...campaignFromQuery(null), recoveryDeferred: error.message },
        ]),
      );
    }
  }

  private campaignPagingError(type: string, from: Date, reason: string) {
    return new ServiceFormatError(
      `Umami could not return exact ${type} tags for clipped URLs at ${from.toISOString()} (${reason}). The sync stops here and tries again on its next run. If this repeats, report it as a Pragnatics issue with this message.`,
    );
  }

  private async recoverCampaignValue(
    type: (typeof utmTypes)[number],
    value: string,
    sessions: number,
    from: Date,
    to: Date,
    filters: Record<string, string>,
    clipped: ReadonlyMap<string, SourceCampaign>,
    ctx: WindowContext,
    prefix: string,
  ) {
    // Umami splits equality values on commas. Use an anchored, escaped
    // PostgreSQL regex for those values or literal control characters.
    const escaped = literalPattern(value);
    const selected = !/[,\r\n\u2028\u2029]/.test(value) ? `eq.${value}` : `re.(?c)^${escaped}$`;
    const before = ctx.budget.used;
    const matching = await this.fetchEvents(
      from,
      to,
      { ...filters, [type]: selected },
      ctx,
      true,
      `${prefix}events/`,
    );
    const distinct = new Set<string>();
    const ids = new Set<string>();
    for (const raw of matching) {
      const parsed = umamiEventRow.safeParse(raw);
      if (!parsed.success || !viewKind(parsed.data.eventType)) continue;
      distinct.add(parsed.data.sessionId);
      if (clipped.has(parsed.data.id)) ids.add(parsed.data.id);
    }
    if (distinct.size !== sessions)
      throw this.campaignPagingError(
        type,
        from,
        "filtered events and metric session totals differ",
      );
    const result = { ids: [...ids], requests: ctx.budget.used - before };
    await ctx?.windowWork?.save(`${prefix}ids`, result, `${prefix}events/`);
    return result;
  }

  /**
   * Checks each row. Bad rows are set aside; many bad rows mean Umami's format
   * changed, which stops the sync with a clear error instead.
   */
  private parseEvents(raws: unknown[]): { rows: UmamiEvent[]; rejected: RejectedRecord[] } {
    const rows: UmamiEvent[] = [];
    const rejected: RejectedRecord[] = [];
    for (const raw of raws) {
      const parsed = umamiEventRow.safeParse(raw);
      if (parsed.success) {
        rows.push(parsed.data);
        continue;
      }
      const r = (raw ?? {}) as { id?: unknown; eventType?: unknown };
      rejected.push({
        kind: viewKind(Number(r.eventType)) ? "pageview" : "event",
        sourceId:
          typeof r.id === "string" && r.id ? r.id : `unknown:${JSON.stringify(raw).slice(0, 80)}`,
        reason: describeIssues(parsed.error),
        raw,
      });
    }
    if (rejected.length > MAX_REJECTED.rows && rejected.length > raws.length * MAX_REJECTED.share) {
      throw new ServiceFormatError(
        `${rejected.length} of ${raws.length} Umami events are not in the expected format ` +
          `(first: ${rejected[0]?.reason}). Umami may have changed: check that this Pragnatics version supports your Umami version.`,
      );
    }
    return { rows, rejected };
  }

  async readEventProperties(
    sourceEventId: string,
    ctx?: ConnectorContext,
  ): Promise<{ properties: EventPropertyRecord[]; rejected: RejectedRecord[] }> {
    const raws = await this.client.eventData(this.site, sourceEventId, ctx?.signal, ctx?.onRetry);
    const rows: UmamiEventDataRow[] = [];
    const rejected: RejectedRecord[] = [];
    for (const [index, raw] of raws.entries()) {
      const parsed = umamiEventDataRow.safeParse(raw);
      if (parsed.success) rows.push(parsed.data);
      else
        rejected.push({
          kind: "properties",
          sourceId: `${sourceEventId}#${index}`,
          reason: describeIssues(parsed.error),
          raw,
        });
    }
    return { properties: translateEventData(rows), rejected };
  }

  get requestCount() {
    return this.client.requests;
  }

  get cooldownRemainingMs() {
    return this.client.cooldown.remainingMs;
  }

  get checkBreakdowns() {
    return CHECK_BREAKDOWNS.filter(
      (type) => type !== "event" || this.config.importEvents !== false,
    );
  }

  async readBreakdown(
    type: CheckBreakdown,
    from: Date,
    to: Date,
    scope: MetricScope,
    ctx?: ConnectorContext,
  ) {
    this.client.onRetry = ctx?.onRetry;
    const filter = scopeFilter(scope);
    const rows = await this.client.metricValues(
      this.site,
      type,
      from,
      to,
      ctx?.signal,
      filter ? { [type]: filter } : undefined,
      false,
      METRIC_PAGE_SIZE + 1,
    );
    // Keep empty groups in the response length so full partitions are split.
    return rows.map(({ x, y }) => ({ value: x ?? "", count: y }));
  }

  async readTotals(from: Date, to: Date, ctx?: ConnectorContext): Promise<Totals> {
    this.client.onRetry = ctx?.onRetry;
    const s = await this.client.stats(this.site, from, to, ctx?.signal);
    return s;
  }
}
